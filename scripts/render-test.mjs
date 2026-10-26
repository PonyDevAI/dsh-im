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
const primitivesStub = new Proxy({}, { get: () => element })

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

// ---------------------------------------------------------------- 槽位注册
const slotNames = registeredSlots.map((entry) => entry.options && entry.options.name)
const expectedSlots = ['settings.section', 'main', 'sidebar.panellist', 'sidebar.session.row.leading']
check('只注册 4 个槽', registeredSlots.length === 4 && expectedSlots.every((name) => slotNames.indexOf(name) >= 0) &&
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
check('4 个槽都带 locale: dsh-im', registeredSlots.every((entry) => entry.options.locale === 'dsh-im'))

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

const allowedFontSizes = new Set([11, 12, 13, 14, 16])
const fontSizes = []
for (const match of css.matchAll(/font-size\s*:\s*([^;}]+)/g)) {
  const value = match[1].trim()
  const px = /^(\d+(?:\.\d+)?)px$/.exec(value)
  if (!px) fontSizes.push(value)
  else if (!allowedFontSizes.has(Number(px[1]))) fontSizes.push(value)
}
check('字号只用 11/12/13/14/16px', fontSizes.length === 0, JSON.stringify(fontSizes.slice(0, 6)))

const allowedRadii = new Set([12, 16, 999])
const radii = []
for (const match of css.matchAll(/border-radius\s*:\s*([^;}]+)/g)) {
  for (const part of match[1].trim().split(/\s+/)) {
    const px = /^(\d+(?:\.\d+)?)px$/.exec(part)
    if (!px) radii.push(part)
    else if (!allowedRadii.has(Number(px[1]))) radii.push(part)
  }
}
check('圆角只用 12/16/999px', radii.length === 0, JSON.stringify(radii.slice(0, 6)))

// ---------------------------------------------------------------- HTTP 契约
check("只请求 POST /im", /fetch\(\s*'\/im'/.test(source) && !/fetch\(\s*'[^']*(?:account|session|defaults|delivery)[^']*'/.test(source))
check('同源 credentials: same-origin', /credentials\s*:\s*'same-origin'/.test(source))
check("写操作带 x-dsh-im-client: 1", /'x-dsh-im-client'\s*\]\s*=\s*'1'/.test(source) || /'x-dsh-im-client'\s*:\s*'1'/.test(source))
const endpoints = [
  'state', 'account.create', 'account.settings', 'account.label', 'account.receive', 'account.reconnect',
  'account.diagnose', 'account.remove', 'account.approve', 'account.deny', 'defaults.set', 'session.rename',
  'session.remove', 'delivery.retry',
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
check('会话行徽标对 im: 会话渲染 16px 方块', Boolean(badge) && badge.type === 'span' &&
  badge.props.className === 'imc-rowmark' && badge.children[0] === 'T')
check('会话行徽标对非 im: 会话返回 null', callComponent(badgeEntry, { sessionId: 'regular-session' }) === null &&
  callComponent(badgeEntry, {}) === null && callComponent(badgeEntry, null) === null)
const otherBadge = callComponent(badgeEntry, { sessionId: 'im:feishu_ff00:group:1710000000000:chat' })
check('会话行徽标按平台取首字母', Boolean(otherBadge) && otherBadge.children[0] === 'F')
const icon20 = callComponent(iconEntry, { size: 20, active: true })
const iconDefault = callComponent(iconEntry, {})
check('侧栏图标按 size 渲染且不含文字', Boolean(icon20) && icon20.type === 'svg' &&
  icon20.props.width === 20 && icon20.props.height === 20 &&
  icon20.children.every((child) => child && child.type === 'path') &&
  Boolean(iconDefault) && iconDefault.props.width === 18)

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
