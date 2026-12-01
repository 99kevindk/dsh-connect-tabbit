/**
 * dsh-connect-tabbit 的 Web 设置卡片（client bundle）。
 *
 * 在浏览器里跑，通过 `window.__ModuleLoader__` 注册到宿主的 slot。
 * 只做展示与显式动作，不碰凭据本身。
 *
 * 数据来自插件自己挂的只读路由：
 *   GET  /plugins/dsh-connect-tabbit/status     登录、模型、用量、Token、账号池
 *   GET  /plugins/dsh-connect-tabbit/checkin    签到状态
 *   POST /plugins/dsh-connect-tabbit/checkin    执行签到
 *   POST /plugins/dsh-connect-tabbit/accounts?action=add|clear
 *
 * 这一页可能被截图分享，所以**不显示 token**，userId 也已打码。
 */
window.__ModuleLoader__.load({
  id: 'dsh-connect-tabbit',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const ROUTE = '/plugins/dsh-connect-tabbit'

    const styles = {
      wrap: { padding: '4px 0', maxWidth: 760 },
      title: { fontSize: 16, fontWeight: 600, marginBottom: 4 },
      sub: { fontSize: 12, opacity: 0.55, marginBottom: 14 },
      section: { marginTop: 18 },
      sectionTitle: {
        fontSize: 11, fontWeight: 600, opacity: 0.55, marginBottom: 6, letterSpacing: '.05em',
      },
      row: {
        display: 'flex', justifyContent: 'space-between', gap: 12, padding: '6px 0',
        borderBottom: '1px solid var(--border-subtle, rgba(128,128,128,.18))', fontSize: 13,
      },
      rowLabel: { opacity: 0.65 },
      rowValue: { fontWeight: 500, textAlign: 'right', wordBreak: 'break-all' },
      btn: {
        padding: '5px 12px', fontSize: 12, borderRadius: 6,
        border: '1px solid var(--border-subtle, rgba(128,128,128,.3))', background: 'transparent',
        color: 'inherit', cursor: 'pointer',
      },
      list: { maxHeight: 190, overflowY: 'auto', fontSize: 12, lineHeight: 1.75 },
    }

    function Row(props) {
      const color = props.tone === 'good' ? 'var(--color-success, #3fb950)'
        : props.tone === 'bad' ? 'var(--color-danger, #f85149)' : undefined
      return h('div', { style: styles.row },
        h('span', { style: styles.rowLabel }, props.label),
        h('span', { style: { ...styles.rowValue, ...(color ? { color } : {}) } }, String(props.value)))
    }

    function Section(props) {
      return h('div', { style: styles.section },
        h('div', { style: styles.sectionTitle }, props.title),
        props.children)
    }

    function Button(props) {
      return h('button', {
        type: 'button',
        onClick: props.onClick,
        disabled: props.disabled,
        style: { ...styles.btn, opacity: props.disabled ? 0.5 : 1, cursor: props.disabled ? 'default' : 'pointer' },
      }, props.children)
    }

    async function getJson(path) {
      try {
        const response = await fetch(path, { headers: { accept: 'application/json' } })
        if (!response.ok) return { error: `HTTP ${response.status}` }
        return await response.json()
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }

    async function post(path) {
      try {
        const response = await fetch(path, { method: 'POST', headers: { accept: 'application/json' } })
        return await response.json()
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }

    function TabbitCard() {
      const [status, setStatus] = React.useState(undefined)
      const [checkin, setCheckin] = React.useState(undefined)
      const [busy, setBusy] = React.useState(false)

      const refresh = React.useCallback(async () => {
        setStatus(await getJson(`${ROUTE}/status`))
      }, [])

      React.useEffect(() => {
        let alive = true
        void refresh()
        const timer = setInterval(() => { if (alive) void refresh() }, 15000)
        return () => { alive = false; clearInterval(timer) }
      }, [refresh])

      if (status === undefined) {
        return h('div', { style: { padding: 20, fontSize: 13, opacity: 0.6 } }, '正在读取 Tabbit 状态…')
      }
      if (status.error !== undefined) {
        return h('div', { style: { padding: 20, fontSize: 13, color: 'var(--color-danger, #f85149)' } },
          `读取失败：${status.error}`)
      }

      const credential = status.credential
      const signedIn = credential !== null && credential !== undefined
      const models = Array.isArray(status.models) ? status.models : []
      const usage = status.usage ?? undefined
      const tokens = status.tokenUsage ?? undefined
      const accounts = Array.isArray(status.accounts) ? status.accounts : []

      const act = async fn => {
        setBusy(true)
        try { await fn() } finally { setBusy(false) }
      }

      return h('div', { style: styles.wrap },
        h('div', { style: styles.title }, 'dsh-connect-tabbit'),
        h('div', { style: styles.sub }, '把本机已登录的 Tabbit 模型接入 DeepSeek Harness。'),

        h(Section, { title: '连接状态' },
          h(Row, { label: '登录', value: signedIn ? '已登录' : '未登录', tone: signedIn ? 'good' : 'bad' }),
          signedIn ? h(Row, { label: '凭据来源', value: credential.source }) : null,
          !signedIn && status.credentialError != null
            ? h(Row, { label: '原因', value: String(status.credentialError).slice(0, 180), tone: 'bad' })
            : null),

        h(Section, { title: '额度' },
          usage === undefined || usage === null
            ? h(Row, { label: '用量', value: '暂无读数' })
            : h('div', null,
                h(Row, { label: '会员等级', value: usage.memberLevel ?? '未知' }),
                h(Row, { label: '本期已用', value: usage.usagePercentage ?? '未知' }),
                h(Row, { label: '计费周期', value: `${usage.cycleStart ?? '?'} → ${usage.cycleEnd ?? '?'}` }))),

        h(Section, { title: `模型（${models.length}）` },
          models.length === 0
            ? h(Row, { label: '目录', value: status.modelsError ?? '空' })
            : h('div', { style: styles.list }, models.map(model => h('div', {
                key: model.key,
                style: { display: 'flex', justifyContent: 'space-between', gap: 8 },
              },
              h('span', { style: { opacity: 0.85 } }, model.name),
              h('span', { style: { opacity: 0.5, whiteSpace: 'nowrap' } },
                [
                  model.multiplier === 0 ? '免费' : `×${model.multiplier}`,
                  model.contextWindow === undefined ? null
                    : model.contextWindow >= 1000000 ? `${model.contextWindow / 1000000}M`
                      : `${Math.round(model.contextWindow / 1000)}K`,
                  model.supportsTools === true ? '工具' : null,
                ].filter(Boolean).join(' · ')))))),

        h(Section, { title: 'Token（本地估算，非账单）' },
          tokens === undefined || tokens === null
            ? h(Row, { label: '统计', value: '暂无' })
            : h('div', null,
                h(Row, { label: '请求数', value: tokens.requests }),
                h(Row, { label: '输入 / 输出 / 推理',
                  value: `${tokens.inputTokens} / ${tokens.outputTokens} / ${tokens.reasoningTokens}` }),
                h(Row, { label: '数据来源',
                  value: tokens.source === 'official' ? '官方计数'
                    : tokens.source === 'mixed' ? '官方 + 估算' : '本地估算' }))),

        h(Section, { title: `账号池（${accounts.length}）` },
          accounts.length === 0
            ? h('div', { style: { fontSize: 12, opacity: 0.6, padding: '6px 0' } }, '还没有保存的账号。')
            : h('div', null, accounts.map(account => h('div', {
                key: account.id,
                style: { ...styles.row, alignItems: 'center' },
              },
              h('span', null, account.label, ' ',
                h('span', { style: { opacity: 0.45 } }, account.userIdMasked)),
              h('span', { style: { opacity: 0.6 } },
                account.cooling ? `冷却 ${account.cooldownSeconds}s` : `${account.successes}/${account.requests}`)))),
          h('div', { style: { marginTop: 8, display: 'flex', gap: 8 } },
            h(Button, {
              disabled: busy,
              onClick: () => act(async () => {
                await post(`${ROUTE}/accounts?action=add`)
                await refresh()
              }),
            }, '把当前登录态存入池'),
            accounts.length > 0 ? h(Button, {
              disabled: busy,
              onClick: () => act(async () => {
                await post(`${ROUTE}/accounts?action=clear`)
                await refresh()
              }),
            }, '清空') : null)),

        h(Section, { title: '每日签到' },
          h('div', { style: { fontSize: 12, opacity: 0.75, marginBottom: 8 } },
            checkin === undefined ? '点击按钮检查今天是否已签到。'
              : checkin.available === false ? '此账号没有签到活动。'
                : checkin.signed === true ? '今天已签到。' : '今天还没签到。'),
          h(Button, {
            disabled: busy,
            onClick: () => act(async () => {
              setCheckin(await post(`${ROUTE}/checkin`))
              await refresh()
            }),
          }, '立即签到')),

        h('div', { style: { marginTop: 18 } },
          h(Button, { disabled: busy, onClick: () => void refresh() }, '刷新')))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        /**
         * 注册设置页里的一张卡片。
         *
         * `label` 是**必需**的：设置页按它渲染左侧导航项，没有 label 的注册行
         * 不会出现在导航里（对照官方 `settings-account` 的注册形态）。
         * 早期版本漏了这个字段，于是卡片「注册成功但看不见」。
         */
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-connect-tabbit',
          order: 35,
          label: () => 'dsh-connect-tabbit',
        }, TabbitCard))
      },
    }
  },
})
