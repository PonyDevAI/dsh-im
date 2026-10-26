// 隐私门禁：禁止真实个人信息 / 本机标识 / 真实凭据进入仓库。
//
// 扫描范围 = 工作区里「会进仓库的文件」（不含 .git / node_modules / 二进制 / 本机凭据文件）：
//   lib/ locale/ docs/ scripts/ .github/ 以及根目录的 README/AGENTS/CHANGELOG/CONTRIBUTING/RELEASE 等。
//
// 为什么不用 `git ls-files`：本插件可能在新仓库里还没有首个 commit（或文件尚未 add），
// `git ls-files` 会什么都看不到、门禁静默通过。这里直接走工作区，未提交文件同样受检。
//
// 规则（命中即失败，输出 文件:行 [规则] 命中片段 → 修法）：
//   1. home-path          本机绝对路径 /Users/<name>/（改用 ~/… 或 <path>）
//   2. tailnet-ip         Tailscale CGNAT 真实设备 IP（100.64.0.x 测试段放行）
//   3. private-host       */.local、*.lan、*.internal、*.home.arpa 私有主机名（example/test 放行）
//   4. tsnet-fqdn         真实 tailnet 域名 *.*.ts.net（example-tailnet.ts.net 放行）
//   5. private-email      gmail/qq/163/outlook 等私人邮箱（提交身份只用 GitHub noreply）
//   6. telegram-token     形如 bot<digits>:<30+ 位> 或裸 <digits>:<30+ 位> 的 Telegram Bot Token
//   7. secret-token       GitHub / npm token、sk-…、xox[baprs]-… 等平台凭据
//   8. bearer-token       `Bearer <16+ 位>` 请求头（占位符 <token> / $VAR 不命中）
//   9. private-key        -----BEGIN … PRIVATE KEY----- 私钥头
//
// 放行的「示例值」：docs 里的 ~/.dsh 路径、<path>/<token> 占位符、100.64.0.x、
// example-tailnet.ts.net、example.local、123456789:AAH...（带省略号/占位词）等。
// 约定：tests/fixtures 里的假凭据必须一眼看出是假的（带 EXAMPLE / PLACEHOLDER / FAKE / DUMMY /
// NOT-A-REAL / xxxxxx 等标记），否则门禁会按真实凭据拦下——这是有意的，宁严勿松。
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

// 不扫：版本库内部、依赖、本机凭据文件（.gitignore 的 secrets.json 不是待提交内容）。
const SKIP_DIRS = new Set(['.git', 'node_modules', '.dsh', 'coverage'])
const SKIP_FILES = new Set(['secrets.json', '.DS_Store'])
const SKIP_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|icns|woff2?|ttf|otf|mp[34]|mov|h264|zip|tgz|gz|pdf|p12|cer)$/i
const MAX_BYTES = 4 * 1024 * 1024

const RULES = [
  {
    id: 'home-path',
    re: /\/Users\/[A-Za-z0-9._-]+\//g,
    hint: '本机绝对路径：改用 ~/… 或 <path>',
  },
  {
    id: 'tailnet-ip',
    re: /\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b/g,
    hint: 'Tailscale CGNAT 真实设备 IP：改用 192.0.2.x（RFC 5737）或 100.64.0.x 测试段',
    allow: (m) => /^100\.64\.0\.\d{1,3}$/.test(m),
  },
  {
    id: 'private-host',
    re: /(?<![A-Za-z0-9-])(?:[A-Za-z0-9][A-Za-z0-9-]*\.)+(?:local|lan|internal|home\.arpa)\b/gi,
    hint: '私有主机名：改用 example.local / node-a 等中性命名',
    allow: (m) => /(?:^|\.)(?:example|test)\.(?:local|lan|internal|home\.arpa)$/i.test(m),
  },
  {
    id: 'tsnet-fqdn',
    re: /\b[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.ts\.net\b/g,
    hint: '真实 tailnet 域名：改用 example-tailnet.ts.net / tail1234.ts.net',
    allow: (m) => /(?:^|\.)(?:example-tailnet|tail1234)\.ts\.net$/.test(m),
  },
  {
    id: 'private-email',
    re: /\b[A-Za-z0-9._%+-]+@(?:gmail|qq|163|outlook|hotmail|icloud|foxmail|126|sina|sohu)\.[A-Za-z.]{2,6}\b/gi,
    hint: '私人邮箱：提交身份只用 GitHub noreply 地址',
  },
  {
    id: 'telegram-token',
    re: /\bbot\d{6,12}:[A-Za-z0-9_-]{30,}\b/g,
    hint: '疑似 Telegram Bot Token（bot<id>:<token>）：禁止提交真实凭据',
    allow: (m) => /EXAMPLE|PLACEHOLDER|FAKE|DUMMY|NOT-?A-?REAL|x{6,}/i.test(m),
  },
  {
    id: 'telegram-token',
    re: /(?<![A-Za-z0-9])\d{6,12}:[A-Za-z0-9_-]{30,}(?![A-Za-z0-9_-])/g,
    hint: '疑似 Telegram Bot Token（<id>:<token>）：禁止提交真实凭据',
    allow: (m) => /EXAMPLE|PLACEHOLDER|FAKE|DUMMY|NOT-?A-?REAL|x{6,}/i.test(m),
  },
  {
    id: 'secret-token',
    re: /\b(?:ghp_|gho_|ghs_|github_pat_|npm_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-)[A-Za-z0-9_-]{4,}/g,
    hint: '疑似平台凭据（GitHub / npm / OpenAI / Slack）：禁止提交，改用占位符',
  },
  {
    id: 'bearer-token',
    re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g,
    hint: '真实 Bearer token：示例请写 Bearer <token> 或 Bearer $TOKEN',
  },
  {
    id: 'private-key',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
    hint: '私钥：禁止提交',
  },
]

function walk (dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      // 只放过 .github（workflow 也要过门禁），其余点目录（.git/.cache 等）跳过。
      if (entry.name.startsWith('.') && entry.name !== '.github') continue
      walk(full, out)
      continue
    }
    if (!entry.isFile()) continue
    if (SKIP_FILES.has(entry.name)) continue
    if (SKIP_EXT.test(entry.name)) continue
    out.push(full)
  }
  return out
}

let files
try {
  files = walk(ROOT)
} catch (error) {
  console.error('privacy gate: 扫描工作区失败：' + (error && error.message ? error.message : error))
  process.exit(1)
}

const hits = []
let scanned = 0
for (const full of files) {
  let text
  try {
    if (statSync(full).size > MAX_BYTES) continue
    text = readFileSync(full, 'utf8')
  } catch {
    continue
  }
  scanned += 1
  const file = relative(ROOT, full).split(sep).join('/')
  const lines = text.split('\n')
  for (const rule of RULES) {
    for (let i = 0; i < lines.length; i++) {
      rule.re.lastIndex = 0
      const matches = lines[i].match(rule.re)
      if (!matches) continue
      for (const match of matches) {
        if (rule.allow && rule.allow(match)) continue
        hits.push({ file, line: i + 1, rule: rule.id, sample: match, hint: rule.hint })
      }
    }
  }
}

if (hits.length === 0) {
  console.log(`privacy gate: ok（扫描 ${scanned} 个文件，未发现本机路径 / 私有主机名 / 真实凭据）`)
  process.exit(0)
}

console.error(`privacy gate: ${hits.length} 处命中，禁止提交：`)
for (const hit of hits) {
  console.error(`  ${hit.file}:${hit.line}  [${hit.rule}]  ${hit.sample}  → ${hit.hint}`)
}
process.exit(1)
