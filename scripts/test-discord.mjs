// dsh-im · Discord 渠道适配器离线测试（node --test，全程不触网）
//
// 通过注入的 fetchImpl / WebSocketImpl 驱动：不读真实凭据、不访问 Discord API。
// 运行：node --test scripts/test-discord.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { DeliveryRejected, assertAdapter, isDefiniteSendFailure } from '../lib/channels/contract.js'
import { createDiscordChannel } from '../lib/channels/discord.js'

// —— 假凭据（非真实值；测试会断言它们不出现在任何日志/错误/status/probe 结果里）——
const TOKEN = 'TEST-DISCORD-BOT-TOKEN-not-real'
const BOT = { id: '100000000000000001', username: 'TestBot', global_name: 'Test Bot', bot: true }
const GATEWAY_URL = 'wss://gateway.discord.gg'
const API = 'https://discord.com/api/v10/'
const INTENTS = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15)

// ---------------------------------------------------------------- 测试基础设施

function jsonResponse (data, { status = 200, headers = {} } = {}) {
  const normalized = {}
  for (const [key, value] of Object.entries(headers)) normalized[String(key).toLowerCase()] = String(value)
  const text = data === undefined ? '' : JSON.stringify(data)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => normalized[String(name).toLowerCase()] ?? null },
    json: async () => (text ? JSON.parse(text) : null),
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

/** 假 fetch：按 URL 交给 route 处理，并记录每次请求（含 body/headers）。 */
function createRouter (route) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    let parsedBody = init.body
    if (typeof init.body === 'string') {
      try { parsedBody = JSON.parse(init.body) } catch { parsedBody = init.body }
    }
    const record = { url: String(url), method: init.method || 'GET', body: parsedBody, headers: init.headers || {}, init }
    calls.push(record)
    const result = route(record)
    if (!result) throw new Error(`未预期的请求：${record.method} ${record.url}`)
    return result
  }
  return {
    fetchImpl,
    calls,
    of (predicate) { return calls.filter(predicate) },
    count (predicate) { return calls.filter(predicate).length },
    messagePosts () { return calls.filter((call) => /\/channels\/[^/]+\/messages$/.test(call.url) && call.method === 'POST') },
  }
}

/** 假 WebSocket：记录 send 帧，测试用 open/frame/drop 驱动网关。 */
function createWebSocketClass () {
  class FakeWebSocket {
    static instances = []
    // 默认自动回 op11（心跳 ACK），只有“ACK 超时”用例会关掉它
    static autoAckHeartbeats = true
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
      const frame = JSON.parse(String(raw))
      this.sent.push(frame)
      if (frame.op === 1 && this.constructor.autoAckHeartbeats) {
        queueMicrotask(() => {
          if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify({ op: 11 }) })
        })
      }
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

const CDN = {
  png: 'https://cdn.discordapp.com/attachments/1/a.png',
  txt: 'https://cdn.discordapp.com/attachments/1/b.txt',
}

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])

/** 默认路由：身份 / 网关 / 消息发送 / typing / 表情 / interaction ACK / CDN 附件。 */
function standardRoute (overrides = {}) {
  return (record) => {
    const url = record.url
    if (url === `${API}users/@me` && record.method === 'GET') return jsonResponse(overrides.bot ?? BOT)
    if (url === `${API}gateway/bot` && record.method === 'GET') return jsonResponse({ url: overrides.gatewayUrl ?? GATEWAY_URL })
    if (url.includes('/interactions/')) return jsonResponse(undefined, { status: 204 })
    if (url.endsWith('/typing')) return jsonResponse(undefined, { status: 204 })
    if (/\/reactions\/[^/]+\/@me$/.test(url)) return jsonResponse(undefined, { status: 204 })
    if (/\/channels\/[^/]+\/messages$/.test(url) && record.method === 'POST') {
      return overrides.onMessage ? overrides.onMessage(record) : jsonResponse({ id: 'sent-1' })
    }
    if (/\/channels\/[^/]+$/.test(url) && record.method === 'GET') {
      return jsonResponse(overrides.channel ?? { id: url.split('/').pop(), type: 0 })
    }
    if (url === CDN.png) return bytesResponse(PNG_BYTES)
    if (url === CDN.txt) return bytesResponse(Buffer.from('hello', 'utf8'))
    if (url.startsWith('https://cdn.discordapp.com/attachments/')) return bytesResponse(Buffer.from('x', 'utf8'))
    if (url.startsWith('https://media.discordapp.net/')) return bytesResponse(Buffer.from('y', 'utf8'))
    return undefined
  }
}

function makeChannel ({ router, wsClass, log, now, cursorDir }) {
  return createDiscordChannel({
    accountId: 'discord_test0001',
    label: '测试 Discord',
    config: { token: TOKEN },
    cursorDir,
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

/** start → 打开 socket → Hello → Identify/Resume；默认再发 READY 并等 start() 完成。 */
async function startSocket (adapter, wsClass, { ready = true, readyType = 'READY', sessionId = 'sess-1', sequence = 2 } = {}) {
  const baseline = wsClass.instances.length
  const started = adapter.start()
  await waitFor(() => wsClass.instances.length > baseline, 'WebSocket 创建')
  const socket = wsClass.instances.at(-1)
  socket.open()
  socket.frame({ op: 10, d: { heartbeat_interval: 25 } })
  await waitFor(() => socket.frames(2).length + socket.frames(6).length >= 1, 'identify / resume 帧')
  if (ready) {
    socket.frame({
      op: 0,
      s: sequence,
      t: readyType,
      d: readyType === 'READY'
        ? { session_id: sessionId, resume_gateway_url: GATEWAY_URL, user: { id: BOT.id } }
        : {},
    })
    await started
    await waitFor(() => adapter.status() === '已连接', 'READY 后状态')
  }
  return { socket, started }
}

let sequenceCounter = 10
/** 推一条网关事件并等 handler 收到（事件类型默认 MESSAGE_CREATE）。 */
async function deliver (adapter, socket, data, eventType = 'MESSAGE_CREATE') {
  const received = new Promise((resolve) => adapter.setMessageHandler(resolve))
  socket.frame({ op: 0, s: (sequenceCounter += 1), t: eventType, d: data })
  return await received
}

// ---------------------------------------------------------------- 契约

test('契约：字段齐全、初始未启动、缺 token 创建失败', () => {
  const adapter = makeChannel({ router: createRouter(() => undefined), wsClass: createWebSocketClass() })
  assertAdapter(adapter)
  assert.equal(adapter.id, 'discord_test0001')
  assert.equal(adapter.platform, 'discord')
  assert.equal(adapter.label, '测试 Discord')
  assert.equal(adapter.maxMessageLength, 2000)
  assert.equal(adapter.status(), '未启动')
  assert.equal(adapter.canDeliverDeferred(), false)
  assert.equal(typeof adapter.probe, 'function')
  assert.equal(typeof adapter.sendChoices, 'function')
  assert.equal(typeof adapter.sendFile, 'function')
  assert.equal(typeof adapter.sendAction, 'function')
  assert.equal(typeof adapter.addStatusReaction, 'function')
  assert.equal(adapter.typingIntervalMs, 8000)
  assert.throws(() => createDiscordChannel({}), /token/i)
})

// ---------------------------------------------------------------- 连接 / 心跳 / 生命周期

test('start：身份 → gateway → identify → 心跳；幂等；stop 干净退出并持久化 resume 游标', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-im-discord-'))
  const logs = []
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass, cursorDir: dir, log: (line) => logs.push(line) })
  try {
    const { socket } = await startSocket(adapter, wsClass)

    // 1) REST 鉴权头与 User-Agent
    const me = router.calls.find((call) => call.url === `${API}users/@me`)
    assert.equal(me.headers.authorization, `Bot ${TOKEN}`)
    assert.match(me.headers['user-agent'], /DiscordBot/)
    assert.equal(router.calls.filter((call) => call.url === `${API}gateway/bot`).length, 1)

    // 2) 网关 URL 强制 v10/json，identify 载荷正确
    assert.ok(socket.url.startsWith(GATEWAY_URL))
    assert.ok(socket.url.includes('v=10'))
    assert.ok(socket.url.includes('encoding=json'))
    const identify = socket.frames(2)[0]
    assert.equal(identify.d.token, TOKEN)
    assert.equal(identify.d.intents, INTENTS)
    assert.equal(typeof identify.d.properties, 'object')

    // 3) 心跳：op1 + 最近序列号
    await waitFor(() => socket.frames(1).length >= 2, '心跳帧')
    assert.equal(socket.frames(1).at(-1).d, 2)

    // 4) resume 游标落盘（0600）
    const cursorPath = join(dir, 'discord-gateway.json')
    await waitFor(() => {
      try { return JSON.parse(readFileSync(cursorPath, 'utf8')).sessionId === 'sess-1' } catch { return false }
    }, 'resume 游标')
    assert.equal(statSync(cursorPath).mode & 0o777, 0o600)
    const cursor = JSON.parse(readFileSync(cursorPath, 'utf8'))
    assert.equal(cursor.resumeUrl, GATEWAY_URL)
    assert.equal(cursor.sequence, 2)

    // 5) start 幂等
    await adapter.start()
    assert.equal(wsClass.instances.length, 1)
    assert.equal(router.calls.filter((call) => call.url === `${API}users/@me`).length, 1)

    // 6) stop：关闭 socket、停止心跳、幂等
    await adapter.stop()
    assert.equal(socket.closed?.code, 1000)
    assert.equal(adapter.status(), '已停止')
    assert.equal(adapter.canDeliverDeferred(), false)
    const beats = socket.frames(1).length
    await tick(80)
    assert.equal(socket.frames(1).length, beats, 'stop 后不应再发心跳')
    await adapter.stop()
    assert.equal(adapter.status(), '已停止')

    // 7) 全程脱敏
    const all = logs.join('\n')
    assert.ok(!all.includes(TOKEN))
    assert.ok(!all.includes('gateway.discord.gg'))
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('心跳：收到 op11 ACK 正常；未 ACK 时 close(4000) 并进入重连', async () => {
  // a) 正常 ACK（假 socket 每拍自动回 op11）
  const routerA = createRouter(standardRoute())
  const wsA = createWebSocketClass()
  const adapterA = makeChannel({ router: routerA, wsClass: wsA })
  try {
    const { socket } = await startSocket(adapterA, wsA)
    await waitFor(() => socket.frames(1).length >= 3, '多拍心跳')
    assert.equal(socket.closed, null, '收到 ACK 后不应断开')
    assert.equal(adapterA.status(), '已连接')
  } finally {
    await adapterA.stop()
  }

  // b) 未 ACK → close(4000)
  const routerB = createRouter(standardRoute())
  const wsB = createWebSocketClass()
  wsB.autoAckHeartbeats = false
  const adapterB = makeChannel({ router: routerB, wsClass: wsB })
  try {
    const { socket } = await startSocket(adapterB, wsB)
    await waitFor(() => socket.closed?.code === 4000, 'ACK 超时后关闭连接')
    assert.match(adapterB.status(), /重连/)
  } finally {
    await adapterB.stop()
  }
})

test('断线：异常关闭与 op7 都进入重连；stop 清掉重连定时器', async () => {
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  try {
    const { socket } = await startSocket(adapter, wsClass)
    socket.frame({ op: 7 })
    assert.equal(socket.closed?.code, 4000)
    assert.match(adapter.status(), /重连/)

    await adapter.stop()
    assert.equal(adapter.status(), '已停止')
    const callsAfterStop = router.calls.length
    await tick(80)
    assert.equal(router.calls.length, callsAfterStop, 'stop 后不应再发起重连请求')

    // 重新 start 后被动断开（1006）
    const { socket: second } = await startSocket(adapter, wsClass)
    second.drop(1006)
    assert.match(adapter.status(), /重连|断开/)
  } finally {
    await adapter.stop()
  }
})

test('resume：从游标读 sessionId/seq，Hello 后发 op6，RESUMED 后恢复', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-im-discord-'))
  writeFileSync(join(dir, 'discord-gateway.json'), JSON.stringify({
    version: 1,
    sessionId: 'sess-old',
    resumeUrl: GATEWAY_URL,
    sequence: 42,
  }))
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass, cursorDir: dir })
  try {
    const started = adapter.start()
    await waitFor(() => wsClass.instances.length >= 1, 'WebSocket 创建')
    const socket = wsClass.instances.at(-1)
    assert.ok(socket.url.startsWith(GATEWAY_URL))
    socket.open()
    socket.frame({ op: 10, d: { heartbeat_interval: 25 } })
    await waitFor(() => socket.frames(6).length === 1, 'resume 帧')
    const resume = socket.frames(6)[0]
    assert.equal(resume.d.token, TOKEN)
    assert.equal(resume.d.session_id, 'sess-old')
    assert.equal(resume.d.seq, 42)
    assert.equal(socket.frames(2).length, 0, 'resume 路径不应再发 identify')
    socket.frame({ op: 0, s: 43, t: 'RESUMED', d: {} })
    await started
    assert.equal(adapter.status(), '已连接')

    const cursorPath = join(dir, 'discord-gateway.json')
    await waitFor(() => {
      try { return JSON.parse(readFileSync(cursorPath, 'utf8')).sequence === 43 } catch { return false }
    }, '游标序列号更新')
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 入站归一化

test('MESSAGE_CREATE：私聊 / 频道 @ / 已参与 thread / 引用 / 附件 / 忽略项', async () => {
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  try {
    const { socket } = await startSocket(adapter, wsClass)

    // 1) 私聊
    const dm = await deliver(adapter, socket, {
      id: 'm-dm',
      channel_id: 'chan-dm',
      content: '你好',
      author: { id: 'user-1', username: 'alice' },
    })
    assert.equal(dm.chatId, 'chan-dm')
    assert.equal(dm.kind, 'dm')
    assert.equal(dm.addressed, true)
    assert.equal(dm.userId, 'user-1')
    assert.equal(dm.username, 'alice')
    assert.equal(dm.messageId, 'm-dm')
    assert.equal(dm.text, '你好')

    // 2) 频道里 @ 机器人（去掉 mention，昵称优先）
    const mentioned = await deliver(adapter, socket, {
      id: 'm-mention',
      guild_id: 'guild-1',
      channel_id: 'chan-2',
      content: `<@${BOT.id}> /status`,
      author: { id: 'user-2', username: 'bob' },
      member: { nick: 'Bobby' },
      mentions: [{ id: BOT.id }],
    })
    assert.equal(mentioned.chatId, 'chan-2')
    assert.equal(mentioned.kind, 'group')
    assert.equal(mentioned.addressed, true)
    assert.equal(mentioned.username, 'Bobby')
    assert.equal(mentioned.text, '/status')

    // 3) 频道未 @：通道信息来自 GUILD_CREATE 缓存（普通文本频道）→ addressed=false
    socket.frame({
      op: 0,
      s: 50,
      t: 'GUILD_CREATE',
      d: { id: 'guild-1', channels: [{ id: 'chan-2', type: 0 }], threads: [] },
    })
    const chatter = await deliver(adapter, socket, {
      id: 'm-chatter',
      guild_id: 'guild-1',
      channel_id: 'chan-2',
      content: '随便聊聊',
      author: { id: 'user-2', username: 'bob' },
    })
    assert.equal(chatter.addressed, false)
    assert.equal(chatter.text, '随便聊聊')

    // 4) 机器人自己创建的 thread 内免 @
    socket.frame({
      op: 0,
      s: 51,
      t: 'THREAD_CREATE',
      d: { id: 'thread-1', type: 11, owner_id: BOT.id, parent_id: 'chan-2' },
    })
    const thread = await deliver(adapter, socket, {
      id: 'm-thread',
      guild_id: 'guild-1',
      channel_id: 'thread-1',
      content: '继续',
      author: { id: 'user-3', username: 'carol' },
    })
    assert.equal(thread.chatId, 'thread-1')
    assert.equal(thread.kind, 'group')
    assert.equal(thread.addressed, true)

    // 4b) 他人创建的 thread：机器人被 @ 后参与其中，后续免 @
    const THREAD2 = '222222222222222222'
    socket.frame({
      op: 0,
      s: 52,
      t: 'THREAD_CREATE',
      d: { id: THREAD2, type: 11, owner_id: 'user-3', parent_id: 'chan-2' },
    })
    const inThreadMention = await deliver(adapter, socket, {
      id: 'm-thread2-mention',
      guild_id: 'guild-1',
      channel_id: THREAD2,
      content: `<@${BOT.id}> 帮忙`,
      author: { id: 'user-3', username: 'carol' },
      mentions: [{ id: BOT.id }],
    })
    assert.equal(inThreadMention.addressed, true)
    await adapter.send(THREAD2, '在 thread 里回复过')
    const inThreadAfter = await deliver(adapter, socket, {
      id: 'm-thread2-after',
      guild_id: 'guild-1',
      channel_id: THREAD2,
      content: '继续问',
      author: { id: 'user-3', username: 'carol' },
    })
    assert.equal(inThreadAfter.addressed, true, '已参与的 thread 内应免 @')

    // 5) 引用消息取前缀
    const quoted = await deliver(adapter, socket, {
      id: 'm-quote',
      channel_id: 'chan-dm',
      content: '继续问',
      author: { id: 'user-1', username: 'alice' },
      referenced_message: { content: '原问题', author: { id: 'user-9', username: 'dave' } },
    })
    assert.equal(quoted.text, '[引用 dave: 原问题]\n\n继续问')

    // 6) 附件：图片（≤10MB）+ 文件（≤20MB）都下载成 media
    const withMedia = await deliver(adapter, socket, {
      id: 'm-media',
      channel_id: 'chan-dm',
      content: '看附件',
      author: { id: 'user-1' },
      attachments: [
        { id: 'a1', filename: 'a.png', content_type: 'image/png', size: PNG_BYTES.length, url: CDN.png },
        { id: 'a2', filename: 'b.txt', content_type: 'text/plain', size: 5, url: CDN.txt },
      ],
    })
    assert.equal(withMedia.media.length, 2)
    assert.equal(withMedia.media[0].kind, 'image')
    assert.equal(withMedia.media[0].mediaType, 'image/png')
    assert.equal(withMedia.media[0].data.length, PNG_BYTES.length)
    assert.equal(withMedia.media[1].kind, 'file')
    assert.equal(withMedia.media[1].name, 'b.txt')
    assert.equal(withMedia.media[1].mediaType, 'text/plain')
    assert.equal(new TextDecoder().decode(withMedia.media[1].data), 'hello')

    // 7) 超限附件跳过、保留文字；不可信地址跳过
    const overLimit = await deliver(adapter, socket, {
      id: 'm-big',
      channel_id: 'chan-dm',
      content: '还是文字',
      author: { id: 'user-1' },
      attachments: [
        { id: 'a3', filename: 'big.png', content_type: 'image/png', size: 11 * 1024 * 1024, url: CDN.png },
        { id: 'a4', filename: 'big.bin', content_type: 'application/octet-stream', size: 21 * 1024 * 1024, url: CDN.txt },
        { id: 'a5', filename: 'evil.png', content_type: 'image/png', size: 10, url: 'https://evil.example/x.png' },
      ],
    })
    assert.equal(overLimit.text, '还是文字')
    assert.equal(overLimit.media, undefined)

    // 8) 最多 4 个有效媒体
    const five = await deliver(adapter, socket, {
      id: 'm-five',
      channel_id: 'chan-dm',
      content: '五个附件',
      author: { id: 'user-1' },
      attachments: [1, 2, 3, 4, 5].map((index) => ({
        id: `f${index}`,
        filename: `f${index}.txt`,
        content_type: 'text/plain',
        size: 1,
        url: `https://cdn.discordapp.com/attachments/1/f${index}.txt`,
      })),
    })
    assert.equal(five.media.length, 4)

    // 9) 机器人/其它 bot 消息、系统消息、无 id 消息都忽略
    let extra = 0
    adapter.setMessageHandler(() => { extra += 1 })
    socket.frame({ op: 0, s: 60, t: 'MESSAGE_CREATE', d: { id: 'm-self', channel_id: 'chan-dm', content: '自己', author: { id: BOT.id, bot: true } } })
    socket.frame({ op: 0, s: 61, t: 'MESSAGE_CREATE', d: { id: 'm-otherbot', channel_id: 'chan-dm', content: '别的 bot', author: { id: 'other', bot: true } } })
    socket.frame({ op: 0, s: 62, t: 'MESSAGE_CREATE', d: { id: 'm-system', channel_id: 'chan-dm', type: 21, content: '线程开场', author: { id: 'user-1' } } })
    await tick(40)
    assert.equal(extra, 0)
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 出站

test('send：纯文本 ≤2000 字符 + allowed_mentions 关闭', async () => {
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  try {
    await startSocket(adapter, wsClass)
    await adapter.send('123456789012345678', '**hi**')
    let call = router.messagePosts().at(-1)
    assert.equal(call.url, `${API}channels/123456789012345678/messages`)
    assert.deepEqual(call.body, { content: '**hi**', allowed_mentions: { parse: [] } })
    assert.equal(call.headers.authorization, `Bot ${TOKEN}`)

    // 超长正文按 2000 码点裁（引擎已分片，这里只是防御）
    await adapter.send('123456789012345678', 'a'.repeat(2100))
    call = router.messagePosts().at(-1)
    assert.equal(Array.from(call.body.content).length, 2000)

    await assert.rejects(adapter.send('123456789012345678', '   '), /正文为空/)
  } finally {
    await adapter.stop()
  }
})

test('429 按 retry_after 重试一次；400/403 → DeliveryRejected；5xx/网络 → 送达未知', async () => {
  let mode = 'ok'
  let first = true
  const router = createRouter((record) => {
    if (record.url === `${API}users/@me`) return jsonResponse(BOT)
    if (record.url === `${API}gateway/bot`) return jsonResponse({ url: GATEWAY_URL })
    if (/\/channels\/[^/]+\/messages$/.test(record.url) && record.method === 'POST') {
      if (mode === '429-once' && first) {
        first = false
        return jsonResponse({ retry_after: 0.05, message: 'rate limited' }, { status: 429 })
      }
      if (mode === '429-twice') return jsonResponse({ retry_after: 0.1 }, { status: 429 })
      if (mode === '400') return jsonResponse({ code: 50035, message: 'invalid form body' }, { status: 400 })
      if (mode === '403') return jsonResponse({ code: 50013, message: 'missing permissions' }, { status: 403 })
      if (mode === '500') return jsonResponse({ message: 'server error' }, { status: 500 })
      if (mode === 'network') throw new Error(`socket hang up ${API}channels/1/messages`)
      return jsonResponse({ id: 'sent-1' })
    }
    return undefined
  })
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  try {
    await startSocket(adapter, wsClass)

    mode = '429-once'
    await adapter.send('123456789012345678', '限流一次')
    assert.equal(router.messagePosts().length, 2, '429 后应重试一次并成功')

    mode = '429-twice'
    await assert.rejects(adapter.send('123456789012345678', '一直限流'), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      assert.equal(error.retryAfterMs, 100)
      assert.equal(isDefiniteSendFailure(error), true)
      assert.ok(!error.message.includes(TOKEN))
      return true
    })

    for (const status of ['400', '403']) {
      mode = status
      await assert.rejects(adapter.send('123456789012345678', '拒收'), (error) => {
        assert.ok(error instanceof DeliveryRejected, `${status} 应归为 DeliveryRejected`)
        return true
      })
    }

    mode = '500'
    await assert.rejects(adapter.send('123456789012345678', '服务端错误'), (error) => {
      assert.equal(isDefiniteSendFailure(error), false)
      assert.match(error.message, /送达未知/)
      return true
    })

    mode = 'network'
    await assert.rejects(adapter.send('123456789012345678', '网络错误'), (error) => {
      assert.equal(error instanceof DeliveryRejected, false)
      assert.ok(!error.message.includes(TOKEN))
      const causeText = error.cause instanceof Error ? error.cause.message : ''
      assert.ok(!causeText.includes(TOKEN))
      return true
    })
  } finally {
    await adapter.stop()
  }
})

test('sendChoices：components 按钮行，每行最多 5 个，custom_id=token', async () => {
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  try {
    await startSocket(adapter, wsClass)
    const buttons = Array.from({ length: 6 }, (_, index) => ({ label: `按钮${index + 1}`, token: `tok-${index + 1}` }))
    await adapter.sendChoices('123456789012345678', '选一个', buttons)
    const call = router.messagePosts().at(-1)
    assert.equal(call.body.content, '选一个')
    assert.equal(call.body.components.length, 2)
    assert.equal(call.body.components[0].components.length, 5)
    assert.equal(call.body.components[1].components.length, 1)
    assert.deepEqual(call.body.components[0].components[0], { type: 2, style: 1, label: '按钮1', custom_id: 'tok-1' })
    assert.deepEqual(call.body.allowed_mentions, { parse: [] })

    // token 超过平台 100 字符上限 → 本地拒绝，不发请求
    const before = router.messagePosts().length
    await assert.rejects(adapter.sendChoices('123456789012345678', 'x', [{ label: 'a', token: 't'.repeat(101) }]), /100/)
    assert.equal(router.messagePosts().length, before)
  } finally {
    await adapter.stop()
  }
})

test('MESSAGE_COMPONENT interaction：先回 type 6 ACK，再归一化成 actionToken', async () => {
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  try {
    const { socket } = await startSocket(adapter, wsClass)
    const received = new Promise((resolve) => adapter.setMessageHandler(resolve))
    socket.frame({
      op: 0,
      s: 70,
      t: 'INTERACTION_CREATE',
      d: {
        id: '123456789012345678',
        type: 3,
        token: 'itok-1',
        channel_id: 'chan-1',
        guild_id: 'guild-1',
        member: { user: { id: 'user-1', username: 'alice', global_name: 'Alice' } },
        data: { custom_id: 'tok-abc' },
      },
    })
    const message = await received
    assert.equal(message.chatId, 'chan-1')
    assert.equal(message.userId, 'user-1')
    assert.equal(message.username, 'Alice')
    assert.equal(message.kind, 'group')
    assert.equal(message.addressed, true)
    assert.equal(message.actionToken, 'tok-abc')
    assert.equal(message.text, '')
    assert.equal(message.messageId, 'interaction:123456789012345678')

    const ack = router.calls.find((call) => call.url.includes('/interactions/123456789012345678/itok-1/callback'))
    assert.ok(ack, '应调用 interaction callback')
    assert.equal(ack.method, 'POST')
    assert.deepEqual(ack.body, { type: 6 })
    assert.equal(ack.headers.authorization, undefined, 'interaction ACK 不能带 Bot token')
  } finally {
    await adapter.stop()
  }
})

test('sendFile：multipart（payload_json + files[0]），≤20 MiB', async () => {
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  try {
    await startSocket(adapter, wsClass)
    await adapter.sendFile('123456789012345678', { name: 'a.txt', data: Buffer.from('hello', 'utf8') })
    const call = router.messagePosts().at(-1)
    assert.ok(call.body instanceof FormData, 'sendFile 应使用 multipart FormData')
    const payload = JSON.parse(call.body.get('payload_json'))
    assert.deepEqual(payload.attachments, [{ id: 0, filename: 'a.txt' }])
    const file = call.body.get('files[0]')
    assert.equal(file.size, 5)
    assert.equal(call.headers.authorization, `Bot ${TOKEN}`)
    assert.equal(call.headers['content-type'], undefined, 'multipart 的 content-type 由 FormData 生成')

    // 超过 20 MiB → 本地拒绝，不发请求
    const before = router.messagePosts().length
    await assert.rejects(
      adapter.sendFile('123456789012345678', { name: 'big.bin', data: new Uint8Array((20 * 1024 * 1024) + 1) }),
      /20 MiB/,
    )
    assert.equal(router.messagePosts().length, before)
  } finally {
    await adapter.stop()
  }
})

test('sendAction / addStatusReaction：失败只记日志，不抛错', async () => {
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  try {
    await startSocket(adapter, wsClass)
    await adapter.sendAction('123456789012345678', 'typing')
    const typing = router.calls.find((call) => call.url === `${API}channels/123456789012345678/typing`)
    assert.ok(typing, '应调用 typing 接口')

    const emoji = await adapter.addStatusReaction({ chatId: '123456789012345678', messageId: '987654321098765432' }, 'success')
    assert.equal(emoji, '👍')
    const reaction = router.calls.find((call) => call.url.includes('/reactions/'))
    assert.ok(reaction.url.endsWith('/reactions/%F0%9F%91%8D/@me'))
    assert.equal(reaction.method, 'PUT')

    // interaction 伪消息不能加表情
    const before = router.calls.length
    await adapter.addStatusReaction({ chatId: '123456789012345678', messageId: 'interaction:int-1' }, 'success')
    assert.equal(router.calls.length, before)

    // 失败路径不抛
    const failingRouter = createRouter((record) => {
      if (record.url === `${API}users/@me`) return jsonResponse(BOT)
      if (record.url === `${API}gateway/bot`) return jsonResponse({ url: GATEWAY_URL })
      if (record.url.endsWith('/typing')) return jsonResponse({ message: 'nope' }, { status: 500 })
      if (record.url.includes('/reactions/')) return jsonResponse({ message: 'nope' }, { status: 500 })
      return undefined
    })
    const wsFailing = createWebSocketClass()
    const failing = makeChannel({ router: failingRouter, wsClass: wsFailing })
    try {
      await startSocket(failing, wsFailing)
      await failing.sendAction('123456789012345678', 'typing')
      const failedEmoji = await failing.addStatusReaction({ chatId: '123456789012345678', messageId: '987654321098765432' }, 'error')
      assert.equal(failedEmoji, undefined)
    } finally {
      await failing.stop()
    }
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 诊断与脱敏

test('probe：只读 users/@me + gateway/bot，不建 WebSocket，不回显凭据', async () => {
  const router = createRouter(standardRoute())
  const wsClass = createWebSocketClass()
  const adapter = makeChannel({ router, wsClass })
  const checks = await adapter.probe()
  assert.deepEqual(checks.map((check) => check.id), ['bot', 'gateway'])
  assert.deepEqual(checks.map((check) => check.status), ['passed', 'passed'])
  assert.equal(wsClass.instances.length, 0, 'probe 不应建 WebSocket')
  assert.equal(router.messagePosts().length, 0, 'probe 不应发消息')
  const serialized = JSON.stringify(checks)
  assert.ok(!serialized.includes(TOKEN))
  assert.ok(!serialized.includes('gateway.discord.gg'))

  const controller = new AbortController()
  controller.abort()
  const abortedAdapter = makeChannel({ router: createRouter(standardRoute()), wsClass: createWebSocketClass() })
  const abortedChecks = await abortedAdapter.probe(controller.signal)
  assert.deepEqual(abortedChecks.map((check) => check.status), ['unverified', 'unverified'])
  assert.equal(abortedChecks[0].reason, 'aborted')

  const denyRouter = createRouter((record) => {
    if (record.url === `${API}users/@me`) return jsonResponse({ message: '401: Unauthorized' }, { status: 401 })
    return undefined
  })
  const denied = await makeChannel({ router: denyRouter, wsClass: createWebSocketClass() }).probe()
  assert.equal(denied[0].status, 'failed')
  assert.equal(denied[0].reason, 'unauthorized')
  assert.equal(denied[1].status, 'unverified')
  assert.equal(denied[1].reason, 'bot-unavailable')
})

test('凭据/网关错误：start 抛错且不泄露 token', async () => {
  // 401：Bot Token 无效
  const unauthorized = createRouter((record) => {
    if (record.url === `${API}users/@me`) return jsonResponse({ message: '401: Unauthorized' }, { status: 401 })
    return undefined
  })
  const wsA = createWebSocketClass()
  const adapterA = makeChannel({ router: unauthorized, wsClass: wsA })
  await assert.rejects(adapterA.start(), (error) => {
    assert.ok(!error.message.includes(TOKEN))
    return true
  })
  assert.equal(wsA.instances.length, 0)
  assert.match(adapterA.status(), /^错误：/)

  // gateway/bot 返回非法 URL（start 拒绝且日志不含该 URL）
  const logs = []
  const badGateway = createRouter((record) => {
    if (record.url === `${API}users/@me`) return jsonResponse(BOT)
    if (record.url === `${API}gateway/bot`) return jsonResponse({ url: 'https://evil.example/ws' })
    return undefined
  })
  const adapterB = makeChannel({ router: badGateway, wsClass: createWebSocketClass(), log: (line) => logs.push(line) })
  await assert.rejects(adapterB.start(), /Gateway 地址无效/)
  assert.ok(!logs.join('\n').includes('evil.example'))
})

test('脱敏：WebSocket 构造异常里的 token / wss 地址不会进日志、错误、status', async () => {
  const logs = []
  const router = createRouter(standardRoute())
  class ThrowingWebSocket {
    constructor (url) {
      throw new Error(`bad websocket url ${url} token=${TOKEN}`)
    }
  }
  const adapter = makeChannel({ router, wsClass: ThrowingWebSocket, log: (line) => logs.push(line) })
  try {
    await adapter.start() // 连接失败只安排重连，不抛给 manager
    const all = [adapter.status(), ...logs].join('\n')
    assert.ok(!all.includes(TOKEN))
    assert.ok(!all.includes('gateway.discord.gg'))
    assert.match(all, /wss:\/\/\*\*\*/)
    assert.match(adapter.status(), /重连/)
  } finally {
    await adapter.stop()
  }
  assert.equal(adapter.status(), '已停止')
  assert.ok(!adapter.status().includes(TOKEN))
})
