#!/usr/bin/env node
/**
 * 签到链路实测。
 *
 * **这个测试会真的签到**（如果今天还没签），不是模拟。
 * 签到是幂等的：已签时 `performCheckin` 直接返回 `alreadySigned: true`，
 * 不会重复提交。所以重复运行是安全的。
 *
 * 端点是从网页 bundle 里读出来的：
 *   GET  /api/commerce/activity/v1/sign-in/status?scene_codes=desktop_pet
 *   POST /api/commerce/activity/v1/sign-in   {scene_codes, request_no}
 *
 * 之前按 `activities/<key>/status` 猜的路径全部 404，这个测试守住正确路径。
 */
const work = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

const { resolveTabbitCredential } = await import('file:///' + work + 'lib/auth.js')
const { readCheckin, performCheckin } = await import('file:///' + work + 'lib/checkin.js')

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? '  ' + detail : ''}`) }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  ' + detail : ''}`) }
}

const cred = await resolveTabbitCredential('cn')
console.log(`凭据: ${cred.source}\n`)

/* ---------- 1. 读状态 ---------- */

let before
try {
  before = await readCheckin(cred)
  check('读签到状态无异常', true)
} catch (error) {
  check('读签到状态无异常', false, error.message)
  process.exit(1)
}

check('接口存在（available）', before.available === true, String(before.available))
check('signed 是布尔值', typeof before.signed === 'boolean', String(before.signed))

if (before.available !== true) {
  console.log('\n活动未开放，跳过签到写入部分。')
  console.log(`\n=== 结果: ${pass} PASS / ${fail} FAIL ===`)
  process.exit(fail === 0 ? 0 : 1)
}

check('拿到服务器日期', typeof before.serverDate === 'string', String(before.serverDate))
check('拿到进度字段', typeof before.signedDays === 'number' && typeof before.requiredDays === 'number',
  `${before.signedDays}/${before.requiredDays}`)

/* ---------- 2. 执行签到（幂等） ---------- */

console.log(`\n当前: ${before.signed ? '今天已签' : '今天未签'}，进度 ${before.signedDays}/${before.requiredDays}`)

let result
try {
  result = await performCheckin(cred)
  check('执行签到无异常', true)
} catch (error) {
  check('执行签到无异常', false, `${error.message}${error.detail ? ' — ' + String(error.detail).slice(0, 160) : ''}`)
  console.log(`\n=== 结果: ${pass} PASS / ${fail} FAIL ===`)
  process.exit(1)
}

check('返回 signed 字段', typeof result.signed === 'boolean', String(result.signed))
check('签到后状态为已签', result.signed === true)
check('二次确认通过', result.confirmed === true)
check('拿到服务器日期', typeof result.serverDate === 'string', String(result.serverDate))

/* ---------- 3. 幂等性：再调一次应报 alreadySigned ---------- */

try {
  const again = await performCheckin(cred)
  check('重复签到不报错', true)
  check('重复签到识别为已签', again.alreadySigned === true || again.signed === true,
    `alreadySigned=${again.alreadySigned}`)
} catch (error) {
  check('重复签到不报错', false, error.message)
}

console.log(`\n=== 结果: ${pass} PASS / ${fail} FAIL ===`)
process.exit(fail === 0 ? 0 : 1)
