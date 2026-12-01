// 验证新模块：上下文长度、token 统计、协议解析
const work = 'C:/Users/Administrator/Documents/deepseek-harness/default-workspace/dsh-connect-tabbit'
const base = 'C:/Users/Administrator/AppData/Local/Programs/DeepSeek Harness/resources/app.asar/dsh/node_modules/@deepseek-ai'

const { modelContext, describeContext, CONSERVATIVE_CONTEXT } = await import('file:///' + work + '/lib/model-context.js')
const { estimateTokens, recordUsage, readLedger, usageSummary } = await import('file:///' + work + '/lib/token-usage.js')
const { callEnvelopes, stripControl } = await import('file:///' + work + '/lib/tool-protocol.js')
const { toModelInfo } = await import('file:///' + work + '/lib/adapter.js')
const { resolveTabbitCredential } = await import('file:///' + work + '/lib/auth.js')
const { fetchModels } = await import('file:///' + work + '/lib/protocol.js')

let pass = 0, fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? '  ' + detail : ''}`) }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  ' + detail : ''}`) }
}

console.log('=== model-context ===')
check('结构化字段优先', modelContext({ context_length: 200000 }).contextWindow === 200000)
check('1M 文本解析', modelContext({ description: 'Supports 1M context' }).contextWindow === 1000000)
check('200K 文本解析', modelContext({ description: 'up to 200K tokens' }).contextWindow === 200000)
check('无声明走默认', modelContext({}).contextWindow === CONSERVATIVE_CONTEXT)
check('小数字不误判', modelContext({ description: 'max 4096 tokens output' }).contextWindow === CONSERVATIVE_CONTEXT)
const dc = describeContext({ contextWindow: 1000000, source: 'declared' })
check('展示文本', dc.includes('1M') && dc.includes('声明'), dc)

console.log('\n=== token-usage ===')
check('空文本=0', estimateTokens('') === 0)
const cjk = estimateTokens('你好世界')
check('中文 1字≈1token', cjk === 4, `got ${cjk}`)
const en = estimateTokens('hello world foo bar')
check('英文 4字符≈1token', en === 5, `got ${en}`)
const region = 'test-' + Date.now()
recordUsage(region, { model: 'test-model', inputText: 'a'.repeat(400), outputText: 'b'.repeat(200), status: 'success' })
const ledger = readLedger(region)
check('账本记录请求', ledger.requests === 1)
check('账本记录输入', ledger.inputTokens === 100, `got ${ledger.inputTokens}`)
check('账本记录输出', ledger.outputTokens === 50, `got ${ledger.outputTokens}`)
check('标记为估算', ledger.estimated === 1 && ledger.official === 0)
const sum = usageSummary(region)
check('摘要 source=estimated', sum.source === 'estimated')

console.log('\n=== tool-protocol 解析 ===')
const simple = await callEnvelopes('<dsh_function_call>{"name":"read","arguments":{"file_path":"a.txt"}}</dsh_function_call>')
check('简单信封', simple.length === 1 && simple[0].data.name === 'read')
const cdata = await callEnvelopes('<dsh_function_call name="write"><dsh_arguments>{"file_path":"a.py"}</dsh_arguments><dsh_string name="content"><![CDATA[print("hi")]]></dsh_string></dsh_function_call>')
check('CDATA 信封', cdata.length === 1 && cdata[0].data.arguments.content.includes('print'), JSON.stringify(cdata[0]?.data.arguments))
const cdataMultiline = await callEnvelopes('<dsh_function_call name="write"><dsh_arguments>{"file_path":"b.py"}</dsh_arguments><dsh_string name="content"><![CDATA[def f():\n    return "a\\"b"\n    # </dsh_function_call> 在 CDATA 里不是标签]]></dsh_string></dsh_function_call>')
check('CDATA 保护内部标签与引号', cdataMultiline.length === 1 && cdataMultiline[0].data.arguments.content.includes('不是标签'))
const multi = await callEnvelopes('<dsh_function_call>{"name":"a","arguments":{}}</dsh_function_call>text<dsh_function_call>{"name":"b","arguments":{}}</dsh_function_call>')
check('多信封', multi.length === 2)
const repaired = await callEnvelopes('<dsh_function_call>{"name":"w","arguments":{"content":"line1\nline2"}}</dsh_function_call>')
check('裸换行修复', repaired.length === 1 && repaired[0].data.arguments.content.includes('line1'))
const ctrl = stripControl('<dsh_progress>读取中</dsh_progress>正文内容')
check('剥进度标记', ctrl.text === '正文内容' && ctrl.progress.length === 1)
const status = stripControl('完成<dsh_task_status>{"state":"complete"}</dsh_task_status>')
check('解析任务状态', status.taskStatus.state === 'complete')

console.log('\n=== 真实目录上下文长度 ===')
const cred = await resolveTabbitCredential()
const models = await fetchModels(cred)
let withCtx = 0
for (const m of models) {
  const ctx = modelContext(m.raw ?? m, CONSERVATIVE_CONTEXT)
  if (ctx.source !== 'default') withCtx++
}
check('目录模型数', models.length === 25, `${models.length}`)
console.log(`      上游明确声明长度的模型: ${withCtx}/${models.length}`)
const sample = toModelInfo(models[0], 'tabbit')
check('toModelInfo 带 contextWindow', typeof sample.contextWindow === 'number', `${sample.name} → ${sample.contextWindow}`)
// 打印几个真实值
for (const m of models.slice(0, 5)) {
  const ctx = modelContext(m.raw ?? m, CONSERVATIVE_CONTEXT)
  console.log(`      ${m.name.padEnd(24)} ${ctx.contextWindow.toString().padStart(8)}  ${ctx.source}`)
}

console.log(`\n=== 结果: ${pass} PASS / ${fail} FAIL ===`)
process.exit(fail === 0 ? 0 : 1)
