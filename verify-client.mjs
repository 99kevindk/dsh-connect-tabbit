#!/usr/bin/env node
/**
 * client bundle 离线冒烟测试。
 *
 * 我无法访问 DSH 的 GUI（需要进程内随机生成的签名 cookie），所以界面上卡片
 * 到底渲不渲染，我验证不了。但**能**验证下面这些——它们才是真正会让卡片
 * 不显示或报错的原因：
 *
 *   1. bundle 能被 `window.__ModuleLoader__.load` 接收（结构正确）
 *   2. `factory(require)` 能拿到 react 并正常返回模块面
 *   3. 模块面导出了 `inject` 与 `apply`
 *   4. `apply(ctx)` 真的调用了 `ctx.slots.inject('settings.section', ...)`
 *   5. 注册参数齐全（尤其 `label` —— 缺它设置页不显示导航项）
 *   6. 组件本身能被 React 渲染成元素而不抛错（用桩替换 react）
 *
 * 这不是「界面已验证」的替代品。它证明的是「代码没有明显的接线错误」。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'

const here = dirname(fileURLToPath(import.meta.url))
const code = readFileSync(join(here, 'client', 'client.js'), 'utf8')

let pass = 0
let fail = 0
const check = (name, ok, detail = '') => {
  if (ok) { pass++; console.log(`PASS  ${name}${detail ? '  ' + detail : ''}`) }
  else { fail++; console.log(`FAIL  ${name}${detail ? '  ' + detail : ''}`) }
}

/* ---------- 1. 用桩执行 bundle，捕获注册 ---------- */

let registration
const sandbox = {
  window: {
    __ModuleLoader__: {
      load(entry) { registration = entry },
    },
  },
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  URL,
  TextEncoder,
}
sandbox.globalThis = sandbox

try {
  vm.createContext(sandbox)
  vm.runInContext(code, sandbox, { filename: 'client/client.js' })
  check('bundle 执行无异常', true)
} catch (error) {
  check('bundle 执行无异常', false, error.message)
  process.exit(1)
}

check('调用了 __ModuleLoader__.load', registration !== undefined)
check('注册 id 等于包名', registration?.id === 'dsh-connect-tabbit', String(registration?.id))
check('含 factory 函数', typeof registration?.factory === 'function')

/* ---------- 2. 提供 react 桩并调用 factory ---------- */

/** 极简 React 桩：createElement 只记录结构，不真的渲染。 */
const ReactStub = {
  createElement(type, props, ...children) {
    return { $$type: type, props: props ?? {}, children: children.flat() }
  },
  Fragment: Symbol('Fragment'),
  useState(initial) {
    // 卡片在首帧读 status；给一个「加载中」的初始值就够触发渲染路径。
    return [typeof initial === 'function' ? initial() : initial, () => {}]
  },
  useEffect() { /* 不在冒烟里跑副作用 */ },
  useCallback(fn) { return fn },
}

const requireStub = specifier => {
  if (specifier === 'react') return ReactStub
  throw new Error(`client bundle requested unexpected module "${specifier}"`)
}

let moduleFace
try {
  moduleFace = registration.factory(requireStub)
  check('factory 返回模块面', moduleFace !== null && typeof moduleFace === 'object')
} catch (error) {
  check('factory 返回模块面', false, error.message)
  process.exit(1)
}

check('导出 inject 数组', Array.isArray(moduleFace.inject), JSON.stringify(moduleFace.inject))
check('导出 apply 函数', typeof moduleFace.apply === 'function')

/* ---------- 3. 调用 apply，检查 slot 注册参数 ---------- */

const calls = []
const ctx = {
  slots: {
    inject(name, factory) {
      calls.push({ kind: 'inject', name })
      const disposer = factory()
      return disposer
    },
    register(options, component) {
      calls.push({ kind: 'register', options, component })
      return () => {}
    },
  },
}

try {
  moduleFace.apply(ctx)
  check('apply 执行无异常', true)
} catch (error) {
  check('apply 执行无异常', false, error.message)
  process.exit(1)
}

const injectCall = calls.find(c => c.kind === 'inject')
check('调用了 slots.inject', injectCall !== undefined, injectCall?.name)
check('注入到 settings.section', injectCall?.name === 'settings.section', String(injectCall?.name))

const reg = calls.find(c => c.kind === 'register')
check('调用了 slots.register', reg !== undefined)
check('register.name 是 settings.section', reg?.options?.name === 'settings.section')
check('register.id 存在', typeof reg?.options?.id === 'string' && reg.options.id.length > 0, String(reg?.options?.id))
check('register.order 是数字', typeof reg?.options?.order === 'number', String(reg?.options?.order))

/**
 * `label` 是设置页左侧导航项的来源。缺它卡片不会出现在导航里 ——
 * 这是上一轮从官方 settings-account 范例对比出来的结论，这里固化成一条断言。
 */
check('register.label 存在（设置页导航必需）', typeof reg?.options?.label === 'function')
if (typeof reg?.options?.label === 'function') {
  const rendered = reg.options.label()
  check('label() 返回非空字符串', typeof rendered === 'string' && rendered.length > 0, String(rendered))
}

check('传入了组件', typeof reg?.component === 'function')

/* ---------- 4. 渲染组件首帧 ---------- */

if (typeof reg?.component === 'function') {
  try {
    const tree = reg.component({})
    check('组件首帧渲染无异常', tree !== undefined && tree !== null)
    // 首帧应是「加载中」提示，不含协议文本
    const flat = JSON.stringify(tree, (k, v) => typeof v === 'symbol' ? String(v) : v)
    check('首帧不泄漏 token', !/token=[A-Za-z0-9]/.test(flat))
  } catch (error) {
    check('组件首帧渲染无异常', false, error.message)
  }
}

/* ---------- 5. 静态检查：不碰危险东西 ---------- */

check('未直接读 document.body', !code.includes('document.body'))
check('未使用 innerHTML', !code.includes('innerHTML'))
check('未硬编码凭据', !/token\s*[:=]\s*['"][A-Za-z0-9_\-]{16,}/.test(code))

console.log(`\n=== 结果: ${pass} PASS / ${fail} FAIL ===`)
console.log('注意：这只证明接线正确，不证明 DSH 界面里真的出现了卡片。')
process.exit(fail === 0 ? 0 : 1)
