/**
 * Tabbit 凭据获取。
 *
 * Tabbit 的网页端把登录态放在浏览器的 `token` / `user_id` cookie 里。想在没有
 * 浏览器的情况下调用它的 HTTP 接口，就必须拿到这两个值。
 *
 * 三条路径，按可靠性从高到低依次尝试：
 *
 * 1. **环境变量**（`TABBIT_TOKEN` / `TABBIT_USER_ID`）—— 最显式，调试与 CI 用。
 *    手动粘 token 的兜底场景也走这条。
 * 2. **浏览器 profile 的 cookie 数据库** —— 关掉 Tabbit 后可直接读；但浏览器
 *    运行时该文件被独占锁定（Windows 上是 EBUSY），所以只在浏览器退出时成功。
 * 3. **官方 tabbit-cli** —— 浏览器开着时唯一可靠的路：CLI 通过 Playwright 连到
 *    已启动的浏览器，`page.context().cookies()` 拿到的就是解密后的明文。
 *
 * 解 Chrome cookie 用 AES-256-GCM：AES 密钥在 `Local State` 的
 * `os_crypt.encrypted_key` 里，是 DPAPI 加密过的（前缀 `DPAPI`），当前用户
 * 作用域解开即可。v20 前缀（较新的 Chrome）密钥绑定 App-Bound，本插件不解，
 * 交给 CLI 路径。
 *
 * @module dsh-connect-tabbit/auth
 */

import { execFileSync } from 'node:child_process'
import { createDecipheriv } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * Tabbit 的两个版本各自是独立域名，**账号不通用**：国内版登录态在
 * `web.tabbit.com`，国际版在 `web.tabbit.ai`。同一份 cookie 拿到另一个域名下
 * 不会生效，所以凭据必须和版本一起选。
 */
export const TABBIT_EDITIONS = {
  cn: { id: 'cn', origin: 'https://web.tabbit.com', displayName: 'Tabbit 国内版' },
  global: { id: 'global', origin: 'https://web.tabbit.ai', displayName: 'Tabbit 国际版' },
}

/**
 * 当前使用的源。默认国内版。
 *
 * 通过环境变量 `TABBIT_EDITION`（`cn` / `global`）切换；适配器在构造时会把
 * 选定的版本传进来，模块级变量只是给未指定时的默认路径用。
 */
export const TABBIT_ORIGIN = TABBIT_EDITIONS.cn.origin

/** 按版本 id 取源；未知 id 回落国内版。 */
export function editionOrigin(edition) {
  return TABBIT_EDITIONS[edition]?.origin ?? TABBIT_EDITIONS.cn.origin
}

/**
 * 凭据获取失败时抛出的错误。
 *
 * `attempts` 保留每一条路的失败原因 —— 用户要判断的是「该去登录」还是
 * 「该关掉浏览器」，只报最后一条会把这两个场景混成一团。
 */
export class TabbitAuthError extends Error {
  constructor(message, attempts) {
    super(message)
    this.name = 'TabbitAuthError'
    this.attempts = attempts
  }
}

/** 定位 Tabbit 浏览器的 user-data 目录。 */
export function tabbitProfileRoots() {
  const local = process.env.LOCALAPPDATA
  const roots = []
  if (local !== undefined) {
    roots.push(join(local, 'Tabbit Browser', 'User Data'))
    roots.push(join(local, 'Tabbit', 'User Data'))
  }
  if (process.platform === 'darwin') {
    roots.push(join(homedir(), 'Library', 'Application Support', 'Tabbit Browser'))
  }
  if (process.platform === 'linux') {
    roots.push(join(homedir(), '.config', 'tabbit-browser'))
  }
  return roots
}

/** 定位官方 tabbit-cli 可执行文件，找不到返回 undefined。 */
export function tabbitCliPath() {
  const local = process.env.LOCALAPPDATA
  const candidates = []
  if (local !== undefined) {
    candidates.push(join(local, 'Tabbit', 'LocalAgent', 'bin', 'tabbit-cli.exe'))
    candidates.push(join(local, 'Tabbit', 'LocalAgent', 'tabbit-cli.exe'))
  }
  candidates.push(join(homedir(), '.local', 'bin', 'tabbit-cli'))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/**
 * 用 DPAPI 解开 `Local State` 里的 AES 密钥。
 *
 * 走 PowerShell 的 `ProtectedData.Unprotect`：Node 没有内置 DPAPI，而
 * `cryptography`/`win32crypt` 这类依赖不一定装了。密钥走环境变量传给子进程，
 * 不进命令行（命令行在进程列表里可见）也不进日志。
 */
function dpapiUnprotect(sealed) {
  const script = [
    'Add-Type -AssemblyName System.Security',
    '$b = [Convert]::FromBase64String($env:DSH_TABBIT_SEALED)',
    "$u = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, 'CurrentUser')",
    '[Convert]::ToBase64String($u)',
  ].join('\n')
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    env: { ...process.env, DSH_TABBIT_SEALED: sealed.toString('base64') },
    windowsHide: true,
  })
  return Buffer.from(out.trim(), 'base64')
}

/** 解一条 Chromium v10/v11 cookie。v20 抛错，交给调用方降级。 */
function decryptChromiumCookie(sealed, key) {
  const prefix = sealed.subarray(0, 3).toString('latin1')
  if (prefix !== 'v10' && prefix !== 'v11') {
    throw new Error(`unsupported cookie prefix ${JSON.stringify(prefix)}`)
  }
  const nonce = sealed.subarray(3, 15)
  const tag = sealed.subarray(sealed.length - 16)
  const body = sealed.subarray(15, sealed.length - 16)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
}

/**
 * 判断解密结果是不是可用的明文凭据。
 *
 * Tabbit 新版 cookie 用 Chromium App-Bound 加密：AES-GCM 的 authTag 校验
 * 照样能通过，但解出来的是另一层封装的二进制，`.toString('utf8')` 会得到
 * 含 U+FFFD（65533）的乱码。这种值不能拿去请求，否则 fetch 阶段会抛
 * "Cannot convert argument to a ByteString ... 65533 > 255"，表现为模型列表
 * 为空而不是登录失败。这里直接判掉，让调用方回落到 CLI 路径。
 */
function isUsableCredential(value) {
  return typeof value === 'string' && value.length > 0 && /^[\x21-\x7E]+$/.test(value)
}

/**
 * 从 cookie 数据库的字节里取出待解密的原始值。
 *
 * 优先 `node:sqlite`（Node 22+ 内置）。数据库在浏览器运行时被独占锁定，所以
 * 调用方已把它的字节读进内存；这里把内存副本写到临时文件再打开，这样即便原库
 * 锁着也能读。
 */
async function readCookieValues(cookieDbBytes, origin = TABBIT_EDITIONS.cn.origin) {
  const sqlite = await import('node:sqlite')
  const tmp = join(process.env.TEMP ?? '/tmp', `dsh-tabbit-cookies-${process.pid}-${Date.now()}.db`)
  writeFileSync(tmp, cookieDbBytes)
  // host_key 必须按版本匹配：国内版是 tabbit.com，国际版是 tabbit.ai。
  // 用 URL 的 hostname 后缀，避免把两个版本的 cookie 混在一起。
  const hostname = new URL(origin).hostname.replace(/^www\./, '')
  const db = new sqlite.DatabaseSync(tmp, { readOnly: true })
  try {
    const statement = db.prepare(
      "select name, encrypted_value from cookies where host_key like ? and name in ('token','user_id')",
    )
    const out = {}
    for (const row of statement.all(`%${hostname}`)) {
      const value = Buffer.from(row.encrypted_value)
      if (row.name === 'token') out.token = value
      if (row.name === 'user_id') out.user_id = value
    }
    return out
  } finally {
    db.close()
    try {
      unlinkSync(tmp)
    } catch {
      /* 临时文件清不掉不影响结果 */
    }
  }
}

/**
 * 从浏览器 cookie 数据库读 token。
 *
 * 数据库在浏览器运行时被独占锁定，`readFileSync` 会 EBUSY，因此这条路只在
 * Tabbit 完全退出时可用。锁定时立刻放弃，不重试也不等待。
 */
async function readFromCookieDb(edition = 'cn') {
  const wantedOrigin = editionOrigin(edition)
  for (const root of tabbitProfileRoots()) {
    const localState = join(root, 'Local State')
    const cookieDb = join(root, 'Default', 'Network', 'Cookies')
    if (!existsSync(localState) || !existsSync(cookieDb)) continue

    // 先探一次可读性：锁定时这里就失败，不用把整条解密流程走一遍。
    let raw
    try {
      raw = readFileSync(cookieDb)
    } catch (error) {
      const code = error?.code
      throw new Error(
        code === 'EBUSY'
          ? 'the Tabbit profile is locked by the running browser'
          : `cannot read the Tabbit cookie database (${code ?? 'unknown'})`,
      )
    }

    const sealedKey = Buffer.from(JSON.parse(readFileSync(localState, 'utf8')).os_crypt.encrypted_key, 'base64')
    if (sealedKey.subarray(0, 5).toString('latin1') !== 'DPAPI') {
      throw new Error('the cookie key is not DPAPI-sealed; this profile needs the CLI path')
    }
    const key = dpapiUnprotect(sealedKey.subarray(5))

    const values = await readCookieValues(raw, wantedOrigin)
    if (values.token === undefined || values.user_id === undefined) {
      throw new Error('the profile holds no Tabbit token cookie')
    }
    const token = decryptChromiumCookie(values.token, key)
    const userId = decryptChromiumCookie(values.user_id, key)
    // App-Bound 加密会解出乱码却仍通过 authTag；形状不对就 throw，
    // 交给 resolveTabbitCredential 自动回落到 CLI 路径。
    if (!isUsableCredential(token) || !isUsableCredential(userId)) {
      throw new Error('cookie-db returned a non-ASCII credential (App-Bound encryption); falling back to CLI')
    }
    return { token, userId, source: 'cookie-db' }
  }
  throw new Error('no Tabbit browser profile was found')
}

/**
 * 通过官方 tabbit-cli 读 cookie。
 *
 * 浏览器开着时这是唯一可靠的路。CLI 的 `nodejs` 子命令在已登录页面里跑我们的
 * 脚本，`page.context().cookies()` 直接给出明文。
 */
function readFromCli(edition = 'cn') {
  const cli = tabbitCliPath()
  if (cli === undefined) throw new Error('tabbit-cli was not found')

  const origin = editionOrigin(edition)
  const hostname = new URL(origin).hostname
  // 按版本域名过滤：国内版 tabbit.com、国际版 tabbit.ai，两者 cookie 互不通用。
  const script = [
    `await page.goto("${origin}/newtab", {waitUntil: "domcontentloaded"});`,
    'const cs = await page.context().cookies();',
    `const pick = n => (cs.find(c => c.name === n && String(c.domain).endsWith("${hostname}")) || {}).value || null;`,
    'return {token: pick("token"), userId: pick("user_id")};',
  ].join('\n')

  const raw = execFileSync(cli, ['nodejs', '--task', 'dsh-connect-tabbit-auth', '--timeout-ms', '60000'], {
    input: script,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 90_000,
  })

  // CLI 把结果包在 {"result":{"value":{...}}} 里；stderr 会混进实例 id 提示行。
  const start = raw.indexOf('{"result"')
  if (start < 0) throw new Error('tabbit-cli returned no result envelope')
  const value = JSON.parse(raw.slice(start)).result?.value
  if (value?.token == null || value.userId == null) {
    throw new Error('tabbit-cli found no Tabbit sign-in; sign in to Tabbit in the browser first')
  }
  return { token: value.token, userId: value.userId, source: 'cli' }
}

/**
 * 按可靠性顺序取凭据。
 *
 * 全部失败时抛 {@link TabbitAuthError}。
 */
export async function resolveTabbitCredential(region = 'cn') {
  const attempts = []
  const edition = region === 'global' ? 'global' : 'cn'

  // 国际版有独立的环境变量，避免两个版本互相覆盖。
  const envPrefix = edition === 'global' ? 'TABBIT_GLOBAL_' : 'TABBIT_'
  const envToken = process.env[`${envPrefix}TOKEN`]
  const envUser = process.env[`${envPrefix}USER_ID`]
  if (envToken !== undefined && envToken.length > 0 && envUser !== undefined && envUser.length > 0) {
    return { token: envToken, userId: envUser, source: 'env', region: edition }
  }
  attempts.push(`env: ${envPrefix}TOKEN / ${envPrefix}USER_ID are not both set`)

  try {
    const cred = await readFromCookieDb(edition)
    return { ...cred, region: edition }
  } catch (error) {
    attempts.push(`cookie-db: ${error instanceof Error ? error.message : String(error)}`)
  }

  try {
    const cred = readFromCli(edition)
    return { ...cred, region: edition }
  } catch (error) {
    attempts.push(`cli: ${error instanceof Error ? error.message : String(error)}`)
  }

  throw new TabbitAuthError(
    'no Tabbit sign-in could be resolved; sign in to Tabbit in the browser, or set TABBIT_TOKEN and TABBIT_USER_ID',
    attempts,
  )
}
