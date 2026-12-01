// 多轮工具往返实测：模拟宿主的执行闭环
// 第 1 轮：模型发出 write 调用 → 我们执行 → 结果回传
// 第 2 轮：模型应基于真实结果继续（读回验证），而不是重复调用
const work = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/dsh-connect-tabbit'
const base = 'C:/Users/Administrator/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai'

const { createTabbitAdapter, TABBIT_PROVIDER } = await import('file:///' + work + '/lib/adapter.js')
const { resolveTabbitCredential } = await import('file:///' + work + '/lib/auth.js')
const { fetchModels } = await import('file:///' + work + '/lib/protocol.js')
const { BlockAssembler } = await import('file:///' + base + '/dsh-llm/lib/index.js')

import { writeFileSync, readFileSync, existsSync, unlinkSync, mkdirSync } from 'node:fs'

const cred = await resolveTabbitCredential()
const models = await fetchModels(cred)
const target = models.find(m => m.name.includes('GLM-5.3-FlashX')) ?? models.find(m => m.multiplier > 0) ?? models[0]
console.log(`模型: ${target.name} (x${target.multiplier})\n`)

const sends = []
const adapter = createTabbitAdapter({ credential: async () => cred, models: () => models, trace: i => sends.push(i) })

// 用工作区目录，确保父目录存在 —— 上一次测试失败就是因为我指向了不存在的 C:\tmp。
const DIR = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/.tabbit-roundtrip'
if (!existsSync(DIR)) mkdirSync(DIR, { recursive: true })
const FILE = `${DIR}/roundtrip.txt`
if (existsSync(FILE)) unlinkSync(FILE)
console.log(`测试目录: ${DIR}\n`)

// 真实可执行的工具
const tools = [
  {
    type: 'function',
    function: {
      name: 'write',
      description: 'Write exact text to a file on disk, creating it if needed.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path.' },
          content: { type: 'string', description: 'Exact text to write.' },
        },
        required: ['file_path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read',
      description: 'Read a text file and return its contents.',
      parameters: {
        type: 'object',
        properties: { file_path: { type: 'string', description: 'Absolute path.' } },
        required: ['file_path'],
      },
    },
  },
]

/** 真的执行工具（宿主在这一步会调真实的 fs / shell）。 */
function execute(name, argsJson) {
  const args = JSON.parse(argsJson)
  if (name === 'write') {
    writeFileSync(args.file_path, args.content, 'utf8')
    return `wrote ${args.content.length} bytes to ${args.file_path}`
  }
  if (name === 'read') {
    if (!existsSync(args.file_path)) return `error: ${args.file_path} does not exist`
    return readFileSync(args.file_path, 'utf8')
  }
  return `error: unknown tool ${name}`
}

const SESSION = 'roundtrip-' + Date.now()
const messages = [
  { role: 'user', content: [{ type: 'text', text: `请把文本 "圆周率约等于3.14159" 写入 ${FILE}，然后读回来确认内容正确。` }], id: 'u1', source: { kind: 'user' } },
]

let turn = 0
let toolCallsTotal = 0
const seenTools = []

for (turn = 1; turn <= 4; turn++) {
  const prepared = await adapter.prepareCall(TABBIT_PROVIDER, target.key)
  const asm = new BlockAssembler()
  const chunks = []
  for await (const chunk of prepared.stream({
    model: target.key,
    messages: [...messages],
    system: 'You are a coding agent that uses host functions to complete tasks.',
    sessionId: SESSION,
    tools,
  })) {
    chunks.push(chunk)
    asm.push(chunk)
  }

  const text = asm.blocks().filter(b => b.type === 'text').map(b => b.text).join('')
  const calls = chunks.filter(c => c.type === 'tool-call-delta')
  console.log(`--- turn ${turn} ---`)
  console.log(`  finish=${asm.finish?.kind}  text=${text.length}字  calls=${calls.length}`)
  if (text.trim()) console.log(`  正文: ${JSON.stringify(text.trim().slice(0, 120))}`)

  if (calls.length === 0) {
    console.log(`  → 无工具调用，链路结束\n`)
    break
  }

  // 把模型的调用记进历史（assistant 消息）
  const assistantBlocks = []
  if (text.trim()) assistantBlocks.push({ type: 'text', text })
  for (const call of calls) {
    assistantBlocks.push({ type: 'tool-call', id: call.id, name: call.name, arguments: call.argumentsDelta })
  }
  messages.push({ role: 'assistant', content: assistantBlocks, id: `a${turn}`, source: { kind: 'model' } })

  // 逐个执行并回传
  for (const call of calls) {
    toolCallsTotal++
    seenTools.push(call.name)
    let result
    try {
      result = execute(call.name, call.argumentsDelta)
    } catch (e) {
      result = `error: ${e.message}`
    }
    console.log(`  执行 ${call.name}(${call.argumentsDelta.slice(0, 80)}) → ${result.slice(0, 80)}`)
    messages.push({
      role: 'tool',
      content: [{ type: 'text', text: result }],
      id: `t${turn}-${call.id.slice(-6)}`,
      toolCallId: call.id,
      source: { kind: 'tool' },
    })
  }
  console.log(`  发送量: ${sends.at(-1)?.sentChars} 字符, 复用房间=${sends.at(-1)?.reusedRoom}\n`)
}

console.log('=== 结果 ===')
console.log(`轮次: ${turn - 1}`)
console.log(`工具调用总数: ${toolCallsTotal}  (${seenTools.join(', ') || '无'})`)
console.log(`文件真的被写入: ${existsSync(FILE) ? 'YES ✓' : 'NO ✗'}`)
if (existsSync(FILE)) console.log(`  内容: ${JSON.stringify(readFileSync(FILE, 'utf8'))}`)
console.log(`模型最终读了文件: ${seenTools.includes('read') ? 'YES ✓' : 'NO ✗'}`)
const finalText = messages.filter(m => m.role === 'assistant').map(m => (m.content || []).filter(b => b.type === 'text').map(b => b.text).join('')).join(' ')
console.log(`最终正文含真实内容: ${/3\.14159|圆周率/.test(finalText) ? 'YES ✓' : 'NO'}`)
if (existsSync(FILE)) unlinkSync(FILE)
