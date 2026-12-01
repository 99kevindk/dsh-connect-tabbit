/**
 * Token 用量统计。
 *
 * Tabbit 的 `run_completed` 事件**不带** token 用量，官方也没有提供计费口径的
 * token 数。所以这里做两件事：
 *
 *   1. **官方回传值优先**：上游若在事件里给了 usage 字段，原样使用并标记来源。
 *   2. **本地估算兜底**：拿不到官方值时按字符估算，并明确标记 `estimated`。
 *
 * 估算**不进 DSH 的货币账本**：它不是官方结算值，标成金额会误导。它只用来回答
 * 「这轮大概花了多少」这个运维问题。
 *
 * 计数持久化到 `$DSH_HOME/plugins/dsh-connect-tabbit/token-usage-<region>.json`，
 * 只存计数与模型名等元数据，**不存正文、不存凭据**。
 *
 * @module dsh-connect-tabbit/token-usage
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'

/**
 * 按字符估算 token 数。
 *
 * 中日韩字符约 1 字 1 token，其他文本约 4 字符 1 token。这是**粗略估计**，
 * 不同分词器差异可达 30%，所以调用方必须把它标成估算值。
 */
export function estimateTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0
  let cjk = 0
  let other = 0
  for (const ch of text) {
    const code = ch.codePointAt(0)
    // CJK 统一表意文字、扩展 A、假名、谚文、全角标点
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk++
    } else {
      other++
    }
  }
  return Math.ceil(cjk + other / 4)
}

/** 用量账本的根目录。 */
function usageRoot() {
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'plugins', 'dsh-connect-tabbit')
}

/** 一个地区的账本文件路径。 */
function usagePath(region) {
  const safe = String(region).replace(/[^a-z0-9_-]/gi, '')
  return join(usageRoot(), `token-usage-${safe}.json`)
}

/**
 * 读取累计账本。文件不存在或损坏时返回空账本（不抛错：统计失败不该阻断对话）。
 */
export function readLedger(region) {
  const path = usagePath(region)
  if (!existsSync(path)) {
    return { region, requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, estimated: 0, official: 0, recent: [] }
  }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    return {
      region,
      requests: Number(raw.requests) || 0,
      inputTokens: Number(raw.inputTokens) || 0,
      outputTokens: Number(raw.outputTokens) || 0,
      reasoningTokens: Number(raw.reasoningTokens) || 0,
      estimated: Number(raw.estimated) || 0,
      official: Number(raw.official) || 0,
      recent: Array.isArray(raw.recent) ? raw.recent.slice(-20) : [],
    }
  } catch {
    return { region, requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, estimated: 0, official: 0, recent: [] }
  }
}

/**
 * 记一笔请求。
 *
 * @param region - 地区标识（cn / global）。
 * @param entry - `{model, inputChars, outputChars, reasoningChars, usage?, status}`。
 *   `usage` 是上游回传的官方计数（若有）。
 * @returns 更新后的账本。
 */
export function recordUsage(region, entry) {
  const ledger = readLedger(region)

  const official = entry.usage !== undefined && entry.usage !== null
  const inputTokens = official && typeof entry.usage.prompt_tokens === 'number'
    ? entry.usage.prompt_tokens
    : estimateTokens(entry.inputText ?? '')
  // 输出优先用正文估算；没有正文时退到字符数/4（至少让计数非零）。
  const outputTokens = official && typeof entry.usage.completion_tokens === 'number'
    ? entry.usage.completion_tokens
    : typeof entry.outputText === 'string' && entry.outputText.length > 0
      ? estimateTokens(entry.outputText)
      : Math.ceil((entry.outputChars ?? 0) / 4)
  const reasoningTokens = typeof entry.reasoningText === 'string' && entry.reasoningText.length > 0
    ? estimateTokens(entry.reasoningText)
    : Math.ceil((entry.reasoningChars ?? 0) / 4)

  ledger.requests += 1
  ledger.inputTokens += inputTokens
  ledger.outputTokens += outputTokens
  ledger.reasoningTokens += reasoningTokens
  if (official) ledger.official += 1
  else ledger.estimated += 1

  ledger.recent.push({
    at: new Date().toISOString(),
    model: String(entry.model ?? 'unknown'),
    status: String(entry.status ?? 'success'),
    inputTokens,
    outputTokens,
    reasoningTokens,
    source: official ? 'official' : 'estimated',
  })
  ledger.recent = ledger.recent.slice(-20)

  try {
    mkdirSync(dirname(usagePath(region)), { recursive: true })
    writeFileSync(usagePath(region), JSON.stringify(ledger, null, 2), 'utf8')
  } catch { /* 写不进去就算了：统计不该让对话失败 */ }

  return ledger
}

/** 给状态路由用的摘要。 */
export function usageSummary(region) {
  const l = readLedger(region)
  return {
    requests: l.requests,
    inputTokens: l.inputTokens,
    outputTokens: l.outputTokens,
    reasoningTokens: l.reasoningTokens,
    totalTokens: l.inputTokens + l.outputTokens + l.reasoningTokens,
    source: l.official > 0 && l.estimated === 0 ? 'official' : l.official > 0 ? 'mixed' : 'estimated',
    officialCount: l.official,
    estimatedCount: l.estimated,
    recent: l.recent.slice(-5),
  }
}
