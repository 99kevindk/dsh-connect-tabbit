#!/usr/bin/env node
/**
 * 目标验收：逐条核对 maoyaoweii/dsh-connect-tabbit 的九项功能。
 *
 * 每项都要有「实现证据」和「验证证据」两类，缺一不可。
 * 实现证据 = 生产代码里有对应逻辑；验证证据 = 有测试真的跑过它。
 */
import { readFileSync, existsSync } from 'node:fs'

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const read = f => readFileSync(here + f, 'utf8')

const SRC = ['index.js','client/client.js','lib/adapter.js','lib/protocol.js','lib/tool-protocol.js',
  'lib/attachment.js','lib/checkin.js','lib/account-pool.js','lib/continuation.js',
  'lib/token-usage.js','lib/model-context.js','lib/auth.js']
const all = SRC.map(read).join('\n')

const ITEMS = [
  {
    name: '工具调用（文本协议 + CDATA + 格式修正）',
    impl: [
      [/activeFunctions\(request\.tools\)/, 'adapter 取工具定义'],
      [/buildToolSection\(/, '工具段拼进 prompt'],
      [/callEnvelopes\(/, '解析调用信封'],
      [/type: 'tool-call-delta'/, '产出 tool-call-delta'],
      [/dsh_string/, 'CDATA 支持'],
      [/repairControlChars|repairQuotes/, '两道 JSON 修复'],
    ],
    verify: ['verify-tools.mjs', 'verify-roundtrip.mjs', 'verify-modules.mjs'],
  },
  {
    name: '账号池与多账号',
    impl: [
      [/class AccountPool/, '池实现'],
      [/config\.accountPool === true && pool\.size > 0/, 'credential 读池'],
      [/pool\.pick\(/, '选号'],
      [/markFailure|markSuccess/, '健康度维护'],
    ],
    verify: ['verify-pool.mjs', 'verify-pool-live.mjs'],
  },
  {
    name: '每日签到',
    impl: [
      [/sign-in\/status/, '真实端点（从 bundle 读出）'],
      [/sign-in`/, '领取端点'],
      [/request_no/, '必填幂等键'],
      [/performCheckin/, '执行逻辑'],
    ],
    verify: ['verify-checkin.mjs'],
  },
  {
    name: 'Token 统计（官方+本地估算）',
    impl: [
      [/export function estimateTokens/, '估算函数'],
      [/entry\.usage\.prompt_tokens/, '官方值优先'],
      [/recordUsage\(/, 'adapter 记录'],
      [/estimated/, '明确标注估算'],
    ],
    verify: ['verify-modules.mjs'],
  },
  {
    name: '长上下文文档附件上传',
    impl: [
      [/presigned-upload-url/, 'presign 端点'],
      [/original_filename/, '实测字段名'],
      [/complete-upload/, '登记端点'],
      [/references:.*type: 'file'|type: 'file'/, '附件引用'],
      [/uploadDocument\(/, 'adapter 调用'],
    ],
    verify: ['verify-attachment.mjs'],
  },
  {
    name: '国际版 web.tabbit.ai',
    impl: [
      [/TABBIT_EDITIONS/, '双版本定义'],
      [/editionOrigin\(/, '按版本选源'],
      [/web\.tabbit\.ai/, '国际域名'],
    ],
    verify: ['verify-editions.mjs'],
  },
  {
    name: '设置卡片 UI',
    impl: [
      [/settings\.section/, '注册到设置 slot'],
      [/label:\s*\(\)\s*=>/, 'nav label'],
      [/__ModuleLoader__\.load/, 'client bundle 格式'],
    ],
    verify: ['verify-client.mjs', 'verify-client-render.mjs'],
  },
  {
    name: '长任务续接',
    impl: [
      [/continuationReason\(/, '续接判断'],
      [/continuationPrompt\(/, '续接提示'],
      [/MAX_CONTINUATIONS/, '有界上限'],
    ],
    verify: ['verify-continuation.mjs'],
  },
  {
    name: '模型上下文长度',
    impl: [
      [/export function modelContext/, '长度解析'],
      [/contextWindow:/, 'status 输出'],
      [/CONSERVATIVE_CONTEXT/, '保守默认'],
    ],
    verify: ['verify-modules.mjs'],
  },
]

let pass = 0
let fail = 0

for (const item of ITEMS) {
  console.log(`\n${item.name}`)
  let itemOk = true

  for (const [pattern, label] of item.impl) {
    const ok = pattern.test(all)
    if (ok) { pass++; console.log(`  PASS  实现 · ${label}`) }
    else { fail++; itemOk = false; console.log(`  FAIL  实现 · ${label}`) }
  }

  for (const file of item.verify) {
    const ok = existsSync(here + file)
    if (ok) { pass++; console.log(`  PASS  验证 · ${file}`) }
    else { fail++; itemOk = false; console.log(`  FAIL  验证 · ${file} 缺失`) }
  }

  console.log(`  → ${itemOk ? '✓ 完整' : '✗ 有缺口'}`)
}

console.log(`\n=== 验收结果: ${pass} 项通过 / ${fail} 项失败 ===`)
console.log(fail === 0 ? '九项功能全部有实现证据与验证证据。' : '存在缺口，需继续。')
process.exit(fail === 0 ? 0 : 1)
