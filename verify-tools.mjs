// 实测：Tabbit 是否会按文本协议发出工具调用？
const work = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/dsh-connect-tabbit'
const base = 'C:/Users/Administrator/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai'

const { createTabbitAdapter, TABBIT_PROVIDER } = await import('file:///' + work + '/lib/adapter.js')
const { resolveTabbitCredential } = await import('file:///' + work + '/lib/auth.js')
const { fetchModels } = await import('file:///' + work + '/lib/protocol.js')
const { BlockAssembler } = await import('file:///' + base + '/dsh-llm/lib/index.js')

const cred = await resolveTabbitCredential()
const models = await fetchModels(cred)
const target = models.find(m => m.name.includes('GLM-5.3-FlashX')) ?? models.find(m => m.multiplier > 0) ?? models[0]
console.log(`模型: ${target.name} (x${target.multiplier})\n`)

const sends = []
const adapter = createTabbitAdapter({ credential: async () => cred, models: () => models, trace: i => sends.push(i) })

// 两个最简单的工具，让模型有事可做
const tools = [
  {
    type: 'function',
    function: {
      name: 'read',
      description: 'Read a text file from disk and return its contents.',
      parameters: {
        type: 'object',
        properties: { file_path: { type: 'string', description: 'Absolute path to the file.' } },
        required: ['file_path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write',
      description: 'Write text to a file on disk, creating it if needed.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute path to the file.' },
          content: { type: 'string', description: 'Exact text to write.' },
        },
        required: ['file_path', 'content'],
      },
    },
  },
]

const prepared = await adapter.prepareCall(TABBIT_PROVIDER, target.key)
const asm = new BlockAssembler()

const chunks = []
for await (const chunk of prepared.stream({
  model: target.key,
  messages: [
    { role: 'user', content: [{ type: 'text', text: '请用 write 工具把内容 "hello tool protocol" 写入文件 C:/tmp/tabbit-tool-test.txt。' }], id: 'u1', source: { kind: 'user' } },
  ],
  system: 'You are a helpful coding agent.',
  sessionId: 'tooltest-' + Date.now(),
  tools,
})) {
  chunks.push(chunk)
  asm.push(chunk)
}

console.log('=== chunk 类型序列 ===')
console.log(chunks.map(c => c.type).join(' → '))

const toolChunks = chunks.filter(c => c.type === 'tool-call-delta')
console.log(`\n=== tool-call-delta: ${toolChunks.length} 个 ===`)
for (const c of toolChunks) {
  console.log(`  index=${c.index} id=${c.id.slice(0,20)}... name=${c.name}`)
  console.log(`  arguments=${c.argumentsDelta}`)
}

const textBlocks = asm.blocks().filter(b => b.type === 'text')
const shown = textBlocks.map(b => b.text).join('')
console.log(`\n=== 正文块 ===`)
console.log(`  ${JSON.stringify(shown.slice(0, 200))}`)

console.log(`\n=== finish ===`)
console.log(`  ${JSON.stringify(asm.finish)}`)

// 判断结果
const ok = toolChunks.length > 0 && asm.finish?.kind === 'stop'
console.log(`\n=== 判定 ===`)
console.log(`  工具调用: ${toolChunks.length > 0 ? 'YES ✓' : 'NO ✗'}`)
console.log(`  协议文本泄漏到正文: ${shown.includes('dsh_function_call') ? 'YES ✗' : 'NO ✓'}`)
console.log(`  block index 唯一: ${new Set(chunks.filter(c=>c.type==='block-start').map(c=>c.index)).size === chunks.filter(c=>c.type==='block-start').length ? 'YES ✓' : 'NO ✗'}`)
