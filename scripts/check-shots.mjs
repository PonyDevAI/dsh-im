// 截图来源门禁：docs/screenshots、docs/mockups 下的每张图必须在 MANIFEST 中登记，
// 且必须由 scripts/ 下的离线 harness 用假数据生成；禁止真机 / 真实账户截图。
//
// 登记格式（docs/screenshots/MANIFEST.md，一行一张）：
//   - `docs/screenshots/01-settings.png` ← `scripts/render-test.mjs`
//
// 扫描工作区而不是 `git ls-files`：新仓库首个 commit 前也要能拦住未登记的图。
// 目录不存在 / 没有图片时直接通过（M0 首版可以没有截图）。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const MANIFEST = 'docs/screenshots/MANIFEST.md'
const IMAGE_DIRS = ['docs/screenshots', 'docs/mockups']
const IMAGE_RE = /\.(png|jpe?g|webp|gif)$/i
const ENTRY_RE = /^-\s+`([^`]+)`\s+←\s+`([^`]+)`\s*$/

function walkImages (dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walkImages(full, out)
      continue
    }
    if (entry.isFile() && IMAGE_RE.test(entry.name)) out.push(full)
  }
  return out
}

const images = []
for (const dir of IMAGE_DIRS) {
  walkImages(join(ROOT, dir), images)
}
const relativeImages = images
  .map((full) => relative(ROOT, full).split(sep).join('/'))
  .sort()

if (relativeImages.length === 0) {
  console.log('shots gate: ok（docs/screenshots 与 docs/mockups 下没有截图，无需登记）')
  process.exit(0)
}

const manifestPath = join(ROOT, MANIFEST)
if (!existsSync(manifestPath)) {
  console.error(`shots gate: 发现 ${relativeImages.length} 张截图，但缺少 ${MANIFEST}`)
  console.error('  → 截图只能由离线 harness（scripts/*.mjs）生成，并在 MANIFEST 登记「文件 ← 生成脚本」')
  process.exit(1)
}

const entries = new Map()
for (const line of readFileSync(manifestPath, 'utf8').split('\n')) {
  const match = ENTRY_RE.exec(line.trim())
  if (!match) continue
  entries.set(match[1], match[2])
}

const problems = []
for (const image of relativeImages) {
  const source = entries.get(image)
  if (!source) {
    problems.push(`${image} 未在 ${MANIFEST} 登记`)
    continue
  }
  if (!/^scripts\/[A-Za-z0-9._-]+\.mjs$/.test(source)) {
    problems.push(`${image} 的来源 "${source}" 不是离线 harness（应为 scripts/*.mjs）`)
  }
}
for (const image of entries.keys()) {
  if (!relativeImages.includes(image)) problems.push(`${MANIFEST} 登记了不存在的文件：${image}`)
}

if (problems.length === 0) {
  console.log(`shots gate: ok（${relativeImages.length} 张截图均有离线 harness 来源登记）`)
  process.exit(0)
}

console.error('shots gate: 截图来源不合规：')
for (const problem of problems) console.error('  ' + problem)
process.exit(1)
