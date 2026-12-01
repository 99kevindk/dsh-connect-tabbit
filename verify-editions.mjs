#!/usr/bin/env node
/**
 * 版本路由测试：国际版请求必须打到 web.tabbit.ai，不能落到国内域名。
 *
 * 这是上一轮发现的真实缺陷的守卫：`protocol.js` 曾把源写死成
 * `web.tabbit.com`，导致 `region: 'global'` 的对话全部打到国内域名而认证失败。
 *
 * 测试做法：拦掉 global fetch，记录实际 URL，不发真实请求。
 */
import { readFileSync } from 'node:fs'

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? '  ' + detail : ''}`) }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  ' + detail : ''}`) }
}

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

/* ---------- 1. 静态：protocol 里不再有写死的源 ---------- */

const protocolSrc = readFileSync(here + 'lib/protocol.js', 'utf8')
check('protocol.js 不再 import TABBIT_ORIGIN', !protocolSrc.includes('import { TABBIT_ORIGIN }'))
check('protocol.js 使用 editionOrigin', protocolSrc.includes('editionOrigin'))
check('protocol.js 无兜底写死 tabbit.com 的 URL', !/https?:\/\/web\.tabbit\.com/.test(protocolSrc))

for (const file of ['attachment.js', 'checkin.js']) {
  const src = readFileSync(here + 'lib/' + file, 'utf8')
  check(`${file} 使用 editionOrigin`, src.includes('editionOrigin'))
  check(`${file} 无写死域名`, !/https?:\/\/web\.tabbit\./.test(src))
}

/* ---------- 2. 动态：拦截 fetch，看实际 URL ---------- */

const { resolveTabbitCredential, editionOrigin, TABBIT_EDITIONS } = await import('file:///' + here + 'lib/auth.js')

check('定义了两个版本', Object.keys(TABBIT_EDITIONS).length === 2, Object.keys(TABBIT_EDITIONS).join(', '))
check('cn 域名正确', editionOrigin('cn') === 'https://web.tabbit.com', editionOrigin('cn'))
check('global 域名正确', editionOrigin('global') === 'https://web.tabbit.ai', editionOrigin('global'))
check('未知版本回落 cn', editionOrigin('nonsense') === 'https://web.tabbit.com')

// 记录所有出站请求
const seen = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  seen.push(typeof url === 'string' ? url : String(url))
  // 返回一个「看起来像上游拒绝」的响应，让调用方走自己的错误路径。
  return new Response('{"detail":"intercepted"}', { status: 401, headers: { 'content-type': 'application/json' } })
}

try {
  const proto = await import('file:///' + here + 'lib/protocol.js')
  const { readCheckin } = await import('file:///' + here + 'lib/checkin.js')
  const { uploadDocument } = await import('file:///' + here + 'lib/attachment.js')

  const globalCred = { token: 't', userId: 'u', region: 'global' }
  const cnCred = { token: 't', userId: 'u', region: 'cn' }

  seen.length = 0
  await proto.fetchModels(globalCred).catch(() => {})
  check('国际版模型目录打到 .ai', seen.some(u => u.includes('web.tabbit.ai')), seen[0])

  seen.length = 0
  await proto.fetchModels(cnCred).catch(() => {})
  check('国内版模型目录打到 .com', seen.some(u => u.includes('web.tabbit.com')), seen[0])

  seen.length = 0
  await proto.fetchUsage(globalCred).catch(() => {})
  check('国际版用量打到 .ai', seen.some(u => u.includes('web.tabbit.ai')), seen[0])

  seen.length = 0
  await proto.createRoom(globalCred).catch(() => {})
  check('国际版建房间打到 .ai', seen.some(u => u.includes('web.tabbit.ai')), seen[0])

  seen.length = 0
  await readCheckin(globalCred).catch(() => {})
  check('国际版签到打到 .ai', seen.some(u => u.includes('web.tabbit.ai')), seen[0])

  seen.length = 0
  await uploadDocument(globalCred, 'room-x', 'text', undefined).catch(() => {})
  check('国际版附件上传打到 .ai', seen.some(u => u.includes('web.tabbit.ai')), seen[0])

  // 反向确认：国际版请求里不应出现 .com
  seen.length = 0
  await proto.fetchModels(globalCred).catch(() => {})
  check('国际版请求不含 .com 域名', !seen.some(u => u.includes('web.tabbit.com')), seen.join(', '))
} finally {
  globalThis.fetch = realFetch
}

console.log(`\n=== 结果: ${pass} PASS / ${fail} FAIL ===`)
process.exit(fail === 0 ? 0 : 1)
