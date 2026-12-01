/**
 * Tabbit 模型 for DeepSeek Harness.
 *
 * 把本机已登录的 Tabbit 模型接入 DSH 的模型选择器。复用 Tabbit 浏览器里
 * 已有的登录态 —— 不启动额外的 OAuth 流程，也不要用户粘贴 API key。
 *
 * 装配顺序（顺序本身是契约的一部分）：
 *   1. 注册适配器路由 —— 必须早于第一次 `listModels`，否则选择器是空的；
 *   2. 注册可配置提供者目录 —— 让插件出现在「模型」设置页；
 *   3. 注册模型发现 —— 支持设置页的「从端点拉取模型」；
 *   4. 异步刷新上游目录，拿到真实模型与倍率后广播 `llm/models-updated`。
 *
 * `apply` 必须是同步函数：Cordis 不 await 插件 `apply` 的返回值，异步工作
 * 只能挂在 `apply` 内部自己推进。
 *
 * @module dsh-connect-tabbit
 */

import { resolveTabbitCredential } from './lib/auth.js'
import { createTabbitAdapter, TABBIT_PROVIDER, TABBIT_PROVIDER_NAME } from './lib/adapter.js'
import { fetchModels, fetchUsage } from './lib/protocol.js'
import { objectSchema } from './lib/schema.js'
import { modelContext, CONSERVATIVE_CONTEXT } from './lib/model-context.js'
import { usageSummary } from './lib/token-usage.js'
import { AccountPool } from './lib/account-pool.js'
import { readCheckin, performCheckin } from './lib/checkin.js'

/** 稳定的 Cordis 插件名。 */
export const name = 'dsh-connect-tabbit'

/** 提供者注册前必须先就绪的服务。 */
export const inject = ['llm']

/** 目录刷新间隔：10 分钟。 */
const CATALOG_TTL_MS = 10 * 60 * 1000

/** 用量读数缓存：1 分钟。 */
const USAGE_TTL_MS = 60 * 1000

/** 刷新失败后的重试下限，避免每次请求都去打上游。 */
const FAILURE_BACKOFF_MS = 60 * 1000

/**
 * 插件配置。
 *
 * 用 {@link objectSchema} 而不是裸对象：Cordis 加载器会无条件对 `Config` 调用
 * `['~standard'].validate`，裸对象会在激活时报
 * `Cannot read properties of undefined (reading 'validate')`。
 */
export const Config = objectSchema({
  /** 是否接入 Tabbit。关掉等价于卸载路由。 */
  enabled: true,
  /** 是否提供只读的积分用量读数。 */
  showUsage: true,
  /**
   * 版本：`cn`（web.tabbit.com）或 `global`（web.tabbit.ai）。
   * 两者账号不通用，选错了会一直认证失败。
   */
  region: 'cn',
  /**
   * 账号池开关。开启后失败会自动换号重试。
   * 默认关：换号意味着对话可能在另一个账号上继续，该由用户决定。
   */
  accountPool: false,
})

/**
 * 插件入口。
 *
 * @param ctx - Cordis 上下文。
 * @param config - 插件配置。
 */
export function apply(ctx, config = {}) {
  // 设置命名空间必须是 Loader 条目 id —— 宿主按字符串精确匹配，用别的值会让
  // 提供者「看起来注册成功、实际读作未配置」。
  const entryId = ctx?.fiber?.entry?.options?.id
  const settingsNs = typeof entryId === 'string' && entryId.length > 0 ? entryId : name

  const logger = ctx?.logger
  const state = { models: [], modelsFetchedAt: 0, usageFetchedAt: 0 }

  /** 版本标识。国内版与国际版账号不通用，必须各自成池。 */
  const region = config.region ?? 'cn'

  /** 账号池。即使开关关掉也实例化：账号管理接口要能列已保存的账号。 */
  const pool = new AccountPool(region)

  /**
   * 取凭据。
   *
   * 两条路径：
   *
   * - **池开**（`accountPool: true`）且有可用账号：从池里按健康度挑一个。
   *   这样上游拒绝某个账号时会自动换号，而不是把一次可恢复的账号问题
   *   变成用户的失败。
   * - **否则**：走本机浏览器登录态（env → cookie 库 → tabbit-cli），
   *   结果带失败缓存，重新登录后由 `loader/volatile-update` 清掉。
   *
   * 池里的账号全在冷却时**回落到本机登录态**，而不是直接报错：冷却只是
   * 暂时的，用户此刻仍可能正常对话。
   */
  const credential = async () => {
    if (config.accountPool === true && pool.size > 0) {
      const picked = pool.pick(new Set())
      if (picked !== undefined) return AccountPool.asCredential(picked)
      // 全在冷却：记一笔并回落到本机登录态。
      logger?.warn?.('tabbit: every pooled account is cooling down; falling back to the local sign-in')
    }

    if (state.credential !== undefined) return state.credential
    if (state.credentialError !== undefined) throw new Error(state.credentialError)
    try {
      const resolved = await resolveTabbitCredential(region)
      state.credential = resolved
      logger?.info?.(`tabbit: signed in through ${resolved.source}`)
      return resolved
    } catch (error) {
      state.credentialError = error instanceof Error ? error.message : String(error)
      throw error
    }
  }

  /**
   * 把一轮结果回报给账号池，维护健康度。
   *
   * 只在上游**账号级**失败时记失败：输入超限、格式错误、空回复都不是账号
   * 的问题，把它们算进去会让好账号被误冷却。
   */
  const reportToPool = (cred, ok, error) => {
    if (config.accountPool !== true || pool.size === 0) return
    const userId = cred?.userId
    if (typeof userId !== 'string') return
    if (ok) {
      pool.markSuccess(userId)
      return
    }
    const accountScoped = error?.status === 401 || error?.status === 403 || error?.status === 429
    if (accountScoped) pool.markFailure(userId)
  }

  /** 刷新模型目录。失败不清空已有目录 —— 陈旧目录比空目录有用。 */
  const refreshCatalog = async () => {
    try {
      const cred = await credential()
      const all = await fetchModels(cred)
      if (all.length === 0) throw new Error('Tabbit reported no models')

      /**
       * 暴露上游**全部**模型，不做过滤。
       *
       * 曾经只暴露 `display_multiplier === 0` 的免费档，理由是「付费模型烧额度」。
       * 那个理由**是错的**：逐档实测同一条问题，×0.2 / ×0.6 / ×1.5 的实际消耗
       * 都是 0.37–0.38%，倍率并不决定消耗。真正的成本来自每轮的思考 token，
       * 与模型档位无关。
       *
       * 所以这里恢复完整列表，让用户按需要选（不同模型能力不同：GLM 有视觉、
       * Kimi 有 1M 上下文、Default 不消耗）。倍率仍作为 badge 展示，作为
       * 提示而非限制。
       */
      state.models = all
      state.modelsFetchedAt = Date.now()
      state.modelsError = undefined
      // 广播给 GUI：不广播的话选择器要等到下次重载才看到模型。
      ctx.emit?.('llm/models-updated', TABBIT_PROVIDER)
      logger?.info?.(`tabbit: catalog refreshed with ${all.length} models`)
    } catch (error) {
      state.modelsError = error instanceof Error ? error.message : String(error)
      state.modelsFetchedAt = Date.now()
      logger?.warn?.(`tabbit: catalog refresh failed — ${state.modelsError}`)
    }
  }

  /**
   * 取用量快照给适配器用（429 时区分「窗口限流」和「额度真耗尽」）。
   * 带短缓存，避免每次 429 都多打一次上游。
   */
  const usageForAdapter = async () => {
    const now = Date.now()
    if (state.usage !== undefined && now - state.usageFetchedAt < USAGE_TTL_MS) return state.usage
    const usage = await fetchUsage(await credential())
    state.usage = usage
    state.usageFetchedAt = now
    return usage
  }

  const adapter = createTabbitAdapter({
    credential,
    models: () => state.models,
    usage: usageForAdapter,
    // 版本标识：cn / global。用于 Token 账本的地区分文件。
    region: config.region ?? 'cn',
    // 把每轮结果回报给账号池，维护健康度（池关闭时是空操作）。
    report: reportToPool,
    // 把每轮实际发送规模记进日志。Tabbit 按输入 token 计费，「一次扣 3.84%」
    // 这类问题只能靠真实数字定位。
    trace: info => {
      logger?.info?.(
        `tabbit: sent ${info.sentChars} chars `
        + `(${info.sentMessages}/${info.totalMessages} messages, system ${info.systemChars}, `
        + `${info.reusedRoom ? 'reused room' : 'new room'})`,
      )
      state.lastSend = info
    },
  })

  // 1) 适配器路由。
  const releaseAdapter = ctx.llm.registerAdapter([TABBIT_PROVIDER], adapter)

  // 2) 可配置提供者目录：让提供者出现在「模型」设置页。
  const releaseDirectory = ctx.llm.registerConfigurableProviders([
    {
      provider: TABBIT_PROVIDER,
      displayName: TABBIT_PROVIDER_NAME,
      settingsNs,
      settingsPath: [],
      declared: false,
      defaultBaseURL: 'https://web.tabbit.com',
    },
  ])

  // 3) 模型发现：设置页点「拉取模型」时用它。
  ctx.llm.registerModelDiscovery(settingsNs, async () => {
    const cred = await credential()
    const models = await fetchModels(cred)
    return models.map(model => ({
      id: model.key,
      name: model.name,
      inputModalities: model.supportsImages ? ['text', 'image'] : ['text'],
    }))
  })

  // 4) 顺序释放，避免热重载时路由先空一帧。
  ctx.effect?.(() => () => {
    releaseDirectory()
    releaseAdapter()
  })

  // 首次目录刷新；`apply` 保持同步，异步挂在后面。
  void refreshCatalog()

  // 定时刷新，并在失效时按退避重试。
  const timer = setInterval(() => {
    const age = Date.now() - state.modelsFetchedAt
    const due = state.modelsError === undefined ? age >= CATALOG_TTL_MS : age >= FAILURE_BACKOFF_MS
    if (due) void refreshCatalog()
  }, 60_000)
  timer.unref?.()
  ctx.effect?.(() => () => clearInterval(timer))

  // 只读状态路由：宿主暴露 webServer 时才挂，用于诊断与积分读数。
  // 用 `resource` 形式（返回 Fetch Response），而不是 `handler`
  // （自己接管 req/res 的生命周期）—— 这里只是一次查询，不该关心响应头。
  ctx.inject?.(['webServer'], wctx => {
    const unregister = wctx.webServer.register({
      kind: 'exact',
      path: `/plugins/${name}/status`,
      resource: async () => {
        const now = Date.now()
        if (config.showUsage !== false && now - state.usageFetchedAt >= USAGE_TTL_MS) {
          try {
            state.usage = await fetchUsage(await credential())
            state.usageFetchedAt = now
          } catch {
            /* 用量是只读装饰，取不到不影响对话 */
          }
        }
        const body = {
          ok: true,
          provider: TABBIT_PROVIDER,
          credential: state.credential === undefined ? null : { source: state.credential.source },
          credentialError: state.credentialError ?? null,
          models: state.models.map(model => {
            const context = modelContext(model.raw ?? model, CONSERVATIVE_CONTEXT)
            return {
              key: model.key,
              name: model.name,
              multiplier: model.multiplier,
              supportsImages: model.supportsImages,
              supportsTools: model.supportsTools,
              contextWindow: context.contextWindow,
              contextSource: context.source,
            }
          }),
          modelsError: state.modelsError ?? null,
          usage: state.usage ?? null,
          // 本地 Token 估算账本：来源标 official / estimated / mixed，
          // 绝不把它当成官方账单。
          tokenUsage: usageSummary(region),
          // 账号池快照：token 已打码，只留标签与健康度。
          accounts: pool.snapshot(),
          accountPoolEnabled: config.accountPool === true,
          // 最近一轮实际发送的规模，用于诊断用量异常。
          lastSend: state.lastSend ?? null,
        }
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
        })
      },
    })
    wctx.effect?.(() => unregister)

    /**
     * 账号池管理。
     *
     * 用 `handler` 而不是 `resource`：`resource` 形式在宿主里**只支持 GET/HEAD**
     * （`readResource` 对其它方法直接回 405 Allow: GET, HEAD），注册时给的
     * `methods` 字段也不被读取。需要 POST 就只能自己接管 req/res。
     */
    const unregisterAccounts = wctx.webServer.register({
      kind: 'exact',
      path: `/plugins/${name}/accounts`,
      handler: async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://x')
        const action = url.searchParams.get('action') ?? 'list'
        const send = (body, status = 200) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        try {
          if (action === 'list') {
            return send({ ok: true, region, enabled: config.accountPool === true, accounts: pool.snapshot() })
          }
          if (action === 'add') {
            const cred = await credential()
            const result = pool.add(cred)
            return send({ ok: true, result, accounts: pool.snapshot() })
          }
          if (action === 'remove') {
            const userId = url.searchParams.get('userId')
            if (userId === null || userId.length === 0) return send({ ok: false, error: '缺少 userId' }, 400)
            return send({ ok: true, removed: pool.remove(userId), accounts: pool.snapshot() })
          }
          if (action === 'clear') {
            pool.clear()
            return send({ ok: true, accounts: [] })
          }
          return send({ ok: false, error: `未知操作：${action}` }, 400)
        } catch (error) {
          return send({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
        }
      },
    })
    wctx.effect?.(() => unregisterAccounts)

    const unregisterCheckin = wctx.webServer.register({
      kind: 'exact',
      path: `/plugins/${name}/checkin`,
      handler: async (req, res) => {
        const send = (body, status = 200) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(body))
        }
        try {
          const cred = await credential()
          if ((req.method ?? 'GET').toUpperCase() === 'GET') {
            const info = await readCheckin(cred)
            return send({ ok: true, ...info })
          }
          const result = await performCheckin(cred)
          return send({ ok: true, ...result })
        } catch (error) {
          return send({ ok: false, error: error instanceof Error ? error.message : String(error) }, 500)
        }
      },
    })
    wctx.effect?.(() => unregisterCheckin)
  })

  // 配置保存后重新读凭据，让「刚登录过 Tabbit」无需重载插件即可生效。
  ctx.on?.('loader/volatile-update', () => {
    state.credential = undefined
    state.credentialError = undefined
    void refreshCatalog()
  })
}
