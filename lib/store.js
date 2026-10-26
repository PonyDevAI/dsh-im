// dsh-im · 原子 JSON 状态文件
//
// 规则（与 im-connect 学到的）：同目录临时文件 + fsync + rename；解析失败先备份
// 成 .corrupt-<ts>-<pid> 再回退空表，绝不直接覆盖唯一副本。
import { mkdirSync, openSync, closeSync, fsyncSync, readFileSync, renameSync, writeFileSync, unlinkSync, existsSync, chmodSync } from 'node:fs'
import { dirname } from 'node:path'

/** 确保目录存在且为 0700（仅当前用户可读写）。 */
export function ensurePrivateDir (dir) {
  if (!dir) return
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try { chmodSync(dir, 0o700) } catch { /* 非 POSIX 或权限不足：忽略，写入仍用 0600 */ }
}

/** 读 JSON；不存在返回 fallback；损坏先备份再返回 fallback（返回 { value, corrupt }）。 */
export function readJsonFile (file, fallback) {
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { value: fallback, corrupt: false }
    throw error
  }
  try {
    return { value: JSON.parse(text), corrupt: false }
  } catch {
    backupCorruptFile(file)
    return { value: fallback, corrupt: true }
  }
}

/** 把损坏文件改名备份（不删除），返回备份路径。 */
export function backupCorruptFile (file) {
  if (!file || !existsSync(file)) return undefined
  const backup = `${file}.corrupt-${Date.now()}-${process.pid}`
  try {
    renameSync(file, backup)
    return backup
  } catch {
    return undefined
  }
}

/** 原子写 JSON：0600，tmp + fsync + rename。 */
export function writeJsonAtomic (file, value, mode = 0o600) {
  const dir = dirname(file)
  ensurePrivateDir(dir)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  const text = JSON.stringify(value, null, 2) + '\n'
  let fd
  try {
    fd = openSync(tmp, 'w', mode)
    writeFileSync(fd, text, 'utf8')
    try { fsyncSync(fd) } catch { /* 某些文件系统不支持 fsync 到普通文件：忽略 */ }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
  try {
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw error
  }
  return file
}

/**
 * 带版本号的 JSON 状态容器：load/update/save 一步到位，所有写入走原子写。
 * 子类/调用方负责校验 shape；这里只保证「读不炸、写不脏」。
 */
export class JsonState {
  /**
   * @param {string} file
   * @param {{ version: number, create: () => object, log?: (line: string) => void }} options
   */
  constructor (file, options) {
    this.file = file
    this.version = options.version
    this.create = options.create
    this.log = options.log || (() => {})
    this.data = this.create()
  }

  load () {
    const { value, corrupt } = readJsonFile(this.file, null)
    if (corrupt) this.log(`[state] ${this.file} 解析失败，已备份并回退默认状态`)
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      this.data = this.create()
      return this.data
    }
    this.data = this.migrate(value)
    return this.data
  }

  /** 迁移入口：默认只补 version，子类可覆盖。 */
  migrate (value) {
    const next = { ...this.create(), ...value }
    next.version = this.version
    return next
  }

  save () {
    writeJsonAtomic(this.file, this.data)
    return this.file
  }
}
