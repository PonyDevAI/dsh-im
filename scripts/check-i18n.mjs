// i18n 门禁（NS = dsh-im，client 文件 lib/client.js）：
//   1. zh / en 两个字典的键必须完全一致；
//   2. 源码里 `t('key')` / `tr('key')` / `t(\`key\`)` 用到的键必须在字典里定义；
//   3. locale.register 必须注册到 NS 'dsh-im'（写错 NS 时设置页会拿不到文案）。
//
// 不依赖浏览器：用桩把 ModuleLoader / React / document / ctx 折起来，跑一遍插件 apply 抓字典。
// lib/client.js 由 Client 半区并行编写，文件暂时缺失或桩不兼容时给出可执行的报错，不抛裸栈。
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'

const CLIENT = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const NS = 'dsh-im'

function fail (message) {
  console.error('FAIL  ' + message)
  process.exit(1)
}

if (!existsSync(CLIENT)) {
  console.error('FAIL  i18n 检查需要 lib/client.js，但文件不存在：lib/client.js')
  console.error('      Client 半区（手写 ModuleLoader bundle）就绪后再跑；')
  console.error('      本脚本只校验客户端字典，与 check-privacy / check-shots 无依赖关系。')
  process.exit(1)
}
const source = readFileSync(CLIENT, 'utf8')

// ---------------------------------------------------------------- 浏览器桩
const noop = () => {}
const disposer = () => noop
const element = () => null
const noopChain = () => {
  const chain = new Proxy(function () {}, {
    get(target, key) { return key === 'then' ? undefined : chain },
    apply() { return chain },
  })
  return chain
}

const makeElement = () => ({
  style: {},
  dataset: {},
  classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
  appendChild: noop,
  removeChild: noop,
  remove: noop,
  setAttribute: noop,
  getAttribute: () => null,
  addEventListener: noop,
  removeEventListener: noop,
  focus: noop,
  click: noop,
  textContent: '',
  innerHTML: '',
  children: [],
  querySelector: () => null,
  querySelectorAll: () => [],
})

globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      definition = entry
    },
  },
  addEventListener: noop,
  removeEventListener: noop,
  matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop, addListener: noop, removeListener: noop }),
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
  location: { href: 'http://127.0.0.1:3080/', origin: 'http://127.0.0.1:3080', pathname: '/', search: '', hash: '' },
  navigator: { language: 'zh-CN', languages: ['zh-CN'], userAgent: 'check-i18n' },
  localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
  sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: noop,
  dispatchEvent: () => true,
  setTimeout: () => 0,
  clearTimeout: noop,
  setInterval: () => 0,
  clearInterval: noop,
}
globalThis.__ModuleLoader__ = globalThis.window.__ModuleLoader__
globalThis.document = {
  visibilityState: 'visible',
  hidden: false,
  addEventListener: noop,
  removeEventListener: noop,
  createElement: makeElement,
  head: makeElement(),
  body: makeElement(),
  documentElement: makeElement(),
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: () => null,
}
// 新版本 Node 的部分全局（navigator / fetch / WebSocket 等）是只读 getter，统一用 define 兜底。
function defineGlobal (name, value) {
  try {
    globalThis[name] = value
  } catch {
    try {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true })
    } catch {
      /* 某些宿主不允许覆盖该全局：桩只求尽量兼容，不阻断检查 */
    }
  }
}

defineGlobal('navigator', globalThis.window.navigator)
defineGlobal('matchMedia', globalThis.window.matchMedia)
defineGlobal('localStorage', globalThis.window.localStorage)
defineGlobal('requestAnimationFrame', globalThis.window.requestAnimationFrame)
defineGlobal('cancelAnimationFrame', globalThis.window.cancelAnimationFrame)
defineGlobal('ResizeObserver', class {
  observe() {}
  unobserve() {}
  disconnect() {}
})
defineGlobal('MutationObserver', class {
  observe() {}
  disconnect() {}
  takeRecords() { return [] }
})
defineGlobal('IntersectionObserver', class {
  observe() {}
  unobserve() {}
  disconnect() {}
})
defineGlobal('EventSource', class {
  addEventListener() {}
  removeEventListener() {}
  close() {}
})
defineGlobal('WebSocket', class {
  addEventListener() {}
  removeEventListener() {}
  send() {}
  close() {}
})
defineGlobal('fetch', async () => ({ ok: true, status: 200, json: async () => ({ ok: true, value: {} }), text: async () => '' }))
defineGlobal('CSS', { escape: (value) => String(value) })

let definition = null

const stub = () => undefined
const elementFn = () => null
const reactStub = new Proxy(
  {},
  {
    get(target, key) {
      if (key === 'createElement') return elementFn
      if (key === 'Fragment') return 'fragment'
      return stub
    },
  },
)
const reactDomStub = { createPortal: elementFn }
const primitivesStub = new Proxy({}, { get: () => elementFn })

// ---------------------------------------------------------------- ctx 桩
const dictionaries = {}
const safeEffect = (fn) => {
  try {
    const out = fn()
    return typeof out === 'function' ? out : noop
  } catch {
    return noop
  }
}

const ctx = {
  effect: safeEffect,
  interval: disposer,
  timeout: disposer,
  get: () => undefined,
  inject(names, callback) {
    try {
      callback(scope)
    } catch {
      /* 桩不执行真实注入 */
    }
    return noop
  },
  on: disposer,
  off: disposer,
  emit: noop,
  logger: { debug: noop, info: noop, warn: noop, error: noop },
  locale: {
    register(namespace, value, maybeEn) {
      if (namespace && typeof namespace === 'object') {
        dictionaries[NS] = namespace
      } else if (maybeEn !== undefined) {
        dictionaries[namespace || NS] = { zh: value, en: maybeEn }
      } else {
        dictionaries[namespace || NS] = value
      }
      return noop
    },
    bind() {
      return (key) => key
    },
    subscribe: disposer,
    current() {
      return 'zh'
    },
    getLocale() {
      return 'zh'
    },
  },
  slots: {
    inject() { return noop },
    register() { return { options: {}, comp: element } },
    entriesOfSlot() { return [] },
    subscribe: disposer,
    renderSlot: () => null,
  },
  settings: { register: () => noop },
  theme: { getTheme: () => 'light', subscribe: disposer },
  sidebarRight: { openTab: noop, open: noop },
  sidebarRightTabs: { register: () => noop, unregister: noop },
  connection: { rpc: { call: async () => ({}) } },
  webServer: { register: () => noop },
  layout: { selectPanel: noop },
  uiWorkspace: { openSession: noop },
  workspaceRegistry: { list: () => [] },
}
const scope = ctx
// 未知服务：返回「怎么点都不炸」的链式桩，避免客户端用到新槽位/服务时把 i18n 抓取带崩。
const ctxProxy = new Proxy(ctx, {
  get(target, key) {
    if (key in target) return target[key]
    if (key === 'then') return undefined
    return noopChain()
  },
})

// ---------------------------------------------------------------- 加载并执行
try {
  await import(pathToFileURL(CLIENT).href + '?check-i18n')
} catch (error) {
  fail(
    'client.js 顶层执行失败：' + (error && error.message ? error.message : error) +
    '\n      如果这是浏览器专属 API 未被桩覆盖，请在 scripts/check-i18n.mjs 补桩；' +
    '\n      如果是 bundle 自身语法错误，先修 client.js。'
  )
}

if (!definition || typeof definition.factory !== 'function') {
  fail("client.js 没有调用 window.__ModuleLoader__.load({ id, factory })")
}

const requireStub = (name) => {
  if (name === 'react') return reactStub
  if (name === 'react-dom') return reactDomStub
  return primitivesStub
}

let plugin
try {
  // factory 可能是 async（返回 Promise）；统一 await。
  plugin = await definition.factory(requireStub)
  if (plugin && typeof plugin.default === 'object' && typeof plugin.apply !== 'function') {
    plugin = plugin.default
  }
  if (!plugin || typeof plugin.apply !== 'function') {
    fail('client.js 的 factory 没有返回带 apply(ctx) 的插件对象')
  }
  await plugin.apply(ctxProxy)
} catch (error) {
  fail(
    'client.js 的 apply(ctx) 抛错：' + (error && error.message ? error.message : error) +
    '\n      若是桩缺少某个服务，请在 scripts/check-i18n.mjs 的 ctx 桩里补齐。'
  )
}

// ---------------------------------------------------------------- 校验
const dictionary = dictionaries[NS]
if (!dictionary || !dictionary.zh || !dictionary.en) {
  const found = Object.keys(dictionaries)
  if (found.length > 0) {
    fail(`locale.register 注册到了错误的 NS：期望 '${NS}'，实际 ${found.map((name) => `'${name}'`).join(' / ')}`)
  }
  fail(`没有捕获到 locale.register('${NS}', { zh, en }) 字典（apply 里注册了吗？）`)
}

const zh = dictionary.zh
const en = dictionary.en
const zhKeys = Object.keys(zh)
const enKeys = Object.keys(en)
const zhSet = new Set(zhKeys)
const enSet = new Set(enKeys)

let failures = 0
for (const key of zhKeys) {
  if (!enSet.has(key)) {
    console.error('FAIL  en 缺少键：' + key)
    failures += 1
  }
}
for (const key of enKeys) {
  if (!zhSet.has(key)) {
    console.error('FAIL  zh 缺少键：' + key)
    failures += 1
  }
}

const used = new Set()
for (const match of source.matchAll(/\b(?:t|tr)\(\s*['"`]([a-zA-Z0-9_.-]+)['"`]/g)) used.add(match[1])
for (const key of used) {
  if (!zhSet.has(key)) {
    console.error("FAIL  源码用到但字典缺失：t('" + key + "')")
    failures += 1
  }
}

if (failures > 0) process.exit(1)
console.log(`OK  i18n: ${NS} · ${zhKeys.length} 键，zh/en 一致，源码用键 ${used.size} 个全部存在`)
