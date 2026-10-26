// dsh-im · 准入决策（纯函数，方便单测）
//
// 三个独立概念，别混：
// 1. 准入：谁能驱动 agent（群聊 @、私聊白名单）
// 2. 命令权限：哪种聊天类型能用斜杠命令（账号级 dm/group 开关）
// 3. 工具审批：单次工具调用是否放行（宿主负责，插件只代理答复）

/** 群聊未叫到机器人 → ignore；私聊/群聊叫到 → 交给后续鉴权。 */
export function decideAccess ({ kind, addressed }) {
  if (kind === 'group' && addressed !== true) return { action: 'ignore' }
  return { action: 'continue' }
}

/**
 * 私聊鉴权：
 * - privateAccess='all'：只要有 userId 就放行
 * - privateAccess='approved'：白名单；渠道自带白名单（authorizes）三态优先
 * @returns {'allow' | 'pending' | 'deny'}
 */
export function decidePrivateAccess ({ userId, privateAccess, allowed, channelAuthorizes }) {
  if (!userId) return 'deny'
  const channel = typeof channelAuthorizes === 'function' ? channelAuthorizes(userId) : undefined
  if (channel === true) return 'allow'
  if (channel === false) return 'deny'
  if (privateAccess === 'all') return 'allow'
  return allowed.includes(userId) ? 'allow' : 'pending'
}

/**
 * 交互答复归属：群里只认任务发起者；发起者未知时放行（im-connect 行为，避免死锁）。
 * 私聊只接受本聊天用户。
 */
export function canAnswerInteraction ({ kind, actorUserId, messageUserId }) {
  if (!actorUserId) return true
  if (!messageUserId) return false
  return actorUserId === messageUserId
}

/** 命令权限：只按 dm/group 两档，不看用户（对齐 im-connect，不做 per-user）。 */
export function canRunCommands ({ commandPermissions, kind }) {
  const scope = kind === 'group' ? 'group' : 'dm'
  return commandPermissions?.[scope]?.enabled !== false
}
