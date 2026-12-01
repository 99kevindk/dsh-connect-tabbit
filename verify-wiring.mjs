#!/usr/bin/env node
/**
 * 接线审计：每个功能是否真的接进了执行路径。
 *
 * 起因：第一版的账号池写好了 `pick()` / `markFailure()`，但 `credential()`
 * 从不读它 —— 功能齐全却完全不生效。这类「空壳」靠单元测试抓不到，因为
 * 单元测试测的是模块本身，不是它有没有被调用。
 *
 * 这个脚本检查的是**引用关系**：模块被 import 之后，关键函数是否出现在
 * 真实执行路径上（而不是只在测试或注释里）。
 *
 * 它不能替代集成测试，但能挡住「写完就以为好了」。
 */
import { readFileSync } from 'node:fs'

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const read = f => readFileSync(here + f, 'utf8')

/**
 * 扫描范围：所有**生产代码**。少扫一个文件就会出现假失败（功能在另一个模块里
 * 实现）。测试文件本身不纳入，避免自证。
 */
const SOURCES = [
  'index.js',
  'client/client.js',
  'lib/adapter.js',
  'lib/protocol.js',
  'lib/tool-protocol.js',
  'lib/attachment.js',
  'lib/checkin.js',
  'lib/account-pool.js',
  'lib/continuation.js',
  'lib/token-usage.js',
  'lib/model-context.js',
  'lib/auth.js',
]

const contents = SOURCES.map(read)
const all = contents.join('\n')
const WIRING = [
  {
    feature: '工具调用',
    evidence: [
      [/activeFunctions\(request\.tools\)/, 'adapter 从请求取工具定义'],
      [/buildToolSection\(tools\)/, 'adapter 把工具段拼进 prompt'],
      [/callEnvelopes\(/, 'adapter 解析调用信封'],
      [/type: 'tool-call-delta'/, 'adapter 产出 tool-call-delta'],
    ],
  },
  {
    feature: 'CDATA 长参数',
    evidence: [
      [/rawCallInstructions/, 'prompt 里给出 CDATA 用法'],
      [/dsh_string/, '协议层解析 dsh_string'],
    ],
  },
  {
    feature: '长任务续接',
    evidence: [
      [/continuationReason\(/, 'stream 里做续接判断'],
      [/continuationPrompt\(/, '续接时生成提示'],
      [/MAX_CONTINUATIONS|attempts >= /, '有上限约束'],
    ],
  },
  {
    feature: '账号池',
    evidence: [
      [/config\.accountPool === true && pool\.size > 0/, 'credential 读池开关'],
      [/pool\.pick\(/, 'credential 从池选号'],
      [/AccountPool\.asCredential\(picked\)/, '选出后转成凭据'],
      [/report: reportToPool/, 'adapter 接入了结果回报'],
      [/options\.report\?\.\(credential/, 'adapter 真的调用 report'],
    ],
  },
  {
    feature: '每日签到',
    evidence: [
      [/readCheckin\(/, 'index 调用读状态'],
      [/performCheckin\(/, 'index 调用执行签到'],
      [/sign-in\/status/, 'protocol 用真实端点'],
    ],
  },
  {
    feature: 'Token 统计',
    evidence: [
      [/recordUsage\(/, 'adapter 记录用量'],
      [/usageSummary\(region\)/, 'status 路由输出摘要'],
    ],
  },
  {
    feature: '长上下文附件',
    evidence: [
      [/uploadDocument\(/, 'adapter 调用上传'],
      [/fileIds/, 'adapter 把 file_id 传进请求'],
      [/references:.*type: 'file'|type: 'file'/, 'protocol 构造附件引用'],
      [/MAX_PROMPT_CHARS/, '有触发阈值'],
    ],
  },
  {
    feature: '国际版',
    evidence: [
      [/editionOrigin\(cred\.region/, 'protocol 按版本选源'],
      [/resolveTabbitCredential\(region\)/, 'index 按版本取凭据'],
    ],
  },
  {
    feature: '模型上下文长度',
    evidence: [
      [/modelContext\(/, 'index 计算长度'],
      [/contextWindow:/, 'status 输出长度'],
    ],
  },
  {
    feature: '设置卡片',
    evidence: [
      [/settings\.section/, '注册到设置页 slot'],
      [/label:\s*\(\)\s*=>/, '有 nav label'],
    ],
  },
]

let pass = 0
let fail = 0

for (const { feature, evidence } of WIRING) {
  console.log(`\n${feature}`)
  for (const [pattern, label] of evidence) {
    const ok = pattern.test(all)
    if (ok) { pass++; console.log(`  PASS  ${label}`) }
    else { fail++; console.log(`  FAIL  ${label}  (${pattern})`) }
  }
}

// 反向检查：不该再出现的旧写法
console.log('\n反向检查（旧缺陷不应复现）')
const REGRESSIONS = [
  [/import \{ TABBIT_ORIGIN \}/, 'protocol 不应再写死源'],
  [/sentChars: prompt\.length/, 'trace 应报实际发送量而非未裁剪值'],
  [/ctx\.slots\.register\(\{\s*name: 'settings\.section',\s*id: [^,]+,\s*order: \d+,\s*\},/, 'settings.section 缺 label'],
]
for (const [pattern, label] of REGRESSIONS) {
  const bad = pattern.test(all)
  if (bad) { fail++; console.log(`  FAIL  ${label}（仍存在）`) }
  else { pass++; console.log(`  PASS  ${label}`) }
}

console.log(`\n=== 结果: ${pass} PASS / ${fail} FAIL ===`)
process.exit(fail === 0 ? 0 : 1)
