/**
 * Tabbit 主机工具调用协议。
 *
 * Tabbit 的网页接口**没有** function calling 通道：它只接受一段文本，返回一段
 * 文本。所以工具调用只能靠**文本协议**表达——模型在正文里写出结构化的调用信封，
 * 我们解析出来，转成 DSH 的 `tool-call-delta` 交给宿主执行。
 *
 * 信封有两种形态：
 *
 * 1. 简单参数（短、无引号/反斜杠/换行）：
 *    ```text
 *    <dsh_function_call>{"name":"read","arguments":{"file_path":"a.txt"}}</dsh_function_call>
 *    ```
 *
 * 2. 长字符串参数（源码、命令、Windows 路径）走 CDATA：
 *    ```text
 *    <dsh_function_call name="write"><dsh_arguments>{"file_path":"a.py"}</dsh_arguments><dsh_string name="content"><![CDATA[ ... ]]></dsh_string></dsh_function_call>
 *    ```
 *    CDATA 里**不需要转义**，这正是它存在的理由：模型把 Python 代码塞进 JSON
 *    字符串时最容易破坏引号与反斜杠。
 *
 * 另外还有两个控制标记：`<dsh_progress>` 给用户看进度，`<dsh_task_status>`
 * 汇报任务状态（continue / complete / blocked / needs_input）。
 *
 * @module dsh-connect-tabbit/tool-protocol
 */

/** 协议级失败。`detail` 让上层选择对应的修正提示。 */
export class ToolProtocolError extends Error {
  constructor(message, detail) {
    super(message)
    this.name = 'ToolProtocolError'
    this.detail = detail
  }
}

const fail = (message, detail) => {
  throw new ToolProtocolError(message, detail)
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * 修复模型最常犯的两种 JSON 错误：字符串里的裸控制字符，以及尾逗号。
 *
 * **只在严格解析已经失败后调用**，且修完仍要过完整校验——所以修复不可能把
 * 一个本该被拒的调用偷偷放行。
 */
function repairControlChars(source) {
  let out = ''
  let quoted = false
  let escaped = false
  for (const ch of source) {
    if (quoted) {
      if (escaped) { out += ch; escaped = false; continue }
      if (ch === '\\') { out += ch; escaped = true; continue }
      if (ch === '"') { quoted = false; out += ch; continue }
      if (ch === '\n') { out += '\\n'; continue }
      if (ch === '\r') { out += '\\r'; continue }
      if (ch === '\t') { out += '\\t'; continue }
      out += ch
      continue
    }
    if (ch === '"') quoted = true
    out += ch
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

/**
 * 第二道、更激进的修复：字符串值里未转义的引号。
 *
 * 模型把源码塞进 JSON 时最典型的破坏就是 `"print("hi")"`。规则是：一个闭引号
 * 后面若紧跟结构字符（`,` `}` `]` `:` 或结束），才算真闭引号；否则它是值的一部分，
 * 补上转义。猜错也只会得到仍然解析失败的文本，不会误判成功。
 */
function repairQuotes(source) {
  let out = ''
  let quoted = false
  let escaped = false
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    if (quoted) {
      if (escaped) { out += ch; escaped = false; continue }
      if (ch === '\\') { out += ch; escaped = true; continue }
      if (ch === '"') {
        let j = i + 1
        while (j < source.length && /\s/.test(source[j])) j++
        const next = source[j]
        if (next === undefined || next === ',' || next === '}' || next === ']' || next === ':') {
          quoted = false
          out += ch
          continue
        }
        out += '\\"'
        continue
      }
      if (ch === '\n') { out += '\\n'; continue }
      if (ch === '\r') { out += '\\r'; continue }
      if (ch === '\t') { out += '\\t'; continue }
      out += ch
      continue
    }
    if (ch === '"') quoted = true
    out += ch
  }
  return out.replace(/,\s*([}\]])/g, '$1')
}

/** 严格解析优先，失败后逐级修复；全失败则带原始片段抛出。 */
function parseArguments(source, message) {
  try {
    return JSON.parse(source)
  } catch {
    for (const repair of [repairControlChars, repairQuotes]) {
      try {
        return JSON.parse(repair(source))
      } catch { /* 换下一种策略 */ }
    }
    const error = new ToolProtocolError(message, 'malformed_json')
    error.rawSnippet = source.slice(0, 300)
    throw error
  }
}

/**
 * 抽出正文里所有**完整**的调用信封。
 *
 * 逐字符扫描而不是正则一把梭，是因为要正确处理两种「假闭标签」：普通形态下
 * JSON 字符串里的 `</dsh_function_call>` 不算结束；CDATA 形态下 `]]>` 之内的内容
 * 整段跳过。
 *
 * @param text - 模型返回的正文。
 * @returns 每个信封的起止偏移与解析结果。
 */
export function callEnvelopes(text) {
  const calls = []
  const opening = /<dsh_function_call(?:\s+name="([\w.:-]+)")?\s*>/g
  let match

  while ((match = opening.exec(text)) !== null) {
    const start = opening.lastIndex
    const named = match[1] !== undefined
    let quoted = false
    let escaped = false
    let end = -1

    for (let i = start; i < text.length; i++) {
      if (named && text.startsWith('<![CDATA[', i)) {
        const close = text.indexOf(']]>', i + 9)
        if (close < 0) fail('多行工具参数的 CDATA 尚未闭合。', 'truncated_call')
        i = close + 2
        continue
      }
      if (!named) {
        // 无名信封里是一个 JSON 对象：跳过字符串内部，别把字符串内容当标签。
        if (quoted) {
          if (escaped) escaped = false
          else if (text[i] === '\\') escaped = true
          else if (text[i] === '"') quoted = false
          continue
        }
        if (text[i] === '"') { quoted = true; continue }
      }
      if (text.startsWith('</dsh_function_call>', i)) { end = i; break }
    }

    if (end < 0) fail('Tabbit 未返回完整的工具调用。', 'truncated_call')

    const source = text.slice(start, end)
    let data

    if (!named) {
      const parsed = parseArguments(source, '工具参数不是有效的 JSON。请用 CDATA 多行参数传递代码。')
      if (!isPlainObject(parsed)) fail('工具调用必须是 {"name":...,"arguments":{...}} 形式。', 'malformed_json')
      if (typeof parsed.name !== 'string' || parsed.name.length === 0) fail('工具调用缺少 name。', 'malformed_json')
      if (!isPlainObject(parsed.arguments)) fail('工具参数必须是 JSON 对象。', 'malformed_json')
      data = { name: parsed.name, arguments: parsed.arguments, rawNames: [] }
    } else {
      const argsMatch = /^\s*<dsh_arguments>([\s\S]*?)<\/dsh_arguments>/.exec(source)
      if (argsMatch === null) fail('多行工具调用缺少 dsh_arguments JSON 对象。', 'malformed_json')
      const args = parseArguments(argsMatch[1], '工具参数元数据不是有效的 JSON。')
      if (!isPlainObject(args)) fail('工具参数必须是 JSON 对象。', 'malformed_json')

      const rawNames = []
      let tail = source.slice(argsMatch[0].length)
      while (tail.trim().length > 0) {
        const field = /^\s*<dsh_string name="([\w.-]+)">\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*<\/dsh_string>/.exec(tail)
        if (field === null) fail('多行参数必须使用带名称的 dsh_string 和完整 CDATA。', 'truncated_call')
        const key = field[1]
        if (['__proto__', 'constructor', 'prototype'].includes(key) || Object.hasOwn(args, key)) {
          fail('工具参数重复或包含不允许的属性。', 'malformed_json')
        }
        Object.defineProperty(args, key, { value: field[2], enumerable: true })
        rawNames.push(key)
        tail = tail.slice(field[0].length)
      }
      data = { name: match[1], arguments: args, rawNames }
    }

    const after = end + '</dsh_function_call>'.length
    calls.push({ start: match.index, end: after, data })
    opening.lastIndex = after
  }

  // 被截断在开标签的 `>` 之前时上面的循环匹配不到，会被当成普通正文悄悄丢掉。
  // 这里补一刀，让截断变成明确的失败。
  if (calls.length === 0 && /<dsh_function_call/.test(text)) {
    fail('Tabbit 未返回完整的工具调用。', 'truncated_call')
  }
  return calls
}

/** CDATA 只能用于本轮真的声明为 string 的参数。 */
export function validateRawFields(data, fn) {
  for (const key of data.rawNames ?? []) {
    const schema = fn.parameters?.properties?.[key]
    const isString = schema !== undefined
      && (schema.type === 'string' || (Array.isArray(schema.type) && schema.type.includes('string')))
    if (!isString) fail('CDATA 只能用于当前工具声明为字符串的参数。', 'malformed_json')
  }
}

/** 只取第一个调用之前、`<dsh_progress>` 明确标记的进度文本。 */
export function progressBlocks(text) {
  const firstCall = text.indexOf('<dsh_function_call')
  const prefix = firstCall < 0 ? text : text.slice(0, firstCall)
  return [...prefix.matchAll(/<dsh_progress>([\s\S]*?)<\/dsh_progress>/g)]
    .map(match => ({ end: match.index + match[0].length, text: match[1].trim().slice(0, 1200) }))
}

/**
 * 从正文里摘掉控制标记，留下正文本身。
 *
 * 顺带做残留检查：如果摘完还剩半个 `dsh_function_call` 之类的残迹，说明那次调用
 * 被截断了，必须报错而不是当普通文字发出去。
 */
export function stripControl(text) {
  let taskStatus
  let rest = text.replace(/<dsh_task_status>\s*([\s\S]*?)\s*<\/dsh_task_status>/g, (_m, source) => {
    if (taskStatus !== undefined) fail('本轮包含重复的任务状态。', 'malformed_json')
    try {
      taskStatus = JSON.parse(source)
    } catch {
      fail('任务状态不是有效的 JSON。', 'malformed_json')
    }
    const state = taskStatus?.state
    if (!['continue', 'complete', 'blocked', 'needs_input'].includes(state)) {
      fail('任务状态无效。', 'malformed_json')
    }
    if (['blocked', 'needs_input'].includes(state) && String(taskStatus.reason ?? '').trim().length === 0) {
      fail('暂停任务必须说明具体原因。', 'malformed_json')
    }
    return ''
  })

  const progress = progressBlocks(rest)
  rest = rest.replace(/<dsh_progress>[\s\S]*?<\/dsh_progress>/g, '')

  if (/<\/?dsh_(?:function_call|task_status|progress)\b/.test(rest)) {
    fail('工具协议或进度标记不完整。', 'truncated_call')
  }

  return { text: rest.replace(/```(?:xml|json)?\s*```/g, '').trim(), taskStatus, progress }
}

/**
 * 生成给模型的调用语法说明。
 *
 * 只在**本轮确实提供了工具**时追加。挑 `write` 的 `content` 或任意第一个 string
 * 参数作为 CDATA 示例，因为那正是最容易出错的地方。
 */
export function rawCallInstructions(functions) {
  const fn = functions.find(f => f.name === 'write' && f.parameters?.properties?.content?.type === 'string')
    ?? functions.find(f => Object.values(f.parameters?.properties ?? {}).some(p => p.type === 'string'))
  if (fn === undefined) return []

  const field = fn.parameters?.properties?.content?.type === 'string'
    ? 'content'
    : Object.entries(fn.parameters?.properties ?? {}).find(([, p]) => p.type === 'string')?.[0]
  if (field === undefined) return []

  const metadata = Object.fromEntries((fn.parameters.required ?? [])
    .filter(key => key !== field)
    .filter(key => fn.parameters.properties?.[key]?.type === 'string')
    .map(key => [key, key === 'file_path' ? '/path/to/example.py' : `ACTUAL_${key}`]))

  return [
    'Any argument containing code, shell commands, paths, quotes, backslashes or multi-line text MUST use this envelope instead of JSON — inside CDATA nothing needs escaping:',
    `<dsh_function_call name="${fn.name}"><dsh_arguments>${JSON.stringify(metadata)}</dsh_arguments><dsh_string name="${field}"><![CDATA[EXACT STRING VALUE]]></dsh_string></dsh_function_call>`,
    'This is a syntax example. Use actual values from the task, not the example path.',
    'Put other parameters in dsh_arguments as a JSON object. Put each long string in one dsh_string whose name is an actual string parameter. Include all required arguments. Never put the same key in both places.',
    'Use the plain JSON envelope only when every argument is a short simple value with no quotes, backslashes or line breaks — escape \\n \\" \\\\ correctly there.',
    'Preserve exact quotes, backslashes and newlines inside CDATA. If the value contains ]]> use the plain JSON form instead.',
  ]
}
