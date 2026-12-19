// dsh-im · HTTP 管理面（前缀 /im）
//
// POST /im  body: { endpoint, payload }
// → { ok: true, value } | { ok: false, error: { code, message } }
// 认证：connection.admit（Host/Origin + 登录 Cookie）；写操作再要求 x-dsh-im-client: 1。
import { ApiError } from './errors.js'

const BODY_LIMIT = 1024 * 1024
const CLIENT_HEADER = 'x-dsh-im-client'

const WRITE_ENDPOINTS = new Set([
  'account.create',
  'account.settings',
  'account.label',
  'account.receive',
  'account.reconnect',
  'account.diagnose',
  'account.remove',
  'account.approve',
  'account.deny',
  'defaults.set',
  'session.rename',
  'session.remove',
  'delivery.retry',
  'qr.start',
  'qr.refresh',
  'qr.cancel',
])

/**
 * 0.3.0 起鉴权由路由的 `auth: 'required'` 在分发前完成；该版本 `connection.admit()`
 * 会因注入作用域缺少 `connection.authentication` 子服务而抛错，此时返回 null 交给
 * 声明式鉴权。其它错误照旧抛出，由调用方按内部错误处理。
 */
function admitFallback (error) {
  if (error && /without inject/.test(String(error.message || ''))) return null
  throw error
}

function json (res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function ok (value) {
  return { ok: true, value }
}

function fail (code, message) {
  return { ok: false, error: { code, message } }
}

function readBody (req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > BODY_LIMIT) {
        reject(new ApiError(413, 'request-too-large', '请求体超过 1 MiB 上限'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function plainObject (value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function accountIdOf (payload) {
  const id = typeof payload.accountId === 'string' ? payload.accountId.trim() : ''
  if (!id) throw new ApiError(400, 'account/missing', '缺少 accountId')
  return id
}

function sessionIdOf (payload) {
  const id = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
  if (!id) throw new ApiError(400, 'session/missing', '缺少 sessionId')
  return id
}

/**
 * @param {{ manager: import('./manager.js').ChannelManager, connection: object, log: object }} options
 */
export function createApiHandler ({ manager, connection, log }) {
  async function dispatch (endpoint, payload) {
    switch (endpoint) {
      case 'state':
        return await manager.state()
      case 'update-check':
        return await manager.checkUpdate(payload.force === true)
      case 'account.create': {
        const platform = typeof payload.platform === 'string' ? payload.platform.trim() : ''
        if (!platform) throw new ApiError(400, 'platform/missing', '缺少 platform')
        const config = plainObject(payload.config) ? payload.config : {}
        const settings = plainObject(payload.settings) ? payload.settings : {}
        const label = typeof payload.label === 'string' ? payload.label : ''
        const result = await manager.createAccount({ platform, config, settings, label })
        return { account: manager.accountView(result.account), merged: result.merged }
      }
      case 'account.settings': {
        const accountId = accountIdOf(payload)
        const settings = plainObject(payload.settings) ? payload.settings : {}
        await manager.updateSettings(accountId, settings)
        return { account: manager.accountView(manager.accounts.get(accountId)) }
      }
      case 'account.label': {
        const accountId = accountIdOf(payload)
        const label = typeof payload.label === 'string' ? payload.label.trim() : ''
        await manager.setLabel(accountId, label)
        return { account: manager.accountView(manager.accounts.get(accountId)) }
      }
      case 'account.receive': {
        const accountId = accountIdOf(payload)
        await manager.setReceive(accountId, payload.receiveEnabled !== false)
        return { account: manager.accountView(manager.accounts.get(accountId)) }
      }
      case 'account.reconnect': {
        const accountId = accountIdOf(payload)
        await manager.reconnect(accountId)
        return { account: manager.accountView(manager.accounts.get(accountId)) }
      }
      case 'account.diagnose': {
        const accountId = accountIdOf(payload)
        return await manager.diagnose(accountId)
      }
      case 'account.remove': {
        const accountId = accountIdOf(payload)
        await manager.remove(accountId)
        return { ok: true }
      }
      case 'account.approve':
      case 'account.deny': {
        const accountId = accountIdOf(payload)
        const userId = typeof payload.userId === 'string' ? payload.userId.trim() : ''
        if (!userId) throw new ApiError(400, 'user/missing', '缺少 userId')
        const pending = endpoint === 'account.approve'
          ? manager.approveUser(accountId, userId)
          : manager.denyUser(accountId, userId)
        return { pending }
      }
      case 'defaults.set': {
        const defaults = manager.accounts.setDefaults(plainObject(payload.defaults) ? payload.defaults : {})
        return { defaults }
      }
      case 'session.rename': {
        const sessionId = sessionIdOf(payload)
        const title = typeof payload.title === 'string' ? payload.title.trim() : ''
        if (!title) throw new ApiError(400, 'title/missing', '缺少标题')
        const okValue = await manager.router.rename(sessionId, title)
        if (!okValue) throw new ApiError(404, 'session/not-found', '会话不存在')
        return { sessions: manager.engine.sessionsView() }
      }
      case 'session.remove': {
        const sessionId = sessionIdOf(payload)
        const removed = await manager.router.remove(sessionId)
        if (!removed) throw new ApiError(404, 'session/not-found', '会话不存在')
        return { sessions: manager.engine.sessionsView() }
      }
      case 'qr.start': {
        const platform = typeof payload.platform === 'string' ? payload.platform.trim() : ''
        if (!platform) throw new ApiError(400, 'platform/missing', '缺少 platform')
        const settings = plainObject(payload.settings) ? payload.settings : {}
        const pairing = await manager.startQr(platform, settings)
        return { pairing }
      }
      case 'qr.refresh': {
        const platform = typeof payload.platform === 'string' ? payload.platform.trim() : ''
        if (!platform) throw new ApiError(400, 'platform/missing', '缺少 platform')
        return { pairing: await manager.qrRefresh(platform) }
      }
      case 'qr.status': {
        const platform = typeof payload.platform === 'string' ? payload.platform.trim() : ''
        if (!platform) throw new ApiError(400, 'platform/missing', '缺少 platform')
        return { pairing: manager.qrStatus(platform) }
      }
      case 'qr.cancel': {
        const platform = typeof payload.platform === 'string' ? payload.platform.trim() : ''
        if (!platform) throw new ApiError(400, 'platform/missing', '缺少 platform')
        return { pairing: manager.qrCancel(platform) }
      }
      case 'delivery.retry': {
        const deliveryId = typeof payload.deliveryId === 'string' ? payload.deliveryId.trim() : ''
        if (!deliveryId) throw new ApiError(400, 'delivery/missing', '缺少 deliveryId')
        const entry = manager.engine.journal.get(deliveryId)
        if (!entry) throw new ApiError(404, 'delivery/not-found', '投递记录不存在')
        entry.state = 'ready'
        entry.updatedAt = Date.now()
        manager.engine.journal.save()
        return { ok: true }
      }
      default:
        throw new ApiError(404, 'endpoint/unknown', `未知接口: ${endpoint || '(empty)'}`)
    }
  }

  return async function handle (req, res) {
    try {
      // 0.3.0 起鉴权由 register({ auth: 'required' }) 在分发前完成；该版本 connection.admit
      // 会因注入作用域缺 connection.authentication 抛错，旧版仍靠它兜住。
      let admission = null
      try { admission = connection.admit(req) } catch (error) { admission = admitFallback(error) }
      if (admission && 'rejection' in admission) {
        res.writeHead(admission.rejection, { 'content-type': 'text/plain; charset=utf-8' })
        res.end(admission.rejection === 401 ? 'unauthorized' : 'forbidden')
        return
      }
      if (req.method !== 'POST') {
        json(res, 405, fail('method/not-allowed', '只接受 POST'))
        return
      }
      let body
      try {
        body = JSON.parse((await readBody(req)) || '{}')
      } catch (error) {
        if (error instanceof ApiError) { json(res, error.status, fail(error.code, error.message)); return }
        json(res, 400, fail('body/invalid', '请求体不是合法 JSON'))
        return
      }
      if (!plainObject(body)) { json(res, 400, fail('body/invalid', '请求体必须是对象')); return }
      const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
      const payload = plainObject(body.payload) ? body.payload : {}
      if (WRITE_ENDPOINTS.has(endpoint) && req.headers[CLIENT_HEADER] !== '1') {
        json(res, 403, fail('client/header', '缺少客户端请求头'))
        return
      }
      const value = await dispatch(endpoint, payload)
      json(res, 200, ok(value))
    } catch (error) {
      if (error instanceof ApiError) {
        json(res, error.status, fail(error.code, error.message))
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      log?.warn?.(`[api] 处理失败：${message}`)
      json(res, 200, fail('internal', '操作失败，请查看本机日志'))
    }
  }
}

export { CLIENT_HEADER }
