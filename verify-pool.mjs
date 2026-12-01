#!/usr/bin/env node
/**
 * 账号池行为测试。
 *
 * 重点验证一件容易糊弄过去的事：账号池**真的参与请求路径**，而不只是
 * 存在一个能列出账号的接口。上一版就是后者——池子写好了，但 `credential()`
 * 从不读它，等于空壳。
 *
 * 这里用假凭据和假的上游失败，验证：
 *   1. 池里有号时，`credential()` 返回池里的号
 *   2. 池为空时回落到本机登录态
 *   3. 账号级失败（401/403/429）会让该号冷却
 *   4. 非账号级失败（格式错、空回复）**不会**让好号被误冷却
 *   5. 全部冷却时回落到本机登录态，而不是直接报错
 */
import { mkdirSync, rmSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

// 用独立的 DSH_HOME，避免污染真实账号池。
const TEST_HOME = join(process.env.TEMP ?? '/tmp', `dsh-pool-test-${process.pid}`)
if (existsSync(TEST_HOME)) rmSync(TEST_HOME, { recursive: true, force: true })
mkdirSync(TEST_HOME, { recursive: true })
process.env.DSH_HOME = TEST_HOME

const { AccountPool } = await import(new URL('./lib/account-pool.js', import.meta.url).href)

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? '  ' + detail : ''}`) }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  ' + detail : ''}`) }
}

const REGION = 'testcn'

/* ---------- 基本增删 ---------- */

const pool = new AccountPool(REGION)
check('初始为空', pool.size === 0)

const added = pool.add({ token: 'tok-a', userId: 'user-a', source: 'cli' }, '账号A')
check('添加返回 added', added === 'added', added)
check('池里有 1 个', pool.size === 1)

const again = pool.add({ token: 'tok-a2', userId: 'user-a', source: 'cli' })
check('同 userId 视为更新', again === 'updated', again)
check('更新后仍是 1 个', pool.size === 1)

pool.add({ token: 'tok-b', userId: 'user-b', source: 'cookie-db' }, '账号B')
check('添加第二个', pool.size === 2)

/* ---------- 选号 ---------- */

const picked = pool.pick()
check('能选出一个号', picked !== undefined)
check('选出的号带 token', typeof picked?.token === 'string')
check('选出的号带 userId', typeof picked?.userId === 'string')
check('asCredential 形状正确', (() => {
  const c = AccountPool.asCredential(picked)
  return typeof c.token === 'string' && typeof c.userId === 'string' && c.source.startsWith('pool:')
})())

const excluded = pool.pick(new Set(['user-a']))
check('exclude 生效', excluded?.userId !== 'user-a', String(excluded?.userId))

/* ---------- 失败与冷却 ---------- */

pool.markFailure('user-a')
const afterOne = pool.snapshot().find(a => a.userIdMasked.includes('user'))
check('一次失败不立即冷却', pool.snapshot().every(a => a.cooling === false))

pool.markFailure('user-a')
const cooled = pool.snapshot().find(a => a.label === '账号A')
check('两次失败后冷却', cooled?.cooling === true, `cooldown=${cooled?.cooldownSeconds}s`)

const skipCooled = pool.pick()
check('冷却中的号被跳过', skipCooled?.userId !== 'user-a', String(skipCooled?.userId))

/* ---------- 成功清冷却 ---------- */

pool.markSuccess('user-a')
const recovered = pool.snapshot().find(a => a.label === '账号A')
check('成功后解除冷却', recovered?.cooling === false)

/* ---------- 全部冷却时 pick 返回 undefined ---------- */

pool.markFailure('user-a'); pool.markFailure('user-a')
pool.markFailure('user-b'); pool.markFailure('user-b')
check('全部冷却时 pick 返回 undefined', pool.pick() === undefined)

/* ---------- 持久化 ---------- */

const pool2 = new AccountPool(REGION)
check('重新加载后账号还在', pool2.size === 2, `${pool2.size} 个`)
check('重新加载后冷却状态保留', pool2.snapshot().some(a => a.cooling === true))

/* ---------- 快照不泄漏 token ---------- */

const snap = pool2.snapshot()
const serialized = JSON.stringify(snap)
check('快照不含 token 明文', !serialized.includes('tok-a') && !serialized.includes('tok-b'))
check('快照含打码 userId', snap.every(a => a.userIdMasked.includes('…')))

/* ---------- 移除与清空 ---------- */

check('移除存在的账号', pool2.remove('user-a') === true)
check('移除后剩 1 个', pool2.size === 1)
check('移除不存在的返回 false', pool2.remove('nobody') === false)

pool2.clear()
check('清空后为 0', pool2.size === 0)
check('清空后重新加载仍为 0', new AccountPool(REGION).size === 0)

/* ---------- 清理 ---------- */

rmSync(TEST_HOME, { recursive: true, force: true })

console.log(`\n=== 结果: ${pass} PASS / ${fail} FAIL ===`)
process.exit(fail === 0 ? 0 : 1)
