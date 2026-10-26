// dsh-im · 出站文件回传
//
// 只回传「本回合内成功写入」或明确 present 的文件，不从助手正文里猜路径。
// 读取统一走宿主 workspaceFiles（宿主负责路径校验与大小限制），失败逐文件提示、不阻断正文。
import { basename, resolve } from 'node:path'

/** 成功写文件的工具调用参数 → 文件路径（与 Chat 的判定保持一致，不猜测）。 */
export function mutationPath (name, rawArguments) {
  if (typeof rawArguments !== 'string') return undefined
  let args
  try { args = JSON.parse(rawArguments) } catch { return undefined }
  if (!args || typeof args !== 'object') return undefined
  const path = name === 'str_replace_editor' ? args.path : args.file_path
  if (typeof path !== 'string' || !path.trim()) return undefined
  if (name === 'write' && typeof args.content === 'string') return path
  if (name === 'edit' && typeof args.old_string === 'string' && args.old_string.length > 0
    && typeof args.new_string === 'string' && args.old_string !== args.new_string
    && (args.replace_all === undefined || typeof args.replace_all === 'boolean')) return path
  if (name !== 'str_replace_editor') return undefined
  if (args.command === 'create' && typeof args.file_text === 'string') return path
  if (args.command === 'str_replace' && typeof args.old_str === 'string' && args.old_str.length > 0
    && (args.new_str === undefined || typeof args.new_str === 'string')) return path
  if (args.command === 'insert' && Number.isInteger(args.insert_line) && args.insert_line >= 0 && typeof args.new_str === 'string') return path
  return undefined
}

export function toolResultFailed (data) {
  if (data?.message?.isError === true) return true
  return data?.message?.content?.[0]?.isError === true
}

/**
 * 选出「当前回复所在回合」应回传的文件。
 * @param {Array<object>} events
 * @param {object} closing assistant/message 事件
 * @returns {{ turn: number, paths: string[] } | undefined}
 */
export function filesForReply (events, closing) {
  if (!Array.isArray(events) || !closing) return undefined
  let end = closing.seq !== undefined ? events.findIndex((event) => event?.seq === closing.seq) : -1
  if (end < 0) end = events.length
  if (closing.surfaceOp !== undefined && closing.surfaceOp !== 'append') return undefined
  if (closing.data?.interrupted) return undefined
  if (Array.isArray(closing.data?.message?.content)
    && closing.data.message.content.some((part) => part?.type === 'tool-call')) return undefined
  const turn = closing.data?.turn
  if (!Number.isSafeInteger(turn)) return undefined
  const calls = new Map()
  const paths = new Set()
  for (const event of events.slice(0, end)) {
    const data = event?.data
    if (event?.type === 'tool/call' && data?.turn === turn) {
      const path = mutationPath(data.name, data.arguments)
      if (path && typeof data.callId === 'string') calls.set(data.callId, path)
    } else if (event?.type === 'tool/result' && data?.turn === turn && event?.surfaceOp === 'append') {
      const path = calls.get(data?.message?.source?.callId)
      if (path && !toolResultFailed(data)) paths.add(path)
    } else if (event?.type === 'deliverables/presented' && data?.turn === turn && Array.isArray(data.files)) {
      for (const file of data.files) if (typeof file?.path === 'string' && file.path.trim()) paths.add(file.path)
    }
  }
  return { turn, paths: [...paths] }
}

function missingFileError (error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  if (code) {
    const tail = code.slice(code.lastIndexOf('/') + 1)
    if (tail === 'not-found') return true
  }
  return error?.message === 'file-not-found'
}

/** 从宿主 workspaceFiles / fs 读完整文件（默认 32 MiB 上限）。 */
export async function readWorkspaceFile ({ host, sessionId, cwd, path }) {
  const files = host?.get?.('workspaceFiles')
  const scope = { sessionId, workspaceRoot: cwd }
  if (typeof files?.readAll === 'function') {
    const result = await files.readAll(scope, path, AbortSignal.timeout(120_000))
    return decodeFileBytes(result)
  }
  if (typeof files?.readBytes === 'function') {
    const result = await files.readBytes(scope, path, {}, AbortSignal.timeout(120_000))
    return decodeFileBytes(result)
  }
  // 旧宿主/测试桩：走 fs 服务
  const fs = host?.get?.('fs')
  if (typeof fs?.readBytes === 'function') {
    const limit = 32 * 1024 * 1024
    if ((await fs.lstat(path, { cwd }, AbortSignal.timeout(30_000)))?.type !== 'file') throw new Error('not-regular-file')
    const target = await fs.resolve(path, { cwd, signal: AbortSignal.timeout(30_000) })
    const info = await fs.stat(target, AbortSignal.timeout(30_000))
    if (info?.type !== 'file') throw new Error('not-regular-file')
    if (info.size !== undefined && info.size > limit) throw new Error('file-too-large')
    const bytes = await fs.readBytes(target, AbortSignal.timeout(120_000), limit)
    return { data: Buffer.from(bytes), eof: true, offset: 0 }
  }
  throw new Error('file-service-unavailable')
}

function decodeFileBytes (result) {
  const offset = result?.offset ?? 0
  const eof = result?.eof !== false
  if (typeof result?.data === 'string') return { data: Buffer.from(result.data, 'base64'), eof, offset }
  if (result?.data instanceof Uint8Array) return { data: Buffer.from(result.data), eof, offset }
  throw new Error('incomplete-file')
}

/**
 * 文件投递：按 session 串行，同回合同文件去重，逐文件失败提示。
 */
export class FileDelivery {
  constructor ({ host, log } = {}) {
    this.host = host
    this.log = log || (() => {})
    /** @type {Map<string, Set<string>>} */
    this.sent = new Map()
    /** @type {Map<string, Promise<void>>} */
    this.queues = new Map()
  }

  async deliver ({ session, closing, adapter, chatId }) {
    if (!adapter || typeof adapter.sendFile !== 'function') return { ok: true, sent: 0 }
    const sessionId = String(session?.id || '')
    if (!sessionId) return { ok: true, sent: 0 }
    const previous = this.queues.get(sessionId) || Promise.resolve()
    let result = { ok: true, sent: 0 }
    const next = previous.then(async () => {
      const selected = filesForReply(session?.events || [], closing)
      if (!selected?.paths.length) return
      const cwd = session?.header?.cwd || this.host?.get?.('sandboxPolicy')?.workspaceRoot
      if (!cwd) return
      const key = `${sessionId}:${selected.turn}:${adapter.id}:${chatId}`
      const sentSet = this.sent.get(key) || new Set()
      this.sent.set(key, sentSet)
      if (this.sent.size > 256) this.sent.delete(this.sent.keys().next().value)
      for (const path of selected.paths) {
        const name = basename(String(path).replace(/\\/g, '/'))
        const identity = resolve(cwd, path)
        if (sentSet.has(identity)) continue
        try {
          const file = await readWorkspaceFile({ host: this.host, sessionId, cwd, path })
          if (!file.eof || file.offset !== 0) throw new Error('incomplete-file')
          await adapter.sendFile(chatId, { name, data: file.data }, AbortSignal.timeout(120_000))
          sentSet.add(identity)
          result = { ok: result.ok, sent: result.sent + 1 }
        } catch (error) {
          if (missingFileError(error)) continue
          result = { ok: false, sent: result.sent }
          this.log(`[files] 文件回传失败 ${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
          await adapter.send(chatId, `文件「${name}」未能发送，请在网页 Chat 中打开；也可让助手重新交付。`).catch(() => {})
        }
      }
    }).catch((error) => {
      this.log(`[files] 投递队列异常: ${error instanceof Error ? error.message : String(error)}`)
      result = { ok: false, sent: result.sent }
    })
    this.queues.set(sessionId, next.then(() => undefined, () => undefined))
    await next
    if (this.queues.get(sessionId) === next) this.queues.delete(sessionId)
    return result
  }

  clearSession (sessionId) {
    for (const key of [...this.sent.keys()]) {
      if (key.startsWith(`${sessionId}:`)) this.sent.delete(key)
    }
  }
}
