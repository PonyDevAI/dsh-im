// dsh-im · 入站图片 → Host prompt content
//
// 与 Chat 共用 sessionController.prompt 的图片准入：图片字节转 base64，
// 由宿主做会话级模型能力校验、附件持久化与尺寸限制。插件不自行判断模型是否支持视觉。
import { normalizeImageMedia, MAX_INPUT_IMAGES } from '../channels/contract.js'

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
  return '图片输入失败，消息未提交。请检查格式/大小/当前模型后重发；详情见本机日志。'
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

/** 组装一次含图片的 prompt content（文本可为空）。 */
export function mediaPromptContent ({ text, media }) {
  const content = []
  const trimmed = String(text || '').trim()
  if (trimmed) content.push({ type: 'text', text: trimmed })
  content.push(...imagePromptParts(media))
  if (!content.length) throw new MediaInputError('消息内容为空', 'media/empty')
  return content
}

/** 该消息是否需要走媒体准入（含图片则绕开合并窗口，直接注入）。 */
export function hasImageMedia (message) {
  return Array.isArray(message?.media) && message.media.some((media) => media?.kind === 'image')
}
