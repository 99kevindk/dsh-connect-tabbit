/**
 * 极小的 Standard Schema 实现。
 *
 * Cordis 的加载器会无条件对插件 `Config` 调用
 * `runtime.Config['~standard'].validate(config)`（`cordis/lib/index.js:246`），
 * 所以 `Config` 必须是一个 Standard Schema，不能是普通对象。这个插件的配置只有
 * 两个布尔开关，为此引入 `@deepseek-ai/schemastery` 不划算 —— 那会给 profile
 * 增加一个 peer 依赖，而本插件的卖点之一就是零依赖即可加载。
 *
 * 这里只实现 `~standard` 那一份契约（`version` / `vendor` / `validate`），并
 * 刻意**不**提供 `toJSON`：宿主据此判断「这个插件没有可渲染的设置表单」，
 * 于是不会去尝试生成表单，功能仍按默认值运行。
 *
 * @module dsh-connect-tabbit/lib/schema
 */

/**
 * 构造一个极小的对象 schema。
 *
 * @param defaults - 每个字段的默认值；类型即字段类型（目前只用布尔）。
 * @returns 带 `~standard` 的 schema 对象。
 */
export function objectSchema(defaults) {
  const keys = Object.keys(defaults)

  return {
    /** Standard Schema 版本标识。 */
    '~standard': {
      version: 1,
      vendor: 'dsh-connect-tabbit',
      /**
       * 校验并补全默认值。
       *
       * 未知字段一律丢弃：配置里残留的旧键不该带进运行时状态。类型不符时给出
       * 具体字段名，让用户能直接改对，而不是收到一句「配置无效」。
       *
       * @param value - 待校验的配置。
       * @returns `{ value }` 或 `{ issues }`。
       */
      validate(value) {
        const input = value == null ? {} : value
        if (typeof input !== 'object' || Array.isArray(input)) {
          return { issues: [{ message: 'configuration must be an object' }] }
        }

        const result = {}
        const issues = []
        for (const key of keys) {
          const candidate = input[key]
          if (candidate === undefined) {
            result[key] = defaults[key]
            continue
          }
          if (typeof candidate !== typeof defaults[key]) {
            issues.push({ message: `"${key}" must be a ${typeof defaults[key]}`, path: [key] })
            continue
          }
          result[key] = candidate
        }

        return issues.length > 0 ? { issues } : { value: result }
      },
    },
  }
}
