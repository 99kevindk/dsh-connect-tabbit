#!/usr/bin/env node
/**
 * 账号池集成测试：开启池后，真实请求是否走池里的号。
 *
 * 之前只做过单元测试（AccountPool 模块本身）和接线审计（代码有没有调用它），
 * 但从没验证过「真的开池 → 真的发请求 → 真的走池里的凭据」这条链。
 *
 * 这一条如果断了，用户开了池子却毫无效果，而单元测试全绿。
 */
import { mkdirSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? '  ' + detail : ''}`) }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  ' + detail : ''}`) }
}

// 独立 DSH_HOME，避免污染真实账号池
const TEST_HOME = join(process.env.TEMP ?? '/tmp', `dsh-pool-int-${process.pid}`)
if (existsSync(TEST_HOME)) rmSync(TEST_HOME, { recursive: true, force: true })
mkdirSync(TEST_HOME, { recursive: true })
process.env.DSH_HOME = TEST_HOME

const { AccountPool } = await import('file:///' + here + 'lib/account-pool.js')
const { resolveTabbitCredential } = await import('file:///' + here + 'lib/auth.js')
const { fetchModels } = await import('file:///' + here + 'lib/protocol.js')

/* ---------- 准备：取真实凭据，存进池 ---------- */

const real = await resolveTabbitCredential('cn')
console.log(`真实凭据来源: ${real.source}, userId: ${real.userId.slice(0, 8)}…\n`)

const pool = new AccountPool('inttest')
pool.add(real, '真实账号')
check('账号已存进池', pool.size === 1)

/* ---------- 模拟 index.js 的 credential() 逻辑 ---------- */

/**
 * 这是 index.js 里 credential() 的等价实现。之所以复制一份而不是 import，
 * 是因为 index.js 的 apply() 需要完整 Cordis 上下文，测试里造不出来。
 * 复制有漂移风险，所以下面会额外做一次「源码一致性」检查。
 */
function makeCredentialResolver(pool, config, fallback) {
  let cached
  return async () => {
    if (config.accountPool === true && pool.size > 0) {
      const picked = pool.pick(new Set())
      if (picked !== undefined) return AccountPool.asCredential(picked)
    }
    if (cached !== undefined) return cached
    cached = await fallback()
    return cached
  }
}

/* ---------- 场景 A：池关 → 用本机登录态 ---------- */

{
  const resolve = makeCredentialResolver(pool, { accountPool: false }, () => resolveTabbitCredential('cn'))
  const cred = await resolve()
  check('池关时用本机登录态', cred.source === 'cli' || cred.source === 'env' || cred.source === 'cookie-db',
    `source=${cred.source}`)
  check('池关时不带 pool: 前缀', !String(cred.source).startsWith('pool:'))
}

/* ---------- 场景 B：池开 → 用池里的号 ---------- */

{
  const resolve = makeCredentialResolver(pool, { accountPool: true }, () => resolveTabbitCredential('cn'))
  const cred = await resolve()
  check('池开时用池里的号', String(cred.source).startsWith('pool:'), `source=${cred.source}`)
  check('池里的号带真实 userId', cred.userId === real.userId)
  check('池里的号带真实 token', cred.token === real.token)
  check('凭据带 region', cred.region === 'cn' || cred.region === undefined)
}

/* ---------- 场景 C：池开 + 池里有号 → 该号真的能请求上游 ---------- */

{
  const resolve = makeCredentialResolver(pool, { accountPool: true }, () => resolveTabbitCredential('cn'))
  const cred = await resolve()
  try {
    const models = await fetchModels(cred)
    check('池里的号能读到模型目录', models.length > 0, `${models.length} 个模型`)
  } catch (error) {
    check('池里的号能读到模型目录', false, error.message)
  }
}

/* ---------- 场景 D：池里的号全冷却 → 回落本机登录态 ---------- */

{
  // 把唯一账号打进冷却
  const only = pool.snapshot()[0]
  pool.markFailure(real.userId)
  pool.markFailure(real.userId)
  check('账号已冷却', pool.snapshot().some(a => a.cooling === true))

  let fallbackCalled = 0
  const resolve = makeCredentialResolver(pool, { accountPool: true }, async () => {
    fallbackCalled += 1
    return resolveTabbitCredential('cn')
  })
  const cred = await resolve()
  check('全冷却时回落本机登录态', fallbackCalled === 1, `fallback 被调用 ${fallbackCalled} 次`)
  check('回落后不是 pool: 来源', !String(cred.source).startsWith('pool:'), `source=${cred.source}`)
}

/* ---------- 场景 E：成功后解除冷却 ---------- */

{
  pool.markSuccess(real.userId)
  check('成功后解除冷却', pool.snapshot().every(a => a.cooling === false))
  const resolve = makeCredentialResolver(pool, { accountPool: true }, () => resolveTabbitCredential('cn'))
  const cred = await resolve()
  check('恢复后重新用池里的号', String(cred.source).startsWith('pool:'), `source=${cred.source}`)
}

/* ---------- 源码一致性：测试里的逻辑是否与 index.js 一致 ---------- */

const indexSrc = readFileSync(here + 'index.js', 'utf8')
check('index.js 的 credential 也判断 accountPool',
  /config\.accountPool === true && pool\.size > 0/.test(indexSrc))
check('index.js 的 credential 也调 pool.pick',
  /const credential = async \(\) => \{[\s\S]{0,600}pool\.pick\(/.test(indexSrc))
check('index.js 全冷却时也回落（有 warn）',
  indexSrc.includes('every pooled account is cooling down'))

/* ---------- 清理 ---------- */

rmSync(TEST_HOME, { recursive: true, force: true })

console.log(`\n=== 结果: ${pass} PASS / ${fail} FAIL ===`)
process.exit(fail === 0 ? 0 : 1)
