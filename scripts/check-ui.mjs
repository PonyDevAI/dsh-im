// UI 门禁：约束 lib/client.js（手写 ModuleLoader bundle）只用 DSH 官方能力与设计 token。
//
// 规则（命中即失败，输出 client.js:行号 [规则] 说明 → 修法）：
//   1. require 白名单        只允许 react / react-dom / @deepseek-ai/dsh-client-ui-primitives
//   2. no-console            客户端 bundle 不允许 console.*（宿主控制台由 Owner 负责，UI 静默降级）
//   3. token-only-color      裸色值只能出现在 var(--dsw-*, fallback) / var(--ds-*, fallback) 里
//   4. font-size             只允许 9.5 / 11 / 12 / 13 / 14 / 16 / 20（px）
//   5. border-radius         只允许 4 / 8 / 12 / 16 / 999（px），另允许 50%（8 = DSH radius-sm，表单控件用）
//   6. required-slots        必须注册四个槽位：settings.section / main / sidebar.panellist /
//                            sidebar.session.row.leading
//   7. required-locale       必须调用 locale.register(NS, { zh, en })（NS = 'dsh-im'）
//
// 字号与圆角白名单与 dsh-model-usage / dsh-system-hud 等插件的 UI 规范一致；新增值先改规范再改本脚本。
// 单独运行：node scripts/check-ui.mjs（由 npm run check 与 CI 强制执行）
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const CLIENT = fileURLToPath(new URL('../lib/client.js', import.meta.url))

const ALLOWED_REQUIRES = new Set([
  'react',
  'react-dom',
  '@deepseek-ai/dsh-client-ui-primitives',
])
const REQUIRED_SLOTS = [
  'settings.section',
  'main',
  'sidebar.panellist',
  'sidebar.session.row.leading',
]
const FONT_SIZES = new Set([9.5, 11, 12, 13, 14, 16, 20])
const RADII = new Set([4, 8, 12, 16, 999])
const RADIUS_PERCENT = new Set(['50%'])

function fail (message) {
  console.error('FAIL  ' + message)
  process.exit(1)
}

if (!existsSync(CLIENT)) {
  fail('UI 门禁需要 lib/client.js，但文件不存在：lib/client.js')
}
const source = readFileSync(CLIENT, 'utf8')
const lines = source.split('\n')

/** 偏移量 → 1 基行号（用于颜色扫描的全局偏移）。 */
function lineOf (offset) {
  let line = 1
  for (let i = 0; i < offset; i++) {
    if (source.charCodeAt(i) === 10) line += 1
  }
  return line
}

const hits = []
const hit = (line, rule, message, fix) => hits.push({ line, rule, message, fix })

const isCommentLine = (text) => {
  const trimmed = text.trim()
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')
}

// ---------------------------------------------------------------- 1. require 白名单
for (const line of source.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)) {
  const name = line[1]
  if (!ALLOWED_REQUIRES.has(name)) {
    hit(lineOf(line.index), 'require-whitelist', `不允许 require('${name}')`, '只允许 react / react-dom / @deepseek-ai/dsh-client-ui-primitives')
  }
}

// ---------------------------------------------------------------- 2. 禁止 console.*
for (let i = 0; i < lines.length; i++) {
  if (isCommentLine(lines[i])) continue
  const match = /\bconsole\s*\.\s*([A-Za-z]+)/.exec(lines[i])
  if (match) {
    hit(i + 1, 'no-console', `客户端不允许 console.${match[1]}`, '删除日志；需要诊断信息走 Host 侧 log.js（已脱敏）')
  }
}

// ---------------------------------------------------------------- 3. 裸色值必须在 var(--dsw-*/--ds-*) fallback 内
// 允许区间：每个 var(--dsw-…)/var(--ds-…) 从 "var(" 到它匹配的 ")"；fallback 里的 rgb()/hex 都算合法。
// 另允许品牌图标区（// #region brand-icons … // #endregion brand-icons）内的 SVG 品牌色：
// 品牌色不是 DSH 设计 token，只允许集中在该 region 内一次声明。
const allowedRanges = []
for (const match of source.matchAll(/var\(\s*--ds(?:w)?-[^)]*\)/g)) {
  allowedRanges.push([match.index, match.index + match[0].length])
}
for (const match of source.matchAll(/\/\/\s*#region brand-icons[\s\S]*?\/\/\s*#endregion brand-icons/g)) {
  allowedRanges.push([match.index, match.index + match[0].length])
}
const colorRe = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/g
for (const match of source.matchAll(colorRe)) {
  const start = match.index
  const inAllowed = allowedRanges.some(([from, to]) => start >= from && start < to)
  if (inAllowed) continue
  const lineNo = lineOf(start)
  const snippet = lines[lineNo - 1].trim().slice(0, 120)
  hit(lineNo, 'token-only-color', `裸色值 ${match[0]} 不在 var(--dsw-*/--ds-*) token 内：${snippet}`, '改用 var(--dsw-…, fallback)')
}

// ---------------------------------------------------------------- 4. font-size 白名单
function checkSizes (lineNo, rawValue) {
  const values = [...rawValue.matchAll(/([0-9]+(?:\.[0-9]+)?)px/g)].map((m) => Number(m[1]))
  for (const value of values) {
    if (FONT_SIZES.has(value)) continue
    hit(lineNo, 'font-size', `font-size 用了 ${value}px（不在白名单）`, '只允许 9.5 / 11 / 12 / 13 / 14 / 16 / 20')
  }
}
for (let i = 0; i < lines.length; i++) {
  const css = /font-size\s*:\s*([^;}]+)/g
  for (const match of lines[i].matchAll(css)) checkSizes(i + 1, match[1])
  const js = /fontSize\s*:\s*([^,}\n]+)/g
  for (const match of lines[i].matchAll(js)) checkSizes(i + 1, match[1])
}

// ---------------------------------------------------------------- 5. border-radius 白名单
function checkRadius (lineNo, rawValue) {
  // var(...) 里的 fallback 交给颜色/字号规则管，不在这里重复判断。
  if (/\bvar\(/.test(rawValue)) return
  const tokens = rawValue
    .replace(/['"]/g, '')
    .split(/[\s/]+/)
    .map((token) => token.trim())
    .filter(Boolean)
  for (const token of tokens) {
    if (RADIUS_PERCENT.has(token)) continue
    const numeric = /^([0-9]+(?:\.[0-9]+)?)px$/.exec(token)
    if (!numeric) {
      hit(lineNo, 'border-radius', `border-radius 用了无法识别的值 ${token}`, '只允许 4 / 12 / 16 / 999（px）或 50%')
      continue
    }
    const value = Number(numeric[1])
    if (!RADII.has(value)) {
      hit(lineNo, 'border-radius', `border-radius 用了 ${value}px（不在白名单）`, '只允许 4 / 12 / 16 / 999（px）或 50%')
    }
  }
}
for (let i = 0; i < lines.length; i++) {
  const css = /border-radius\s*:\s*([^;}]+)/g
  for (const match of lines[i].matchAll(css)) checkRadius(i + 1, match[1])
  const js = /borderRadius\s*:\s*([^,}\n]+)/g
  for (const match of lines[i].matchAll(js)) checkRadius(i + 1, match[1])
}

// ---------------------------------------------------------------- 6. 四个槽位必须注册
for (const slot of REQUIRED_SLOTS) {
  const escaped = slot.replace(/[.]/g, '\\.')
  // bundle 的注册入口是 ctx.slots.inject('<slot>', …)；只认这一种（槽名写错等于不注册）。
  const registered = new RegExp("slots\\.inject\\(\\s*['\"`]" + escaped + "['\"`]").test(source)
  if (!registered) {
    hit(0, 'required-slots', `缺少槽位注册：${slot}`, "用 ctx.slots.inject('<slot>', () => ctx.slots.register({ name: '<slot>', … }))")
  }
}

// ---------------------------------------------------------------- 7. i18n NS 必须注册
const localeRegistered =
  /locale\.register\(\s*NS\b/.test(source) ||
  /locale\.register\(\s*['"]dsh-im['"]/.test(source)
if (!localeRegistered) {
  hit(0, 'required-locale', "没有 locale.register(NS, { zh, en })（NS 应为 'dsh-im'）", '在 apply() 里 ctx.effect(() => ctx.locale.register(NS, { zh, en }))')
}

// ---------------------------------------------------------------- 汇总
if (hits.length === 0) {
  console.log('OK  check-ui: lib/client.js · require 白名单 / 无 console / token 颜色 / 字号 / 圆角 / 4 槽位 / locale 全部通过')
  process.exit(0)
}

console.error(`check-ui: ${hits.length} 处命中，禁止提交：`)
for (const item of hits) {
  const where = item.line > 0 ? `lib/client.js:${item.line}` : 'lib/client.js'
  console.error(`  ${where}  [${item.rule}]  ${item.message}  → ${item.fix}`)
}
process.exit(1)
