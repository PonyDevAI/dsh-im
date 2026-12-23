// dsh-im · 离线 UI / bundle 自测（不联网、不开浏览器、不依赖宿主）
//
// 做法：用桩把 window.__ModuleLoader__ / React / document / fetch / ctx 折起来，
//       加载 lib/client.js 后调用 factory + apply，然后断言：
//       - bundle 形态与 require 白名单
//       - 只注册 4 个槽（settings.section / main / sidebar.panellist / sidebar.session.row.leading）
//       - i18n NS 'dsh-im' 的 zh/en 键完全一致，源码里 t('...') 用到的键都有定义
//       - 样式注入存在、只用 --dsw-* token（颜色只允许出现在 var() fallback 里）、字号/圆角在规范集合内
//       - 只有 POST /im + credentials same-origin + 写操作 x-dsh-im-client；端点覆盖 api-contract
//       - 两个纯组件（侧栏图标 / 会话行徽标）能按预期渲染
//       - 全程 0 条 console.error / console.warn，源码无 console.* / alert / confirm
//
// 用法：node scripts/render-test.mjs
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CLIENT_PATH = fileURLToPath(new URL('../lib/client.js', import.meta.url))
const ZH_PATH = fileURLToPath(new URL('../locale/zh.json', import.meta.url))
const EN_PATH = fileURLToPath(new URL('../locale/en.json', import.meta.url))

const failures = []
const passes = []
function check(name, ok, detail) {
  if (ok) {
    passes.push(name)
    console.log('PASS  ' + name)
  } else {
    failures.push(name + (detail ? ' — ' + detail : ''))
    console.log('FAIL  ' + name + (detail ? ' — ' + detail : ''))
  }
}

// ---------------------------------------------------------------- 全局桩
const consoleEvents = []
const realConsole = { error: console.error, warn: console.warn }
console.error = (...args) => { consoleEvents.push({ level: 'error', args }) }
console.warn = (...args) => { consoleEvents.push({ level: 'warn', args }) }

const styleTags = []
const stateFixture = {
  platforms: [
    { platform: 'telegram', label: 'Telegram', description: 'Telegram bot', kind: 'credentials', implemented: true, maxMessageLength: 4000, fields: [{ key: 'token', label: 'Bot Token', secret: true }], capabilities: {}, accountCount: 1, onlineCount: 1 },
    { platform: 'feishu', label: 'Feishu', description: 'Feishu bot', kind: 'qr-or-credentials', implemented: false, maxMessageLength: 4000, fields: [], capabilities: {}, accountCount: 0, onlineCount: 0 },
  ],
  accounts: [],
  pending: [],
  sessions: [],
  defaults: {
    provider: '', model: '', reasoningEffort: '', cwd: '', permission: '', agentPreset: 'standard',
    commandPermissions: { dm: { enabled: true }, group: { enabled: true } },
    privateAccess: 'approved', sendMode: 'queue',
  },
  contractVersion: 1,
}

globalThis.window = {
  __ModuleLoader__: {
    load(entry) { globalThis.__dshImDefinition = entry },
  },
}
const docListeners = {}
const documentStub = {
  visibilityState: 'visible',
  addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn) },
  removeEventListener(type, fn) {
    const list = docListeners[type] || []
    const index = list.indexOf(fn)
    if (index >= 0) list.splice(index, 1)
  },
  dispatch(type) { for (const fn of (docListeners[type] || []).slice()) fn({ type }) },
  createElement(tag) {
    const node = {
      tagName: String(tag).toUpperCase(),
      id: '',
      textContent: '',
      style: {},
      attrs: {},
      setAttribute(name, value) { this.attrs[name] = String(value) },
      appendChild() {},
      remove() { this.removed = true },
    }
    if (node.tagName === 'STYLE') styleTags.push(node)
    return node
  },
  head: { appendChild() {}, removeChild() {} },
  body: {},
  documentElement: { attrs: {}, setAttribute(name, value) { this.attrs[name] = String(value) } },
  querySelectorAll() { return [] },
  querySelector() { return null },
}
globalThis.document = documentStub
globalThis.localStorage = undefined
globalThis.setInterval = () => 1
globalThis.clearInterval = () => {}
const realImmediate = globalThis.setImmediate
let timerSeq = 0
const pendingTimers = new Map()
globalThis.setTimeout = (fn, ms) => { const id = ++timerSeq; pendingTimers.set(id, { fn, ms }); return id }
globalThis.clearTimeout = (id) => { pendingTimers.delete(id) }
const http = { calls: [], failNext: false }
const realFetch = async (url, init) => {
  http.calls.push({ url, init })
  if (http.failNext) { http.failNext = false; throw new Error('network down') }
  return { ok: true, status: 200, json: async () => ({ ok: true, value: stateFixture }) }
}
globalThis.fetch = realFetch
globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
async function flush() { for (let i = 0; i < 8; i += 1) await new Promise((resolve) => realImmediate(resolve)) }
function timers() { return Array.from(pendingTimers.values()) }
function fireTimer() {
  const next = timers()[0]
  pendingTimers.clear()
  if (!next) return false
  next.fn()
  return true
}

// ---------------------------------------------------------------- React / ctx 桩
const element = (type, props, ...children) => ({ type, props: props || {}, children })
const stub = () => undefined
class ComponentStub {
  constructor(props) { this.props = props || {} }
  setState() {}
}
const reactStub = {
  createElement: element,
  Fragment: 'fragment',
  Component: ComponentStub,
  memo: (fn) => fn,
  useState: () => [undefined, stub],
  useRef: () => ({ current: undefined }),
  useEffect: stub,
  useMemo: (fn) => { try { return fn() } catch (error) { return undefined } },
  useCallback: (fn) => fn,
  useSyncExternalStore: () => undefined,
}
const reactDomStub = { createPortal: element }
const primitiveStub = (name) => (props) => {
  const value = props || {}
  const kids = value.children == null ? [] : (Array.isArray(value.children) ? value.children : [value.children])
  return { type: 'prim:' + name, props: value, children: kids }
}
const primitivesStub = new Proxy({}, { get: (target, name) => primitiveStub(String(name)) })

const dictionaries = {}
const registeredSlots = []
const noopDispose = () => {}
const safeEffect = (fn) => {
  try {
    const out = fn()
    return typeof out === 'function' ? out : noopDispose
  } catch (error) {
    return noopDispose
  }
}
const ctx = {
  effect: safeEffect,
  interval: () => noopDispose,
  timeout: () => noopDispose,
  get: () => undefined,
  inject(names, callback) {
    try { callback({ ...ctx }) } catch (error) { /* 桩不执行真实注入 */ }
    return noopDispose
  },
  on: () => noopDispose,
  locale: {
    register(namespace, value) {
      dictionaries[namespace] = value
      return noopDispose
    },
    bind(namespace) {
      return (key) => {
        const dict = dictionaries[namespace]
        return dict && dict.zh && dict.zh[key] != null ? dict.zh[key] : key
      }
    },
    subscribe() { return noopDispose },
    current() { return 'zh' },
  },
  slots: {
    inject(name, callback) {
      try { callback() } catch (error) { console.error('slot inject failed: ' + name + ': ' + error) }
      return noopDispose
    },
    register(options, component) {
      registeredSlots.push({ options, component })
      return noopDispose
    },
    entriesOfSlot() { return [] },
    subscribe() { return noopDispose },
    renderSlot() { return null },
  },
  theme: { getTheme: () => 'light', subscribe: () => noopDispose },
  settings: { register() { return noopDispose } },
}

// ---------------------------------------------------------------- 加载 bundle
const source = readFileSync(CLIENT_PATH, 'utf8')
const requireStub = (name) => {
  if (name === 'react') return reactStub
  if (name === 'react-dom') return reactDomStub
  return primitivesStub
}
try {
  // eslint-disable-next-line no-new-func
  new Function('window', 'document', 'globalThis', source)(globalThis.window, globalThis.document, globalThis)
} catch (error) {
  console.error('load failed: ' + (error && error.message ? error.message : error))
}
console.error = realConsole.error
console.warn = realConsole.warn

check('bundle 通过 window.__ModuleLoader__.load 注册', Boolean(globalThis.__dshImDefinition && globalThis.__dshImDefinition.factory))
const definition = globalThis.__dshImDefinition || {}
check('bundle id 为 @ponydev/dsh-im', definition.id === '@ponydev/dsh-im', String(definition.id))

let plugin = null
try {
  plugin = definition.factory ? definition.factory(requireStub) : null
} catch (error) {
  check('factory 可执行', false, error && error.message)
}
check('factory 返回 { inject, apply }', Boolean(plugin && typeof plugin.apply === 'function'))
check('inject 只声明 slots / locale（可选服务走 ctx.get）', Array.isArray(plugin && plugin.inject) &&
  plugin.inject.length === 2 && plugin.inject.indexOf('slots') >= 0 && plugin.inject.indexOf('locale') >= 0,
  JSON.stringify(plugin && plugin.inject))

try {
  if (plugin && typeof plugin.apply === 'function') plugin.apply(ctx)
  check('apply 不抛错', true)
} catch (error) {
  check('apply 不抛错', false, error && error.message)
}

// ---------------------------------------------------------------- require 白名单
const requires = new Set()
for (const match of source.matchAll(/\brequire\(\s*'([^']+)'\s*\)/g)) requires.add(match[1])
const allowedRequires = new Set(['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'])
let badRequire = ''
for (const name of requires) {
  if (!allowedRequires.has(name)) badRequire = name
}
check('require 只用基线模块', badRequire === '', badRequire)
check('require react / react-dom', requires.has('react') && requires.has('react-dom'))

// 官方 primitives / 禁 DOM 试错（AGENTS §6）
check('使用官方 primitives', /require\(\s*'@deepseek-ai\/dsh-client-ui-primitives'\s*\)/.test(source))
const primitiveCalls = ['P.Button', 'P.Switch', 'P.Tag', 'P.Modal', 'P.SegmentedTabs', 'P.Input']
check('控件委托官方 primitives', primitiveCalls.every((name) => source.indexOf(name) >= 0),
  JSON.stringify(primitiveCalls.filter((name) => source.indexOf(name) === -1)))
check('没有手写原子组件 / 自定义控件标记',
  !/role:\s*'switch'/.test(source) && !/imc-overlay/.test(source) &&
  !/imc-(?:btn|switch|tag|tabs)\b/.test(source) &&
  /NativeSelect/.test(source), '原生 select 仅用于 catalog 下拉（DSH 无 Select primitive）')
check('不给 primitive 传 style 覆写度量', !/h\(P\.[A-Za-z]+,\s*\{[^}]*style\s*:/s.test(source))
check('不猜 DOM：无 querySelectorAll / KeyboardEvent / MutationObserver',
  !/querySelectorAll/.test(source) && !/KeyboardEvent/.test(source) && !/MutationObserver/.test(source))
check('已移除 DOM 设置导航（无 openSettings 注入）', !/openSettings/.test(source))

// ---------------------------------------------------------------- 槽位注册
const slotNames = registeredSlots.map((entry) => entry.options && entry.options.name)
const expectedSlots = ['settings.section', 'settings.section.icon', 'main', 'sidebar.panellist', 'sidebar.session.row.leading']
check('只注册 5 个槽', registeredSlots.length === 5 && expectedSlots.every((name) => slotNames.indexOf(name) >= 0) &&
  slotNames.every((name) => expectedSlots.indexOf(name) >= 0), JSON.stringify(slotNames))

function slotOf(name) {
  return registeredSlots.find((entry) => entry.options && entry.options.name === name) || null
}
const settingsSlot = slotOf('settings.section')
const mainSlot = slotOf('main')
const panelSlot = slotOf('sidebar.panellist')
const rowSlot = slotOf('sidebar.session.row.leading')
check('settings.section id/order/label', Boolean(settingsSlot) && settingsSlot.options.id === 'im' &&
  settingsSlot.options.order === 42 && typeof settingsSlot.options.label === 'function',
  JSON.stringify(settingsSlot && { id: settingsSlot.options.id, order: settingsSlot.options.order }))
check('main key 为 im-channels', Boolean(mainSlot) && mainSlot.options.key === 'im-channels',
  JSON.stringify(mainSlot && mainSlot.options.key))
check('sidebar.panellist id/order', Boolean(panelSlot) && panelSlot.options.id === 'im-channels' &&
  panelSlot.options.order === 10 && typeof panelSlot.options.label === 'function',
  JSON.stringify(panelSlot && { id: panelSlot.options.id, order: panelSlot.options.order }))
check('sidebar.session.row.leading id/order', Boolean(rowSlot) && rowSlot.options.id === 'im-badge' &&
  rowSlot.options.order === 10, JSON.stringify(rowSlot && { id: rowSlot.options.id, order: rowSlot.options.order }))
check('5 个槽都带 locale: dsh-im', registeredSlots.every((entry) => entry.options.locale === 'dsh-im'))

// ---------------------------------------------------------------- i18n
const dict = dictionaries['dsh-im']
check("locale.register('dsh-im', { zh, en }) 存在", Boolean(dict && dict.zh && dict.en))
const zhKeys = Object.keys((dict && dict.zh) || {})
const enKeys = Object.keys((dict && dict.en) || {})
const missingEn = zhKeys.filter((key) => !Object.prototype.hasOwnProperty.call((dict && dict.en) || {}, key))
const missingZh = enKeys.filter((key) => !Object.prototype.hasOwnProperty.call((dict && dict.zh) || {}, key))
check('zh/en 键完全一致', missingEn.length === 0 && missingZh.length === 0,
  'en 缺 ' + JSON.stringify(missingEn.slice(0, 5)) + ' / zh 缺 ' + JSON.stringify(missingZh.slice(0, 5)))
const emptyValues = zhKeys.filter((key) => typeof dict.zh[key] !== 'string' || dict.zh[key].trim() === '')
check('所有 zh 文案非空字符串', emptyValues.length === 0, JSON.stringify(emptyValues.slice(0, 5)))
const usedKeys = new Set()
for (const match of source.matchAll(/\bt\(\s*'([A-Za-z0-9_.-]+)'/g)) usedKeys.add(match[1])
const missingUsed = Array.from(usedKeys).filter((key) => !Object.prototype.hasOwnProperty.call((dict && dict.zh) || {}, key))
check('源码 t() 用到的键全部有定义', missingUsed.length === 0, JSON.stringify(missingUsed.slice(0, 8)))
check('zh 文案确实翻译过（没有等于 key 的值）', zhKeys.every((key) => dict.zh[key] !== key))
check('en 文案确实翻译过（没有等于 key 的值）', enKeys.every((key) => dict.en[key] !== key))

// locale/*.json 展示元数据
const metaZh = JSON.parse(readFileSync(ZH_PATH, 'utf8'))
const metaEn = JSON.parse(readFileSync(EN_PATH, 'utf8'))
check('locale/zh.json 只有 meta.title / meta.description', Object.keys(metaZh).length === 1 && metaZh.meta &&
  typeof metaZh.meta.title === 'string' && typeof metaZh.meta.description === 'string' && Object.keys(metaZh.meta).length === 2)
check('locale/en.json 只有 meta.title / meta.description', Object.keys(metaEn).length === 1 && metaEn.meta &&
  typeof metaEn.meta.title === 'string' && typeof metaEn.meta.description === 'string' && Object.keys(metaEn.meta).length === 2)

// ---------------------------------------------------------------- 样式
const styleTag = styleTags[0]
const css = (styleTag && styleTag.textContent) || ''
check('注入 <style> 且带 data-plugin', Boolean(styleTag) && styleTag.attrs['data-plugin'] === '@ponydev/dsh-im')
check('样式内容非空', css.length > 2000, String(css.length))
check('样式大量使用 --dsw-* token', (css.match(/--dsw-[a-z0-9-]+/g) || []).length >= 40, String((css.match(/--dsw-/g) || []).length))

function stripVarFallbacks(text) {
  let out = ''
  let index = 0
  while (index < text.length) {
    const start = text.indexOf('var(', index)
    if (start === -1) { out += text.slice(index); break }
    out += text.slice(index, start)
    let depth = 0
    let cursor = start + 3
    while (cursor < text.length) {
      const ch = text[cursor]
      if (ch === '(') depth += 1
      else if (ch === ')') { depth -= 1; if (depth === 0) { cursor += 1; break } }
      cursor += 1
    }
    index = cursor
  }
  return out
}
const cssWithoutVars = stripVarFallbacks(css)
const hexColors = cssWithoutVars.match(/#[0-9a-fA-F]{3,8}\b/g) || []
const colorFns = cssWithoutVars.match(/\b(?:rgb|rgba|hsl|hsla)\s*\(/g) || []
check('样式没有 var() 之外的硬编码颜色', hexColors.length === 0 && colorFns.length === 0,
  JSON.stringify(hexColors.slice(0, 5)) + ' ' + colorFns.length)

const allowedFontSizes = new Set([9.5, 11, 12, 13, 14, 16, 20])
const fontSizes = []
for (const match of css.matchAll(/font-size\s*:\s*([^;}]+)/g)) {
  const value = match[1].trim()
  const px = /^(\d+(?:\.\d+)?)px$/.exec(value)
  if (!px) fontSizes.push(value)
  else if (!allowedFontSizes.has(Number(px[1]))) fontSizes.push(value)
}
check('字号只用 9.5/11/12/13/14/16/20px', fontSizes.length === 0, JSON.stringify(fontSizes.slice(0, 6)))

const allowedRadii = new Set([4, 8, 12, 16, 999])
const radii = []
for (const match of css.matchAll(/border-radius\s*:\s*([^;}]+)/g)) {
  for (const part of match[1].trim().split(/\s+/)) {
    const px = /^(\d+(?:\.\d+)?)px$/.exec(part)
    if (!px) radii.push(part)
    else if (!allowedRadii.has(Number(px[1]))) radii.push(part)
  }
}
check('圆角只用 4/8/12/16/999px', radii.length === 0, JSON.stringify(radii.slice(0, 6)))

// ---------------------------------------------------------------- HTTP 契约
check("只请求 POST /im", /fetch\(\s*'\/im'/.test(source) && !/fetch\(\s*'[^']*(?:account|session|defaults|delivery)[^']*'/.test(source))
check('同源 credentials: same-origin', /credentials\s*:\s*'same-origin'/.test(source))
check("写操作带 x-dsh-im-client: 1", /'x-dsh-im-client'\s*\]\s*=\s*'1'/.test(source) || /'x-dsh-im-client'\s*:\s*'1'/.test(source))
const endpoints = [
  'state', 'account.create', 'account.settings', 'account.label', 'account.receive', 'account.reconnect',
  'account.diagnose', 'account.remove', 'account.approve', 'account.deny', 'defaults.set', 'session.rename',
  'session.remove', 'delivery.retry',
  'qr.start', 'qr.status', 'qr.cancel',
]
const missingEndpoints = endpoints.filter((endpoint) => source.indexOf("'" + endpoint + "'") === -1)
check('api-contract 端点覆盖', missingEndpoints.length === 0, JSON.stringify(missingEndpoints))
check("不使用 alert / confirm", !/\balert\s*\(/.test(source) && !/(?<!\.)\bconfirm\s*\(/.test(source))
check("源码没有 console.* 调用", !/\bconsole\s*\.\s*(?:log|warn|error|info|debug|trace)\s*\(/.test(source))
check('不碰 sessionStorage / indexedDB / cookie', !/sessionStorage/.test(source) && !/indexedDB/.test(source) && !/document\s*\.\s*cookie/.test(source))
const storageKeys = source.match(/'dsh-im\.[A-Za-z0-9_.-]+'/g) || []
check('localStorage 只用于记住选中账号', /LAST_ACCOUNT_KEY\s*=\s*'dsh-im\.lastAccount'/.test(source) &&
  storageKeys.length === 1 && storageKeys[0] === "'dsh-im.lastAccount'", JSON.stringify(storageKeys))
check('轮询带指数退避与 60s 上限', /POLL_BASE_MS\s*=\s*4000/.test(source) && /POLL_MAX_MS\s*=\s*60000/.test(source) &&
  /visibilitychange/.test(source) && /AbortController/.test(source))

// ---------------------------------------------------------------- state store / HTTP 契约
// 通过设置页 inject 面拿真实 store / api，验证单例轮询、指数退避、hidden 暂停、退订与写请求头。
const settingsInject = settingsSlot && typeof settingsSlot.options.inject === 'function' ? settingsSlot.options.inject() : null
const store = settingsInject && settingsInject.store
const api = settingsInject && settingsInject.api
check('设置页 inject 暴露 store / api', Boolean(store) && typeof store.subscribe === 'function' && Boolean(api))

if (store && api) {
  const before = http.calls.length
  const offFirst = store.subscribe(() => {})
  await flush()
  check('第一个订阅者触发首次 state 请求', http.calls.length === before + 1, String(http.calls.length - before))
  const stateCall = http.calls[http.calls.length - 1]
  let stateBody = {}
  try { stateBody = JSON.parse(stateCall.init.body) } catch (error) { stateBody = {} }
  check('state 请求为 POST /im + same-origin + 无写标记', stateCall.url === '/im' && stateCall.init.method === 'POST' &&
    stateCall.init.credentials === 'same-origin' && stateBody.endpoint === 'state' &&
    stateBody.payload !== undefined && stateCall.init.headers['x-dsh-im-client'] === undefined)
  check('state 成功后写入 data', Boolean(store.getState().data) && store.getState().data.contractVersion === 1)
  check('成功后按 4s 轮询', timers().length === 1 && timers()[0].ms === 4000, JSON.stringify(timers().map((timer) => timer.ms)))
  const offSecond = store.subscribe(() => {})
  await flush()
  check('第二个订阅者不重复请求（单例）', http.calls.length === before + 1, String(http.calls.length - before))
  fireTimer()
  await flush()
  check('定时器到点再取一次 state', http.calls.length === before + 2, String(http.calls.length - before))
  http.failNext = true
  fireTimer()
  await flush()
  check('请求失败写入 error', Boolean(store.getState().error), String(store.getState().error))
  check('失败后指数退避到 8s', timers().length === 1 && timers()[0].ms === 8000, JSON.stringify(timers().map((timer) => timer.ms)))
  http.failNext = false
  store.invalidate()
  await flush()
  check('invalidate 立即刷新并清除 error', http.calls.length === before + 4 && store.getState().error === null,
    String(http.calls.length - before))

  // 写请求必须带 x-dsh-im-client: 1
  try { await api.accountLabel({ accountId: 'telegram_ab12cd34ef56', label: 'remark' }) } catch (error) { /* 桩返回 state 形状，不校验 value */ }
  const writeCall = http.calls[http.calls.length - 1]
  let writeBody = {}
  try { writeBody = JSON.parse(writeCall.init.body) } catch (error) { writeBody = {} }
  check('写请求带 x-dsh-im-client: 1', writeCall.init.headers['x-dsh-im-client'] === '1' &&
    writeBody.endpoint === 'account.label' && writeBody.payload && writeBody.payload.accountId === 'telegram_ab12cd34ef56')

  // qr.* 的写标记：start/cancel 带 x-dsh-im-client，status 是只读不带
  const qrBefore = http.calls.length
  try { await api.qrStart({ platform: 'feishu', settings: { model: 'm' } }) } catch (error) { /* 桩返回 state 形状 */ }
  let qrStartBody = {}
  try { qrStartBody = JSON.parse(http.calls[http.calls.length - 1].init.body) } catch (error) { qrStartBody = {} }
  check('qr.start 带写标记且 payload 正确', http.calls[http.calls.length - 1].init.headers['x-dsh-im-client'] === '1' &&
    qrStartBody.endpoint === 'qr.start' && qrStartBody.payload && qrStartBody.payload.platform === 'feishu')
  try { await api.qrStatus({ platform: 'feishu' }) } catch (error) { /* noop */ }
  const qrStatusCall = http.calls[http.calls.length - 1]
  check('qr.status 是只读请求（无写标记）', qrStatusCall.init.headers['x-dsh-im-client'] === undefined &&
    JSON.parse(qrStatusCall.init.body).endpoint === 'qr.status')
  try { await api.qrCancel({ platform: 'feishu' }) } catch (error) { /* noop */ }
  check('qr.cancel 带写标记', http.calls[http.calls.length - 1].init.headers['x-dsh-im-client'] === '1' &&
    JSON.parse(http.calls[http.calls.length - 1].init.body).endpoint === 'qr.cancel')
  check('qr 三次请求均为 POST /im', http.calls.slice(qrBefore).every((call) => call.url === '/im' && call.init.method === 'POST'))

  // {ok:false} 转成可展示的脱敏 message
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: false, error: { code: 'denied', message: 'redacted message' } }) })
  let envelopeError = ''
  try { await api.accountReceive({ accountId: 'x', receiveEnabled: false }) } catch (error) { envelopeError = error && error.message }
  check('{ok:false} 抛出脱敏 message', envelopeError === 'redacted message', envelopeError)
  globalThis.fetch = realFetch

  // hidden 暂停 / visible 恢复
  pendingTimers.clear()
  documentStub.visibilityState = 'hidden'
  documentStub.dispatch('visibilitychange')
  await flush()
  check('页面 hidden 时暂停轮询', timers().length === 0)
  const hiddenCalls = http.calls.length
  documentStub.visibilityState = 'visible'
  documentStub.dispatch('visibilitychange')
  await flush()
  check('页面 visible 时立即恢复轮询', http.calls.length === hiddenCalls + 1 && timers()[0] && timers()[0].ms === 4000,
    String(http.calls.length - hiddenCalls))

  // 最后一个订阅者退订：停定时器、解绑 visibilitychange
  offFirst()
  offSecond()
  await flush()
  check('最后一个订阅者退订后停止轮询', timers().length === 0)
  check('退订后移除 visibilitychange 监听', (docListeners.visibilitychange || []).length === 0)
}

// ---------------------------------------------------------------- 纯组件渲染
function callComponent(entry, props) {
  if (!entry || typeof entry.component !== 'function') return undefined
  return entry.component(props)
}
const badgeEntry = rowSlot
const iconEntry = panelSlot
const badge = callComponent(badgeEntry, { sessionId: 'im:telegram_ab12cd34ef56:dm:1710000000000:123456' })
const badgeSvg = badge ? findTag(badge, 'svg') : null
check('会话行徽标对 im: 会话渲染 16px 品牌 Logo', Boolean(badge) && badge.type === 'span' &&
  badge.props.className === 'imc-rowmark' && Boolean(badgeSvg) && badgeSvg.props.width === 16 && badgeSvg.props.height === 16 &&
  svgPaths(badgeSvg).length > 0)
check('会话行徽标对非 im: 会话返回 null', callComponent(badgeEntry, { sessionId: 'regular-session' }) === null &&
  callComponent(badgeEntry, {}) === null && callComponent(badgeEntry, null) === null)
const otherBadge = callComponent(badgeEntry, { sessionId: 'im:feishu_ff00:group:1710000000000:chat' })
const otherLogo = otherBadge ? findTag(otherBadge, 'svg') : null
check('会话行徽标按平台换 Logo（飞书 vs Telegram 不同 path）', Boolean(otherLogo) &&
  JSON.stringify(svgPaths(otherLogo)) !== JSON.stringify(svgPaths(badgeSvg)))
const unknownBadge = callComponent(badgeEntry, { sessionId: 'im:unknown_x:dm:1710000000000:chat' })
check('未知会话平台回退字母标', Boolean(findTag(unknownBadge, 'svg')) === false && textOf(unknownBadge).indexOf('U') >= 0)
const icon20 = callComponent(iconEntry, { size: 20, active: true })
const iconDefault = callComponent(iconEntry, {})
check('侧栏图标按 size 渲染且不含文字', Boolean(icon20) && icon20.type === 'svg' &&
  icon20.props.width === 20 && icon20.props.height === 20 &&
  icon20.children.every((child) => child && child.type === 'path') &&
  Boolean(iconDefault) && iconDefault.props.width === 18)

// ---------------------------------------------------------------- 扫码绑定（M3）
const testApi = plugin && plugin.__test
check('bundle 暴露离线测试钩子 __test', Boolean(testApi) &&
  typeof testApi.createQrSession === 'function' && typeof testApi.QrPanelView === 'function' &&
  typeof testApi.addAccountModes === 'function' && typeof testApi.buildQrSettings === 'function' &&
  typeof testApi.formatRemaining === 'function' && Boolean(testApi.components))

function i18nZh(key, vars) {
  const raw = dict && dict.zh && dict.zh[key] != null ? dict.zh[key] : key
  if (!vars) return raw
  return Object.keys(vars).reduce((text, name) => text.split('{' + name + '}').join(String(vars[name])), raw)
}
function elementProps(node) {
  const props = Object.assign({}, node.props || {})
  if (node.children && node.children.length > 0) {
    props.children = node.children.length === 1 ? node.children[0] : node.children
  }
  return props
}
function flattenNodes(node, out) {
  if (node == null || node === false || node === true) return out
  if (Array.isArray(node)) {
    for (const child of node) flattenNodes(child, out)
    return out
  }
  if (typeof node === 'string' || typeof node === 'number') return out
  if (typeof node !== 'object') return out
  if (typeof node.type === 'function') {
    flattenNodes(node.type(elementProps(node)), out)
    return out
  }
  out.push(node)
  for (const child of node.children || []) flattenNodes(child, out)
  return out
}
function textOf(node) {
  if (node == null || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node !== 'object') return ''
  if (typeof node.type === 'function') return textOf(node.type(elementProps(node)))
  return (node.children || []).map(textOf).join('')
}
function findTag(node, tag) {
  return flattenNodes(node, []).find((child) => child && child.type === tag) || null
}
function svgPaths(node) {
  return flattenNodes(node, []).filter((child) => child && child.type === 'path')
}
function buttonsOf(node) {
  return flattenNodes(node, []).filter((child) => child && (child.type === 'button' || child.type === 'prim:Button'))
}
function buttonByText(node, text) {
  return buttonsOf(node).find((button) => textOf(button) === text) || null
}

if (testApi) {
  // 平台 kind → 弹窗分支
  const modesQr = testApi.addAccountModes('qr')
  const modesBoth = testApi.addAccountModes('qr-or-credentials')
  const modesManual = testApi.addAccountModes('credentials')
  check('qr 平台只显示扫码分支', modesQr.hasQr === true && modesQr.hasManual === false &&
    modesQr.showTabs === false && modesQr.initialTab === 'qr', JSON.stringify(modesQr))
  check('qr-or-credentials 显示 SegmentedTabs 且默认扫码', modesBoth.hasQr === true && modesBoth.hasManual === true &&
    modesBoth.showTabs === true && modesBoth.initialTab === 'qr', JSON.stringify(modesBoth))
  check('credentials 平台保持手动表单', modesManual.hasQr === false && modesManual.hasManual === true &&
    modesManual.showTabs === false && modesManual.initialTab === 'manual', JSON.stringify(modesManual))

  // qr.start 的 settings 只带契约字段
  const qrSettings = testApi.buildQrSettings({
    provider: 'deepseek', model: 'deepseek-chat', cwd: '', permission: 'default',
    unknown: 'drop-me', sendMode: 'queue',
    commandPermissions: { dm: { enabled: true }, group: { enabled: false } },
  })
  check('qr.start settings 只发送契约字段', qrSettings.provider === 'deepseek' &&
    qrSettings.model === 'deepseek-chat' && qrSettings.sendMode === 'queue' &&
    !Object.prototype.hasOwnProperty.call(qrSettings, 'cwd') &&
    !Object.prototype.hasOwnProperty.call(qrSettings, 'unknown') &&
    qrSettings.commandPermissions && qrSettings.commandPermissions.group.enabled === false,
    JSON.stringify(qrSettings))
  check('倒计时格式 m:ss', testApi.formatRemaining(0) === '0:00' && testApi.formatRemaining(61000) === '1:01' &&
    testApi.formatRemaining(3599000) === '59:59' && testApi.formatRemaining(Number.NaN) === '0:00')

  // 设置页布局：平台卡分组 + 嵌套账号 + 待批准在卡上方 + 诊断在账号弹窗内
  const layoutPlatforms = [
    { platform: 'telegram', label: 'Telegram', implemented: true, fields: [] },
    { platform: 'feishu', label: 'Feishu', implemented: true, fields: [] },
    { platform: 'discord', label: 'Discord', implemented: false, fields: [] },
  ]
  const layoutAccounts = [
    { id: 'telegram_aa', platform: 'telegram', label: 'T 号', online: true, receiveEnabled: true, enabled: true },
    { id: 'telegram_bb', platform: 'telegram', label: 'T2 号', online: false, receiveEnabled: true, enabled: true },
    { id: 'feishu_cc', platform: 'feishu', label: 'F 号', online: true, receiveEnabled: true, enabled: true },
  ]
  const layoutGroups = testApi.platformGroups(layoutPlatforms, layoutAccounts)
  const telegramGroup = layoutGroups.find((group) => group.meta.platform === 'telegram')
  const feishuGroup = layoutGroups.find((group) => group.meta.platform === 'feishu')
  const discordGroup = layoutGroups.find((group) => group.meta.platform === 'discord')
  check('平台卡按 CHANNEL_ORDER 分组且账号嵌套在平台内', layoutGroups[0].meta.platform === 'feishu' &&
    telegramGroup.accounts.length === 2 && feishuGroup.accounts.length === 1 && discordGroup.accounts.length === 0,
    JSON.stringify(layoutGroups.map((group) => [group.meta.platform, group.accounts.length])))
  check('默认展开上次选中账号所在平台', testApi.initialExpandedPlatform(layoutGroups, 'telegram_bb') === 'telegram' &&
    testApi.initialExpandedPlatform(layoutGroups, 'feishu_cc') === 'feishu' &&
    testApi.initialExpandedPlatform(layoutGroups, 'missing') === '' &&
    testApi.initialExpandedPlatform(layoutGroups, '') === '')
  const statusCases = [
    [{ online: true, receiveEnabled: true, enabled: true }, 'success', 'account.statusConnected'],
    [{ online: false, receiveEnabled: true, enabled: true }, 'warn', 'account.statusConnecting'],
    [{ online: false, receiveEnabled: true, enabled: false }, 'neutral', 'account.statusStopped'],
    [{ online: true, receiveEnabled: false, enabled: true }, 'warn', 'account.statusReceivePaused'],
    [{ online: false, receiveEnabled: true, enabled: true, lastError: 'x' }, 'warn', 'account.statusDisconnected'],
  ]
  check('账号状态 Tag 覆盖五种状态', statusCases.every(([account, tone, key]) => {
    const status = testApi.accountStatusOf(account, i18nZh)
    return status.tone === tone && status.text === i18nZh(key)
  }), JSON.stringify(statusCases.map(([account]) => testApi.accountStatusOf(account, i18nZh))))

  const sectionSource = source.slice(source.indexOf('const SettingsSection = React.memo'), source.indexOf('// ---------------------------------------------------------------- 主栏 IM 频道'))
  check('待批准区块在平台卡上方', sectionSource.indexOf('PendingBlock') >= 0 && sectionSource.indexOf('PendingBlock') < sectionSource.indexOf('PlatformCard'))
  check('页面不再有独立「账号」卡片', !/accounts\.title/.test(sectionSource) && !/accounts\.empty/.test(sectionSource) &&
    !/className: 'imc-accounts'/.test(sectionSource))
  check('默认设置卡在平台卡下方', sectionSource.indexOf('DefaultsSection') > sectionSource.indexOf('PlatformCard'))
  const platformSource = source.slice(source.indexOf('function PlatformCard'), source.indexOf('function AccountRow'))
  check('账号行嵌套在平台卡展开区', platformSource.indexOf('AccountRow') >= 0 && platformSource.indexOf('imc-plist') >= 0)
  check('平台手风琴行带 aria-expanded 与选中回调', platformSource.indexOf("'aria-expanded'") >= 0 && platformSource.indexOf('onToggle') >= 0 &&
    platformSource.indexOf('selectedId') >= 0 && platformSource.indexOf('onSelect') >= 0)
  check('旧账号设置 / 诊断 Modal 已删除', !/function AccountSettingsModal/.test(source) && !/function DiagnoseModal/.test(source) &&
    source.indexOf("t('settingsModal.title')") === -1)
  const inspectorSource = source.slice(source.indexOf('function AccountInspector'), source.indexOf('const SettingsSection = React.memo'))
  check('右栏 inspector 含字段 / 更多设置 / 底部按钮', inspectorSource.indexOf('imc-insp-fields') >= 0 &&
    inspectorSource.indexOf("t('field.cwd')") >= 0 && inspectorSource.indexOf("t('field.model')") >= 0 &&
    inspectorSource.indexOf("t('field.permission')") >= 0 && inspectorSource.indexOf("t('defaults.privateAccess')") >= 0 &&
    inspectorSource.indexOf("t('inspector.more')") >= 0 && inspectorSource.indexOf("t('inspector.check')") >= 0 &&
    inspectorSource.indexOf("t('account.reconnect')") >= 0 && inspectorSource.indexOf("t('inspector.remove')") >= 0 &&
    inspectorSource.indexOf('imc-checks') >= 0)
  check('删除右栏虚线空态框（无选中时右栏空白）', !/imc-insp-empty/.test(source) && !/t\('inspector\.empty'\)/.test(sectionSource))
  check('无账号时设置页单栏', /imc-settings-body-single/.test(source) &&
    /\.imc-settings-body-single\{grid-template-columns:1fr\}/.test(source) &&
    sectionSource.indexOf("'imc-settings-body-single'") >= 0 && sectionSource.indexOf('hasAccounts') >= 0)
  check('两栏容器与窄屏单栏降级', /\.imc-settings-body\{[^}]*grid-template-columns:minmax\(260px,320px\) 1fr/.test(source) &&
    /@media \(max-width:720px\)\{\.imc-settings-body\{grid-template-columns:1fr\}\}/.test(source))
  check('默认设置入口在左栏底部（不再占整卡）', sectionSource.indexOf("className: 'imc-defaults-entry'") > sectionSource.indexOf("className: 'imc-platforms'") &&
    sectionSource.indexOf('DefaultsSection') >= 0 && sectionSource.indexOf('defaultsOpen') >= 0)
  check('账号 id 脱敏截断', testApi.maskAccountId('telegram_ab12cd34ef56') === 'telegram_…ef56' &&
    testApi.maskAccountId('short') === 'short')

  // 品牌 Logo：9 平台内联 SVG、尺寸 16/24/26、未知平台字母回退、无 img/外链
  const brandPlatforms = ['dingtalk', 'feishu', 'lark', 'weixin', 'wecom', 'qq', 'telegram', 'discord', 'slack']
  const brandKeys = Object.keys(testApi.BRAND_ICONS || {})
  check('BRAND_ICONS 覆盖 9 个平台', brandKeys.length === 9 &&
    brandPlatforms.every((platform) => brandKeys.indexOf(platform) >= 0), JSON.stringify(brandKeys))
  check('BRAND_ICONS 在 #region brand-icons 内且附商标声明', /\/\/ #region brand-icons/.test(source) &&
    /\/\/ #endregion brand-icons/.test(source) &&
    /Brand icons adapted from @michengai\/dsh-im-connect \(Apache-2\.0\)/.test(source))
  const logoResults = brandPlatforms.map((platform) => testApi.PlatformLogo({ platform, size: 24 }))
  const logoProblem = logoResults.map((node) => {
    const svg = findTag(node, 'svg')
    if (!svg) return 'no-svg'
    if (svg.props.width !== 24 || svg.props.height !== 24) return 'bad-size'
    if (!svg.props.viewBox) return 'no-viewBox'
    if (svgPaths(svg).length === 0) return 'bad-shape'
    return ''
  }).find(Boolean)
  check('9 个平台都渲染 <svg> 品牌图形（无字母文本）', !logoProblem, logoProblem || '')
  check('Logo 尺寸只接受 16/24/26', testApi.PlatformLogo({ platform: 'telegram', size: 16 }).props.style.width === '16px' &&
    testApi.PlatformLogo({ platform: 'telegram', size: 26 }).props.style.width === '26px' &&
    testApi.PlatformLogo({ platform: 'telegram', size: 20 }).props.style.width === '24px')
  const wecomCompact = findTag(testApi.PlatformLogo({ platform: 'wecom', size: 16, compact: true }), 'svg')
  const wecomBig = findTag(testApi.PlatformLogo({ platform: 'wecom', size: 26 }), 'svg')
  const discordCompact = findTag(testApi.PlatformLogo({ platform: 'discord', size: 16, compact: true }), 'svg')
  check('wecom / discord 16px 使用 compact viewBox', Boolean(wecomCompact) && Boolean(discordCompact) &&
    wecomCompact.props.viewBox !== wecomBig.props.viewBox && svgPaths(wecomCompact).length === svgPaths(wecomBig).length - 1,
  String(wecomCompact && wecomCompact.props.viewBox) + ' vs ' + String(wecomBig && wecomBig.props.viewBox) + ' paths ' + String(svgPaths(wecomCompact).length) + '/' + String(svgPaths(wecomBig).length))
  const unknownLogo = testApi.PlatformLogo({ platform: 'myspace', size: 16 })
  check('未知平台回退字母标（无品牌色）', unknownLogo.type === 'span' &&
    String(unknownLogo.props.className).indexOf('imc-logo-fallback') >= 0 && textOf(unknownLogo) === 'M')
  check('品牌图标不使用 <img> / 外链 URL', !/h\('img'/.test(source.slice(source.indexOf('#region brand-icons'), source.indexOf('#endregion brand-icons'))) &&
    !/https?:\/\//.test(source.slice(source.indexOf('#region brand-icons'), source.indexOf('#endregion brand-icons'))))
  const panelSource = source.slice(source.indexOf('const ChannelsPanel'), source.indexOf('// ---------------------------------------------------------------- 侧栏图标'))
  check('频道面板分组头 / 平台行 / inspector 标题 / 添加弹窗都换用 PlatformLogo',
    /PlatformLogo/.test(source.slice(source.indexOf('function PlatformCard'), source.indexOf('function AccountRow'))) &&
    /PlatformLogo/.test(source.slice(source.indexOf('function AccountInspector'), source.indexOf('const SettingsSection'))) &&
    /PlatformLogo/.test(source.slice(source.indexOf('function AddAccountModal'), source.indexOf('function toSettings'))) &&
    /PlatformLogo/.test(panelSource))

  // SegmentedTabs 走官方 primitive（adapter 只做 props 映射）
  const tabs = flattenNodes(testApi.SegmentedTabs({
    label: i18nZh('qr.tabsAria'),
    value: 'qr',
    items: [{ value: 'qr', label: i18nZh('qr.tabQr') }, { value: 'manual', label: i18nZh('qr.tabManual') }],
  }), [])[0]
  check('SegmentedTabs 委托官方 primitive 且映射扫码/手动两 tab', tabs.type === 'prim:SegmentedTabs' &&
    tabs.props.items.length === 2 && tabs.props.items[0].value === 'qr' && tabs.props.items[1].value === 'manual' &&
    tabs.props.items[0].label === i18nZh('qr.tabQr') && tabs.props.value === 'qr' && tabs.props.label === i18nZh('qr.tabsAria'))

  // 扫码面板各状态渲染（纯展示层，对齐 im-connect）
  const basePairing = { phase: 'waiting', qrImage: 'data:image/png;base64,AAAA', expiresAt: 1700000060000, pollIntervalMs: 2000 }
  const waiting = testApi.QrPanelView({
    t: i18nZh,
    platform: 'feishu',
    platformLabel: '飞书',
    phase: 'waiting',
    pairing: basePairing,
    remainingMs: 65000,
    onRegenerate() {},
  })
  const qrImg = findTag(waiting, 'img')
  check('waiting 渲染二维码 <img>（无虚线大框/占位文案）', Boolean(qrImg) && qrImg.props.src === basePairing.qrImage &&
    String(qrImg.props.alt).indexOf('飞书') >= 0 && !/imc-qrbox|imc-qr-placeholder/.test(JSON.stringify(waiting)))
  check('waiting 显示平台扫码提示与倒计时', textOf(waiting).indexOf(i18nZh('qr.scanHint', { platform: '飞书' })) >= 0 &&
    textOf(waiting).indexOf(i18nZh('qr.expiresIn', { time: '1:05' })) >= 0,
  textOf(waiting))
  check('二维码面板不再有取消按钮（用右上 X 关闭）', !buttonByText(waiting, i18nZh('action.cancel')) &&
    !buttonByText(waiting, i18nZh('qr.regenerate')))

  const scanned = testApi.QrPanelView({ t: i18nZh, phase: 'scanned', pairing: { ...basePairing, phase: 'scanned' }, remainingMs: 30000 })
  check('scanned 显示手机确认提示', textOf(scanned).indexOf(i18nZh('qr.scanned')) >= 0)

  const saving = testApi.QrPanelView({ t: i18nZh, phase: 'saving', pairing: { ...basePairing, phase: 'saving' }, remainingMs: 0 })
  check('saving 显示保存提示且无按钮', textOf(saving).indexOf(i18nZh('qr.saving')) >= 0 && buttonsOf(saving).length === 0)

  const expired = testApi.QrPanelView({
    t: i18nZh,
    phase: 'expired',
    pairing: { phase: 'expired', error: 'expired' },
    remainingMs: 0,
    onRegenerate() {},
  })
  const expiredRetry = buttonByText(expired, i18nZh('qr.regenerate'))
  check('expired 显示友好原因 + outline 重新生成', textOf(expired).indexOf(i18nZh('qr.reasonExpired')) >= 0 &&
    textOf(expired).indexOf('expired') < 0, textOf(expired))
  check('expired 重新生成按钮为 outline 且无取消按钮', Boolean(expiredRetry) && expiredRetry.props.variant === 'outline' &&
    !buttonByText(expired, i18nZh('action.cancel')))

  const failed = testApi.QrPanelView({ t: i18nZh, phase: 'failed', error: 'network', pairing: { phase: 'failed', error: 'network' }, remainingMs: 0 })
  check('failed 只显示映射后的友好原因，不显示原始码', textOf(failed).indexOf(i18nZh('qr.reasonNetwork')) >= 0 &&
    !/原因|Reason:/.test(textOf(failed)) && textOf(failed).indexOf('network') < 0,
  textOf(failed))
  check('failed 提供 outline 重新生成', (() => {
    const button = buttonByText(failed, i18nZh('qr.regenerate'))
    return Boolean(button) && button.props.variant === 'outline'
  })())

  const succeeded = testApi.QrPanelView({ t: i18nZh, phase: 'success', pairing: { phase: 'success' }, remainingMs: 0 })
  check('success 显示绿色绑定成功文案', textOf(succeeded).indexOf(i18nZh('qr.saved')) >= 0)

  const starting = testApi.QrPanelView({ t: i18nZh, phase: 'starting', pairing: null, remainingMs: 0 })
  check('starting 只显示一行生成中文案', textOf(starting).indexOf(i18nZh('qr.generating')) >= 0 &&
    !findTag(starting, 'img') && !/imc-qrbox/.test(JSON.stringify(starting)))

  const noExpiry = testApi.QrPanelView({
    t: i18nZh,
    phase: 'waiting',
    pairing: { phase: 'waiting', qrImage: 'data:image/png;base64,AAA' },
    remainingMs: 0,
  })
  check('没有 expiresAt 时不误判为过期', textOf(noExpiry).indexOf(i18nZh('qr.scanHint', { platform: '' })) >= 0 &&
    textOf(noExpiry).indexOf(i18nZh('qr.reasonExpired')) === -1)

  // 绑定弹窗结构：设置区在 tabs 上方、720 宽、受控例外尺寸
  const bindSource = source.slice(source.indexOf('function AddAccountModal'), source.indexOf('function toSettings'))
  // 顶部 actions / 更新检查
  const headSource = source.slice(source.indexOf('const SettingsSection = React.memo'), source.indexOf('function groupOfAccount'))
  check('顶部版本 / GitHub / Issues / 检查更新（无刷新按钮）', headSource.indexOf("'v' + version") >= 0 &&
    headSource.indexOf('GITHUB_URL') >= 0 && headSource.indexOf('ISSUES_URL') >= 0 &&
    headSource.indexOf("t('action.checkUpdate')") >= 0 && headSource.indexOf("t('action.refresh')") === -1)
  check('打开页面静默 update-check(false)，点击才 force + 弹窗', /updateCheck\(\{ force: force === true \}\)/.test(source) &&
    headSource.indexOf('runUpdateCheck(false, false)') >= 0 && headSource.indexOf('runUpdateCheck(true, true)') >= 0)
  const updateSource = source.slice(source.indexOf('function UpdateModal'), source.indexOf('const SettingsSection = React.memo'))
  check('更新弹窗含运行/最新版本、状态、说明、命令与复制/重新检查', updateSource.indexOf("t('update.current')") >= 0 &&
    updateSource.indexOf("t('update.latest')") >= 0 && updateSource.indexOf("t('update.statusLatest')") >= 0 &&
    updateSource.indexOf("t('update.statusAvailable'") >= 0 && updateSource.indexOf("t('update.statusFailed'") >= 0 &&
    updateSource.indexOf("t('update.noAutoUpdate')") >= 0 && updateSource.indexOf("t('update.command')") >= 0 &&
    updateSource.indexOf("t('action.copy')") >= 0 && updateSource.indexOf("t('update.recheck')") >= 0)
  check('update-check 端点与 API 封装', source.indexOf("'update-check'") >= 0 &&
    source.indexOf('updateCheck:') >= 0 && source.indexOf("unwrap('update-check'") >= 0)

  // 添加账号设置区：六个 catalog 下拉（无 SegmentedTabs/文本输入）
  const bindSource2 = source.slice(source.indexOf('function BindSettingsBlock'), source.indexOf('function AddAccountModal'))
  check('设置区 7 个 Select 且来自 catalog', (bindSource2.match(/h\(NativeSelect,/g) || []).length === 7 &&
    bindSource2.indexOf('catalogWorkspaceOptions') >= 0 && bindSource2.indexOf('catalogModelOptions') >= 0 &&
    bindSource2.indexOf('catalogPermissionOptions') >= 0 && bindSource2.indexOf('catalogAgentPresetOptions') >= 0 &&
    bindSource2.indexOf('optionsForPrivateAccess') >= 0 && bindSource2.indexOf('optionsForGroupAccess') >= 0 && bindSource2.indexOf('optionsForSendMode') >= 0,
  String((bindSource2.match(/h\(NativeSelect,/g) || []).length))
  check('设置区不再使用 SegmentedTabs / 文本输入', bindSource2.indexOf('SegmentedTabs') === -1 &&
    bindSource2.indexOf('TextField') === -1)
  check('设置区两列 grid（列距 16 / 行距 12 / padding16 / radius12 / border-l1）',
    /\.imc-bind-settings\{[^}]*grid-template-columns:1fr 1fr[^}]*gap:12px 16px[^}]*padding:16px[^}]*border-radius:12px[^}]*border:1px solid var\(--dsw-alias-border-l1/.test(source))
  const sampleCatalog = {
    providers: [{ id: 'deepseek', name: 'DeepSeek', models: [{ id: 'chat', name: 'Chat' }] }],
    workspaces: [{ path: '/demo/repo', title: 'Demo' }, { path: '/demo/ops', title: '' }],
    permissions: [{ value: 'default', name: 'Default' }],
    agentPresets: [{ id: 'standard', name: 'Standard' }],
  }
  check('catalog 下拉选项构造正确', testApi.catalogModelOptions(sampleCatalog, i18nZh).length === 2 &&
    testApi.catalogModelOptions(sampleCatalog, i18nZh)[1].value === 'deepseek::chat' &&
    testApi.catalogModelOptions(sampleCatalog, i18nZh)[1].label === 'DeepSeek / Chat' &&
    testApi.catalogWorkspaceOptions(sampleCatalog, i18nZh)[1].label === 'Demo' &&
    testApi.catalogWorkspaceOptions(sampleCatalog, i18nZh)[2].label === '/demo/ops' &&
    testApi.catalogPermissionOptions(sampleCatalog, i18nZh)[1].value === 'default' &&
    testApi.catalogAgentPresetOptions(sampleCatalog, i18nZh)[1].value === 'standard' &&
    testApi.splitModelValue('deepseek::chat').model === 'chat' && testApi.modelValueOf({ provider: 'deepseek', model: 'chat' }) === 'deepseek::chat')

  check('设置区（BindSettingsBlock）在 tabs 上方', bindSource.indexOf('h(BindSettingsBlock') >= 0 &&
    bindSource.indexOf('h(BindSettingsBlock') < bindSource.indexOf('tabs,'))
  check('标题使用「配置 X」+ 平台 Logo', bindSource.indexOf("t('qr.bindTitle'") >= 0 && bindSource.indexOf('PlatformLogo') >= 0)
  check('新建账号提交 settings（含 defaults 预填）', bindSource.indexOf('settings: bindSettings') >= 0 &&
    bindSource.indexOf('buildQrSettings(defaults)') >= 0 && bindSource.indexOf('onChange: patchBind') >= 0)
  check('二维码 200×200 / 白底 / 12px 圆角', /\.imc-qr-img\{[^}]*width:200px[^}]*height:200px[^}]*border-radius:12px/.test(source) &&
    /\.imc-qr-img\{[^}]*background:var\(--dsw-alias-bg-layer-1/.test(source))
  check('无 220px 虚线二维码框', !/imc-qrbox/.test(source) && !/qr\.placeholder/.test(source))
  check('tabs 受控例外：32px 容器 / 26px 项 / 13px', /\.imc-bind-tabs\{height:32px/.test(source) &&
    /\.imc-bind-tabs \[role="tab"\][^{]*\{height:26px;font-size:13px\}/.test(source))
  check('手动表单 36px 高 / 13px / radius 8', /\.imc-bind-field input,\.imc-bind-field select\{height:36px;padding:0 12px;font-size:13px;border-radius:8px\}/.test(source))
  check('手动 footer 取消 outline + 添加 primary', /variant: 'outline', onClick: close/.test(bindSource) &&
    /variant: 'primary', disabled: busy, onClick: submit/.test(bindSource))
  check('弹窗宽 720（wide）', /\.imc-modal-wide\{width:720px/.test(source) && bindSource.indexOf('wide: true') >= 0)
  check('DSH 0.3 宽弹窗：双类提权 + content 不覆写 padding + 矮视口可滚动', /\.imc-modal-wide\.imc-modal-wide\{width:720px;max-width:calc\(100vw - 48px\);max-height:calc\(100vh - 48px\);overflow-y:auto\}/.test(source) &&
    !/\.imc-modal-content\{[^}]*padding/.test(source))
  check('仅私聊平台隐藏群聊设置（withGroups / imc-bind-cmd-full）', bindSource.indexOf('withGroups:') >= 0 &&
    source.indexOf('const withGroups = props.withGroups !== false') >= 0 && source.indexOf("'imc-bind-cmd imc-bind-cmd-full'") >= 0 &&
    /\.imc-bind-cmd-full\{grid-column:1\/-1\}/.test(source))

  // 轮询/倒计时控制器：用假定时器验证 start/poll/success/expired/cleanup/cancel/restart
  function makeFakeTimers() {
    let seq = 0
    const map = new Map()
    return {
      setInterval(fn, ms) { const id = ++seq; map.set(id, { fn, ms }); return id },
      clearInterval(id) { map.delete(id) },
      list() { return Array.from(map.values()) },
      count() { return map.size },
      fire(ms) {
        for (const [id, entry] of Array.from(map.entries())) {
          if (entry.ms !== ms || !map.has(id)) continue
          entry.fn()
        }
      },
    }
  }

  {
    const timers = makeFakeTimers()
    let now = 1700000000000
    const calls = { start: [], status: 0, cancel: 0 }
    const qrApi = {
      qrStart: async (payload) => {
        calls.start.push(payload)
        return { pairing: { phase: 'waiting', qrImage: 'data:image/png;base64,AAA', expiresAt: now + 60000, pollIntervalMs: 2000 } }
      },
      qrStatus: async () => {
        calls.status += 1
        return {
          pairing: calls.status >= 2
            ? { phase: 'success', accountId: 'feishu_abc', expiresAt: now + 60000, pollIntervalMs: 2000 }
            : { phase: 'waiting', qrImage: 'data:image/png;base64,AAA', expiresAt: now + 60000, pollIntervalMs: 2000 },
        }
      },
      qrCancel: async () => { calls.cancel += 1; return { pairing: { phase: 'idle' } } },
    }
    const updates = []
    let successPairing = null
    const session = testApi.createQrSession({
      api: qrApi,
      platform: 'feishu',
      settings: { model: 'm' },
      now: () => now,
      setInterval: timers.setInterval,
      clearInterval: timers.clearInterval,
      onUpdate: (state) => updates.push(state),
      onSuccess: (pairing) => { successPairing = pairing },
    })
    await session.start()
    await flush()
    check('qr.start 携带 platform/settings', calls.start.length === 1 && calls.start[0].platform === 'feishu' &&
      calls.start[0].settings && calls.start[0].settings.model === 'm', JSON.stringify(calls.start[0]))
    check('start 后同时启动轮询与倒计时', timers.count() === 2 &&
      timers.list().some((entry) => entry.ms === 2000) && timers.list().some((entry) => entry.ms === 1000),
      JSON.stringify(timers.list().map((entry) => entry.ms)))
    check('start 后视图为 waiting 且带倒计时', updates.length > 0 &&
      updates[updates.length - 1].phase === 'waiting' && updates[updates.length - 1].remainingMs === 60000)
    now += 1000
    timers.fire(1000)
    await flush()
    check('倒计时每秒递减', updates[updates.length - 1].remainingMs === 59000, String(updates[updates.length - 1].remainingMs))
    timers.fire(2000)
    await flush()
    check('按 pollIntervalMs 轮询 qr.status', calls.status === 1, String(calls.status))
    timers.fire(2000)
    await flush()
    check('success 回调 accountId 并清空所有定时器', Boolean(successPairing) &&
      successPairing.accountId === 'feishu_abc' && timers.count() === 0, String(timers.count()))
  }

  {
    const timers = makeFakeTimers()
    const now = 1700000000000
    let statusCalls = 0
    const qrApi = {
      qrStart: async () => ({ pairing: { phase: 'waiting', qrImage: 'data:image/png;base64,AAA', expiresAt: now + 5000, pollIntervalMs: 1000 } }),
      qrStatus: async () => {
        statusCalls += 1
        return { pairing: { phase: 'expired', error: 'expired', expiresAt: now - 1, pollIntervalMs: 1000 } }
      },
      qrCancel: async () => ({ pairing: { phase: 'idle' } }),
    }
    const updates = []
    const session = testApi.createQrSession({
      api: qrApi, platform: 'weixin', now: () => now,
      setInterval: timers.setInterval, clearInterval: timers.clearInterval,
      onUpdate: (state) => updates.push(state),
    })
    await session.start()
    await flush()
    check('过期前保持轮询', timers.count() === 2)
    timers.fire(1000)
    await flush()
    check('expired 后停止轮询并保留原因', updates[updates.length - 1].phase === 'expired' &&
      updates[updates.length - 1].error === 'expired' && timers.count() === 0 && statusCalls === 1,
      String(statusCalls) + '/' + String(timers.count()))
  }

  {
    const timers = makeFakeTimers()
    let statusCalls = 0
    let cancelCalls = 0
    const qrApi = {
      qrStart: async () => ({ pairing: { phase: 'waiting', expiresAt: Date.now() + 60000, pollIntervalMs: 2000 } }),
      qrStatus: async () => { statusCalls += 1; return { pairing: { phase: 'waiting' } } },
      qrCancel: async () => { cancelCalls += 1; return { pairing: { phase: 'idle' } } },
    }
    const session = testApi.createQrSession({
      api: qrApi, platform: 'feishu', now: () => Date.now(),
      setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    })
    await session.start()
    await flush()
    const callsAtDispose = statusCalls
    session.dispose()
    await flush()
    check('卸载 dispose 清理定时器并向 Host 取消', timers.count() === 0 && cancelCalls === 1 &&
      statusCalls === callsAtDispose && statusCalls >= 0, String(cancelCalls))
  }

  {
    const timers = makeFakeTimers()
    let cancelCalls = 0
    const qrApi = {
      qrStart: async () => ({ pairing: { phase: 'waiting', expiresAt: Date.now() + 60000, pollIntervalMs: 2000 } }),
      qrStatus: async () => ({ pairing: { phase: 'waiting' } }),
      qrCancel: async () => { cancelCalls += 1; return { pairing: { phase: 'idle' } } },
    }
    const session = testApi.createQrSession({
      api: qrApi, platform: 'feishu', now: () => Date.now(),
      setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    })
    await session.start()
    await flush()
    await session.cancel()
    await session.cancel()
    check('取消按钮只发一次 qr.cancel 且清定时器', cancelCalls === 1 && timers.count() === 0, String(cancelCalls))
  }

  {
    const timers = makeFakeTimers()
    const calls = { start: 0, cancel: 0 }
    const qrApi = {
      qrStart: async () => { calls.start += 1; return { pairing: { phase: 'waiting', expiresAt: Date.now() + 60000, pollIntervalMs: 2000 } } },
      qrStatus: async () => ({ pairing: { phase: 'waiting' } }),
      qrCancel: async () => { calls.cancel += 1; return { pairing: { phase: 'idle' } } },
    }
    const session = testApi.createQrSession({
      api: qrApi, platform: 'feishu', now: () => Date.now(),
      setInterval: timers.setInterval, clearInterval: timers.clearInterval,
    })
    await session.start()
    await flush()
    await session.restart()
    await flush()
    check('重新生成 = qr.cancel + 新 qr.start', calls.cancel === 1 && calls.start === 2 && timers.count() === 2,
      String(calls.cancel) + '/' + String(calls.start) + '/' + String(timers.count()))
  }

  {
    const timers = makeFakeTimers()
    let failNext = true
    const qrApi = {
      qrStart: async () => ({ pairing: { phase: 'waiting', expiresAt: Date.now() + 60000, pollIntervalMs: 2000 } }),
      qrStatus: async () => {
        if (failNext) { failNext = false; throw new Error('network down') }
        return { pairing: { phase: 'waiting' } }
      },
      qrCancel: async () => ({ pairing: { phase: 'idle' } }),
    }
    const updates = []
    const session = testApi.createQrSession({
      api: qrApi, platform: 'feishu', now: () => Date.now(),
      setInterval: timers.setInterval, clearInterval: timers.clearInterval,
      onUpdate: (state) => updates.push(state),
    })
    await session.start()
    await flush()
    timers.fire(2000)
    await flush()
    check('轮询失败不打断扫码（保留定时器 + 错误）', timers.count() === 2 &&
      updates[updates.length - 1].error === 'network down', String(timers.count()))
  }

  const qrKeys = Object.keys((dict && dict.zh) || {}).filter((key) => key.indexOf('qr.') === 0)
  check('扫码 i18n 键齐全且中英一致', qrKeys.length >= 14 &&
    qrKeys.every((key) => Object.prototype.hasOwnProperty.call((dict && dict.en) || {}, key)), String(qrKeys.length))
}

// ---------------------------------------------------------------- 控制台
const consoleErrors = consoleEvents.filter((event) => event.level === 'error')
const consoleWarns = consoleEvents.filter((event) => event.level === 'warn')
check('加载 / apply 期间 0 条 console.error', consoleErrors.length === 0, JSON.stringify(consoleErrors.slice(0, 2)))
check('加载 / apply 期间 0 条 console.warn', consoleWarns.length === 0, JSON.stringify(consoleWarns.slice(0, 2)))

// ---------------------------------------------------------------- 汇总
const total = passes.length + failures.length
if (failures.length > 0) {
  console.log('')
  console.error('FAIL  ' + failures.length + '/' + total + ' 项未通过：')
  for (const failure of failures) console.error('  - ' + failure)
  process.exit(1)
}
console.log('')
console.log('OK  dsh-im client · ' + registeredSlots.length + ' 个槽 · ' + zhKeys.length + ' 个 i18n 键 · ' +
  styleTag.textContent.length + ' 字节样式 · ' + total + ' 项断言全部通过')
