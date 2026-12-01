/**
 * 多账号池。
 *
 * Tabbit 的账号有独立的额度与限流窗口：一个账号被限流，另一个往往还能用。
 * 账号池让插件在失败时**自动换号重试**，而不是把一次可恢复的上游限制
 * 直接变成用户的失败。
 *
 * 设计取舍：
 *
 * - **严格隔离**：国内版与国际版各一个池。它们的凭据互不通用，混池必然失败。
 * - **健康度优先**：优先选未冷却、成功率高的账号；连续失败的账号先冷却。
 * - **不全自动**：池默认关闭。自动换号意味着对话可能在另一个账号上继续，
 *   这属于该由用户决定的事，不该插件替他做主。
 *
 * 账号持久化到 `$DSH_HOME/plugins/dsh-connect-tabbit/accounts-<region>.json`。
 * **只存凭据本身**（登录态就是凭据），不存对话内容。
 *
 * @module dsh-connect-tabbit/account-pool
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'

/** 一个账号连续失败几次后进入冷却。 */
const FAILURE_THRESHOLD = 2

/** 冷却时长：5 分钟。足够跨过上游的短时窗口。 */
const COOLDOWN_MS = 5 * 60 * 1000

function poolRoot() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'plugins', 'dsh-connect-tabbit')
}

function poolPath(region) {
  const safe = String(region).replace(/[^a-z0-9_-]/gi, '')
  return join(poolRoot(), `accounts-${safe}.json`)
}

/**
 * 账号池。
 *
 * 每个账号记 `{id, token, userId, source, label, addedAt, failures, cooldownUntil, lastUsedAt}`。
 * `token` / `userId` 就是登录态，等同密码——只落本地文件，永不外传。
 */
export class AccountPool {
  constructor(region) {
    this.region = region
    this.accounts = []
    this.cursor = 0
    this.load()
  }

  load() {
    try {
      const path = poolPath(this.region)
      if (!existsSync(path)) { this.accounts = []; return }
      const raw = JSON.parse(readFileSync(path, 'utf8'))
      this.accounts = Array.isArray(raw.accounts) ? raw.accounts.filter(a => typeof a?.token === 'string') : []
    } catch {
      this.accounts = []
    }
  }

  save() {
    try {
      const path = poolPath(this.region)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, JSON.stringify({ region: this.region, accounts: this.accounts }, null, 2), 'utf8')
    } catch { /* 存不进去不该阻断对话 */ }
  }

  /** 池里有多少可用账号。 */
  get size() { return this.accounts.length }

  /**
   * 加一个账号。同一个 userId 视为同一账号：更新凭据但保留健康度。
   *
   * @returns 新增还是更新。
   */
  add(credential, label) {
    const existing = this.accounts.find(a => a.userId === credential.userId)
    if (existing !== undefined) {
      existing.token = credential.token
      existing.source = credential.source
      if (label !== undefined) existing.label = label
      this.save()
      return 'updated'
    }
    this.accounts.push({
      id: `acc_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
      token: credential.token,
      userId: credential.userId,
      source: credential.source,
      label: label ?? `${credential.source}-${credential.userId.slice(0, 8)}`,
      addedAt: new Date().toISOString(),
      failures: 0,
      cooldownUntil: 0,
      lastUsedAt: 0,
      requests: 0,
      successes: 0,
    })
    this.save()
    return 'added'
  }

  remove(userId) {
    const before = this.accounts.length
    this.accounts = this.accounts.filter(a => a.userId !== userId)
    if (this.accounts.length !== before) this.save()
    return this.accounts.length !== before
  }

  /** 清空（退出所有账号）。 */
  clear() {
    this.accounts = []
    try { unlinkSync(poolPath(this.region)) } catch { /* 文件本来就不存在 */ }
  }

  /**
   * 挑一个可用账号。
   *
   * 排序：未冷却优先 → 剩余冷却短的优先 → 失败次数少的优先 → 最久没用过的优先。
   * 这样既能跳过坏账号，又不会一直压着同一个账号打。
   *
   * @param exclude - 已经试过的 userId 集合。
   * @returns 可用账号，或 undefined（全都在冷却）。
   */
  pick(exclude = new Set()) {
    const now = Date.now()
    const usable = this.accounts.filter(a => !exclude.has(a.userId) && (a.cooldownUntil ?? 0) <= now)
    if (usable.length === 0) return undefined

    usable.sort((a, b) => {
      const cd = (a.cooldownUntil ?? 0) - (b.cooldownUntil ?? 0)
      if (cd !== 0) return cd
      const f = (a.failures ?? 0) - (b.failures ?? 0)
      if (f !== 0) return f
      return (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0)
    })

    const chosen = usable[0]
    chosen.lastUsedAt = now
    chosen.requests = (chosen.requests ?? 0) + 1
    this.save()
    return chosen
  }

  /** 记一次成功：清掉失败计数与冷却。 */
  markSuccess(userId) {
    const a = this.accounts.find(x => x.userId === userId)
    if (a === undefined) return
    a.failures = 0
    a.cooldownUntil = 0
    a.successes = (a.successes ?? 0) + 1
    this.save()
  }

  /** 记一次失败：达到阈值就进冷却。 */
  markFailure(userId) {
    const a = this.accounts.find(x => x.userId === userId)
    if (a === undefined) return
    a.failures = (a.failures ?? 0) + 1
    if (a.failures >= FAILURE_THRESHOLD) {
      a.cooldownUntil = Date.now() + COOLDOWN_MS
      a.failures = 0
    }
    this.save()
  }

  /** 给设置面板看的只读快照（token 打码）。 */
  snapshot() {
    const now = Date.now()
    return this.accounts.map(a => ({
      id: a.id,
      label: a.label,
      userIdMasked: `${a.userId.slice(0, 4)}…${a.userId.slice(-4)}`,
      source: a.source,
      requests: a.requests ?? 0,
      successes: a.successes ?? 0,
      cooling: (a.cooldownUntil ?? 0) > now,
      cooldownSeconds: Math.max(0, Math.ceil(((a.cooldownUntil ?? 0) - now) / 1000)),
    }))
  }

  /** 把某个账号转成适配器要的凭据形状。 */
  static asCredential(account) {
    return { token: account.token, userId: account.userId, source: `pool:${account.source}` }
  }
}
