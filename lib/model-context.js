/**
 * 模型上下文长度。
 *
 * Tabbit 的目录里对多数模型**没有**明确的上下文长度字段，只有少数模型在说明
 * 文本里写了。早期版本把所有模型一律当 100K，导致长会话被过早压缩。
 *
 * 这里的策略按可信度排序：
 *
 *   1. 目录里的结构化字段（`context_length` / `max_context_tokens` 等）——最可靠。
 *   2. 模型说明文本里的明确数字（例如 "1M context"）——次可靠。
 *   3. 保守默认值——不确定时不夸大，避免 DSH 以为能放更多而实际被上游截断。
 *
 * **不**按其他厂商同名模型的版本猜容量：GLM-5.3-FlashX 没公布长度，就不能拿
 * GLM-5.3 的长度顶替。
 *
 * @module dsh-connect-tabbit/model-context
 */

/** 无任何声明时的保守默认。 */
export const CONSERVATIVE_CONTEXT = 128_000

/** 目录里可能承载上下文长度的字段名，按优先级排列。 */
const STRUCTURED_FIELDS = [
  'context_length',
  'contextLength',
  'max_context_tokens',
  'maxContextTokens',
  'max_input_tokens',
  'maxInputTokens',
  'context_window',
  'contextWindow',
]

/**
 * 从说明文本里抽长度。
 *
 * 上游的实际写法很随意，实测见过这些形态：
 *   - `a 1M-token context window`          ← 连字符分隔（最常见）
 *   - `natively supporting a 1M context`   ← 空格分隔
 *   - `up to 200K tokens`
 *   - `128,000 token`
 * 所以数字和 context/token 之间允许夹标点与连字符，词序也不固定。
 */
function fromText(text) {
  if (typeof text !== 'string' || text.length === 0) return undefined

  // 数字（可带 K/M 单位与千分位），后面允许夹空格/连字符，再跟
  // token / tokens / context / window —— 这些词谁先谁后都接受。
  const forward = /(\d{1,3}(?:[,.]\d{3})+|\d+(?:\.\d+)?)\s*([KkMm])?\s*[-\s]?\s*(?:tokens?|context|window)/i.exec(text)
  const match = forward
  if (match === null) return undefined

  const digits = match[1].replace(/[,.]/g, '')
  let value = Number(digits)
  if (!Number.isFinite(value) || value <= 0) return undefined

  const unit = match[2]?.toUpperCase()
  if (unit === 'K') value *= 1_000
  else if (unit === 'M') value *= 1_000_000

  // 太小的数字多半是输出上限或别的东西，不当上下文长度。
  if (value < 8_000) return undefined
  return Math.round(value)
}

/**
 * 求一个模型的上下文长度。
 *
 * @param entry - 上游目录项。
 * @param fallback - 都没声明时的默认值。
 * @returns `{contextWindow, source}`，source 用于设置面板的悬浮说明。
 */
export function modelContext(entry, fallback = CONSERVATIVE_CONTEXT) {
  if (entry !== null && typeof entry === 'object') {
    for (const field of STRUCTURED_FIELDS) {
      const value = entry[field]
      if (typeof value === 'number' && Number.isFinite(value) && value >= 8_000) {
        return { contextWindow: value, source: 'upstream' }
      }
    }
    // 说明文本：description / description_zh / summary 都试一遍。
    for (const field of ['description', 'description_zh', 'summary', 'remark']) {
      const value = fromText(entry[field])
      if (value !== undefined) return { contextWindow: value, source: 'declared' }
    }
  }
  return { contextWindow: fallback, source: 'default' }
}

/** 给设置面板用的展示文本。 */
export function describeContext(result) {
  const size = result.contextWindow >= 1_000_000
    ? `${(result.contextWindow / 1_000_000).toFixed(result.contextWindow % 1_000_000 === 0 ? 0 : 1)}M`
    : `${Math.round(result.contextWindow / 1_000)}K`
  switch (result.source) {
    case 'upstream': return `${size}（上游明确声明）`
    case 'declared': return `${size}（模型说明中声明）`
    default: return `${size}（保守默认）`
  }
}
