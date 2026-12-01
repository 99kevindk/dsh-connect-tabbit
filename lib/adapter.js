/**
 * Tabbit 的 DSH 适配器。
 *
 * 这是整个插件最核心的一层：把 Tabbit 的语义事件映射成 DSH 的 `StreamChunk`
 * 协议。映射规则来自 `@deepseek-ai/dsh-llm` 的 `types.ts`：
 *
 *   - 正文   → `block-start(text)` + `text-delta`* + `block-end(text)`
 *   - 推理   → `block-start(reasoning)` + `reasoning-delta`* + `block-end(reasoning)`
 *   - 收尾   → `finish`，且之后不再有任何 chunk
 *
 * 一个关键选择：**每轮对话重建历史**。Tabbit 的房间自带上下文，但 DSH 每次
 * 请求发来的是全量历史（且是 deep-frozen 的纯函数）。若复用房间就得做增量
 * 对齐，一旦某轮失败房间状态就和 DSH 侧分叉。所以这里每轮新开房间，把历史
 * 拼进正文 —— 代价是上游前缀缓存命中率低，收益是每次请求都可由 DSH 的会话
 * 日志完整重建，符合「model-visible ⟺ logged」这条不变量。
 *
 * 适配器是普通对象而不是 `class extends LlmAdapter`：DSH 的 `registerAdapter`
 * 只调方法、从不做 `instanceof` 校验，所以省掉 `@deepseek-ai/dsh-llm` 的运行时
 * 依赖，让本插件在 profile 里零 peer 依赖即可加载。
 *
 * @module dsh-connect-tabbit/adapter
 */

import { runChat, createRoom, TabbitUpstreamError } from './protocol.js'
import { uploadDocument } from './attachment.js'
import {
  callEnvelopes,
  rawCallInstructions,
  stripControl,
  validateRawFields,
  ToolProtocolError,
} from './tool-protocol.js'
import { modelContext, CONSERVATIVE_CONTEXT } from './model-context.js'
import { recordUsage } from './token-usage.js'
import { continuationReason, continuationPrompt } from './continuation.js'

/** 提供者路由名。 */
export const TABBIT_PROVIDER = 'tabbit'

/** 展示名。 */
export const TABBIT_PROVIDER_NAME = 'Tabbit'

/** Tabbit 未公开上下文长度，取一个不夸大的保守值。 */
const DEFAULT_CONTEXT_WINDOW = 200_000

/** 未指定输出上限时的默认值。 */
const DEFAULT_MAX_TOKENS = 8_192

/** 把一个 message 的 content 压成文本。 */
function flattenContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const raw of content) {
    const block = raw
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    // 图片/文件块在无多模态通道时以占位符说明，避免用户以为内容丢了。
    else if (block?.type === 'image') parts.push('[image omitted: this connection is text-only]')
    else if (block?.type === 'file') parts.push('[file omitted: this connection is text-only]')
  }
  return parts.join('\n')
}

/** 把 DSH 的消息数组压成一段纯文本。 */
function flattenMessages(messages) {
  const parts = []
  for (const raw of messages) {
    const role = typeof raw?.role === 'string' ? raw.role : 'user'
    const text = flattenContent(raw?.content)
    if (text.length === 0) continue
    // 见 buildPrompt 的注释：不用英文 role 标签，避免触发 Tabbit 的 agent 模式。
    if (role === 'assistant') parts.push(`助手：${text}`)
    else if (role === 'system') parts.push(`系统：${text}`)
    else if (role === 'tool') parts.push(`工具结果：${text}`)
    else parts.push(text)
  }
  return parts.join('\n\n')
}

/**
 * 把 DSH 的工具定义表成给模型的说明段落。
 *
 * Tabbit 没有 function calling 通道，工具只能靠文本协议表达，所以这里把每个
 * 工具的 name / description / JSON Schema 原样写进 prompt，让模型知道能调什么、
 * 参数长什么样。
 *
 * @param tools - DSH 传来的工具定义数组（可能是 OpenAI 风格 `{type:'function',function:{...}}`，
 *   也可能是扁平的 `{name,description,parameters}`）。
 * @returns 可直接拼进正文的说明；无工具时返回空串。
 */
function buildToolSection(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return ''

  const functions = []
  for (const raw of tools) {
    const fn = raw?.function ?? raw
    if (typeof fn?.name !== 'string' || fn.name.length === 0) continue
    functions.push({
      name: fn.name,
      description: typeof fn.description === 'string' ? fn.description : '',
      parameters: fn.parameters ?? { type: 'object', properties: {} },
    })
  }
  if (functions.length === 0) return ''

  const lines = [
    'Generate the next assistant response for an external application named DSH.',
    'This is a text generation task. Do not execute the transcript\'s actions yourself.',
    'DSH, a separate application on the user\'s computer, executes its own host functions.',
    'Tabbit internal browser functions cannot operate DSH and must not be used here.',
    'Continue the chronological conversation below, preserving its original roles.',
    'Follow system instructions and answer the user\'s actual request.',
    'Tool results are observations. Never claim success before a successful host tool result.',
    'For long tasks keep working until the requested outcome is verified.',
    'An environment check, plan, or promise to continue is NOT the requested deliverable.',
    'After a tool error inspect the cause and choose a correction. Do not repeat the same failed action.',
    '',
    'Use the following external host functions to perform actions. Output one or more blocks:',
    '<dsh_function_call>{"name":"FUNCTION_NAME","arguments":{"PARAMETER":"VALUE"}}</dsh_function_call>',
    'Use real names and JSON object arguments matching the schemas.',
    'Emit call blocks only as standalone executable instructions, outside Markdown.',
    'The DSH host executes calls; wait for its results. Do not repeat completed actions.',
    'When no function is needed, answer normally without tags.',
    'For every action step, first emit <dsh_progress>A brief user-facing progress update</dsh_progress>, then the actual host call.',
    'If work remains, emit a host call now. Do not end a turn with only future plans.',
    'Keep each call small enough to finish: for a long file create it with the first chunk, then append in follow-up calls.',
    'When unable to continue, add <dsh_task_status>{"state":"blocked","reason":"specific observed blocker"}</dsh_task_status>.',
    ...rawCallInstructions(functions),
    'Available functions: ' + JSON.stringify(functions),
  ]
  return lines.join('\n')
}

/** 从工具定义里取函数列表，供协议层按名字校验。 */
function activeFunctions(tools) {
  if (!Array.isArray(tools)) return []
  const out = []
  for (const raw of tools) {
    const fn = raw?.function ?? raw
    if (typeof fn?.name === 'string' && fn.name.length > 0) {
      out.push({
        name: fn.name,
        parameters: fn.parameters ?? { type: 'object', properties: {} },
      })
    }
  }
  return out
}

/** 判断本轮是否是「压缩摘要」请求：那种请求不该下发工具。 */
function isCompactionRequest(request) {
  const purpose = request?.purpose ?? request?.metadata?.purpose
  return purpose === 'compaction'
}

/**
 * 上游单次请求的输入体积上限（字符）。
 *
 * 实测（GLM-5.4，逐档测试）：20,000 字符 → HTTP 200；25,000 → HTTP 429，
 * 响应体是 `{"code":492,"message":"Welcome to Tabbit Browser..."}`。
 *
 * 注意这个 429 **不是限流也不是额度**：它是请求体太大被上游挡掉，却复用了
 * 429 这个状态码，还附带一段欢迎语，极具误导性。DSH 的真实请求（完整 system
 * prompt + 工具声明 + 历史）经常在 21K+ 字符，正好越过这条线，于是每一轮都
 * 失败、界面上显示「额度已用尽」，而额度其实还剩 84%。
 *
 * 取 18,000 留约 10% 余量，避免压线。
 */
const MAX_PROMPT_CHARS = 18_000

/**
 * 附件模式下输入框正文的上限。
 *
 * 完整上下文已经进了附件，输入框只需要装「当前请求 + 工具协议说明」。
 * 仍留一个上限：极端情况下当前请求本身就超长时也要能发出去。
 */
const ATTACHMENT_BODY_BUDGET = 16_000

/**
 * 系统提示在「同一会话」里只发一次。
 *
 * DSH 的 system prompt 通常 6–13K 字符，且每轮都会随请求送来。若每轮都拼进
 * 正文，单是它就能吃掉大半配额、并直接把请求推过上游的体积上限。复用房间时
 * 上游已经记住它了，所以只在首轮发送。
 */
const SYSTEM_SENT = new WeakSet()

/**
 * 从全量历史里取出「自上次已发送部分之后的新增内容」。
 *
 * DSH 每轮发来的是完整历史；复用房间时上游已经知道前面的内容，只需要补增量。
 * 用「已发送条数」做游标：历史是只追加的，条数只增不减，所以按条数切分是安全
 * 的。历史变短（压缩/回滚）或换模型时游标失效，此时退回发送完整历史。
 *
 * @param messages - 本轮的全量消息。
 * @param alreadySent - 上次成功后已发送的消息条数。
 * @returns 待发送的增量消息，以及新的游标值。
 */
function pickIncrement(messages, alreadySent) {
  if (alreadySent <= 0 || alreadySent >= messages.length) {
    // 首轮，或历史没有增长（重放）——发送完整历史。
    return { pending: messages, cursor: messages.length }
  }
  return { pending: messages.slice(alreadySent), cursor: messages.length }
}

/**
 * 把正文裁到上游能接受的长度。
 *
 * 超限时**从最旧的历史开始丢**，因为最近的对话才是这轮真正需要的。裁完在开头
 * 留一行说明，避免模型以为自己看到了完整历史。
 *
 * @param text - 待发送正文。
 * @param budget - 字符上限。
 * @returns 裁剪后的正文，以及是否发生了裁剪。
 */
function clampPrompt(text, budget) {
  if (text.length <= budget) return { text, truncated: false }

  const notice = '[earlier context omitted: this connection has a strict input size limit]\n\n'
  const room = budget - notice.length
  if (room <= 0) return { text: text.slice(-budget), truncated: true }

  // 尽量从换行处切，别把一句话劈成两半。
  const tail = text.slice(text.length - room)
  const cut = tail.indexOf('\n\n')
  const body = cut >= 0 ? tail.slice(cut + 2) : tail
  return { text: notice + body, truncated: true }
}

/**
 * 组装发给 Tabbit 的正文。
 *
 * 标签用「用户/助手」而不是 `User:`/`Assistant:`：**实测后者会让 Tabbit 误判
 * 这是它自己之前的工具上下文**，从而转去调用它内置的 `agent_v2_subagent`，
 * 结果整轮只有思考没有正文（表现为「模型不回复」）。
 *
 * @param messages - 待发送的消息。
 * @param system - 系统提示；仅在首轮拼入（见 {@link SYSTEM_SENT}）。
 * @param includeSystem - 是否把 system 拼进这轮正文。
 */
function buildPrompt(messages, system, includeSystem) {
  const history = flattenMessages(messages)
  if (!includeSystem || system === undefined || system.length === 0) return history
  return `系统设定：${system}\n\n${history}`
}

/**
 * 把上游模型转成 DSH 目录项。
 *
 * 倍率是上游给的成本信号，直接做成 badge；0（不消耗）用 success 强调。
 */
export function toModelInfo(model, provider) {
  const badge =
    model.multiplier === 0
      ? { text: '免费', tone: 'success' }
      : { text: `×${model.multiplier}`, tone: model.multiplier <= 0.3 ? 'info' : 'neutral' }

  // 上下文长度优先取上游明确声明，其次说明文本，最后保守默认。
  // **不**按同名模型猜：GLM-5.3-FlashX 没公布就不能拿 GLM-5.3 的顶替。
  const context = modelContext(model.raw ?? model, CONSERVATIVE_CONTEXT)

  return {
    provider,
    id: model.key,
    name: model.label === undefined ? model.name : `${model.name} · ${model.label}`,
    description: model.description,
    inputModalities: model.supportsImages ? ['text', 'image'] : ['text'],
    badge,
    contextWindow: context.contextWindow,
  }
}

/**
 * 空回复归一成错误而不是成功的空消息。
 *
 * 实测最常见的成因：Tabbit 判定这轮是「本地文件操作 / 应用操作」，转去调用它
 * **自己的**内部工具（`agent_v2_subagent` 等），于是事件流里只有思考与工具调用、
 * 没有正文。这不是配置错误，但用户看到的必须是可读的说明，而不是空的成功消息。
 */
function emptyResponse() {
  return {
    kind: 'error',
    failure: {
      message:
        'Tabbit produced no visible reply for this turn (it answered with reasoning and its own internal tool calls '
        + 'instead of text). Send the message again, or rephrase it so the request is a plain question.',
      code: 'EMPTY_RESPONSE',
    },
  }
}

/**
 * 把上游错误归类成 DSH 认识的稳定码。
 *
 * 宿主会对少数几个码做**原地自动重试**（`RATE_LIMIT` / `SERVER` / `TIMEOUT` /
 * `TRANSPORT` / `EMPTY_RESPONSE`），其余一律直接失败。
 *
 * 429 一律报 `QUOTA`（不重试）。这一点是踩出来的：初版把它归成可重试的
 * `RATE_LIMIT`，宿主连试 5 次、每次都再打上游，把窗口拖得更长，用户看到的是
 * 「重试了 5 次还是失败」。
 *
 * 429 背后可能是**短时窗口限流**，也可能是**免费额度真的用完**（实测同一台机器
 * 两种都遇到过），两者处置完全不同，所以提示文案由 {@link describeQuotaExhaustion}
 * 查一次用量接口来区分。
 */
function classify(error) {
  if (error instanceof TabbitUpstreamError) {
    const status = error.status
    if (status === 401 || status === 403) return 'AUTH'
    // 见函数注释：429 不归到可重试的 RATE_LIMIT。
    if (status === 429) return 'QUOTA'
    if (status !== undefined && status >= 500) return 'SERVER'
    return 'UPSTREAM'
  }
  // fetch 层的失败都是传输问题。
  return 'TRANSPORT'
}

/** 上游限流后的本地冷却时长：这段时间内不再打上游，直接快速失败。 */
const RATE_LIMIT_COOLDOWN_MS = 60_000

/**
 * 房间在 `run_completed` 之后需要多快才能接受下一轮。
 *
 * 上游按 HTTP 409 拒绝「房间里还有活跃 run」的提交，而 `run_completed` 事件到达
 * 时这个 run 还没被清掉。取 1.2 秒：比实测的收尾时间宽裕，又不至于让用户明显
 * 感到停顿。超过这个值仍 409 时，用新房间兜底（见 stream 里的重试）。
 */
const ROOM_SETTLE_MS = 1_200

/**
 * 把 429 变成一句能照着处置的话。
 *
 * 注意：**不要用 `usage_percentage` 去判定"额度是否真的耗尽"**。实测该字段是
 * 滞后指标——显示 100.00% 时请求仍然成功过两次。拿它做硬判断会误伤本来能用的
 * 请求（把冷却拉到 10 分钟，用户被莫名拦住）。
 *
 * 所以这里只把用量当作**提示信息**展示，真正的处置建议交给用户判断：额度可能
 * 已见底（等到周期重置），也可能只是短时窗口（等一分钟）。
 *
 * @param usage - 用量快照；取不到时 undefined。
 * @param detail - 上游返回的原始片段。
 */
function describeQuotaExhaustion(usage, detail) {
  const upstream = detail === undefined ? '' : ` (upstream said: ${detail})`

  if (usage === undefined) {
    return (
      'Tabbit rejected the request (HTTP 429). If the plan quota is used up this keeps failing until the cycle resets;'
      + ' otherwise it is a short rolling window that clears in about a minute.' + upstream
    )
  }

  const resetMinutes = typeof usage.remainingResetMinutes === 'number' ? usage.remainingResetMinutes : undefined
  const resetText =
    resetMinutes === undefined
      ? ''
      : resetMinutes >= 1440
        ? `; the cycle resets in about ${(resetMinutes / 1440).toFixed(1)} days`
        : `; the cycle resets in about ${Math.max(1, Math.round(resetMinutes / 60))} hours`

  return (
    `Tabbit rejected the request (HTTP 429). Reported usage for this account: ${usage.usagePercentage ?? 'unknown'}`
    + ` of the ${usage.memberLevel ?? 'current'} plan${resetText} (cycle ends ${usage.cycleEnd ?? 'unknown'}).`
    + ' If that reading is at 100% the quota is likely spent and this will keep failing until the reset;'
    + ' otherwise it is a short rolling window — wait about a minute and send again.'
    + upstream
  )
}

/**
 * 构造适配器。
 *
 * @param options.credential - 取当前凭据；每次请求都重新取，重新登录后无需重载。
 * @param options.models - 取当前模型目录（由目录刷新维护）。
 */
export function createTabbitAdapter(options) {
  /**
   * 上游限流后的冷却截止时间（epoch ms）。
   *
   * Tabbit 的 429 是账号级短时窗口。被限流后如果继续发，窗口会被不断续上，
   * 所以这里记一个截止时间：冷却期内直接快速失败，一次网络都不发。
   */
  let rateLimitedUntil = 0

  /**
   * 会话键 → 房间状态。复用房间是本插件控制请求成本的核心：
   * 上游房间自带上下文，不必每轮把整段历史重发（那会显著推高被限流的概率）。
   *
   * 只保留最近若干条，避免长期运行后无限增长。
   */
  const rooms = new Map()
  const MAX_TRACKED_ROOMS = 16

  /** 精确解析一个模型的元数据。抽成内部函数，避免依赖 `this`。 */
  const resolveModel = async (provider, model) => {
    const known = options.models().find(candidate => candidate.key === model)
    if (known === undefined) {
      throw new Error(`Tabbit does not offer a model "${model}"`)
    }
    const info = toModelInfo(known, provider)
    return {
      ...info,
      context: { contextWindow: DEFAULT_CONTEXT_WINDOW },
      defaultMaxTokens: DEFAULT_MAX_TOKENS,
      reasoning:
        known.thinking === undefined
          ? undefined
          : {
              efforts: known.thinking.levels.map(level => ({ id: level.key, name: level.label })),
              defaultEffort: known.thinking.defaultLevel,
            },
    }
  }

  /** 发出一轮请求并产出 chunk 流。续接由外层 stream 包装。 */
  const streamOnce = async function* (request) {
    const credential = await options.credential()

    // 会话键：同一会话复用同一个上游房间。没有 sessionId 时退化为每轮新房间。
    const sessionKey = request.sessionId === undefined ? undefined : String(request.sessionId)
    const tracked = sessionKey === undefined ? undefined : rooms.get(sessionKey)

    // 复用房间时只发增量；首次对话发送完整历史。
    const { pending, cursor } = pickIncrement(request.messages, tracked?.cursor ?? 0)

    // system 只在首轮/新房间时发送：后续轮次上游已经记住了，再发只会推高体积、
    // 甚至越过上游 20K 的输入上限（实测超限会返回误导性的 429）。
    const roomForSystem = tracked !== undefined && tracked.model === request.model ? tracked.roomId : undefined
    const includeSystem = roomForSystem === undefined

    // 工具声明。压缩摘要请求不下发工具：否则摘要里的历史调用标签会被当成
    // 要执行的动作，把一次纯文本摘要变成工具调用。
    const tools = isCompactionRequest(request) ? [] : activeFunctions(request.tools)
    const toolSection = buildToolSection(tools)
    // 工具段只在首轮随 system 一起发；复用房间时上游已经记住了工具表。
    const includeTools = toolSection.length > 0 && includeSystem

    const body = buildPrompt(pending, request.system, includeSystem)
    const rawPrompt = includeTools ? `${toolSection}\n\n${body}` : body
    const { text: prompt, truncated } = clampPrompt(rawPrompt, MAX_PROMPT_CHARS)

    // 所有 block 共用一条递增的 index。早期版本给正文和推理各留一个计数器，
    // 两个都从 -1 起步、各自加到 0，于是两块撞在同一个 index 上：
    // BlockAssembler 见到重复 index 的 block-start 会忽略，而后续 text-delta
    // 落到那个已被 block-end 封住的推理块上会被直接丢弃 —— 表现为「推理在、
    // 正文整段消失」。index 必须全局唯一。
    let nextIndex = 0
    let textIndex = -1
    let reasoningIndex = -1
    let textOpen = false
    let reasoningOpen = false
    let reasoningText = ''
    let text = ''
    let sawText = false

    try {
      // 冷却期内不打上游：连续失败时这一步把「5 次重试全打上游」变成 0 次。
      if (Date.now() < rateLimitedUntil) {
        const waitSeconds = Math.ceil((rateLimitedUntil - Date.now()) / 1000)
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: `Tabbit is cooling down after a rate limit; retry in about ${waitSeconds}s.`,
              code: 'QUOTA',
            },
          },
        }
        return
      }

      // 换模型时房间里的历史仍有效，但模型不同——保守起见换新房间。
      const reuseRoom = roomForSystem

      // 等上一轮在上游收尾。不等就会拿到 409「already has an active run」。
      if (reuseRoom !== undefined && tracked?.settleAt !== undefined) {
        const wait = tracked.settleAt - Date.now()
        if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait))
      }


      /**
       * 超长上下文改走文档附件。
       *
       * 输入框硬上限 20,000 字符（上游脚本里的 2e4），DSH 的真实请求（完整
       * system + 工具声明 + 历史）经常远超。早期做法是从最旧的历史开始截断
       * ——那会让模型看不到原始目标，长任务直接崩。
       *
       * 正确做法是官方自己的附件流程：完整正文作为文档附件上传，输入框
       * 只留当前请求。附件会作为该账号的会话资料留在 Tabbit，与网页上传
       * 文件行为一致。
       *
       * 附件失败时退回截断：宁可这次少点上下文，也不让整轮失败。
       */
      let sendContent = prompt
      let fileIds
      let attachRoom
      let attachmentError
      if (rawPrompt.length > MAX_PROMPT_CHARS) {
        try {
          attachRoom = reuseRoom ?? (await createRoom(credential, request.signal))
          const fileId = await uploadDocument(credential, attachRoom, rawPrompt, request.signal)
          fileIds = [fileId]
          // 正文只留当前请求：完整历史已经在附件里。
          sendContent = clampPrompt(buildPrompt(pending, undefined, false), ATTACHMENT_BODY_BUDGET).text
        } catch (error) {
          attachmentError = error instanceof Error ? error.message : String(error)
          sendContent = prompt
        }
      }
      // 诊断：把这一轮实际发出去多少字符记下来。Tabbit 按输入 token 计费，
      // 「单次扣 3.84%」这种问题只能靠这行数字定位，不能靠猜。
      if (options.trace !== undefined) {
        options.trace({
          sessionKey,
          reusedRoom: reuseRoom !== undefined,
          sentChars: sendContent.length,
          totalMessages: request.messages.length,
          sentMessages: pending.length,
          systemChars: includeSystem ? (request.system?.length ?? 0) : 0,
          truncated,
          attached: fileIds !== undefined,
          fullChars: rawPrompt.length,
          attachmentError,
        })
      }

      let run
      try {
        run = await runChat(
          credential,
          { content: sendContent, modelKey: request.model, fileIds },
          request.signal,
          attachRoom ?? reuseRoom,
        )
      } catch (error) {
        // 409 = 房间里还有活跃 run。等过 settle 仍冲突时，换一个新房间重来：
        // 丢掉的只是上文，比让这一轮直接失败划算。
        const conflict = error instanceof TabbitUpstreamError && error.status === 409
        if (!conflict || reuseRoom === undefined) throw error
        if (sessionKey !== undefined) rooms.delete(sessionKey)
        // 新房间没有上文，必须把完整历史（含 system）一起带上。
        const fresh = clampPrompt(buildPrompt(request.messages, request.system, true), MAX_PROMPT_CHARS)
        run = await runChat(
          credential,
          { content: fresh.text, modelKey: request.model },
          request.signal,
          undefined,
        )
      }

      for await (const event of run.events) {
        if (request.signal?.aborted === true) return

        if (event.kind === 'thinking') {
          // 正文已经开始的推理增量忽略：DSH 的 block 顺序按 index 排，
          // 正文后回补的推理会打乱阅读顺序。
          if (textOpen) continue
          if (!reasoningOpen) {
            reasoningIndex = nextIndex++
            reasoningOpen = true
            reasoningText = ''
            yield { type: 'block-start', index: reasoningIndex, blockType: 'reasoning' }
          }
          reasoningText += event.text
          yield { type: 'reasoning-delta', index: reasoningIndex, text: event.text }
          continue
        }

        if (event.kind === 'text') {
          if (!textOpen) {
            // 正文开始时先收掉推理块，让两块在装配器里顺序正确。
            if (reasoningOpen) {
              reasoningOpen = false
              yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningText } }
            }
            textIndex = nextIndex++
            textOpen = true
            text = ''
            yield { type: 'block-start', index: textIndex, blockType: 'text' }
          }
          sawText = true
          text += event.text

          /**
           * 有工具时**不能**边收边发正文。
           *
           * 工具调用是写在正文里的文本信封（见 tool-protocol.js），在真正收完
           * 之前无法判断这段文字最终是「普通回复」还是「一个调用信封」。若提前
           * 逐字发出，用户会先看到 `<dsh_function_call>...` 这样的原始协议文本，
           * 而它随后又要被解释成工具调用 —— 两边都错。
           *
           * 所以：有工具就把正文压在缓冲区里，等 done 时一次性判定；没工具才
           * 保持流式（那是纯聊天，逐字显示才是对的）。
           */
          if (tools.length === 0) {
            yield { type: 'text-delta', index: textIndex, text: event.text }
          }
          continue
        }

        if (event.kind === 'done') {
          // 先在本地把正文切成「正文 + 工具调用 + 控制标记」三部分。
          // 这一步必须在收块之前做完：有工具调用时，正文块要装的是去掉信封
          // 之后的纯文本，而不是原始协议文本。
          let calls = []
          let visible = text
          let taskStatus

          if (tools.length > 0 && text.length > 0) {
            try {
              const matches = callEnvelopes(text)
              // 从后往前删，偏移才不会被前面的删除挪动。
              let remainder = text
              for (const match of [...matches].reverse()) {
                remainder = remainder.slice(0, match.start) + remainder.slice(match.end)
              }
              const controls = stripControl(remainder)
              visible = controls.text
              taskStatus = controls.taskStatus

              const byName = new Map(tools.map(fn => [fn.name, fn]))
              for (const match of matches) {
                const fn = byName.get(match.data.name)
                if (fn === undefined) {
                  throw new ToolProtocolError(
                    `Tabbit 请求了本轮没有提供的工具：${match.data.name}`,
                    'unknown_tool',
                  )
                }
                validateRawFields(match.data, fn)
                const args = match.data.arguments
                const missing = (fn.parameters?.required ?? []).filter(key => !Object.hasOwn(args, key))
                if (missing.length > 0) {
                  throw new ToolProtocolError(
                    `工具调用 ${fn.name} 缺少必填参数：${missing.join(', ')}`,
                    'missing_required',
                  )
                }
                calls.push({ name: fn.name, arguments: JSON.stringify(args) })
              }
            } catch (protocolError) {
              // 协议失败必须明确报错，绝不把半截信封当普通文字发出去 ——
              // 那样用户会看到一段看不懂的标签，而实际动作从未发生。
              if (protocolError instanceof ToolProtocolError) {
                yield {
                  type: 'finish',
                  reason: {
                    kind: 'error',
                    failure: {
                      message: `Tabbit 的工具调用格式不正确：${protocolError.message}`,
                      code: 'UPSTREAM',
                    },
                  },
                }
                return
              }
              throw protocolError
            }
          }

          if (reasoningOpen) {
            reasoningOpen = false
            yield { type: 'block-end', index: reasoningIndex, block: { type: 'reasoning', text: reasoningText } }
          }

          // 正文块：有工具时发缓冲区里剥干净的那段；无工具时正文已经流式发过了。
          if (textOpen) {
            textOpen = false
            if (tools.length === 0) {
              yield { type: 'block-end', index: textIndex, block: { type: 'text', text } }
            } else if (visible.length > 0) {
              yield { type: 'text-delta', index: textIndex, text: visible }
              yield { type: 'block-end', index: textIndex, block: { type: 'text', text: visible } }
            } else {
              // 正文块里没有可显示文字（整段都是协议），仍然要正常收块。
              yield { type: 'block-end', index: textIndex, block: { type: 'text', text: '' } }
            }
          }

          // 工具调用：每个独立 index，并且一次发完整参数（不是增量拼接）。
          // Tabbit 是一次性返回整段文本，没有真正的流式参数增量，所以用单条
          // tool-call-delta 携带全部 arguments 最准确。
          for (const call of calls) {
            const callIndex = nextIndex++
            yield {
              type: 'tool-call-delta',
              index: callIndex,
              id: `call_${globalThis.crypto.randomUUID().replaceAll('-', '')}`,
              name: call.name,
              argumentsDelta: call.arguments,
            }
          }

          // 只有真正拿到了可见正文或工具调用，才把房间标记为「可复用」：
          // 一轮失败或空回复之后，房间里的状态与 DSH 侧已经对不上，下次重开更安全。
          //
          // 记录一个 `settleAt`：上游收到 `run_completed` 之后房间**并未立刻空闲**，
          // 紧接着提交下一轮会得到
          // `HTTP 409 ... already has an active room run for room ...`。
          // 实测这个收尾需要一小段时间，所以下次复用前先等过这段时间。
          if ((sawText || calls.length > 0) && sessionKey !== undefined) {
            rooms.delete(sessionKey)
            rooms.set(sessionKey, {
              roomId: run.roomId,
              cursor,
              model: request.model,
              settleAt: Date.now() + ROOM_SETTLE_MS,
            })
            // 超限时丢掉最旧的（Map 保持插入顺序）。
            while (rooms.size > MAX_TRACKED_ROOMS) {
              const oldest = rooms.keys().next().value
              rooms.delete(oldest)
            }
          }

          // 收尾原因：有工具调用时报 stop（工具执行由宿主接管），否则照旧。
          const finishReason = calls.length > 0
            ? { kind: 'stop' }
            : sawText || visible.length > 0
              ? { kind: 'stop' }
              : emptyResponse()

          // 真正拿到结果才算账号健康；空回复不算成功（但也由 report 决定是否记失败）。
          options.report?.(credential, finishReason.kind === 'stop')

          /**
           * 记一笔 Token 用量。
           *
           * Tabbit 的 run_completed 不带官方 token 计数，所以这里填的是本地
           * 估算（estimateTokens），并在账本里标 `estimated`。它是运维读数，
           * **不是**账单：绝不把它当成官方用量报给 DSH 的货币账本。
           */
          try {
            recordUsage(options.region ?? 'cn', {
              model: request.model,
              inputText: prompt,
              outputText: text,
              outputChars: text.length,
              reasoningChars: reasoningText.length,
              status: finishReason.kind === 'stop' ? 'success' : 'empty',
            })
          } catch { /* 统计失败不影响这一轮 */ }

          /**
           * 判断要不要自动续接。
           *
           * 实测的失败形态：模型只输出「接下来我会写入文件」，没有任何工具
           * 调用，然后正常结束。DSH 收到 stop 就当任务完成，而实际什么都没做。
           *
           * 这里做有界续接：识别这种「只有承诺」的结束，让上游再走一步。
           * 最多 MAX_CONTINUATIONS 次，绝不无限循环。
           */
          const continueBecause = continuationReason({
            text: visible.length > 0 ? visible : text,
            toolCalls: calls.length,
            continuations,
            hasPendingTools: hasPendingTools(request),
          })

          if (continueBecause !== undefined && tools.length > 0) {
            continuations += 1
            // 先把这个进度文本作为正文发出去，用户看得到模型在想什么。
            if (!textOpen && (visible.length > 0 || text.length > 0)) {
              textIndex = nextIndex++
              yield { type: 'block-start', index: textIndex, blockType: 'text' }
              yield { type: 'text-delta', index: textIndex, text: visible.length > 0 ? visible : text }
              yield { type: 'block-end', index: textIndex, block: { type: 'text', text: visible.length > 0 ? visible : text } }
            } else if (textOpen) {
              yield { type: 'block-end', index: textIndex, block: { type: 'text', text: visible.length > 0 ? visible : text } }
              textOpen = false
            }

            if (options.trace !== undefined) {
              options.trace({
                sessionKey,
                continuation: continueBecause,
                attempt: continuations,
                lastTextChars: text.length,
                reusedRoom: reuseRoom !== undefined,
                sentChars: 0,
                totalMessages: request.messages.length,
                sentMessages: 0,
                systemChars: 0,
                truncated: false,
              })
            }

            // 把「模型自己的上次输出 + 续接指令」作为下一轮的输入。
            // 复用同一房间：上下文在上面，不需要重发历史。
            const nudge = continuationPrompt(continueBecause, visible.length > 0 ? visible : text, continuations)
            let nextRun
            try {
              await new Promise(resolve => setTimeout(resolve, ROOM_SETTLE_MS))
              nextRun = await runChat(
                credential,
                { content: nudge, modelKey: request.model },
                request.signal,
                run.roomId,
              )
            } catch {
              // 续接失败就按原样结束，不再纠结：已经尽力了。
              yield { type: 'finish', reason: finishReason }
              return
            }
            // 递归进入下一轮事件处理：把状态重置后继续读新流。
            for await (const chunk of handleEvents(nextRun, true)) yield chunk
            return
          }

          yield { type: 'finish', reason: finishReason }
          return
        }

        if (event.kind === 'failed') {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { message: event.message, code: 'UPSTREAM' } },
          }
          return
        }
        // `title` 是 Tabbit 自己的会话命名，对 DSH 无意义，忽略。
      }

      // 流结束却没有终态：上游把连接关了。按错误收尾，不假装成功。
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { message: 'the Tabbit stream closed without a terminal event', code: 'STREAM_CLOSED' },
        },
      }
    } catch (error) {
      if (request.signal?.aborted === true) {
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'cancelled', code: 'ABORTED' } } }
        return
      }
      // 把本次失败回报给账号池：只有账号级失败（401/403/429）才会让它冷却。
      options.report?.(credential, false, error)
      const status = error instanceof TabbitUpstreamError ? error.status : undefined

      const detail = error instanceof TabbitUpstreamError ? error.detail : undefined

      // 上游用 429 同时表达两件完全不同的事：
      //   a) 请求体太大 —— 响应体是 {"code":492,"message":"Welcome to Tabbit Browser..."}
      //   b) 真的额度/限流问题
      // 上面已经把正文裁到 18K 以内，所以走到这里还带 492 的，是裁剪后仍超限
      // （比如单条消息本身就巨大）。把它当额度问题报会严重误导用户。
      const oversize = status === 429 && detail !== undefined && detail.includes('"code":492')

      let usage
      if (status === 429 && !oversize) {
        try {
          usage = await options.usage?.()
        } catch {
          usage = undefined
        }
        // 统一用短冷却：额度真见底时上游会继续 429，短冷却同样不会放大请求量，
        // 而额度回来了又能立刻恢复，不需要用户等一次人为的长冷却。
        rateLimitedUntil = Date.now() + RATE_LIMIT_COOLDOWN_MS
      }

      const message = oversize
        ? `Tabbit rejected this request because it is too large (the upstream caps a single request at roughly`
          + ` ${MAX_PROMPT_CHARS} characters and answers 429 with code 492). This turn sent ${prompt.length} characters.`
          + ' Start a new conversation, or send a shorter message.'
        : status === 429
          ? describeQuotaExhaustion(usage, detail)
          : (error instanceof Error ? error.message : String(error))

      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            message,
            code: oversize ? 'INVALID_REQUEST' : classify(error),
            ...(status === undefined ? {} : { status }),
          },
        },
      }
    }
  }

  /**
   * 带自动续接的 stream。
   *
   * 把 streamOnce 包一层：如果一轮结束后的可见正文是「只有承诺、没有工具
   * 调用」，就再走一轮把它推向真正的动作。最多 MAX_CONTINUATIONS 次。
   *
   * 为什么在这一层做而不是改 streamOnce：续接本质是**再开一轮完整请求**，
   * 与单轮的事件解析无关。分开写让两边都简单。
   */
  const stream = async function* (request) {
    let attempts = 0
    let nudge
    let lastVisible = ''

    while (true) {
      // 续接时把 nudge 作为新的一条 user 消息追加到历史末尾。
      const messages = nudge === undefined
        ? request.messages
        : [...request.messages, {
            role: 'user',
            content: [{ type: 'text', text: nudge }],
            id: 'continue-' + attempts,
            source: { kind: 'user' },
          }]

      let finish
      let sawCall = false
      let textChars = 0
      lastVisible = ''

      for await (const chunk of streamOnce({ ...request, messages })) {
        if (chunk.type === 'finish') { finish = chunk.reason; continue }
        if (chunk.type === 'text-delta') { textChars += chunk.text.length; lastVisible += chunk.text }
        if (chunk.type === 'tool-call-delta') sawCall = true
        yield chunk
      }

      // 只有正常 stop、且本轮没有工具调用、且确实提供了工具时才考虑续接。
      if (finish?.kind !== 'stop') return
      if (sawCall) return
      if (!Array.isArray(request.tools) || request.tools.length === 0) return

      const reason = continuationReason({
        text: lastVisible.slice(-2000),
        toolCalls: 0,
        continuations: attempts,
        hasPendingTools: false,
      })
      if (reason === undefined) return

      attempts += 1
      if (options.trace !== undefined) {
        options.trace({
          sessionKey: request.sessionId === undefined ? undefined : String(request.sessionId),
          continuation: reason,
          attempt: attempts,
          lastTextChars: textChars,
          reusedRoom: true,
          sentChars: 0,
          totalMessages: messages.length,
          sentMessages: 0,
          systemChars: 0,
          truncated: false,
        })
      }

      nudge = continuationPrompt(reason, lastVisible.slice(-1200), attempts)
      // 等上游房间收尾，否则续接那一轮会撞 409。
      await new Promise(resolve => setTimeout(resolve, ROOM_SETTLE_MS))
    }
  }

  return {
    /** 路由展示信息；`id` 必须等于注册的路由名。 */
    providerInfo(provider) {
      return { id: provider, name: TABBIT_PROVIDER_NAME }
    },

    /** 不自定义重试策略，交给宿主默认。 */
    providerRetryPolicy() {
      return undefined
    },

    /**
     * 图片请求计价。默认「本路由不声明」，消费方（token 计量）退回中性估算。
     *
     * 这个方法必须存在。宿主在**切换模型 / 上下文压缩**时会无条件调用
     * `adapter.imageRequestPricing(...)`；普通对象没有 `LlmAdapter` 基类的默认
     * 实现，缺了它就抛
     * `this.adapters.get(...).adapter.imageRequestPricing is not a function`，
     * 表现为「选 Tabbit 模型即失败」。用 `class extends LlmAdapter` 时这些默认
     * 方法由基类提供，手写鸭子类型适配器则必须自己补齐。
     */
    imageRequestPricing() {
      return undefined
    },

    /**
     * 图片请求投影目标。默认原样保留归一化后的图片尺寸与字节上限。
     *
     * 与 {@link imageRequestPricing} 同理：宿主会无条件调用，缺了同样会崩。
     */
    imageRequestTarget(_provider, _model, image) {
      return { width: image.width, height: image.height, maxBytes: image.bytes }
    },

    /** 目录：仅列出上游给出的模型。 */
    async listModels(provider) {
      return options.models().map(model => toModelInfo(model, provider))
    },

    /** 精确解析一个模型的元数据。 */
    resolveModel,

    /** 绑定一次调用；DSH 用它保证元数据与真正发请求的是同一代。 */
    async prepareCall(provider, model) {
      const info = await resolveModel(provider, model)
      return { model: info, stream }
    },

    /** 发一次请求并产出 DSH 的 chunk 流。 */
    stream,
  }
}
