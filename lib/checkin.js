/**
 * 每日签到。
 *
 * Tabbit 有一个 `desktop_pet` 活动，每天领一次小额奖励。这里做的是**先读状态、
 * 再决定领不领**，而不是盲发领取请求：
 *
 *   1. 读活动状态（服务端会告诉你今天签没签）。
 *   2. 没签才发领取请求。
 *   3. 领完再读一次确认。
 *
 * 为什么这么谨慎：签到接口对重复领取的行为没有公开文档，盲发可能被上游当成
 * 异常请求，严重时影响账号。宁多一次读，不多一次写。
 *
 * @module dsh-connect-tabbit/checkin
 */

import { editionOrigin } from './auth.js'
import { TabbitUpstreamError } from './protocol.js'

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36'

function headers(cred, extra = {}) {
  const origin = editionOrigin(cred.region ?? 'cn')
  return {
    accept: 'application/json',
    'accept-language': 'zh-CN,zh;q=0.9',
    'content-type': 'application/json',
    cookie: `token=${cred.token}; user_id=${cred.userId}; managed=tab_browser`,
    origin,
    referer: `${origin}/newtab`,
    'user-agent': USER_AGENT,
    ...extra,
  }
}

/**
 * 活动标识。上游用 `scene_codes` 区分不同运营场景，桌面宠物是 `desktop_pet`。
 */
const SCENE_CODE = 'desktop_pet'

/**
 * 读签到状态（只读）。
 *
 * 端点是**从网页 bundle 里读出来的**（`26793.67194027edd21198.js`）：
 *
 *   GET /api/commerce/activity/v1/sign-in/status?scene_codes=desktop_pet
 *
 * 之前按「activities/<key>/status」猜的路径全部 404 —— 记在这里避免再猜。
 *
 * @returns `{signed, available, serverDate, raw}`；接口不存在时 `available: false`。
 */
export async function readCheckin(cred, signal) {
  const origin = editionOrigin(cred.region ?? 'cn')
  const query = new URLSearchParams()
  query.append('scene_codes', SCENE_CODE)
  const response = await fetch(
    `${origin}/api/commerce/activity/v1/sign-in/status?${query.toString()}`,
    { headers: headers(cred, { 'cache-control': 'no-store' }), signal },
  )
  if (response.status === 404) {
    // 活动下线或版本不同：不是错误，只是没有这个功能。
    return { signed: undefined, available: false }
  }
  if (!response.ok) {
    throw new TabbitUpstreamError(`Tabbit could not report check-in state (HTTP ${response.status})`, response.status)
  }
  const body = await response.json()

  /**
   * 真实响应形状（实测 2026-12-01）：
   *
   * ```json
   * {
   *   "sign_in_date": "2026-12-01",
   *   "results": [{
   *     "scene_code": "desktop_pet",
   *     "activity_open": true,
   *     "signed_today": false,
   *     "signed_days": 0,
   *     "total_signed_days": 0,
   *     "required_days": 3,
   *     "pet_entitlement_result": "not_eligible"
   *   }]
   * }
   * ```
   *
   * 关键字段是 `results[].signed_today`。同时兜住其它可能的形态（单条记录、
   * 按 scene_code 索引的映射），避免上游改结构就整个失效。
   */
  const rows = Array.isArray(body?.results) ? body.results
    : Array.isArray(body) ? body
      : (typeof body?.data === 'object' && body.data !== null ? Object.values(body.data) : [])
  const entry = rows.find(row => row?.scene_code === SCENE_CODE) ?? rows[0]

  const signed = entry?.signed_today === true
    || entry?.signed_in === true
    || entry?.already_signed === true
    || entry?.signed === true
    || entry?.status === 'signed'

  return {
    available: entry?.activity_open !== false,
    signed,
    serverDate: typeof body?.sign_in_date === 'string' ? body.sign_in_date
      : typeof entry?.server_date === 'string' ? entry.server_date : undefined,
    // 进度信息，卡片可用。
    signedDays: typeof entry?.signed_days === 'number' ? entry.signed_days : undefined,
    requiredDays: typeof entry?.required_days === 'number' ? entry.required_days : undefined,
    raw: entry,
  }
}

/**
 * 执行签到。
 *
 * 端点是 `POST /api/commerce/activity/v1/sign-in`，body 里带 `scene_codes`。
 *
 * 先读状态；已签就直说，不重复提交。领取后**再读一次**确认服务端确实记上了——
 * 只看领取接口的返回值不够，那可能只是「请求已受理」。
 *
 * @returns `{signed, alreadySigned, confirmed, serverDate, error}`。
 */
export async function performCheckin(cred, signal) {
  const before = await readCheckin(cred, signal)
  if (before.available === false) {
    return { signed: false, alreadySigned: false, confirmed: false, error: '此账号没有可用的签到活动' }
  }
  if (before.signed === true) {
    return { signed: true, alreadySigned: true, confirmed: true, serverDate: before.serverDate }
  }

  const origin = editionOrigin(cred.region ?? 'cn')
  // `request_no` 是必填的幂等键：缺了上游回
  // `422 {"details":[{"field":"body.request_no","reason":"missing"}]}`。
  const requestNo = `dsh-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`
  const claimResponse = await fetch(
    `${origin}/api/commerce/activity/v1/sign-in`,
    {
      method: 'POST',
      headers: headers(cred),
      body: JSON.stringify({ scene_codes: [SCENE_CODE], request_no: requestNo }),
      signal,
    },
  )
  if (!claimResponse.ok) {
    const detail = (await claimResponse.text()).slice(0, 200)
    throw new TabbitUpstreamError(
      `Tabbit refused the check-in (HTTP ${claimResponse.status})`,
      claimResponse.status,
      detail,
    )
  }

  // 二次确认：领完再读一遍，避免把「受理」当成「已入账」。
  const after = await readCheckin(cred, signal)
  return {
    signed: after.signed === true,
    alreadySigned: false,
    confirmed: after.signed === true,
    serverDate: after.serverDate ?? before.serverDate,
  }
}
