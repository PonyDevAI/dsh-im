// dsh-im · 日志
//
// 文件轮转 + 脱敏。任何可能带凭据的字符串在落盘前必须过 redact()：
// - Telegram bot token 形态：bot<digits>:<token>
// - 通用 Bearer/sk-/xox 串
// 调用方不要自己拼 token 进消息。
import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const MAX_BYTES = 2 * 1024 * 1024
const KEEP = 2

/** 脱敏：返回可安全落盘/展示的文本。 */
export function redact (value) {
  let text = typeof value === 'string' ? value : String(value ?? '')
  text = text.replace(/bot\d+:[A-Za-z0-9_-]{20,}/g, 'bot***')
  text = text.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1***')
  text = text.replace(/\b(sk-|xox[abp]-)[A-Za-z0-9-]{10,}/g, '$1***')
  return text
}

/** 单行化 + 脱敏，日志里不出现换行注入。 */
export function oneLine (value) {
  return redact(String(value ?? '')).replace(/\s*\n\s*/g, ' ').trim()
}

export function createLogger ({ stateDir, ctx, name = 'dsh-im' }) {
  let file = join(stateDir, 'im.log')
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  } catch { /* ignore */ }
  try { chmodSync(stateDir, 0o700) } catch { /* ignore */ }

  function rotate () {
    try {
      const size = statSync(file).size
      if (size < MAX_BYTES) return
      for (let i = KEEP; i >= 1; i -= 1) {
        const from = i === 1 ? file : `${file}.${i - 1}`
        const to = `${file}.${i}`
        try { renameSync(from, to) } catch { /* 不存在则跳过 */ }
      }
      try { unlinkSync(`${file}.${KEEP + 1}`) } catch { /* ignore */ }
    } catch {
      // 文件不存在等：无需轮转
    }
  }

  function append (line) {
    const stamped = `${new Date().toISOString()} ${oneLine(line)}\n`
    try {
      rotate()
      appendFileSync(file, stamped, { mode: 0o600 })
    } catch { /* 日志失败不能影响主流程 */ }
  }

  function write (level, line) {
    const text = oneLine(line)
    append(text)
    try {
      const logger = ctx?.logger?.(name)
      const fn = logger?.[level]
      if (typeof fn === 'function') fn(text)
    } catch { /* 宿主 logger 不可用时只落文件 */ }
  }

  return {
    info: (line) => write('info', line),
    warn: (line) => write('warn', line),
    error: (line) => write('error', line),
    file,
  }
}
