// dsh-im · 入站媒体（图片 + 文件）→ Host prompt content
//
// 图片：与 Chat 共用 sessionController.prompt 的 image part（宿主做模型能力校验与附件持久化）。
// 文件：先经 ctx.fileUploads.uploadStream 换 receiptId，再作为 file part 提交（宿主负责存储/读取范围）。
// 插件不自行判断模型是否支持视觉/文件。
import {
  normalizeImageMedia,
  MAX_INPUT_IMAGES,
  MAX_INPUT_FILES,
  MAX_INPUT_FILES_BYTES,
} from '../channels/contract.js'

export class MediaInputError extends Error {
  constructor (message, code = 'media/failed') {
    super(message)
    this.code = code
  }
}

/** 用户可读的失败原因（不转发宿主原始错误，避免路径/凭据泄露）。 */
export function mediaFailureText (error) {
  if (error instanceof MediaInputError) return error.message
  const reason = error?.details?.reason
  if (reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES') return '当前会话模型不支持图片输入，请到网页 Chat 切换支持视觉的模型后重发。'
  if (reason === 'file-too-large' || error?.code === 'file-too-large') return '文件超过大小限制，未提交。'
  return '媒体输入失败，消息未提交。请检查格式/大小/当前模型后重发；详情见本机日志。'
}

export function hasImageMedia (message) {
  return Array.isArray(message?.media) && message.media.some((media) => media?.kind === 'image')
}

export function hasFileMedia (message) {
  return Array.isArray(message?.media) && message.media.some((media) => media?.kind === 'file')
}

export function hasMedia (message) {
  return hasImageMedia(message) || hasFileMedia(message)
}

/** 把 ImMedia 图片转成 Host prompt 的 image part。 */
export function imagePromptParts (mediaList = []) {
  const images = mediaList.filter((media) => media?.kind === 'image')
  if (images.length > MAX_INPUT_IMAGES) throw new MediaInputError(`一次最多 ${MAX_INPUT_IMAGES} 张图片`, 'media/too-many')
  return images.map((media) => {
    let normalized
    try {
      normalized = normalizeImageMedia(media)
    } catch (error) {
      throw new MediaInputError(error instanceof Error ? error.message : '图片格式不受支持', 'media/invalid')
    }
    return {
      type: 'image',
      mediaType: normalized.mediaType,
      data: Buffer.from(normalized.data).toString('base64'),
      ...(normalized.name ? { name: normalized.name } : {}),
    }
  })
}

/**
 * 文件上传：把 bytes 交给宿主上传服务换 receiptId。
 * @param {{ uploadService: object, sessionId: string, files: object[], signal?: AbortSignal }} input
 * @returns {Promise<Array<{type:'file',receiptId:string}>>}
 */
export async function filePromptParts ({ uploadService, sessionId, files = [], signal }) {
  if (files.length > MAX_INPUT_FILES) throw new MediaInputError(`一次最多 ${MAX_INPUT_FILES} 个文件`, 'media/too-many-files')
  const uploadStream = uploadService?.uploadStream
  if (typeof uploadStream !== 'function') {
    throw new MediaInputError('当前 Host 不支持文件输入（需要 0.2.1-rc.2 及以上），请到网页 Chat 上传。', 'media/file-unsupported')
  }
  let total = 0
  const parts = []
  for (const media of files) {
    signal?.throwIfAborted()
    const data = media?.data
    if (!data || !(data instanceof Uint8Array) || data.length === 0) throw new MediaInputError('文件内容为空', 'media/empty-file')
    total += data.length
    if (total > MAX_INPUT_FILES_BYTES) throw new MediaInputError('文件累计超过 20 MiB，未提交。', 'media/file-too-large')
    const name = sanitizeFileName(media.name)
    const controller = new AbortController()
    const abort = AbortSignal.any ? AbortSignal.any([signal, controller.signal].filter(Boolean)) : signal
    let receipt
    try {
      receipt = await uploadStream({
        sessionId,
        name,
        data: (async function* () { yield data })(),
        signal: abort,
      })
    } catch (error) {
      throw new MediaInputError('文件上传失败，整条消息未提交。请检查大小/格式，或到网页 Chat 上传。', 'media/upload-failed')
    }
    if (typeof receipt?.receiptId !== 'string' || !receipt.receiptId) {
      throw new MediaInputError('文件上传未返回凭据，消息未提交。', 'media/upload-failed')
    }
    parts.push({ type: 'file', receiptId: receipt.receiptId })
  }
  return parts
}

/** 文件名只保留 basename，去掉控制字符并截断（平台/宿主都会再次校验）。 */
export function sanitizeFileName (raw) {
  const base = String(raw || 'file')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .trim()
  return (base || 'file').slice(0, 120)
}

/**
 * 组装一次 prompt content：文本 + 图片 + 文件。
 * @param {{ text?: string, media?: object[], uploadService?: object, sessionId: string, signal?: AbortSignal }} input
 */
export async function buildPromptContent ({ text, media = [], uploadService, sessionId, signal }) {
  const content = []
  const trimmed = String(text || '').trim()
  if (trimmed) content.push({ type: 'text', text: trimmed })
  content.push(...imagePromptParts(media))
  const files = media.filter((item) => item?.kind === 'file')
  if (files.length) content.push(...await filePromptParts({ uploadService, sessionId, files, signal }))
  if (!content.length) throw new MediaInputError('消息内容为空', 'media/empty')
  return content
}
