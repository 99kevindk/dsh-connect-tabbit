#!/usr/bin/env node
/**
 * 客户端卡片渲染测试（深度版）。
 *
 * 上一版只测了「加载中」首帧——那是一段几十行的代码。真正复杂的是
 * **status 拿到数据之后**的渲染分支：模型列表、Token、账号池、签到，
 * 那些才是会抛错的地方。
 *
 * 这里用一个**带状态的 React 桩**：`useState` 真的保存值、`useEffect` 真的
 * 执行副作用回调。于是：
 *
 *   1. 首帧渲染（status 为 undefined）
 *   2. 数据到位后再渲染一次（走完整分支）
 *   3. 各种边界数据（空模型、缺 usage、账号全冷却）
 *
 * 捕获任何抛错。抛错在真实浏览器里就是「卡片白屏」。
 */
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const here = new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const code = readFileSync(here + 'client/client.js', 'utf8')

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? '  ' + detail : ''}`) }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  ' + detail : ''}`) }
}

/* ---------- 带状态的 React 桩 ---------- */

/**
 * 关键：`useState` 按调用顺序把值存进 `slots`，`set` 会更新它。
 * 这样重复渲染时组件能看到更新后的值，走到数据分支。
 */
function makeReactStub(slots) {
  let cursor = 0
  const effects = []
  return {
    __effects: effects,
    __reset() { cursor = 0; effects.length = 0 },
    createElement(type, props, ...children) {
      // 组件函数（大写开头或函数类型）在这里被真的调用 —— 递归渲染子组件。
      if (typeof type === 'function') {
        return type({ ...(props ?? {}), children: children.length <= 1 ? children[0] : children })
      }
      return { type, props: props ?? {}, children: children.flat() }
    },
    Fragment: Symbol('Fragment'),
    useState(initial) {
      const at = cursor++
      if (!(at in slots)) slots[at] = typeof initial === 'function' ? initial() : initial
      return [slots[at], value => { slots[at] = value }]
    },
    useEffect(fn) { effects.push(fn) },
    useCallback(fn) { cursor++; return fn },
  }
}

/* ---------- 加载 bundle ---------- */

let registration
const sandbox = {
  window: { __ModuleLoader__: { load(e) { registration = e } } },
  console,
  setTimeout: () => 0,
  clearTimeout: () => {},
  setInterval: () => 0,
  clearInterval: () => {},
  fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  URL,
  TextEncoder,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)
vm.runInContext(code, sandbox, { filename: 'client/client.js' })

/* ---------- 取注册参数 ---------- */

const slots = {}
let registered
const ctx = {
  slots: {
    inject(_name, factory) { return factory() },
    register(options, component) { registered = { options, component }; return () => {} },
  },
}
const face = registration.factory(spec => {
  if (spec === 'react') return makeReactStub(slots)
  throw new Error(`unexpected module ${spec}`)
})
face.apply(ctx)

check('拿到了注册行', registered !== undefined)
const Component = registered?.component

/* ---------- 用不同数据渲染 ---------- */

/** 一帧渲染；返回 [ok, tree|error]。 */
function renderWith(state) {
  // 重置 hook cursor，注入新的 state 值
  for (const k of Object.keys(slots)) delete slots[k]
  Object.assign(slots, state)
  const React = makeReactStub(slots)
  // 重新构造 require 以拿到干净的 cursor
  const sandboxFace = registration.factory(spec => {
    if (spec === 'react') return React
    throw new Error(`unexpected module ${spec}`)
  })
  let captured
  sandboxFace.apply({
    slots: {
      inject(_n, f) { return f() },
      register(_o, c) { captured = c; return () => {} },
    },
  })
  try {
    return [true, captured({})]
  } catch (error) {
    return [false, error]
  }
}

/* 1. 首帧：status 未定义 → 加载中 */
{
  const [ok, tree] = renderWith({ 0: undefined })
  check('首帧（加载中）不抛错', ok, ok ? '' : tree.message)
  check('首帧含加载提示', ok && JSON.stringify(tree ?? '').includes('正在读取'))
}

/* 2. 数据到位：完整分支 */
const fullStatus = {
  ok: true,
  provider: 'tabbit',
  credential: { source: 'cli' },
  models: [
    { key: 'default', name: 'Default', multiplier: 0, supportsTools: true, contextWindow: 128000, contextSource: 'default' },
    { key: 'mdl_x', name: 'GLM-5.4', multiplier: 0.6, supportsTools: true, contextWindow: 1000000, contextSource: 'declared' },
  ],
  usage: { memberLevel: 'standard', usagePercentage: '45.46%', cycleStart: '2026.11.30', cycleEnd: '2026.12.07' },
  tokenUsage: { requests: 30, inputTokens: 100, outputTokens: 200, reasoningTokens: 50, totalTokens: 350, source: 'estimated' },
  accounts: [{ id: 'a1', label: 'cli-825c246e', userIdMasked: '825c…a73c', source: 'cli', requests: 5, successes: 5, cooling: false, cooldownSeconds: 0 }],
  accountPoolEnabled: false,
  lastSend: null,
}
{
  const [ok, tree] = renderWith({ 0: fullStatus, 1: undefined, 2: false })
  check('完整数据渲染不抛错', ok, ok ? '' : tree.message)
  const flat = ok ? JSON.stringify(tree, (k, v) => typeof v === 'symbol' ? String(v) : v) : ''
  check('显示已登录', flat.includes('已登录'))
  check('显示凭据来源', flat.includes('cli'))
  check('显示模型名', flat.includes('Default') && flat.includes('GLM-5.4'))
  check('显示免费标记', flat.includes('免费'))
  check('显示 1M 上下文', flat.includes('1M'))
  check('显示用量', flat.includes('45.46%'))
  check('显示 Token 数', flat.includes('100') && flat.includes('200'))
  check('显示账号', flat.includes('825c…a73c'))
  check('不泄漏 token', !/token=[A-Za-z0-9]/.test(flat))
}

/* 3. 未登录分支 */
{
  const [ok, tree] = renderWith({ 0: { ok: true, credential: null, credentialError: 'no Tabbit sign-in', models: [], accounts: [] } })
  check('未登录分支不抛错', ok, ok ? '' : tree.message)
  const flat = ok ? JSON.stringify(tree ?? '') : ''
  check('显示未登录', flat.includes('未登录'))
  check('显示失败原因', flat.includes('no Tabbit sign-in'))
}

/* 4. 边界：缺 usage、缺 tokenUsage、空模型、账号冷却 */
{
  const [ok, tree] = renderWith({
    0: {
      ok: true,
      credential: { source: 'env' },
      models: [],
      usage: null,
      tokenUsage: null,
      accounts: [{ id: 'a', label: 'L', userIdMasked: 'x…y', source: 'cli', requests: 1, successes: 0, cooling: true, cooldownSeconds: 120 }],
      modelsError: 'catalog stale',
    },
  })
  check('边界数据渲染不抛错', ok, ok ? '' : tree.message)
  const flat = ok ? JSON.stringify(tree ?? '') : ''
  check('缺 usage 显示暂无', flat.includes('暂无读数'))
  check('空模型显示错误', flat.includes('catalog stale'))
  check('显示冷却', flat.includes('120'))
}

/* 5. 错误分支：status 带 error */
{
  const [ok, tree] = renderWith({ 0: { error: 'HTTP 500' } })
  check('错误分支不抛错', ok, ok ? '' : tree.message)
  check('显示读取失败', ok && JSON.stringify(tree ?? '').includes('读取失败'))
}

/* 6. 签到状态分支 */
{
  for (const [label, ck] of [
    ['未检查', undefined],
    ['无活动', { available: false }],
    ['已签', { signed: true }],
    ['未签', { signed: false }],
  ]) {
    const [ok] = renderWith({ 0: fullStatus, 1: ck })
    check(`签到状态「${label}」不抛错`, ok)
  }
}

console.log(`\n=== 结果: ${pass} PASS / ${fail} FAIL ===`)
console.log('注意：这验证的是组件在各数据形态下不抛错、输出含预期文本。')
console.log('      DSH 界面里实际长什么样仍需人工确认。')
process.exit(fail === 0 ? 0 : 1)
