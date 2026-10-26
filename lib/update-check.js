// dsh-im · 版本检查（只读）
//
// 只查询 npm registry 的 latest 版本并在设置页提示；**不做自更新**（升级走 DSH 插件管理页）。
// - 10 分钟内存缓存，force 可绕过；
// - 8s 超时、失败返回 error 而不抛；
// - 不把本机路径、profile 名、凭据写进返回值。
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const PACKAGE_NAME = '@ponydev/dsh-im'
export const REGISTRY = 'https://registry.npmjs.org/'
const CACHE_TTL_MS = 10 * 60 * 1000
const TIMEOUT_MS = 8000

let cached = { at: 0, data: null }

/** 从包内 package.json 读当前版本（失败回退 0.0.0）。 */
export function readCurrentVersion (manifestUrl = new URL('../package.json', import.meta.url)) {
  try {
    const manifest = JSON.parse(readFileSync(fileURLToPath(manifestUrl), 'utf8'))
    return typeof manifest.version === 'string' && manifest.version ? manifest.version : '0.0.0'
  } catch {
    return '0.0.0'
  }
}

/** 语义化版本比较：返回 1 / 0 / -1（预发布 < 正式；只做插件版本需要的程度）。 */
export function compareVersions (left, right) {
  const parse = (value) => {
    const text = String(value || '').trim().replace(/^v/i, '')
    const [main, pre] = text.split('-', 2)
    const nums = main.split('.').map((part) => Number.parseInt(part, 10) || 0)
    return { nums, pre: pre || '' }
  }
  const a = parse(left)
  const b = parse(right)
  for (let i = 0; i < Math.max(a.nums.length, b.nums.length); i += 1) {
    const delta = (a.nums[i] || 0) - (b.nums[i] || 0)
    if (delta !== 0) return delta > 0 ? 1 : -1
  }
  if (a.pre === b.pre) return 0
  if (!a.pre) return 1
  if (!b.pre) return -1
  return a.pre > b.pre ? 1 : -1
}

export function isNewer (candidate, current) {
  return compareVersions(candidate, current) > 0
}

/**
 * 查询最新版本。永不抛错：失败时返回 error 字段。
 * @param {{ force?: boolean, fetchImpl?: Function, manifestUrl?: URL }} [options]
 */
export async function checkForUpdate (options = {}) {
  const current = readCurrentVersion(options.manifestUrl)
  const now = Date.now()
  if (!options.force && cached.data && now - cached.at < CACHE_TTL_MS) {
    return { ...cached.data, current, cached: true }
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  let latest = null
  let error = ''
  try {
    const response = await fetchImpl(REGISTRY + PACKAGE_NAME.replace('/', '%2F') + '/latest', {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    })
    if (response?.ok) {
      const body = await response.json()
      latest = typeof body?.version === 'string' ? body.version : null
      if (!latest) error = 'registry 未返回版本号'
    } else if (response?.status === 404) {
      error = 'registry 还没有发布版本'
    } else {
      error = `registry 返回 HTTP ${response?.status ?? '?'}`
    }
  } catch (failure) {
    error = failure?.name === 'AbortError' ? '检查更新超时' : '无法连接 registry'
  } finally {
    clearTimeout(timer)
  }
  const data = {
    current,
    latest,
    updateAvailable: Boolean(latest && isNewer(latest, current)),
    registry: REGISTRY,
    checkedAt: new Date(now).toISOString(),
    error: error || undefined,
    command: `dsh plugin --profile <你的 profile> add ${PACKAGE_NAME}@latest`,
  }
  if (!error) cached = { at: now, data }
  return data
}

/** 测试用：清空缓存。 */
export function resetUpdateCache () {
  cached = { at: 0, data: null }
}
