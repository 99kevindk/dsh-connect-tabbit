/**
 * Tabbit 的对话协议客户端。
 *
 * Tabbit 没有 OpenAI 兼容端点（`/proxy/v1/chat/completions` 之类全是 404），
 * 它是一条自建的「房间 + run + SSE 事件流」协议：
 *
 *   1. `POST /panel/session`                         → 建一个房间，拿 `chat_session_id`
 *   2. `POST /api/v3/chat/rooms/{room}/runs`         → 在该房间提交一轮输入
 *   3. `POST /api/v3/chat/rooms/{room}/join`         → 订阅该房间的 SSE 事件流
 *
 * 事件按 `event:` / `data:` 分帧，正文在 `assistant_message_delta` 的
 * `payload.delta`，推理在 `event_message_chunk` 且 `chunk_type === 'thinking'`
 * 的 `payload.chunk_payload.reasoning_content`，结束于 `run_completed` /
 * `run_failed`。
 *
 * 这里只做协议本身：建房间、提交、把 SSE 解析成语义事件、读目录与用量。
 * 映射到 DSH 的 `StreamChunk` 是 `adapter.js` 的事。
 *
 * @module dsh-connect-tabbit/protocol
 */

import { editionOrigin } from './auth.js'

/** 桌面版 Chromium 的 UA，与 Tabbit 网页端实际发送的一致。 */
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36'

/**
 * 上游失败，携带 HTTP 状态以便适配器归类重试。
 */
export class TabbitUpstreamError extends Error {
  constructor(message, status, detail) {
    super(message)
    this.name = 'TabbitUpstreamError'
    this.status = status
    this.detail = detail
  }
}

function headers(cred, extra = {}) {
  // 源必须跟随凭据的版本：国内版 web.tabbit.com、国际版 web.tabbit.ai，
  // 两个域名的登录态互不通用，写死国内域名会让国际版全部认证失败。
  const origin = editionOrigin(cred.region ?? 'cn')
  return {
    accept: 'application/json',
    'accept-language': 'zh-CN,zh;q=0.9',
    'content-type': 'application/json',
    cookie: `token=${cred.token}; user_id=${cred.userId}; managed=tab_browser`,
    origin,
    referer: `${origin}/newtab`,
    'user-agent': USER_AGENT,
    ...extra,
  }
}

/** 起一个新房间，返回 `chat_session_id`。 */
export async function createRoom(cred, signal) {
  const response = await fetch(`${editionOrigin(cred.region ?? 'cn')}/panel/session`, {
    method: 'POST',
    headers: headers(cred),
    body: '',
    signal,
  })
  if (!response.ok) {
    throw new TabbitUpstreamError(
      `Tabbit could not open a chat room (HTTP ${response.status})`,
      response.status,
      (await response.text()).slice(0, 300),
    )
  }
  const body = await response.json()
  if (typeof body.chat_session_id !== 'string' || body.chat_session_id.length === 0) {
    throw new TabbitUpstreamError('Tabbit returned no chat session id')
  }
  return body.chat_session_id
}

/** 最小 HTML 转义，避免把用户文本当标签塞进 metadatas。 */
function escapeHtml(text) {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

/**
 * 在房间里提交一轮输入，返回 `run_id`。
 *
 * `selected_model` 用 model_key（`mdl_…` 或 `default`）。这一点是从实测确认的：
 * 传 display_name 也能跑，但那样上游会静默退回默认档，看不出区别，只有用 key
 * 才能保证真的换了模型。
 */
export async function submitRun(cred, roomId, input, signal) {
  const nonce = `tab_${Math.random().toString(16).slice(2)}`
  const body = {
    client_run_id: nonce,
    client_message_id: nonce,
    agent_plan_mode_enabled: true,
    input_payload: {
      task_name: 'chat',
      content: input.content,
      parent_message_id: null,
      selected_model: input.modelKey,
      // 文档附件引用。超长上下文走这条路：完整正文放进附件，输入框只留
      // 当前请求，从而绕过 20,000 字符的硬上限（见 attachment.js）。
      references: Array.isArray(input.fileIds) && input.fileIds.length > 0
        ? input.fileIds.map(fileId => ({ type: 'file', metadata: { file_id: fileId } }))
        : [],
      metadatas: { html_content: `<p>${escapeHtml(input.content)}</p>` },
      page_info_list: [],
      is_mobile: false,
      // Tabbit 自己的 agent 模式会额外套一层子代理，绕开它才是直接对话。
      agent_mode: false,
    },
  }
  const response = await fetch(`${editionOrigin(cred.region ?? 'cn')}/api/v3/chat/rooms/${encodeURIComponent(roomId)}/runs`, {
    method: 'POST',
    headers: headers(cred),
    body: JSON.stringify(body),
    signal,
  })
  if (!response.ok) {
    throw new TabbitUpstreamError(
      `Tabbit rejected the message (HTTP ${response.status})`,
      response.status,
      (await response.text()).slice(0, 300),
    )
  }
  const parsed = await response.json()
  if (typeof parsed.run_id !== 'string' || parsed.run_id.length === 0) {
    throw new TabbitUpstreamError('Tabbit returned no run id')
  }
  return parsed.run_id
}

/** 解析一帧 SSE。未知事件一律丢弃 —— 上游新增事件类型不该打断对话。 */
function parseFrame(frame) {
  let name
  let data
  for (const line of frame.split('\n')) {
    if (line.startsWith('event: ')) name = line.slice(7).trim()
    else if (line.startsWith('data: ')) data = line.slice(6)
  }
  if (name === undefined || data === undefined) return undefined

  let payload
  try {
    payload = JSON.parse(data)
  } catch {
    return undefined
  }

  switch (name) {
    case 'assistant_message_delta': {
      const text = payload.payload?.delta
      return typeof text === 'string' && text.length > 0 ? { kind: 'text', text } : undefined
    }
    case 'event_message_chunk': {
      const inner = payload.payload
      if (inner?.chunk_type !== 'thinking') return undefined
      const text = inner.chunk_payload?.reasoning_content
      return typeof text === 'string' && text.length > 0 ? { kind: 'thinking', text } : undefined
    }
    case 'session_title_updated': {
      const title = payload.payload?.title
      return typeof title === 'string' ? { kind: 'title', title } : undefined
    }
    case 'run_completed': {
      const status = payload.payload?.status
      return { kind: 'done', status: typeof status === 'string' ? status : 'COMPLETED' }
    }
    case 'run_failed': {
      const inner = payload.payload
      const message =
        typeof inner?.message === 'string'
          ? inner.message
          : typeof inner?.error === 'string'
            ? inner.error
            : 'the Tabbit run failed'
      return { kind: 'failed', message }
    }
    default:
      return undefined
  }
}

/**
 * 把事件流的正文解析成语义事件。
 *
 * SSE 可能把一行 `data:` 拆到多个网络包里，所以按 `\n\n` 分帧、缓冲未完成
 * 的部分。`run_completed` / `run_failed` 是终止事件，读到即收尾。
 */
async function* parseEvents(body, signal) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let finished = false

  try {
    while (!finished) {
      if (signal?.aborted === true) return
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      let boundary
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const event = parseFrame(frame)
        if (event === undefined) continue
        yield event
        if (event.kind === 'done' || event.kind === 'failed') {
          finished = true
          return
        }
      }
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* 流已被上游关掉 */
    }
  }
}

/**
 * 提交一轮并订阅其事件流。
 *
 * `roomId` 传入时复用该房间（上游保留房间内上下文，实测第 2 轮只问「刚才那个
 * 数字是多少」能答出第 1 轮给的 4242）；不传则新开一个。复用房间是本插件控制
 * 请求成本的主要手段：房间自带上下文，就不必每轮把整段历史重新发一遍。
 *
 * 先提交、再订阅：实测上游在 join 时会先回放 `active_runs_snapshot`，随后补上
 * 已发生的消息事件，所以提交之后订阅不会漏掉第一段增量。
 */
export async function runChat(cred, input, signal, roomId) {
  const room = roomId ?? (await createRoom(cred, signal))
  const runId = await submitRun(cred, room, input, signal)

  const response = await fetch(`${editionOrigin(cred.region ?? 'cn')}/api/v3/chat/rooms/${encodeURIComponent(room)}/join`, {
    method: 'POST',
    headers: headers(cred, { accept: 'text/event-stream', 'cache-control': 'no-cache' }),
    body: JSON.stringify({
      page_instance_id: crypto.randomUUID(),
      // 上游不校验这个哈希的内容，给个固定形状即可；真实浏览器发的是设备指纹。
      device_id_hash: '0'.repeat(64),
      surface: 'session',
      last_event_id: null,
    }),
    signal,
  })
  if (!response.ok || response.body === null) {
    throw new TabbitUpstreamError(
      `Tabbit could not stream the reply (HTTP ${response.status})`,
      response.status,
      (await response.text().catch(() => '')).slice(0, 300),
    )
  }

  return { roomId: room, runId, events: parseEvents(response.body, signal) }
}

/** 读一次积分用量（只读）。 */
export async function fetchUsage(cred, signal) {
  const response = await fetch(
    `${editionOrigin(cred.region ?? 'cn')}/api/commerce/quota/v1/usage?user_id=${encodeURIComponent(cred.userId)}`,
    { headers: headers(cred), signal },
  )
  if (!response.ok) {
    throw new TabbitUpstreamError(`Tabbit could not report usage (HTTP ${response.status})`, response.status)
  }
  const body = await response.json()
  return {
    memberLevel: typeof body.member_level === 'string' ? body.member_level : undefined,
    usagePercentage: typeof body.usage_percentage === 'string' ? body.usage_percentage : undefined,
    cycleStart: typeof body.current_cycle_start === 'string' ? body.current_cycle_start : undefined,
    cycleEnd: typeof body.current_cycle_end === 'string' ? body.current_cycle_end : undefined,
    remainingResetMinutes:
      typeof body.remaining_reset_minutes === 'number' ? body.remaining_reset_minutes : undefined,
  }
}

/**
 * 读上游模型目录。`scene` 固定 `chat`。
 *
 * 必须用 chat 而不是 agent：agent 场景上游只回 6 个模型（自动 / Qwen4-Max /
 * Kimi-K3.1-Pro / DeepSeek-V4.1-Flash / GLM-5.3-Flash / Kimi-K3），chat 才给全部
 * 25 个。用户在图里看到的那些「赠送模型」都在 chat 集合里。
 */
export async function fetchModels(cred, signal) {
  const response = await fetch(`${editionOrigin(cred.region ?? 'cn')}/proxy/v1/model_config/models?a=0&scene=chat`, {
    headers: headers(cred),
    signal,
  })
  if (!response.ok) {
    throw new TabbitUpstreamError(`Tabbit could not list its models (HTTP ${response.status})`, response.status)
  }
  const body = await response.json()
  if (!Array.isArray(body.models)) return []

  const models = []
  for (const raw of body.models) {
    const key = typeof raw.model_key === 'string' ? raw.model_key : undefined
    const name = typeof raw.display_name === 'string' ? raw.display_name : undefined
    if (key === undefined || name === undefined) continue
    if (raw.hidden === true) continue
    const thinking = raw.thinking
    models.push({
      key,
      name,
      description: typeof raw.description === 'string' ? raw.description : undefined,
      supportsImages: raw.supports_images === true,
      supportsTools: raw.supports_tools === true,
      multiplier: typeof raw.display_multiplier === 'number' ? raw.display_multiplier : 0,
      label: typeof raw.display_label === 'string' ? raw.display_label : undefined,
      accessType: typeof raw.model_access_type === 'string' ? raw.model_access_type : undefined,
      // 原样带上整条目录记录：上下文长度等字段在上游用了不止一种命名，
      // 让 model-context.js 按优先级去探，而不是在这里硬编码一个字段名。
      raw,
      thinking:
        thinking?.levels === undefined
          ? undefined
          : {
              levels: thinking.levels
                .filter(level => typeof level.key === 'string' && typeof level.label === 'string')
                .map(level => ({ key: level.key, label: level.label })),
              defaultLevel: typeof thinking.default_level === 'string' ? thinking.default_level : undefined,
            },
    })
  }
  return models
}
