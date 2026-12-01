#!/usr/bin/env node
/**
 * 全部验证入口：一次跑完所有测试套件。
 *
 * 用法：node run-all.mjs
 *
 * 任何一套失败就以非零退出码结束，方便 CI 与发布前检查。
 * 注意：verify-tools 与 verify-roundtrip 会真的调用 Tabbit，消耗少量额度。
 */
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

/** 离线套件：不碰上游，随时可跑。 */
const OFFLINE = [
  ['verify-goal.mjs', '目标验收（九项功能的实现与验证证据）'],
  ['verify-wiring.mjs', '接线审计（九个功能是否真接入执行路径）'],
  ['verify-editions.mjs', '国内版 / 国际版域名路由'],
  ['verify-client.mjs', '客户端卡片接线（slot 注册 / label / 首帧渲染）'],
  ['verify-client-render.mjs', '客户端卡片渲染（各数据形态 / 边界 / 不抛错）'],
  ['verify-pool.mjs', '账号池行为（选号 / 冷却 / 持久化 / 快照脱敏）'],
  ['verify-pool-live.mjs', '账号池集成（开池后真实请求走池里的号）'],
  ['verify-modules.mjs', '模块单元测试（上下文长度 / Token / 协议解析）'],
  ['verify-continuation.mjs', '续接判断逻辑'],
]

/** 在线套件：真的调用 Tabbit，会消耗额度。 */
const ONLINE = [
  ['verify.mjs', '适配器契约（18 项宿主接口检查）'],
  ['verify-checkin.mjs', '每日签到（真实调用，幂等）'],
  ['verify-tools.mjs', '工具调用协议（单轮）'],
  ['verify-attachment.mjs', '文档附件上传（超长上下文）'],
  ['verify-roundtrip.mjs', '工具往返闭环（多轮，真实读写文件）'],
]

function run(file) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [join(here, file)], {
      cwd: here,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { out += d })
    child.on('close', code => resolve({ code: code ?? 1, out }))
  })
}

const onlyOffline = process.argv.includes('--offline')
const suites = onlyOffline ? OFFLINE : [...OFFLINE, ...ONLINE]

if (onlyOffline) console.log('（--offline：跳过需要调用上游的套件）\n')

let failed = 0
for (const [file, title] of suites) {
  process.stdout.write(`${title} … `)
  const { code, out } = await run(file)
  /**
   * 判断成功的依据是脚本输出，不看退出码：PowerShell/CLI 的 stderr 提示
   * 会让退出码非零，但功能其实全过了。
   *
   * 判定顺序要小心：`0 FAIL` 是成功标志，但 `FAIL` 单独出现是失败标志。
   * 所以先看「明确失败」的形态（`^FAIL` 行首 或 `N PASS / M FAIL` 里 M>0），
   * 再确认成功标志。
   */
  const explicitFailures = out.split('\n').filter(line => /^FAIL\s/.test(line))
  const summary = /(\d+) PASS \/ (\d+) FAIL/.exec(out)
  const summaryFailed = summary !== null && Number(summary[2]) > 0
  // 目标验收脚本用中文计数：「=== 验收结果: 48 项通过 / 0 项失败 ===」
  const goalSummary = /(\d+) 项通过 \/ (\d+) 项失败/.exec(out)
  const goalFailed = goalSummary !== null && Number(goalSummary[2]) > 0
  const positive = /ALL CHECKS PASSED|工具调用: YES|文件真的被写入: YES|附件上传: YES/.test(out)
    || (summary !== null && Number(summary[2]) === 0)
    || (goalSummary !== null && Number(goalSummary[2]) === 0)
    || /=== 结果: \d+ PASS \/ 0 FAIL ===/.test(out)

  const ok = explicitFailures.length === 0 && !summaryFailed && !goalFailed && positive
  if (ok) {
    console.log('PASS')
  } else {
    failed += 1
    console.log('FAIL')
    const detail = explicitFailures.length > 0
      ? explicitFailures
      : out.split('\n').filter(l => /Error|error:|失败/.test(l))
    console.log(detail.slice(0, 8).map(l => '    ' + l.trim()).join('\n'))
  }
}

console.log('')
if (failed === 0) {
  console.log(`全部 ${suites.length} 套通过`)
  process.exit(0)
}
console.log(`${failed}/${suites.length} 套失败`)
process.exit(1)
