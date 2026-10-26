// dsh-im · QQ 渠道适配器离线测试（node --test，全程不触网）
//
// 通过注入的 fetchImpl / WebSocketImpl 驱动：不读真实凭据、不访问 QQ 开放平台。
// 运行：node --test scripts/test-qq.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DeliveryRejected, assertAdapter, isDefiniteSendFailure } from '../lib/channels/contract.js'
import { createQqChannel } from '../lib/channels/qq.js'

// —— 假凭据（非真实值；测试会断言它们不出现在任何日志/错误/status/probe 结果里）——
const APP_ID = '102030405'
const APP_SECRET = 'TEST-APP-SECRET-not-real'
const ACCESS_TOKEN = 'TEST-ACCESS-TOKEN-not-real'
const GATEWAY_URL = 'wss://gateway.test/websocket?ticket=TEST-TICKET-not-real'
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken'
const API_BASE = 'https://api.sgroup.qq.com'

// ---------------------------------------------------------------- 测试基础设施

function jsonResponse (data, { status = 200, headers = {} } = {}) {
  const normalized = {}
  for (const [key, value] of Object.entries(headers)) normalized[String(key).toLowerCase()] = String(value)
  const text = JSON.stringify(data ?? {})
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => normalized[String(name).toLowerCase()] ?? null },
    json: async () => JSON.parse(text),
    text: async () => text,
  }
}

function bytesResponse (bytes, { status = 200 } = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
  }
}

/** 假 fetch：按 URL/method 交给 route 处理，并记录每次请求。 */
function createRouter (route) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const record = { url: String(url), method: init.method || 'GET', body, headers: init.headers || {}, init }
    calls.push(record)
    const result = route(record)
    if (!result) throw new Error(`未预期的请求：${record.method} ${record.url}`)
    return result
  }
  return {
    fetchImpl,
    calls,
    tokenCalls () { return calls.filter((call) => call.url === TOKEN_URL) },
    gatewayCalls () { return calls.filter((call) => call.url === `${API_BASE}/gateway`) },
    messageCalls () { return calls.filter((call) => call.url.includes('/messages')) },
  }
}

/** 假 WebSocket：记录 send 帧，测试用 open/frame/drop 驱动网关。 */
function createWebSocketClass () {
  class FakeWebSocket {
    static instances = []
    constructor (url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      this.closed = null
      this.onopen = null
      this.onmessage = null
      this.onclose = null
      this.onerror = null
      FakeWebSocket.instances.push(this)
    }

    send (raw) {
      if (this.readyState !== 1) throw new Error('WebSocket is not open')
      this.sent.push(JSON.parse(String(raw)))
    }

    close (code = 1000, reason = '') {
      if (this.readyState === 3) return
      this.readyState = 3
      this.closed = { code, reason }
      this.onclose?.({ code, reason })
    }

    // —— 测试驱动 ——
    open () {
      this.readyState = 1
      this.onopen?.({})
    }

    frame (payload) {
      this.onmessage?.({ data: JSON.stringify(payload) })
    }

    rawFrame (data) {
      this.onmessage?.({ data })
    }

    drop (code = 1006) {
      if (this.readyState === 3) return
      this.readyState = 3
      this.onclose?.({ code, reason: 'dropped' })
    }

    frames (op) {
      return this.sent.filter((frame) => frame.op === op)
    }
  }
  return FakeWebSocket
}

function standardRoute ({ token = ACCESS_TOKEN, expiresIn = 7200, gatewayUrl = GATEWAY_URL } = {}) {
  return (record) => {
    if (record.url === TOKEN_URL && record.method === 'POST') {
      return jsonResponse({ access_token: token, expires_in: expiresIn })
    }
    if (record.url === `${API_BASE}/gateway`) return jsonResponse({ url: gatewayUrl })
    if (record.url.includes('/messages') && record.method === 'POST') return jsonResponse({ id: 'sent-1', timestamp: '1700000000' })
    if (record.url.includes('/files') && record.method === 'POST') return jsonResponse({ file_info: 'FILE-INFO-1' })
    return undefined
  }
}

function makeChannel ({ router, wsClass, log, now, config = { appId: APP_ID, appSecret: APP_SECRET } }) {
  return createQqChannel({
    accountId: 'qq_test0001',
    label: '测试 QQ',
    config,
    log,
    fetchImpl: router.fetchImpl,
    WebSocketImpl: wsClass,
    now,
  })
}

async function waitFor (predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待超时：${label}`)
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

/** start + 打开 socket + hello + READY，返回已就绪的假 socket。 */
async function startReady (adapter, wsClass) {
  await adapter.start()
  const socket = wsClass.instances[wsClass.instances.length - 1]
  assert.ok(socket, 'WebSocket 应该已创建')
  socket.open()
  socket.frame({ op: 10, d: { heartbeat_interval: 25 } })
  await waitFor(() => socket.frames(2).length === 1, 'identify 帧')
  socket.frame({ op: 0, s: 1, t: 'READY', d: {} })
  await waitFor(() => adapter.status() === '已连接', 'READY 后状态')
  return socket
}

/** 推送一条入站消息并等 handler 收到。 */
async function deliver (adapter, socket, eventType, data) {
  const received = new Promise((resolve) => {
    adapter.setMessageHandler((message) => resolve(message))
  })
  socket.frame({ op: 0, s: 2, t: eventType, d: data })
  return await received
}

// ---------------------------------------------------------------- 契约

test('契约：字段齐全、初始未启动、缺凭据创建失败', () => {
  const adapter = makeChannel({ router: createRouter(() => undefined), wsClass: createWebSocketClass() })
  assertAdapter(adapter)
  assert.equal(adapter.id, 'qq_test0001')
  assert.equal(adapter.platform, 'qq')
  assert.equal(adapter.label, '测试 QQ')
  assert.equal(adapter.maxMessageLength, 2000)
  assert.equal(adapter.status(), '未启动')
  assert.equal(adapter.canDeliverDeferred(), false)
  assert.equal(typeof adapter.sendFile, 'function')
  assert.equal(adapter.sendChoices, undefined, 'QQ 官方机器人没有按钮，不实现 sendChoices')
  assert.equal(adapter.sendAction, undefined)
  assert.equal(adapter.addStatusReaction, undefined)

  assert.throws(() => createQqChannel({}), /appId/)
  assert.throws(() => createQqChannel({ config: { appId: APP_ID } }), /appSecret/)
})

// ---------------------------------------------------------------- 连接 / 心跳 / 生命周期

test('start：token → gateway → identify → heartbeat；幂等；stop 干净退出', async () => {
  const logs = []
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass, log: (line) => logs.push(line) })
  try {
    const socket = await startReady(adapter, wsClass)

    // 1) AccessToken 请求体与网关鉴权头
    assert.deepEqual(router.tokenCalls()[0].body, { appId: APP_ID, clientSecret: APP_SECRET })
    assert.equal(router.gatewayCalls()[0].headers.authorization, `QQBot ${ACCESS_TOKEN}`)
    assert.equal(socket.url, GATEWAY_URL)

    // 2) identify 帧：token / intents 1<<25 / shard [0,1]
    const identify = socket.frames(2)[0]
    assert.equal(identify.d.token, `QQBot ${ACCESS_TOKEN}`)
    assert.equal(identify.d.intents, 1 << 25)
    assert.deepEqual(identify.d.shard, [0, 1])

    // 3) 心跳：按 hello 的 interval 发 op1，d = 最近序列号
    await waitFor(() => socket.frames(1).length >= 2, '心跳帧')
    assert.equal(socket.frames(1).at(-1).d, 1)

    // 4) start 幂等：不重复取 token / 不重复建连接
    await adapter.start()
    assert.equal(wsClass.instances.length, 1)
    assert.equal(router.tokenCalls().length, 1)

    // 5) stop：关闭 socket、停止心跳、幂等
    await adapter.stop()
    assert.equal(socket.closed?.code, 1000)
    assert.equal(adapter.status(), '已停止')
    assert.equal(adapter.canDeliverDeferred(), false)
    const heartbeats = socket.frames(1).length
    await tick(80)
    assert.equal(socket.frames(1).length, heartbeats, 'stop 后不应再发心跳')
    await adapter.stop()
    assert.equal(adapter.status(), '已停止')

    // 6) 全程无凭据泄露
    const all = logs.join('\n')
    assert.ok(!all.includes(APP_SECRET))
    assert.ok(!all.includes(ACCESS_TOKEN))
    assert.ok(!all.includes('TEST-TICKET'))
    assert.ok(!all.includes('gateway.test'))
  } finally {
    await adapter.stop()
  }
})

test('断线：op7 要求重连与连接断开都进入重连状态，stop 清掉定时器', async () => {
  const logs = []
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass, log: (line) => logs.push(line) })
  try {
    // op7：服务端要求重连 → 本地关闭旧 socket → 进入重连
    const first = await startReady(adapter, wsClass)
    first.frame({ op: 7 })
    assert.equal(first.closed?.code, 4000)
    assert.match(adapter.status(), /重连/)
    assert.equal(adapter.canDeliverDeferred(), false)

    // 停止后重连定时器必须被清掉，不能留下后台重连
    await adapter.stop()
    assert.equal(adapter.status(), '已停止')
    const callsAfterStop = router.calls.length
    await tick(60)
    assert.equal(router.calls.length, callsAfterStop, 'stop 后不应再发起重连请求')

    // 重新 start 后连接被动断开（1006）
    const second = await startReady(adapter, wsClass)
    second.drop(1006)
    assert.match(adapter.status(), /重连|断开/)
    assert.match(logs.join('\n'), /重连/)
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- token 刷新

test('token 刷新：401 时清缓存重取并重试一次', async () => {
  let tokenCount = 0
  let gatewayCount = 0
  const router = createRouter((record) => {
    if (record.url === TOKEN_URL) {
      tokenCount += 1
      return jsonResponse({ access_token: `TOKEN-${tokenCount}`, expires_in: 7200 })
    }
    if (record.url === `${API_BASE}/gateway`) {
      gatewayCount += 1
      return gatewayCount === 1
        ? jsonResponse({ code: 401, message: 'unauthorized' }, { status: 401 })
        : jsonResponse({ url: GATEWAY_URL })
    }
    return undefined
  })
  const adapter = makeChannel({ router, wsClass: createWebSocketClass() })
  try {
    await adapter.start()
    assert.equal(tokenCount, 2, '401 后应重取一次 token')
    assert.equal(gatewayCount, 2, '网关请求应重试一次')
    const callHeaders = router.gatewayCalls().map((call) => call.headers.authorization)
    assert.deepEqual(callHeaders, ['QQBot TOKEN-1', 'QQBot TOKEN-2'])
  } finally {
    await adapter.stop()
  }
})

test('token 提前 5 分钟刷新（expires_in 7200 → 6900s 后重取）', async () => {
  let clock = 0
  let tokenCount = 0
  const router = createRouter((record) => {
    if (record.url === TOKEN_URL) {
      tokenCount += 1
      return jsonResponse({ access_token: `TOKEN-${tokenCount}`, expires_in: 7200 })
    }
    if (record.url === `${API_BASE}/gateway`) return jsonResponse({ url: GATEWAY_URL })
    return undefined
  })
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass, now: () => clock })
  try {
    await adapter.start()
    await adapter.stop()
    assert.equal(tokenCount, 1)

    clock = 6_899_000
    await adapter.start()
    await adapter.stop()
    assert.equal(tokenCount, 1, '刷新窗口（提前 5 分钟）内应复用 token')

    clock = 6_901_000
    await adapter.start()
    await adapter.stop()
    assert.equal(tokenCount, 2, '超过刷新窗口应重新获取 token')
  } finally {
    await adapter.stop()
  }
})

test('凭据错误：start 抛错、不建 WebSocket、错误不含 appSecret', async () => {
  const logs = []
  const router = createRouter((record) => {
    if (record.url === TOKEN_URL) {
      return jsonResponse({ code: 100016, message: 'invalid appid or secret' }, { status: 400 })
    }
    return undefined
  })
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass, log: (line) => logs.push(line) })
  await assert.rejects(adapter.start(), (error) => {
    assert.match(error.message, /AccessToken/)
    assert.ok(!error.message.includes(APP_SECRET))
    return true
  })
  assert.equal(wsClass.instances.length, 0)
  assert.match(adapter.status(), /^错误：/)
  assert.ok(!adapter.status().includes(APP_SECRET))
  assert.ok(logs.every((line) => !line.includes(APP_SECRET)))
})

test('网关/WebSocket 抖动：start 不抛错，进入自动重连', async () => {
  const logs = []
  const router = createRouter((record) => {
    if (record.url === TOKEN_URL) return jsonResponse({ access_token: ACCESS_TOKEN, expires_in: 7200 })
    if (record.url === `${API_BASE}/gateway`) return jsonResponse({ code: 500, message: 'oops' }, { status: 500 })
    return undefined
  })
  const adapter = makeChannel({ router, wsClass: createWebSocketClass(), log: (line) => logs.push(line) })
  try {
    await adapter.start()
    assert.match(adapter.status(), /重连/)
    assert.match(logs.join('\n'), /重连/)
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 入站归一化

test('入站归一化：C2C / 群 @ / 引用 / 附件 / 忽略项', async () => {
  const router = createRouter((record) => {
    if (record.url === TOKEN_URL) return jsonResponse({ access_token: ACCESS_TOKEN, expires_in: 7200 })
    if (record.url === `${API_BASE}/gateway`) return jsonResponse({ url: GATEWAY_URL })
    if (record.url === 'https://multimedia.nt.qq.com/download/notes') {
      return bytesResponse(Buffer.from('hello', 'utf8'))
    }
    if (record.url.includes('/messages')) return jsonResponse({ id: 'ok' })
    return undefined
  })
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  try {
    const socket = await startReady(adapter, wsClass)

    // 1) 私聊 C2C
    const c2c = await deliver(adapter, socket, 'C2C_MESSAGE_CREATE', {
      id: 'msg-c2c',
      content: '你好',
      author: { user_openid: 'user-1', username: 'Alice' },
    })
    assert.equal(c2c.chatId, 'user-1')
    assert.equal(c2c.userId, 'user-1')
    assert.equal(c2c.username, 'Alice')
    assert.equal(c2c.kind, 'dm')
    assert.equal(c2c.addressed, true)
    assert.equal(c2c.messageId, 'msg-c2c')
    assert.equal(c2c.text, '你好')

    // 2) 群 @：chatId 用 g: 前缀自描述，正文去掉 <@!...> 标记
    const group = await deliver(adapter, socket, 'GROUP_AT_MESSAGE_CREATE', {
      id: 'msg-group',
      group_openid: 'group-1',
      content: '<@!10086> /status',
      author: { member_openid: 'member-1' },
    })
    assert.equal(group.chatId, 'g:group-1')
    assert.equal(group.userId, 'member-1')
    assert.equal(group.kind, 'group')
    assert.equal(group.addressed, true)
    assert.equal(group.text, '/status')
    assert.equal(group.messageId, 'msg-group')

    // 3) 引用展开成文本前缀
    const quoted = await deliver(adapter, socket, 'C2C_MESSAGE_CREATE', {
      id: 'msg-quote',
      content: '<@!10086> 继续',
      author: { user_openid: 'user-1' },
      msg_elements: [{ content: '原来的问题', author: { username: '张三' } }],
    })
    assert.equal(quoted.text, '[引用 张三: 原来的问题]\n\n继续')

    // 4) 附件：可信 CDN 有界下载 + media kind=file
    const withFile = await deliver(adapter, socket, 'C2C_MESSAGE_CREATE', {
      id: 'msg-file',
      content: '看附件',
      author: { user_openid: 'user-1' },
      attachments: [{
        content_type: 'text/plain',
        url: 'https://multimedia.nt.qq.com/download/notes',
        filename: 'notes.txt',
        size: 5,
      }],
    })
    assert.equal(withFile.text, '看附件')
    assert.equal(withFile.media.length, 1)
    assert.equal(withFile.media[0].kind, 'file')
    assert.equal(withFile.media[0].name, 'notes.txt')
    assert.equal(withFile.media[0].mediaType, 'text/plain')
    assert.equal(new TextDecoder().decode(withFile.media[0].data), 'hello')

    // 5) 不可信附件地址：跳过附件但保留文字
    const unsafe = await deliver(adapter, socket, 'C2C_MESSAGE_CREATE', {
      id: 'msg-unsafe',
      content: '看这个',
      author: { user_openid: 'user-1' },
      attachments: [{ content_type: 'application/octet-stream', url: 'https://evil.example/x', filename: 'x.bin' }],
    })
    assert.equal(unsafe.text, '看这个')
    assert.equal(unsafe.media, undefined)

    // 6) 其它事件类型 / 机器人自己的消息不投递；坏帧不打断后续
    let delivered = 0
    adapter.setMessageHandler(() => { delivered += 1 })
    socket.frame({ op: 0, s: 3, t: 'AT_MESSAGE_CREATE', d: { id: 'msg-at', content: 'hi', author: { id: '1' } } })
    socket.frame({ op: 0, s: 4, t: 'C2C_MESSAGE_CREATE', d: { id: '', content: 'hi', author: { user_openid: 'u' } } })
    socket.rawFrame('not-json')
    socket.frame({ op: 11 })
    await tick(30)
    assert.equal(delivered, 0)

    const afterNoise = await deliver(adapter, socket, 'C2C_MESSAGE_CREATE', {
      id: 'msg-after',
      content: '还在',
      author: { user_openid: 'user-1' },
    })
    assert.equal(afterNoise.text, '还在')
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 被动回复

test('被动回复：msg_id 按 chatId 缓存、msg_seq 递增、缺失/过期明确报错', async () => {
  let clock = 0
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass, now: () => clock })
  try {
    const socket = await startReady(adapter, wsClass)
    await deliver(adapter, socket, 'C2C_MESSAGE_CREATE', {
      id: 'msg-a',
      content: '你好',
      author: { user_openid: 'user-1' },
    })

    await adapter.send('user-1', '回复一')
    let call = router.messageCalls().at(-1)
    assert.equal(call.url, `${API_BASE}/v2/users/user-1/messages`)
    assert.equal(call.body.msg_id, 'msg-a')
    assert.equal(call.body.msg_seq, 1)
    assert.equal(call.body.msg_type, 2) // 默认先试 markdown
    assert.ok(call.body.markdown.content.includes('回复一'))

    await adapter.send('user-1', '回复二')
    call = router.messageCalls().at(-1)
    assert.equal(call.body.msg_id, 'msg-a')
    assert.equal(call.body.msg_seq, 2)

    // 群：从群入站消息缓存 msg_id，路由到群接口
    await deliver(adapter, socket, 'GROUP_AT_MESSAGE_CREATE', {
      id: 'msg-b',
      group_openid: 'group-1',
      content: '<@!1> hi',
      author: { member_openid: 'member-1' },
    })
    await adapter.send('g:group-1', '群回复')
    call = router.messageCalls().at(-1)
    assert.equal(call.url, `${API_BASE}/v2/groups/group-1/messages`)
    assert.equal(call.body.msg_id, 'msg-b')

    // 从未收到消息的 chatId → 明确报错且不发请求
    const before = router.calls.length
    await assert.rejects(adapter.send('unknown-user', 'hi'), /重新发送|msg_id/)
    assert.equal(router.calls.length, before)

    // 超过 5 分钟被动回复窗口 → 明确报错且不发请求
    clock += 5 * 60_000 + 1
    const beforeExpired = router.calls.length
    await assert.rejects(adapter.send('user-1', 'hi'), /重新发送/)
    assert.equal(router.calls.length, beforeExpired)
  } finally {
    await adapter.stop()
  }
})

test('markdown 被拒（50056）后记忆并永久降级纯文本', async () => {
  let messageCount = 0
  const router = createRouter((record) => {
    if (record.url === TOKEN_URL) return jsonResponse({ access_token: ACCESS_TOKEN, expires_in: 7200 })
    if (record.url === `${API_BASE}/gateway`) return jsonResponse({ url: GATEWAY_URL })
    if (record.url.includes('/messages')) {
      messageCount += 1
      return messageCount === 1
        ? jsonResponse({ code: 50056, message: 'markdown not allowed' }, { status: 400 })
        : jsonResponse({ id: 'ok' })
    }
    return undefined
  })
  const logs = []
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass, log: (line) => logs.push(line) })
  try {
    const socket = await startReady(adapter, wsClass)
    await deliver(adapter, socket, 'C2C_MESSAGE_CREATE', {
      id: 'msg-md',
      content: 'hi',
      author: { user_openid: 'user-1' },
    })
    const markdownText = '**粗体**\n\n```js\nconst a = 1\n```\n\n| 列 | 值 |\n| - | - |\n| a | 1 |'
    await adapter.send('user-1', markdownText)

    const calls = router.messageCalls()
    assert.equal(calls.length, 2, 'markdown 被拒后应降级重发一次')
    assert.equal(calls[0].body.msg_type, 2)
    assert.ok(calls[0].body.markdown.content.includes('粗体'))
    assert.equal(calls[1].body.msg_type, 0)
    const plain = calls[1].body.content
    assert.ok(!plain.includes('**'))
    assert.ok(!plain.includes('```'))
    assert.ok(!plain.includes('|'))
    assert.ok(plain.includes('粗体'))
    assert.ok(plain.includes('const a = 1'))

    // 永久降级：后续发送直接纯文本，不再先试 markdown
    await adapter.send('user-1', '**第二条**')
    const after = router.messageCalls()
    assert.equal(after.length, 3)
    assert.equal(after[2].body.msg_type, 0)
    assert.ok(after[2].body.content.includes('第二条'))
    assert.match(logs.join('\n'), /降级纯文本/)
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 发送错误分类

test('发送错误分类：429/400/403 → DeliveryRejected；5xx/网络 → 送达未知', async () => {
  let mode = 'ok'
  const router = createRouter((record) => {
    if (record.url === TOKEN_URL) return jsonResponse({ access_token: ACCESS_TOKEN, expires_in: 7200 })
    if (record.url === `${API_BASE}/gateway`) return jsonResponse({ url: GATEWAY_URL })
    if (record.url.includes('/messages')) {
      if (mode === '429') return jsonResponse({ code: 429, message: 'rate limited' }, { status: 429, headers: { 'retry-after': '2' } })
      if (mode === '429-body') return jsonResponse({ retry_after: 1 }, { status: 429 })
      if (mode === '400') return jsonResponse({ code: 40034, message: 'bad request' }, { status: 400 })
      if (mode === '403') return jsonResponse({ code: 403, message: 'forbidden' }, { status: 403 })
      if (mode === '500') return jsonResponse({ code: 500, message: 'oops' }, { status: 500 })
      if (mode === 'network') throw new Error(`socket hang up ${TOKEN_URL}`)
      return jsonResponse({ id: 'ok' })
    }
    return undefined
  })
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  try {
    const socket = await startReady(adapter, wsClass)
    await deliver(adapter, socket, 'C2C_MESSAGE_CREATE', {
      id: 'msg-err',
      content: 'hi',
      author: { user_openid: 'user-1' },
    })

    mode = '429'
    await assert.rejects(adapter.send('user-1', '限流'), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      assert.equal(error.retryAfterMs, 2000)
      assert.equal(isDefiniteSendFailure(error), true)
      assert.ok(!error.message.includes(ACCESS_TOKEN))
      return true
    })

    mode = '429-body'
    await assert.rejects(adapter.send('user-1', '限流'), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      assert.equal(error.retryAfterMs, 1000)
      return true
    })

    for (const status of ['400', '403']) {
      mode = status
      await assert.rejects(adapter.send('user-1', '拒收'), (error) => {
        assert.ok(error instanceof DeliveryRejected, `${status} 应归为 DeliveryRejected`)
        return true
      })
    }

    mode = '500'
    await assert.rejects(adapter.send('user-1', '服务端错误'), (error) => {
      assert.equal(isDefiniteSendFailure(error), false)
      assert.match(error.message, /送达未知/)
      return true
    })

    mode = 'network'
    await assert.rejects(adapter.send('user-1', '网络错误'), (error) => {
      assert.equal(error instanceof DeliveryRejected, false)
      assert.ok(!error.message.includes(ACCESS_TOKEN))
      assert.ok(!error.message.includes(APP_SECRET))
      const causeText = error.cause instanceof Error ? error.cause.message : ''
      assert.ok(!causeText.includes(ACCESS_TOKEN))
      return true
    })
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 文件发送

test('sendFile：上传 /files 后发 msg_type=7；超 20 MiB 本地拒绝', async () => {
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  try {
    const socket = await startReady(adapter, wsClass)
    await deliver(adapter, socket, 'C2C_MESSAGE_CREATE', {
      id: 'msg-file',
      content: 'hi',
      author: { user_openid: 'user-1' },
    })

    await adapter.sendFile('user-1', { name: 'a.txt', data: Buffer.from('hello', 'utf8') })
    const upload = router.calls.find((call) => call.url === `${API_BASE}/v2/users/user-1/files`)
    assert.ok(upload, '应该调用文件上传接口')
    assert.equal(upload.body.file_type, 4)
    assert.equal(upload.body.file_name, 'a.txt')
    assert.equal(upload.body.file_data, Buffer.from('hello', 'utf8').toString('base64'))
    const mediaCall = router.messageCalls().at(-1)
    assert.equal(mediaCall.body.msg_type, 7)
    assert.equal(mediaCall.body.media.file_info, 'FILE-INFO-1')
    assert.equal(mediaCall.body.msg_id, 'msg-file')

    // 超过 20 MiB 本地直接拒绝，不发请求
    const before = router.calls.length
    await assert.rejects(adapter.sendFile('user-1', { name: 'big.bin', data: new Uint8Array((20 * 1024 * 1024) + 1) }), /20 MiB/)
    assert.equal(router.calls.length, before)
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 诊断与脱敏

test('probe：只读校验凭据与网关，不建 WebSocket、不回显凭据', async () => {
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  const checks = await adapter.probe()
  assert.deepEqual(checks.map((check) => check.id), ['credentials', 'gateway'])
  assert.deepEqual(checks.map((check) => check.status), ['passed', 'passed'])
  assert.equal(wsClass.instances.length, 0, 'probe 不应建 WebSocket')
  assert.equal(router.messageCalls().length, 0, 'probe 不应发消息')
  const serialized = JSON.stringify(checks)
  assert.ok(!serialized.includes(APP_SECRET))
  assert.ok(!serialized.includes(ACCESS_TOKEN))
  assert.ok(!serialized.includes('gateway.test'))
  assert.ok(!serialized.includes('TEST-TICKET'))

  // 已取消的 signal：不请求、返回 unverified
  const controller = new AbortController()
  controller.abort()
  const abortedAdapter = makeChannel({ router: createRouter(standardRoute()), wsClass: createWebSocketClass() })
  const abortedChecks = await abortedAdapter.probe(controller.signal)
  assert.deepEqual(abortedChecks.map((check) => check.status), ['unverified', 'unverified'])
  assert.equal(abortedChecks[0].reason, 'aborted')

  // 凭据被拒
  const denyRouter = createRouter((record) => {
    if (record.url === TOKEN_URL) return jsonResponse({ code: 100016, message: 'invalid appid or secret' }, { status: 401 })
    return undefined
  })
  const deniedChecks = await makeChannel({ router: denyRouter, wsClass: createWebSocketClass() }).probe()
  assert.equal(deniedChecks[0].status, 'failed')
  assert.equal(deniedChecks[0].reason, 'unauthorized')
  assert.equal(deniedChecks[1].status, 'unverified')
  assert.equal(deniedChecks[1].reason, 'credentials-unavailable')
})

test('脱敏：appSecret / access token / wss 地址不进日志、错误、status', async () => {
  const logs = []
  const router = createRouter((record) => {
    if (record.url === TOKEN_URL) return jsonResponse({ access_token: ACCESS_TOKEN, expires_in: 7200 })
    if (record.url === `${API_BASE}/gateway`) return jsonResponse({ url: GATEWAY_URL })
    return undefined
  })
  // WebSocket 构造直接抛错，且错误文本里带 wss 地址（模拟底层报错泄露 URL）
  class ThrowingWebSocket {
    constructor (url) {
      throw new Error(`invalid websocket url ${url}`)
    }
  }
  const adapter = makeChannel({ router, wsClass: ThrowingWebSocket, log: (line) => logs.push(line) })
  try {
    await adapter.start() // 连接失败只安排重连，不抛给 manager
    const all = [adapter.status(), ...logs].join('\n')
    assert.ok(!all.includes(APP_SECRET))
    assert.ok(!all.includes(ACCESS_TOKEN))
    assert.ok(!all.includes('gateway.test'))
    assert.ok(!all.includes('TEST-TICKET'))
    assert.match(all, /wss:\/\/\*\*\*/, 'wss 地址应被脱敏成 wss://***')
    assert.match(adapter.status(), /重连/)
  } finally {
    await adapter.stop()
  }
  assert.equal(adapter.status(), '已停止')
  assert.ok(!adapter.status().includes(ACCESS_TOKEN))
})
