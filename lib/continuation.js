/**
 * 长任务续接。
 *
 * 实测问题：模型在长任务里常常只输出「接下来我会写入文件」这类**进度说明**，
 * 然后正常结束本轮，没有任何工具调用。DSH 收到 `finish: stop` 就认为这轮结束，
 * 任务实际没做完，但界面显示成功。
 *
 * 这里做的是一层**有界**的续接判断：识别「只有承诺、没有动作」的结束，让上游
 * 再走一步。核心约束：
 *
 * - **有界**：每个请求最多续接 2 次，绝不自循环。
 * - **不误判**：真实的完成报告、状态询问、可选建议都放行。
 * - **有证据**：判断依据是文本里有没有真正的工具调用，而不是关键词碰运气。
 *
 * @module dsh-connect-tabbit/continuation
 */

/** 每个请求最多自动续接几次。 */
export const MAX_CONTINUATIONS = 2

/**
 * 判断这段文本是不是「只有进度、没有动作」。
 *
 * 只看中文与英文的**未来时承诺**句式。宁可漏判也不要误判——误判会让一个
 * 已经做完的任务被强行继续，那比少续一次更糟。
 */
const PROMISE_PATTERNS = [
  // 中文未来动作
  /(?:现在|接下来|下一步|下面|然后|即将|马上)[^\n]{0,20}(?:写入|创建|生成|执行|运行|读取|修改|保存|添加|删除|调用|安装|构建|跑)/,
  /(?:我|我们)(?:将|会|要|来)[^\n]{0,20}(?:写入|创建|生成|执行|运行|读取|修改|保存|添加|删除|调用|安装)/,
  /(?:正在|准备)(?:写入|创建|生成|执行|运行|读取|修改)/,
  // 英文未来动作
  /\b(?:I(?:'ll| will)|let me|now I(?:'ll| will)|next,? I(?:'ll| will))\b[^\n]{0,40}\b(?:write|create|generate|run|execute|read|modify|save|add|delete|call|install|build)\b/i,
  /\b(?:Writing|Creating|Generating|Running|Executing|Reading|Modifying)\b[^\n]{0,30}\.\.\./,
]

/** 明确的完成信号：出现这些就放行，不续接。 */
const COMPLETION_PATTERNS = [
  // 已验证的完成报告
  /(?:已完成|已完成全部|全部完成|都完成了|任务完成|搞定|做好了|写好了|改好了)/,
  /\b(?:done|completed|finished|all set|that's it)\b/i,
  // 需要用户输入
  /(?:请(?:你|您)?(?:确认|提供|告诉我|选择)|需要你|需要您)/,
  /\b(?:please (?:confirm|provide|let me know)|do you want|would you like)\b/i,
  // 状态询问 / 可选建议
  /(?:还需要|要不要|是否还|如果想|可以进一步)/,
  /\b(?:let me know if|feel free to|if you(?:'d| would) like)\b/i,
]

/**
 * 判断这一轮该不该续接。
 *
 * @param params.text - 剥掉控制标记后的可见正文。
 * @param params.toolCalls - 本轮解析出的工具调用数量。
 * @param params.continuations - 本请求已经续接过几次。
 * @param params.hasPendingTools - 宿主还有未完成的待办（若有）。
 * @returns 该续接时返回原因字符串，否则 undefined。
 */
export function continuationReason({ text, toolCalls, continuations, hasPendingTools }) {
  // 已经到上限：不再续。
  if (continuations >= MAX_CONTINUATIONS) return undefined

  // 有工具调用：动作发生了，不算「只有承诺」。
  if (toolCalls > 0) return undefined

  const body = typeof text === 'string' ? text.trim() : ''
  // 空回复交给 emptyResponse 处理，这里不掺和。
  if (body.length === 0) return undefined

  // 明确完成信号优先：先把「真的做完了」排除掉。
  for (const pattern of COMPLETION_PATTERNS) {
    if (pattern.test(body)) return undefined
  }

  // 宿主明确还有待办：即使文本没写承诺，也该继续。
  if (hasPendingTools === true) return 'pending_tasks'

  // 文本里有未来承诺：继续。
  for (const pattern of PROMISE_PATTERNS) {
    if (pattern.test(body)) return 'promise_only'
  }

  return undefined
}

/**
 * 生成续接时追加给模型的提示。
 *
 * 要点：**贴出它自己刚说的话**。只喊「继续」模型常常重复一遍同样的承诺；
 * 把原文摆出来，它才知道自己停在哪儿。
 */
export function continuationPrompt(reason, lastText, attempt) {
  const quoted = String(lastText ?? '').slice(0, 700)
  const head = reason === 'pending_tasks'
    ? 'The host todo list still contains unfinished work.'
    : 'Your previous reply announced a next step but contained no host tool call, so nothing was executed.'

  return `${head} You said: ${JSON.stringify(quoted)}

Continue the original requested deliverable **now** with an actual <dsh_function_call>. Rules:
- Do not restate the plan or repeat known environment checks.
- If a file is long, create it in the first call and append in follow-ups.
- If you are genuinely blocked, emit <dsh_task_status>{"state":"blocked","reason":"the specific observed blocker"}</dsh_task_status> instead of another promise.
- If the work is actually complete and verified, say so plainly and stop.

This is automatic continuation ${attempt} of at most ${MAX_CONTINUATIONS}.`
}
