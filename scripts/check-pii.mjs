#!/usr/bin/env node
/**
 * 发布前脱敏检查：仓库里不允许出现任何能反查到个人、账号或机器的真值。
 *
 * 命中即视为失败（退出码 1），因为这类值一旦进 git 历史就很难彻底清掉。
 * 已知的假值（示例邮箱、全零 UUID、占位符）白名单放行。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, extname } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const SKIP_DIRS = new Set(['node_modules', '.git', '.pnpm', 'dist'])
const SKIP_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.zip', '.tgz'])
const TEXT_EXT = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.json', '.md', '.yml', '.yaml',
  '.txt', '.svg', '.sh', '.ps1', '.html', '.css', '',
])

/** 每一项：一个真值模式 + 为什么它不能出现在仓库里。 */
const RULES = [
  { name: 'windows-user-path', re: /[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\/g, why: '暴露本机用户名' },
  { name: 'unix-home-path', re: /\/home\/[a-z0-9._-]+\//g, why: '暴露本机用户名' },
  { name: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, why: '个人邮箱' },
  { name: 'cn-mobile', re: /\b1[3-9]\d{9}\b/g, why: '手机号' },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}/g, why: 'JWT 凭据' },
  { name: 'uuid-v4', re: /\b[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\b/g, why: '可能是真实账号/房间 ID' },
  { name: 'token-literal', re: /\b(?:token|secret|api[_-]?key|password|passwd)\b\s*[:=]\s*["'][A-Za-z0-9_\-.]{16,}["']/gi, why: '硬编码凭据' },
  { name: 'bearer', re: /bearer\s+[A-Za-z0-9_\-.=]{16,}/gi, why: '硬编码 bearer token' },
  { name: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g, why: '私钥' },
]

/** 明确安全的占位符。 */
const ALLOW = [
  /00000000-0000-0000-0000-000000000000/,
  /someone@example\.com/i,
  /you@example\.com/i,
  /user@example\.com/i,
  /placeholder/i,
  /<[^>]*>/,
  /your[-_]?(?:token|key|id)/i,
  /x{8,}/i,
]

const findings = []

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) { walk(full); continue }
    const ext = extname(entry).toLowerCase()
    if (SKIP_EXT.has(ext) || !TEXT_EXT.has(ext)) continue
    if (st.size > 2 * 1024 * 1024) continue

    let text
    try { text = readFileSync(full, 'utf8') } catch { continue }
    const rel = relative(ROOT, full).replaceAll('\\', '/')
    // 本脚本自己包含规则字面量，跳过。
    if (rel === 'scripts/check-pii.mjs') continue

    for (const rule of RULES) {
      rule.re.lastIndex = 0
      let m
      while ((m = rule.re.exec(text)) !== null) {
        const value = m[0]
        if (ALLOW.some(a => a.test(value))) continue
        const line = text.slice(0, m.index).split('\n').length
        findings.push({ file: rel, line, rule: rule.name, why: rule.why, value: value.slice(0, 60) })
      }
    }
  }
}

walk(ROOT)

if (findings.length === 0) {
  console.log('PASS  no personal or credential values found')
  process.exit(0)
}

console.error(`FAIL  ${findings.length} finding(s):\n`)
for (const f of findings) {
  console.error(`  ${f.file}:${f.line}  [${f.rule}] ${f.why}`)
  console.error(`      ${f.value}`)
}
console.error('\nFix these before committing: replace with a placeholder or read the value at runtime.')
process.exit(1)
