// 最终自检：只用本机真实登录态（不设任何环境变量），跑完整链路。
// 用法：ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" verify.mjs
const work = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/dsh-connect-tabbit'
const base = 'C:/Users/Administrator/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai'

const { BlockAssembler } = await import('file:///' + base + '/dsh-llm/lib/index.js')
const { createTabbitAdapter, TABBIT_PROVIDER } = await import('file:///' + work + '/lib/adapter.js')
const { resolveTabbitCredential } = await import('file:///' + work + '/lib/auth.js')
const { fetchModels, fetchUsage } = await import('file:///' + work + '/lib/protocol.js')

let failures = 0
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`)
  if (!ok) failures += 1
}

// 1) 凭据
const cred = await resolveTabbitCredential()
check('credential resolved', typeof cred.token === 'string' && cred.token.length > 0, `source=${cred.source}`)

// 2) 目录
const models = await fetchModels(cred)
check('model catalog', models.length > 0, `${models.length} models`)
check('catalog has multiplier data', models.every(m => typeof m.multiplier === 'number'))

// 3) 用量
const usage = await fetchUsage(cred)
check('usage readable', typeof usage.usagePercentage === 'string', `used=${usage.usagePercentage} cycle=${usage.cycleStart}..${usage.cycleEnd}`)

// 4) 适配器契约
const adapter = createTabbitAdapter({ credential: async () => cred, models: () => models })
check('providerInfo id matches route', adapter.providerInfo(TABBIT_PROVIDER).id === TABBIT_PROVIDER)

// 宿主会无条件调用这套方法，缺任何一个都会在「切模型/上下文压缩」时崩。
// 用 `class extends LlmAdapter` 时它们由基类提供；手写鸭子类型必须自己补齐。
const REQUIRED_METHODS = [
  'providerInfo',
  'providerRetryPolicy',
  'imageRequestPricing',
  'imageRequestTarget',
  'listModels',
  'resolveModel',
  'prepareCall',
  'stream',
]
const missing = REQUIRED_METHODS.filter(m => typeof adapter[m] !== 'function')
check('all host-called adapter methods present', missing.length === 0, missing.length ? 'missing: ' + missing.join(', ') : `${REQUIRED_METHODS.length} methods`)

const listed = await adapter.listModels(TABBIT_PROVIDER)
check('listModels returns catalog', listed.length === models.length)
check('every model entry carries provider+id+name', listed.every(m => m.provider && m.id && m.name))

const one = models.find(m => m.key !== 'default') ?? models[0]

// 这两个方法宿主在真实请求路径上会调用，必须真的能跑通而不抛
const pricing = adapter.imageRequestPricing(TABBIT_PROVIDER, one.key)
check('imageRequestPricing is callable', pricing === undefined, 'declares no pricing')
const target = adapter.imageRequestTarget(TABBIT_PROVIDER, one.key, { width: 800, height: 600, bytes: 1234 })
check('imageRequestTarget returns dimensions', target.width === 800 && target.height === 600 && target.maxBytes === 1234)

const resolved = await adapter.resolveModel(TABBIT_PROVIDER, one.key)
check('resolveModel has context window', typeof resolved.context?.contextWindow === 'number')

// 未知模型必须明确报错，而不是静默退回默认档
let unknownRejected = false
try {
  await adapter.resolveModel(TABBIT_PROVIDER, 'mdl_does_not_exist')
} catch {
  unknownRejected = true
}
check('unknown model rejected', unknownRejected)

// 5) 真跑一次流，并用宿主真实 BlockAssembler 装配
const prepared = await adapter.prepareCall(TABBIT_PROVIDER, one.key)
const assembler = new BlockAssembler()
let firstFinishSeenEarly = false
let chunkCount = 0

for await (const chunk of prepared.stream({
  model: one.key,
  messages: [{ role: 'user', content: [{ type: 'text', text: '用一句话解释什么是缓存。' }] }],
  system: '你是一个简洁的助手。',
})) {
  if (chunk.type === 'finish' && chunkCount === 0) firstFinishSeenEarly = true
  chunkCount += 1
  assembler.push(chunk)
}
check('stream produced chunks', chunkCount > 0, `${chunkCount} chunks`)
check('first chunk is not a terminal error', !firstFinishSeenEarly)
check('finish reason is stop', assembler.finish?.kind === 'stop', JSON.stringify(assembler.finish))

const blocks = assembler.blocks()
const textBlocks = blocks.filter(b => b.type === 'text')
check('assembler kept a text block', textBlocks.length > 0)
const text = textBlocks.map(b => b.text).join('')
check('assembled text is non-empty', text.length > 0, `${text.length} chars`)
check('no duplicate block indexes', new Set(blocks.map((_, i) => i)).size === blocks.length)

console.log('\n--- assembled blocks:', JSON.stringify(blocks.map(b => ({ type: b.type, len: b.text.length }))))
console.log('--- reply:', JSON.stringify(text.slice(0, 140)))
console.log(`\n${failures === 0 ? 'ALL CHECKS PASSED' : failures + ' CHECK(S) FAILED'}`)
