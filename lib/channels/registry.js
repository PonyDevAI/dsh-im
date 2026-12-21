// dsh-im · 平台元数据与适配器工厂
//
// M0 只实现 telegram；其余平台按里程碑补（见 docs/DESIGN.md §6.3）。
// implemented=false 的平台在设置页显示「即将支持」，不尝试加载适配器。

/** 平台能力/凭据字段元数据。secret:true 的字段会进凭据库，accounts.json 只存 <key>Ref。 */
export const CHANNEL_META = {
  telegram: {
    platform: 'telegram',
    label: 'Telegram',
    description: 'Telegram 机器人（Bot Token）',
    kind: 'credentials',
    implemented: true,
    maxMessageLength: 4000,
    fields: [
      { key: 'token', label: 'Bot Token', secret: true },
      { key: 'mentionPolicy', label: '群聊触发策略（addressed=需 @ 或回复；always=免 @，默认 addressed）', optional: true },
      { key: 'freeChatGroups', label: '免 @ 的群 ID（逗号分隔，可选）', optional: true },
    ],
    capabilities: { connection: 'long-poll', groupMention: 'reply-or-mention', choices: true, files: true, reactions: true },
  },
  feishu: {
    platform: 'feishu',
    label: '飞书',
    description: '飞书自建机器人（App ID / App Secret）',
    kind: 'qr-or-credentials',
    implemented: true,
    maxMessageLength: 4000,
    fields: [
      { key: 'appId', label: 'App ID' },
      { key: 'appSecret', label: 'App Secret', secret: true },
    ],
    capabilities: { connection: 'websocket', groupMention: 'mention', choices: true, files: true, reactions: true },
  },
  lark: {
    platform: 'lark',
    label: 'Lark',
    description: 'Lark 自建机器人（App ID / App Secret）',
    kind: 'qr-or-credentials',
    implemented: true,
    maxMessageLength: 4000,
    fields: [
      { key: 'appId', label: 'App ID' },
      { key: 'appSecret', label: 'App Secret', secret: true },
    ],
    capabilities: { connection: 'websocket', groupMention: 'mention', choices: true, files: true, reactions: true },
  },
  dingtalk: {
    platform: 'dingtalk',
    label: '钉钉',
    description: '钉钉机器人（Client ID / Client Secret）',
    kind: 'qr-or-credentials',
    implemented: true,
    maxMessageLength: 4000,
    fields: [
      { key: 'clientId', label: 'Client ID' },
      { key: 'clientSecret', label: 'Client Secret', secret: true },
    ],
    capabilities: { connection: 'websocket', groupMention: 'event-only', choices: true, files: true, reactions: true },
  },
  wecom: {
    platform: 'wecom',
    label: '企业微信',
    description: '企业微信智能机器人（Bot ID / Secret）',
    kind: 'qr-or-credentials',
    implemented: true,
    maxMessageLength: 4000,
    fields: [
      { key: 'botId', label: 'Bot ID' },
      { key: 'secret', label: 'Secret', secret: true },
      { key: 'wsUrl', label: 'WebSocket URL（私有化部署，可选）', optional: true },
    ],
    capabilities: { connection: 'websocket', groupMention: 'event-only', choices: true, files: true, reactions: false },
  },
  weixin: {
    platform: 'weixin',
    label: '微信',
    description: '微信 iLink（仅私聊，建议专用小号）',
    kind: 'qr',
    implemented: true,
    maxMessageLength: 4000,
    fields: [
      { key: 'botToken', label: 'Bot Token', secret: true },
      { key: 'allowedUserId', label: 'Allowed User ID', optional: true },
      { key: 'baseUrl', label: 'Base URL', optional: true },
    ],
    capabilities: { connection: 'long-poll', groupMention: 'none', choices: false, files: true, reactions: false },
  },
  qq: {
    platform: 'qq',
    label: 'QQ',
    description: 'QQ 开放平台机器人（AppID / AppSecret）',
    kind: 'qr-or-credentials',
    implemented: true,
    maxMessageLength: 2000,
    fields: [
      { key: 'appId', label: 'AppID' },
      { key: 'appSecret', label: 'AppSecret', secret: true },
    ],
    capabilities: { connection: 'websocket', groupMention: 'event-only', choices: false, files: true, reactions: false },
  },
  discord: {
    platform: 'discord',
    label: 'Discord',
    description: 'Discord 机器人（Bot Token）',
    kind: 'credentials',
    implemented: true,
    maxMessageLength: 2000,
    fields: [
      { key: 'token', label: 'Bot Token', secret: true },
      { key: 'mentionPolicy', label: '群聊触发策略（addressed=需 @ 或回复；always=免 @，默认 addressed）', optional: true },
      { key: 'freeChatGroups', label: '免 @ 的群 ID（逗号分隔，可选）', optional: true },
    ],
    capabilities: { connection: 'websocket', groupMention: 'mention', choices: true, files: true, reactions: true },
  },
  slack: {
    platform: 'slack',
    label: 'Slack',
    description: 'Slack 应用机器人（Bot Token + App Token）',
    kind: 'credentials',
    implemented: true,
    maxMessageLength: 4000,
    fields: [
      { key: 'token', label: 'Bot Token（xoxb-）', secret: true },
      { key: 'appToken', label: 'App Token（xapp-）', secret: true },
    ],
    capabilities: { connection: 'socket-mode', groupMention: 'mention', choices: true, files: true, reactions: true },
  },
}

/** 设置页平台卡顺序（与 im-connect 对齐：先国内常用，再国际）。 */
export const CHANNEL_ORDER = ['feishu', 'lark', 'dingtalk', 'wecom', 'weixin', 'qq', 'telegram', 'discord', 'slack']

export function getChannelMeta (platform) {
  return CHANNEL_META[platform]
}

export function listChannelMeta () {
  return CHANNEL_ORDER.map((platform) => CHANNEL_META[platform])
}

/** 该平台是否已有可用适配器（M0 只有 telegram） */
export function isPlatformImplemented (platform) {
  return CHANNEL_META[platform]?.implemented === true
}

/**
 * 按平台创建适配器。未实现的平台抛错，由 manager 转成账号 lastError。
 * @param {string} platform
 * @param {{ accountId: string, label: string, config: Record<string,string>, cursorDir: string, log: (line: string) => void }} options
 * @returns {import('./contract.js').ChannelAdapter}
 */
export async function createChannel (platform, options) {
  const meta = CHANNEL_META[platform]
  if (!meta) throw new Error(`未知平台: ${platform}`)
  if (!meta.implemented) throw new Error(`平台 ${meta.label} 尚未实现（计划在后续里程碑）`)
  if (platform === 'telegram') {
    const { createTelegramChannel } = await import('./telegram.js')
    return createTelegramChannel(options)
  }
  if (platform === 'feishu' || platform === 'lark') {
    const { createFeishuChannel } = await import('./feishu.js')
    return createFeishuChannel({ ...options, config: { ...options.config, domain: platform === 'lark' ? 'lark' : 'feishu' } })
  }
  if (platform === 'dingtalk') {
    const { createDingtalkChannel } = await import('./dingtalk.js')
    return createDingtalkChannel(options)
  }
  if (platform === 'wecom') {
    const { createWecomChannel } = await import('./wecom.js')
    return createWecomChannel(options)
  }
  if (platform === 'weixin') {
    const { createWeixinChannel } = await import('./weixin.js')
    return createWeixinChannel(options)
  }
  if (platform === 'qq') {
    const { createQqChannel } = await import('./qq.js')
    return createQqChannel(options)
  }
  if (platform === 'discord') {
    const { createDiscordChannel } = await import('./discord.js')
    return createDiscordChannel(options)
  }
  if (platform === 'slack') {
    const { createSlackChannel } = await import('./slack.js')
    return createSlackChannel(options)
  }
  throw new Error(`平台 ${meta.label} 的适配器缺失`)
}
