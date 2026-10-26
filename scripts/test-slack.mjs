// dsh-im · Slack 渠道适配器离线测试（node --test，全程不触网）
//
// 所有 HTTP（fetch）、WebSocket 都由注入的假实现驱动：不连 Slack、不读真实凭据。
// 运行：node --test scripts/test-slack.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DeliveryRejected, assertAdapter, isDefiniteSendFailure } from '../lib/channels/contract.js'
import {
  createSlackChannel,
  parseSlackChatId,
  slackChatId,
  slackInboundText,
  slackMentionsBot,
  toSlackMrkdwn,
} from '../lib/channels/slack.js'

// 假凭据（非真实）；测试断言它们不出现在任何日志 / 错误 / status / probe 结果里。
const BOT_TOKEN = 'xoxb-tst'
const APP_TOKEN = 'xapp-tst'
const BOT_USER_ID = 'UBOT1'
const API = 'https://slack.com/api/'

// ---------------------------------------------------------------- 测试基础设施

function jsonResponse (payload, { status = 200, headers = {} } = {}) {
  const headerMap = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headerMap,
    json: async () => payload,
  }
}

/** 自定义 API 响应：{ payload, status?, headers? }。 */
function apiReply (payload, options = {}) {
  return { __reply: true, payload, status: options.status ?? 200, headers: options.headers ?? {} }
}

function bytesResponse (bytes, { status = 200, headers = {} } = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const headerMap = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headerMap,
    arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
  }
}

function pngBytes (padding = 24) {
  const bytes = new Uint8Array(8 + padding)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return bytes
}

function fileBytes (padding = 32) {
  const bytes = new Uint8Array(5 + padding)
  bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]) // %PDF-
  for (let index = 5; index < bytes.length; index += 1) bytes[index] = index % 251
  return bytes
}

/** 假 Slack：API（fetch 到 slack.com/api）+ 文件下载/上传（其它 URL）+ 假 WebSocket。 */
function createHarness () {
  const behaviors = {
    api: null, // (method, body, init) => payload | apiReply | Error
    fetch: null, // ({ url, init }) => Response-like
    autoHandshake: true, // 新连接自动 open + hello
    socketError: false,
  }
  const apiCalls = []
  const fetchCalls = []
  const sockets = []
  const events = [] // 'ack' / 'handler' 等顺序记录

  const defaultApi = (method) => {
    if (method === 'auth.test') return { ok: true, user_id: BOT_USER_ID, bot_id: 'B1', team: 'T1' }
    if (method === 'apps.connections.open') return { ok: true, url: 'wss://wss-primary.slack.com/link/?ticket=TEST_TICKET' }
    if (method === 'chat.postMessage') return { ok: true, ts: '1700000000.000900', channel: 'C123' }
    if (method === 'chat.update') return { ok: true }
    if (method === 'files.getUploadURLExternal') return { ok: true, upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F1' }
    if (method === 'files.completeUploadExternal') return { ok: true, files: [{ id: 'F1' }] }
    if (method === 'reactions.add') return { ok: true }
    return { ok: true }
  }

  class FakeSocket {
    constructor (url) {
      this.url = url
      this.sent = []
      this.listeners = new Map()
      this.closed = false
      sockets.push(this)
      if (behaviors.autoHandshake) {
        queueMicrotask(() => {
          if (this.closed) return
          this.emit('open', {})
          this.emit('message', { data: JSON.stringify({ type: 'hello', num_connections: 1 }) })
        })
      }
    }

    addEventListener (type, listener) {
      const list = this.listeners.get(type) || []
      list.push(listener)
      this.listeners.set(type, list)
    }

    emit (type, event) {
      for (const listener of this.listeners.get(type) || []) {
        try { listener(event) } catch { /* 测试内不让监听器抛错影响 emit */ }
      }
    }

    send (raw) {
      const parsed = JSON.parse(raw)
      this.sent.push(parsed)
      if (parsed.envelope_id) events.push('ack')
    }

    close (code = 1000, reason = '') {
      if (this.closed) return
      this.closed = true
      this.emit('close', { code, reason })
    }

    /** 测试辅助：推一条 Socket Mode 帧。 */
    push (envelope) {
      this.emit('message', { data: JSON.stringify(envelope) })
    }
  }

  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    if (target.startsWith(API)) {
      const method = target.slice(API.length)
      const body = JSON.parse(typeof init.body === 'string' ? init.body : '{}')
      apiCalls.push({ method, body, headers: init.headers, init })
      const reply = behaviors.api ? behaviors.api(method, body, init) : undefined
      if (reply instanceof Error) throw reply
      if (reply && reply.__reply) return jsonResponse(reply.payload, { status: reply.status, headers: reply.headers })
      return jsonResponse(reply === undefined ? defaultApi(method) : reply)
    }
    fetchCalls.push({ url: target, init })
    if (typeof behaviors.fetch === 'function') return behaviors.fetch({ url: target, init })
    return bytesResponse(pngBytes())
  }

  return {
    behaviors,
    fetchImpl,
    FakeSocket,
    sockets,
    apiCalls,
    fetchCalls,
    events,
    get socket () { return sockets[sockets.length - 1] },
    api (method) { return apiCalls.filter((call) => call.method === method) },
  }
}

function makeAdapter (harness, { log, config } = {}) {
  return createSlackChannel({
    accountId: 'slack_test0001',
    label: '测试 Slack',
    config: config || { token: BOT_TOKEN, appToken: APP_TOKEN },
    log,
    fetchImpl: harness.fetchImpl,
    WebSocketImpl: harness.FakeSocket,
  })
}

async function waitFor (predicate, label, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待超时：${label}`)
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

function eventEnvelope (event, envelopeId = 'env_1') {
  return { type: 'events_api', envelope_id: envelopeId, payload: { event } }
}

function interactionEnvelope (payload, envelopeId = 'env_i1') {
  return { type: 'interactive', envelope_id: envelopeId, payload }
}

function dmEvent (overrides = {}) {
  return {
    type: 'message', channel: 'D123', channel_type: 'im', user: 'U_USER1',
    text: '你好', ts: '1700000000.000100', ...overrides,
  }
}

function channelEvent (overrides = {}) {
  return {
    type: 'message', channel: 'C123', channel_type: 'channel', user: 'U_USER1',
    text: `<@${BOT_USER_ID}> 帮我看看`, ts: '1700000000.000200', ...overrides,
  }
}

function imageFile (overrides = {}) {
  return {
    id: 'FIMG', name: 'shot.png', mimetype: 'image/png', size: 100,
    url_private: 'https://files.slack.com/files-pri/T1-FIMG/shot.png', ...overrides,
  }
}

function pdfFile (overrides = {}) {
  return {
    id: 'FDOC', name: '../../etc/report.pdf', mimetype: 'application/pdf', size: 200,
    url_private: 'https://files.slack.com/files-pri/T1-FDOC/report.pdf', ...overrides,
  }
}

// ---------------------------------------------------------------- 纯函数

test('纯函数：chatId 编解码 / 入站 mrkdwn 还原 / Markdown → mrkdwn', () => {
  assert.equal(slackChatId('C123'), 'C123')
  assert.equal(slackChatId('C123', '1700.1'), 'C123~1700.1')
  assert.deepEqual(parseSlackChatId('C123~1700.1'), { channel: 'C123', threadTs: '1700.1' })
  assert.deepEqual(parseSlackChatId('D123'), { channel: 'D123' })
  assert.throws(() => parseSlackChatId(''))
  assert.throws(() => parseSlackChatId('C123~not-a-ts'))

  // 入站：bot 提及去掉，其它用户保留名字，链接还原成 Markdown，实体反转义
  assert.equal(slackInboundText(`<@${BOT_USER_ID}> 你好 &amp; <@U2|小明>`, BOT_USER_ID), '你好 & @小明')
  assert.equal(slackInboundText('<https://example.com|文档>', BOT_USER_ID), '[文档](https://example.com)')
  assert.equal(slackInboundText('<https://example.com>', BOT_USER_ID), 'https://example.com')
  assert.equal(slackMentionsBot(`<@${BOT_USER_ID}> hi`, BOT_USER_ID), true)
  assert.equal(slackMentionsBot('<@UOTHER> hi', BOT_USER_ID), false)

  // 出站：**粗体** → *粗体*，链接 → <url|text>，标题 → 整行粗体，代码围栏不动
  assert.equal(toSlackMrkdwn('**粗体** 和 [文档](https://example.com)'), '*粗体* 和 <https://example.com|文档>')
  assert.equal(toSlackMrkdwn('~~删除~~'), '~删除~')
  assert.equal(toSlackMrkdwn('# 标题'), '*标题*')
  assert.equal(toSlackMrkdwn('```\n**原样**\n```'), '```\n**原样**\n```')
  assert.equal(toSlackMrkdwn('a & b < c'), 'a &amp; b &lt; c')
})

// ---------------------------------------------------------------- 契约与工厂

test('契约与工厂：字段齐全、缺凭据创建即失败', () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  assert.doesNotThrow(() => assertAdapter(adapter))
  assert.equal(adapter.id, 'slack_test0001')
  assert.equal(adapter.platform, 'slack')
  assert.equal(adapter.label, '测试 Slack')
  assert.equal(adapter.maxMessageLength, 4000)
  assert.equal(adapter.status(), '未启动')
  assert.equal(adapter.canDeliverDeferred(), false)
  assert.equal(typeof adapter.probe, 'function')
  assert.equal(typeof adapter.sendChoices, 'function')
  assert.equal(typeof adapter.sendFile, 'function')
  assert.equal(typeof adapter.addStatusReaction, 'function')

  assert.throws(() => createSlackChannel({ config: { appToken: APP_TOKEN }, fetchImpl: harness.fetchImpl, WebSocketImpl: harness.FakeSocket }), /token/i)
  assert.throws(() => createSlackChannel({ config: { token: BOT_TOKEN }, fetchImpl: harness.fetchImpl, WebSocketImpl: harness.FakeSocket }), /appToken/i)
})

// ---------------------------------------------------------------- Socket Mode

test('start：auth.test → apps.connections.open → wss → hello；凭证头正确', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  assert.equal(adapter.status(), '长连接已建立')
  assert.equal(adapter.canDeliverDeferred(), true)
  assert.equal(harness.sockets.length, 1)
  assert.equal(harness.socket.url, 'wss://wss-primary.slack.com/link/?ticket=TEST_TICKET')

  const auth = harness.api('auth.test')
  const open = harness.api('apps.connections.open')
  assert.equal(auth.length, 1)
  assert.equal(open.length, 1)
  assert.equal(auth[0].headers.authorization, `Bearer ${BOT_TOKEN}`)
  assert.equal(open[0].headers.authorization, `Bearer ${APP_TOKEN}`, 'Socket Mode 用 App Token')
  await adapter.stop()
  assert.equal(adapter.status(), '已停止')
})

test('start：token 前缀不对直接失败，不进重连循环', async () => {
  const harness = createHarness()
  const userToken = makeAdapter(harness, { config: { token: 'xoxp-usr', appToken: APP_TOKEN } })
  await assert.rejects(userToken.start(), /Bot Token 不对/)
  assert.match(userToken.status(), /^错误：/)
  assert.equal(harness.api('apps.connections.open').length, 0, '前缀不对不发网络请求')

  const badApp = makeAdapter(harness, { config: { token: BOT_TOKEN, appToken: 'not-app-token' } })
  await assert.rejects(badApp.start(), /App Token 不对/)
})

test('start：auth.test 鉴权失败直接失败（不自动重连）', async () => {
  const harness = createHarness()
  harness.behaviors.api = (method) => {
    if (method === 'auth.test') return apiReply({ ok: false, error: 'invalid_auth' })
    return undefined
  }
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  await assert.rejects(adapter.start(), /Bot Token 不对/)
  assert.match(adapter.status(), /^错误：/)
  assert.equal(harness.sockets.length, 0)
  assert.ok(logs.every((line) => !line.includes(BOT_TOKEN) && !line.includes(APP_TOKEN)))
})

test('start：连接失败（网络）保留适配器并排重连，不等死', async () => {
  const harness = createHarness()
  harness.behaviors.api = (method) => {
    if (method === 'apps.connections.open') return new Error(`socket hang up ${APP_TOKEN}`)
    return undefined
  }
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  await assert.doesNotReject(adapter.start())
  assert.match(adapter.status(), /重连中/)
  assert.ok(logs.some((line) => line.includes('1s 后重连')))
  assert.ok(logs.every((line) => !line.includes(APP_TOKEN)))
  await adapter.stop()
})

test('Socket Mode：事件帧先 ack 再交给 handler', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => { harness.events.push('handler'); seen.push(msg) })
  await adapter.start()
  harness.socket.push(eventEnvelope(dmEvent(), 'env_ack_1'))
  await waitFor(() => seen.length === 1, 'handler 收到消息')
  assert.deepEqual(harness.socket.sent[0], { envelope_id: 'env_ack_1' })
  assert.deepEqual(harness.events.slice(0, 2), ['ack', 'handler'])
  await adapter.stop()
})

test('断线按 1/3/5/10/30s 退避重连；disconnect 帧主动重连', async () => {
  // A) 单次断线：1s 后重连成功，状态恢复
  const harness = createHarness()
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  await adapter.start()
  const first = harness.socket
  first.close(1006, 'network')
  await waitFor(() => logs.some((line) => line.includes('1s 后重连')), '1s 退避日志')
  await waitFor(() => harness.sockets.length === 2, '第二次连接', 3000)
  await waitFor(() => adapter.status() === '长连接已建立', '重连成功')
  assert.notEqual(harness.socket, first)
  await adapter.stop()

  // B) 连续失败：退避从 1s 升级到 3s（不等待后面 5/10/30s，只验证调度升级）
  let failing = 0
  const harness2 = createHarness()
  harness2.behaviors.api = (method) => {
    if (method !== 'apps.connections.open') return undefined
    failing += 1
    return new Error('connection refused')
  }
  const logs2 = []
  const adapter2 = makeAdapter(harness2, { log: (line) => logs2.push(line) })
  await adapter2.start()
  assert.match(adapter2.status(), /重连中/)
  await waitFor(() => logs2.some((line) => line.includes('1s 后重连')), '首次 1s 退避')
  await waitFor(() => logs2.some((line) => line.includes('3s 后重连')), '失败后升级 3s 退避', 3000)
  assert.ok(failing >= 2)
  await adapter2.stop()

  // C) disconnect 帧（refresh_requested）→ 主动关闭并重连
  const harness3 = createHarness()
  const logs3 = []
  const adapter3 = makeAdapter(harness3, { log: (line) => logs3.push(line) })
  await adapter3.start()
  const before = harness3.sockets.length
  harness3.socket.push({ type: 'disconnect', reason: 'refresh_requested' })
  await waitFor(() => harness3.sockets.length > before, 'disconnect 后重连', 3000)
  await waitFor(() => adapter3.status() === '长连接已建立', '主动重连成功')
  await adapter3.stop()
})

test('stop 幂等；stop 后不再处理事件；可重启', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.socket.push(eventEnvelope(dmEvent({ msgid: undefined }), 'env_before_stop'))
  await waitFor(() => seen.length === 1, 'stop 前消息')
  const first = harness.socket
  await adapter.stop()
  await adapter.stop() // 幂等
  assert.equal(first.closed, true)
  assert.equal(adapter.status(), '已停止')
  first.emit('message', { data: JSON.stringify(eventEnvelope(dmEvent({ ts: '1700000001.000100' }), 'env_after_stop')) })
  await tick(30)
  assert.equal(seen.length, 1)

  await adapter.start() // 可重启
  assert.equal(adapter.status(), '长连接已建立')
  assert.equal(harness.sockets.length, 2)
  await adapter.stop()
})

// ---------------------------------------------------------------- 入站归一化

test('入站：私聊 message 归一化（直通）', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.socket.push(eventEnvelope(dmEvent({ text: '私聊内容', username: '小明' }), 'env_dm'))
  await waitFor(() => seen.length === 1, '私聊消息')
  const msg = seen[0]
  assert.equal(msg.chatId, 'D123')
  assert.equal(msg.userId, 'U_USER1')
  assert.equal(msg.username, '小明')
  assert.equal(msg.kind, 'dm')
  assert.equal(msg.addressed, true)
  assert.equal(msg.text, '私聊内容')
  assert.equal(msg.messageId, '1700000000.000100')
  assert.equal(msg.media, undefined)
  await adapter.stop()
})

test('入站：频道 @bot → 在线程内回复；未 @ 的消息忽略', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()

  // 未 @ → 忽略
  harness.socket.push(eventEnvelope(channelEvent({ text: '随便聊聊', ts: '1700000000.000210' }), 'env_plain'))
  await tick(30)
  assert.equal(seen.length, 0)

  // @ → chatId 带上消息 ts 作为线程根，正文去掉 bot 提及
  harness.socket.push(eventEnvelope(channelEvent({ text: `<@${BOT_USER_ID}> 帮我看看 <@U2|小明>`, ts: '1700000000.000220' }), 'env_mention'))
  await waitFor(() => seen.length === 1, '频道 @ 消息')
  assert.equal(seen[0].chatId, 'C123~1700000000.000220')
  assert.equal(seen[0].kind, 'group')
  assert.equal(seen[0].addressed, true)
  assert.equal(seen[0].text, '帮我看看 @小明')
  await adapter.stop()
})

test('入站：app_mention 与 message 重复投递只处理一次（channel+ts 去重）', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  const ts = '1700000000.000300'
  harness.socket.push(eventEnvelope(channelEvent({ ts }), 'env_m_dup'))
  harness.socket.push(eventEnvelope(channelEvent({ type: 'app_mention', ts }), 'env_a_dup'))
  await waitFor(() => seen.length === 1, '去重后一条')
  await tick(30)
  assert.equal(seen.length, 1)
  await adapter.stop()
})

test('入站：已参与线程内的后续回复（没 @）也算 addressed', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.socket.push(eventEnvelope(channelEvent({ ts: '1700000000.000400' }), 'env_root'))
  await waitFor(() => seen.length === 1, '线程根消息')
  const threadTs = '1700000000.000400'
  harness.socket.push(eventEnvelope(channelEvent({
    text: '跟进一句', thread_ts: threadTs, ts: '1700000000.000401',
  }), 'env_reply'))
  await waitFor(() => seen.length === 2, '线程跟进消息')
  assert.equal(seen[1].chatId, `C123~${threadTs}`)
  assert.equal(seen[1].addressed, true)
  assert.equal(seen[1].text, '跟进一句')
  await adapter.stop()
})

test('入站：子类型白名单与忽略规则', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()

  const ignored = [
    ['message_changed', channelEvent({ subtype: 'message_changed', ts: '1700000000.000501' })],
    ['message_deleted', channelEvent({ subtype: 'message_deleted', ts: '1700000000.000502' })],
    ['channel_join', channelEvent({ subtype: 'channel_join', ts: '1700000000.000503' })],
    ['bot_message', channelEvent({ subtype: 'bot_message', ts: '1700000000.000504' })],
    ['bot_id', channelEvent({ bot_id: 'B9', ts: '1700000000.000505' })],
    ['self', channelEvent({ user: BOT_USER_ID, ts: '1700000000.000506' })],
    ['hidden', channelEvent({ hidden: true, ts: '1700000000.000507' })],
  ]
  for (const [index, [, event]] of ignored.entries()) {
    harness.socket.push(eventEnvelope(event, `env_ignored_${index}`))
  }
  await tick(40)
  assert.equal(seen.length, 0, '编辑/撤回/入群/bot/自己/隐藏都不驱动 agent')

  // thread_broadcast 与 file_share 在白名单里
  harness.socket.push(eventEnvelope(channelEvent({
    subtype: 'thread_broadcast', thread_ts: '1700000000.000400', ts: '1700000000.000508',
  }), 'env_broadcast'))
  await waitFor(() => seen.length === 1, 'thread_broadcast 被接受')
  await adapter.stop()
})

// ---------------------------------------------------------------- 附件

test('入站附件：图片下载 + 魔数校验；文件下载 + basename；Bearer 与禁止重定向', async () => {
  const harness = createHarness()
  const png = pngBytes(30)
  const pdf = fileBytes(40)
  harness.behaviors.fetch = async ({ url }) => bytesResponse(url.includes('FIMG') ? png : pdf)
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.socket.push(eventEnvelope(dmEvent({ text: '看附件', files: [imageFile(), pdfFile()] }), 'env_files'))
  await waitFor(() => seen.length === 1, '附件消息')
  const msg = seen[0]
  assert.equal(msg.text, '看附件')
  assert.equal(msg.media.length, 2)
  assert.equal(msg.media[0].kind, 'image')
  assert.equal(msg.media[0].mediaType, 'image/png')
  assert.deepEqual(Array.from(msg.media[0].data), Array.from(png))
  assert.equal(msg.media[1].kind, 'file')
  assert.equal(msg.media[1].name, 'report.pdf', '文件名只保留 basename')
  assert.deepEqual(Array.from(msg.media[1].data), Array.from(pdf))
  assert.equal(harness.fetchCalls.length, 2)
  for (const call of harness.fetchCalls) {
    assert.equal(call.init.redirect, 'error', '下载禁止跟随重定向')
    assert.equal(call.init.headers.authorization, `Bearer ${BOT_TOKEN}`)
  }
  await adapter.stop()
})

test('入站附件：超限 / 非 Slack 域名 / 下载失败都回提示且保留文字', async () => {
  const harness = createHarness()
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()

  // 图片 >10MB（声明）
  harness.socket.push(eventEnvelope(dmEvent({
    text: '超限图片', ts: '1700000000.000601',
    files: [imageFile({ size: 10 * 1024 * 1024 + 1 })],
  }), 'env_big_img'))
  await waitFor(() => seen.length === 1, '超限图片仍投递文字')
  assert.equal(seen[0].text, '超限图片')
  assert.equal(seen[0].media, undefined)

  // 文件 >20MB（声明）
  harness.socket.push(eventEnvelope(dmEvent({
    text: '超限文件', ts: '1700000000.000602',
    files: [pdfFile({ size: 20 * 1024 * 1024 + 1 })],
  }), 'env_big_file'))
  await waitFor(() => seen.length === 2, '超限文件仍投递文字')

  // 非 files.slack.com 域名：不下载
  harness.socket.push(eventEnvelope(dmEvent({
    text: '可疑地址', ts: '1700000000.000603',
    files: [imageFile({ url_private: 'https://evil.example/shot.png' })],
  }), 'env_bad_host'))
  await waitFor(() => seen.length === 3, '坏地址仍投递文字')

  // 下载失败（500）
  harness.behaviors.fetch = async () => bytesResponse(pngBytes(), { status: 500 })
  harness.socket.push(eventEnvelope(dmEvent({
    text: '下载失败', ts: '1700000000.000604', files: [imageFile()],
  }), 'env_dl_fail'))
  await waitFor(() => seen.length === 4, '下载失败仍投递文字')

  assert.equal(harness.fetchCalls.filter((call) => call.url.includes('evil.example')).length, 0)
  assert.ok(harness.api('chat.postMessage').some((call) => /10MB/.test(call.body.text)))
  assert.ok(harness.api('chat.postMessage').some((call) => /20MB/.test(call.body.text)))
  const text = JSON.stringify(logs)
  assert.ok(!text.includes(BOT_TOKEN))
  assert.ok(!text.includes('files-pri'))
  await adapter.stop()
})

test('入站附件：只有坏附件、没有文字时只回提示不投递', async () => {
  const harness = createHarness()
  harness.behaviors.fetch = async () => bytesResponse(pngBytes(), { status: 404 })
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.socket.push(eventEnvelope(dmEvent({ text: '', files: [imageFile()], ts: '1700000000.000700' }), 'env_only_file'))
  await waitFor(() => harness.api('chat.postMessage').length > 0, '回提示')
  await tick(30)
  assert.equal(seen.length, 0)
  await adapter.stop()
})

// ---------------------------------------------------------------- 按钮回调

test('interactive block_actions：先 ack，再归一化 actionToken（按钮 value=token）', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => { harness.events.push('handler'); seen.push(msg) })
  await adapter.start()
  harness.socket.push(interactionEnvelope({
    type: 'block_actions',
    user: { id: 'U_USER1', username: '小明' },
    channel: { id: 'C123', name: 'general' },
    message: { ts: '1700000000.000800', thread_ts: '1700000000.000400' },
    actions: [{ action_id: 'c_token_1', value: 'c_token_1' }],
  }, 'env_interact'))
  await waitFor(() => seen.length === 1, '按钮回调')
  assert.deepEqual(harness.socket.sent[0], { envelope_id: 'env_interact' })
  const msg = seen[0]
  assert.equal(msg.text, '')
  assert.equal(msg.actionToken, 'c_token_1')
  assert.equal(msg.chatId, 'C123~1700000000.000400', '回调带线程根，回答落回原线程')
  assert.equal(msg.kind, 'group')
  assert.equal(msg.addressed, true)
  assert.equal(msg.userId, 'U_USER1')
  assert.equal(msg.username, '小明')
  assert.equal(msg.messageId, 'interaction:1700000000.000800')
  await adapter.stop()
})

// ---------------------------------------------------------------- 出站

test('send：chat.postMessage payload（thread_ts / mrkdwn / unfurl），Markdown 已转换', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  await adapter.send('D123', '**粗体** 和 [文档](https://example.com)')
  let call = harness.api('chat.postMessage').at(-1)
  assert.equal(call.body.channel, 'D123')
  assert.equal(call.body.text, '*粗体* 和 <https://example.com|文档>')
  assert.equal(call.body.mrkdwn, true)
  assert.equal(call.body.unfurl_links, false)
  assert.equal(call.body.unfurl_media, false)
  assert.equal('thread_ts' in call.body, false)

  await adapter.send('C123~1700000000.000400', '线程内回复')
  call = harness.api('chat.postMessage').at(-1)
  assert.equal(call.body.channel, 'C123')
  assert.equal(call.body.thread_ts, '1700000000.000400')

  await assert.rejects(adapter.send('D123', ''), /正文为空/)
  await assert.rejects(adapter.send('bad channel!', 'hi'), /chatId/)
  await adapter.stop()
})

test('send 错误分类：429/400/403 → DeliveryRejected，5xx/网络 → 送达未知，token 脱敏', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()

  harness.behaviors.api = (method) => {
    if (method !== 'chat.postMessage') return undefined
    return apiReply({ ok: false, error: 'ratelimited' }, { status: 429, headers: { 'retry-after': '2' } })
  }
  await assert.rejects(adapter.send('D123', 'hi'), (error) => {
    assert.ok(error instanceof DeliveryRejected)
    assert.equal(error.retryAfterMs, 2000)
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  harness.behaviors.api = (method) => method === 'chat.postMessage' ? apiReply({ ok: false, error: 'invalid_arguments' }, { status: 400 }) : undefined
  await assert.rejects(adapter.send('D123', 'hi'), (error) => {
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  harness.behaviors.api = (method) => method === 'chat.postMessage' ? apiReply({ ok: false, error: 'not_in_channel' }, { status: 403 }) : undefined
  await assert.rejects(adapter.send('D123', 'hi'), (error) => {
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  harness.behaviors.api = (method) => method === 'chat.postMessage' ? apiReply({ ok: false, error: 'internal_error' }, { status: 500 }) : undefined
  await assert.rejects(adapter.send('D123', 'hi'), (error) => {
    assert.equal(error instanceof DeliveryRejected, false)
    assert.match(error.message, /送达未知/)
    return true
  })

  harness.behaviors.api = (method) => {
    if (method !== 'chat.postMessage') return undefined
    return new Error(`socket hang up token=${BOT_TOKEN} Bearer ${BOT_TOKEN}`)
  }
  await assert.rejects(adapter.send('D123', 'hi'), (error) => {
    assert.equal(error instanceof DeliveryRejected, false)
    assert.ok(!error.message.includes(BOT_TOKEN))
    const causeText = error.cause instanceof Error ? error.cause.message : ''
    assert.ok(!causeText.includes(BOT_TOKEN))
    return true
  })
  await adapter.stop()
})

test('sendChoices：Block Kit section + actions（value=token），收口移除按钮块', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  const result = await adapter.sendChoices('C123~1700000000.000400', '请选择操作', [
    { label: '批准', token: 'c_approve_1' },
    { label: '拒绝', token: 'c_reject_2' },
  ])
  const call = harness.api('chat.postMessage').at(-1)
  assert.equal(call.body.channel, 'C123')
  assert.equal(call.body.thread_ts, '1700000000.000400')
  assert.equal(call.body.blocks[0].type, 'section')
  const actions = call.body.blocks.find((block) => block.type === 'actions')
  assert.ok(actions)
  assert.equal(actions.elements.length, 2)
  assert.equal(actions.elements[0].type, 'button')
  assert.equal(actions.elements[0].value, 'c_approve_1')
  assert.equal(actions.elements[0].action_id, 'c_approve_1')
  assert.equal(actions.elements[0].text.text, '批准')
  assert.equal(actions.elements[1].value, 'c_reject_2')

  // 收口：chat.update 移除按钮块
  assert.equal(typeof result?.close, 'function')
  await result.close('已批准')
  const update = harness.api('chat.update').at(-1)
  assert.equal(update.body.channel, 'C123')
  assert.equal(update.body.ts, '1700000000.000900')
  assert.ok(update.body.blocks.every((block) => block.type !== 'actions'), '收口后没有按钮块')
  assert.match(update.body.text, /已批准/)

  // 超过 25 个按钮：交给引擎降级
  const many = Array.from({ length: 26 }, (_, index) => ({ label: `选项${index}`, token: `c_${index}` }))
  await assert.rejects(adapter.sendChoices('D123', '太多', many), /最多 25 个/)
  // 空按钮退化纯文本
  await assert.doesNotReject(adapter.sendChoices('D123', '没有按钮', []))
  await adapter.stop()
})

test('sendFile：getUploadURLExternal → multipart 上传 → completeUploadExternal（带 channel/thread）', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const pdf = fileBytes(50)
  harness.behaviors.fetch = async ({ url, init }) => {
    if (url.startsWith('https://files.slack.com/upload/')) return bytesResponse(new Uint8Array(0), { status: 200 })
    return bytesResponse(pdf)
  }
  await adapter.start()
  await adapter.sendFile('C123~1700000000.000400', { name: '../../etc/report.pdf', data: pdf })
  const ticket = harness.api('files.getUploadURLExternal').at(-1)
  assert.equal(ticket.body.filename, 'report.pdf', '文件名只保留 basename')
  assert.equal(ticket.body.length, pdf.length)

  const uploadCall = harness.fetchCalls.find((call) => call.url.startsWith('https://files.slack.com/upload/'))
  assert.ok(uploadCall)
  assert.ok(uploadCall.init.body instanceof FormData)
  const part = uploadCall.init.body.get('file')
  assert.equal(part.name, 'report.pdf')
  assert.equal(part.size, pdf.length)
  assert.equal(uploadCall.init.redirect, 'error')

  const complete = harness.api('files.completeUploadExternal').at(-1)
  assert.equal(complete.body.channel_id, 'C123')
  assert.equal(complete.body.thread_ts, '1700000000.000400')
  assert.deepEqual(complete.body.files, [{ id: 'F1', title: 'report.pdf' }])

  // 超过 20MB：本地拦截，不发 API
  const before = harness.apiCalls.length
  await assert.rejects(adapter.sendFile('D123', { name: 'big.bin', data: new Uint8Array(20 * 1024 * 1024 + 1) }), /20MB/)
  assert.equal(harness.apiCalls.length, before)
  await adapter.stop()
})

test('sendFile 失败分类：上传地址非 Slack 域 → DeliveryRejected；complete 400 → DeliveryRejected；5xx → 送达未知', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  const pdf = fileBytes(10)

  // 非 Slack 上传地址
  harness.behaviors.api = (method) => method === 'files.getUploadURLExternal'
    ? apiReply({ ok: true, upload_url: 'https://evil.example/upload', file_id: 'F1' })
    : undefined
  await assert.rejects(adapter.sendFile('D123', { name: 'a.pdf', data: pdf }), (error) => {
    assert.equal(error instanceof DeliveryRejected, true)
    return true
  })

  // complete 400
  harness.behaviors.api = (method) => {
    if (method === 'files.getUploadURLExternal') return apiReply({ ok: true, upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F1' })
    if (method === 'files.completeUploadExternal') return apiReply({ ok: false, error: 'invalid_arguments' }, { status: 400 })
    return undefined
  }
  await assert.rejects(adapter.sendFile('D123', { name: 'a.pdf', data: pdf }), (error) => {
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  // complete 500 → 送达未知
  harness.behaviors.api = (method) => {
    if (method === 'files.getUploadURLExternal') return apiReply({ ok: true, upload_url: 'https://files.slack.com/upload/v1/abc', file_id: 'F1' })
    if (method === 'files.completeUploadExternal') return apiReply({ ok: false, error: 'internal_error' }, { status: 500 })
    return undefined
  }
  await assert.rejects(adapter.sendFile('D123', { name: 'a.pdf', data: pdf }), (error) => {
    assert.equal(error instanceof DeliveryRejected, false)
    assert.match(error.message, /送达未知/)
    return true
  })
  await adapter.stop()
})

// ---------------------------------------------------------------- 状态反馈 / 诊断

test('addStatusReaction：状态→表情映射，失败只记日志不抛错', async () => {
  const harness = createHarness()
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  await adapter.start()
  assert.equal(await adapter.addStatusReaction({ chatId: 'C123~1700000000.000400', messageId: '1700000000.000400' }, 'processing'), 'eyes')
  assert.equal(harness.api('reactions.add').at(-1).body.name, 'eyes')
  assert.equal(await adapter.addStatusReaction({ chatId: 'C123', messageId: '1700000000.000401' }, 'success'), 'white_check_mark')
  assert.equal(await adapter.addStatusReaction({ chatId: 'C123', messageId: '1700000000.000402' }, 'error'), 'x')
  assert.equal(await adapter.addStatusReaction({ chatId: 'C123', messageId: '1700000000.000403' }, 'waiting'), 'thinking_face')

  const before = harness.api('reactions.add').length
  await adapter.addStatusReaction({ chatId: 'C123', messageId: '1700000000.000404' }, 'cancelled')
  await adapter.addStatusReaction({ chatId: 'C123', messageId: 'interaction:1700.1' }, 'success')
  await adapter.addStatusReaction({ chatId: 'C123' }, 'success')
  assert.equal(harness.api('reactions.add').length, before, '取消/非消息锚点不发请求')

  harness.behaviors.api = (method) => method === 'reactions.add' ? apiReply({ ok: false, error: 'already_reacted' }, { status: 400 }) : undefined
  await assert.doesNotReject(adapter.addStatusReaction({ chatId: 'C123', messageId: '1700000000.000405' }, 'success'))
  assert.ok(logs.some((line) => line.includes('状态表情失败')))
  assert.ok(logs.every((line) => !line.includes(BOT_TOKEN)))
  await adapter.stop()
})

test('probe：auth.test + 现有连接状态，只读不发消息', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const idle = await adapter.probe()
  assert.deepEqual(idle.map((check) => check.id), ['credentials', 'bot', 'connection'])
  assert.equal(idle[0].status, 'passed')
  assert.equal(idle[1].status, 'passed')
  assert.equal(idle[2].status, 'unverified')
  assert.equal(idle[2].reason, 'not-connected')

  await adapter.start()
  const running = await adapter.probe()
  assert.deepEqual(running.map((check) => check.status), ['passed', 'passed', 'passed'])
  assert.equal(harness.api('chat.postMessage').length, 0, '诊断不发消息')
  assert.equal(harness.sockets.length, 1, '诊断不建新连接')

  harness.behaviors.api = (method) => method === 'auth.test' ? apiReply({ ok: false, error: 'invalid_auth' }) : undefined
  const broken = await adapter.probe()
  assert.equal(broken[1].status, 'failed')
  assert.equal(broken[1].reason, 'unauthorized')
  assert.equal(broken[2].status, 'unverified')
  assert.equal(broken[2].reason, 'bot-unavailable')

  const controller = new AbortController()
  controller.abort()
  const aborted = await adapter.probe(controller.signal)
  assert.equal(aborted[1].status, 'unverified')
  assert.equal(aborted[1].reason, 'aborted')
  await adapter.stop()
})

test('脱敏：token / wss 地址不进日志、错误、status、probe', async () => {
  const harness = createHarness()
  harness.behaviors.api = (method) => {
    if (method === 'apps.connections.open') {
      return apiReply({ ok: false, error: `invalid_auth ${APP_TOKEN}` }, { status: 401 })
    }
    return undefined
  }
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  await assert.rejects(adapter.start(), (error) => {
    assert.ok(!error.message.includes(APP_TOKEN))
    assert.ok(!error.message.includes(BOT_TOKEN))
    return true
  })
  assert.ok(!adapter.status().includes(APP_TOKEN))
  const checks = await adapter.probe()
  const serialized = JSON.stringify(checks)
  assert.ok(!serialized.includes(BOT_TOKEN))
  assert.ok(!serialized.includes(APP_TOKEN))
  const text = JSON.stringify(logs)
  assert.ok(!text.includes(BOT_TOKEN))
  assert.ok(!text.includes(APP_TOKEN))
  assert.ok(!/wss:\/\//.test(text), 'wss 地址（含一次性 ticket）不进日志')
})

test('日志不含平台正文', async () => {
  const harness = createHarness()
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.socket.push(eventEnvelope(dmEvent({ text: '这是用户的秘密正文', ts: '1700000000.000990' }), 'env_body'))
  await waitFor(() => seen.length === 1, '消息投递')
  await adapter.send('D123', '这是回复正文')
  assert.equal(logs.some((line) => line.includes('这是用户的秘密正文')), false)
  assert.equal(logs.some((line) => line.includes('这是回复正文')), false)
  await adapter.stop()
})

// ---------------------------------------------------------------- M5 长文渲染

const cpLen = (value) => [...String(value ?? '')].length
const chatCalls = (harness) => harness.api('chat.postMessage')

/** 断言每个 block 都是 section 且 ≤3000，返回 section 文本数组。 */
function sectionsOf (call) {
  assert.ok(call.body.blocks, '长文消息应带 blocks')
  assert.ok(call.body.blocks.every((block) => block.type === 'section'), '只应包含 section block')
  const sections = call.body.blocks.map((block) => block.text.text)
  for (const section of sections) {
    assert.ok(cpLen(section) <= 3000, `section 超过 3000 字符（${cpLen(section)}）`)
  }
  return sections
}

/** 围栏是否配对：每个 section 内的围栏行数必须为偶数（不能有悬空围栏）。 */
function assertBalancedFences (sections) {
  for (const section of sections) {
    const fenceLines = section.split('\n').filter((line) => /^\s{0,3}(`{3,}|~{3,})/.test(line))
    if (fenceLines.length === 0) continue
    assert.equal(fenceLines.length % 2, 0, `section 存在悬空围栏：${section.slice(0, 40)}…`)
  }
}

test('M5 短消息（≤3000）保持单条 text，不带 blocks', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  // 正好 3000（无 Markdown 语法，转换后长度不变）→ 仍走 text
  await adapter.send('C123~1700000000.000400', 'a'.repeat(3000))
  const call = chatCalls(harness).at(-1)
  assert.equal(call.body.blocks, undefined, '≤3000 不带 blocks')
  assert.equal(cpLen(call.body.text), 3000)
  assert.equal(call.body.thread_ts, '1700000000.000400')
  await adapter.stop()
})

test('M5 长消息（>3000）→ section 分块 + fallback text，thread_ts 保留', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  const text = `${'甲'.repeat(2500)}\n\n${'乙'.repeat(2500)}`
  await adapter.send('C123~1700000000.000400', text)
  const call = chatCalls(harness).at(-1)
  const sections = sectionsOf(call)
  assert.equal(sections.length, 2, '两段各成一块')
  assert.match(sections[0], /^甲+$/)
  assert.match(sections[1], /^乙+$/)
  assert.equal(call.body.thread_ts, '1700000000.000400', 'blocks 消息仍带 thread_ts')
  assert.equal(call.body.mrkdwn, true)
  assert.ok(typeof call.body.text === 'string' && call.body.text.length > 0, '必须有 fallback text')
  assert.ok(cpLen(call.body.text) <= 3000, 'fallback text ≤3000')
  assert.match(call.body.text, /甲/)
  await adapter.stop()
})

test('M5 长消息在私聊里不带 thread_ts', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  await adapter.send('D123', 'a'.repeat(3200))
  const call = chatCalls(harness).at(-1)
  assert.ok(call.body.blocks.length >= 2)
  assert.equal('thread_ts' in call.body, false)
  await adapter.stop()
})

test('M5 边界：3001 字符 → 两块 section（3000 + 1）', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  await adapter.send('D123', 'a'.repeat(3001))
  const sections = sectionsOf(chatCalls(harness).at(-1))
  assert.equal(sections.length, 2)
  assert.equal(cpLen(sections[0]), 3000)
  assert.equal(cpLen(sections[1]), 1)
  await adapter.stop()
})

test('M5 代码围栏不被切断（短围栏整体留在同一块）', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  const intro = `前言 ${'x'.repeat(2400)}`
  const code = '```js\nconst a = 1\nconst b = 2\n```'
  const outro = `结尾 ${'y'.repeat(2400)}`
  await adapter.send('D123', `${intro}\n${code}\n${outro}`)
  const sections = sectionsOf(chatCalls(harness).at(-1))
  assert.ok(sections.length >= 2)
  assertBalancedFences(sections)
  // 两行代码在同一个 section 里，且围栏完整
  const codeSection = sections.find((section) => section.includes('const a = 1'))
  assert.ok(codeSection)
  assert.ok(codeSection.includes('const b = 2'))
  assert.ok(codeSection.includes('```js'))
  assert.match(codeSection.trimEnd(), /```$/)
  // 正文顺序保留
  const joined = sections.join('\n')
  assert.ok(joined.indexOf('前言') < joined.indexOf('const a = 1'))
  assert.ok(joined.indexOf('const a = 1') < joined.indexOf('结尾'))
  await adapter.stop()
})

test('M5 超长代码围栏：按块重新开闭，内容完整且每块 ≤3000', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  const bodyLines = Array.from({ length: 120 }, (_, index) => `line_${index}_${'z'.repeat(40)}`)
  const text = `前文\n\`\`\`text\n${bodyLines.join('\n')}\n\`\`\`\n后文`
  await adapter.send('D123', text)
  const sections = sectionsOf(chatCalls(harness).at(-1))
  assert.ok(sections.length >= 3, '超长围栏应拆成多块')
  assertBalancedFences(sections)
  // 把所有围栏块的内层内容按顺序拼回来，应与原始代码行完全一致
  const inner = sections
    .filter((section) => section.includes('line_'))
    .map((section) => section.split('\n').slice(1, -1).join('\n'))
    .join('\n')
  for (const line of bodyLines) assert.ok(inner.includes(line), `缺少代码行 ${line.slice(0, 12)}`)
  await adapter.stop()
})

test('M5 段落优先：不在段落中间切（空行处断开）', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  const para1 = `P1 ${'a'.repeat(1800)}`
  const para2 = `P2 ${'b'.repeat(1800)}`
  const para3 = `P3 ${'c'.repeat(1800)}`
  await adapter.send('D123', `${para1}\n\n${para2}\n\n${para3}`)
  const sections = sectionsOf(chatCalls(harness).at(-1))
  assert.equal(sections.length, 3)
  assert.match(sections[0], /^P1 /)
  assert.match(sections[1], /^P2 /)
  assert.match(sections[2], /^P3 /)
  // 每段都完整（没有被从中间截断）
  assert.equal(sections[0], para1)
  assert.equal(sections[1], para2)
  assert.equal(sections[2], para3)
  await adapter.stop()
})

test('M5 >50 blocks：拆成多条消息，每条 ≤50 block 且逐条带 thread_ts', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  // 60 行、每行 2000 字符（不空行）→ 每行独立成 section
  const lines = Array.from({ length: 60 }, (_, index) => `L${index}_${'q'.repeat(1990)}`)
  await adapter.send('C123~1700000000.000400', lines.join('\n'))
  const calls = chatCalls(harness)
  assert.equal(calls.length, 2, '60 块拆成 2 条消息（50 + 10）')
  assert.equal(calls[0].body.blocks.length, 50)
  assert.equal(calls[1].body.blocks.length, 10)
  for (const call of calls) {
    assert.equal(call.body.thread_ts, '1700000000.000400')
    assert.ok(cpLen(call.body.text) <= 3000, '每条的 fallback ≤3000')
    assert.equal(call.body.mrkdwn, true)
  }
  sectionsOf(calls[0])
  sectionsOf(calls[1])
  await adapter.stop()
})

test('M5 长文差错分类：400 invalid_blocks / 429 → DeliveryRejected，且不降级重发', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  const longText = 'a'.repeat(3200)

  harness.behaviors.api = (method) => method === 'chat.postMessage'
    ? apiReply({ ok: false, error: 'invalid_blocks' }, { status: 400 })
    : undefined
  await assert.rejects(adapter.send('D123', longText), (error) => {
    assert.ok(error instanceof DeliveryRejected)
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })
  assert.equal(chatCalls(harness).length, 1, '400 不降级重发纯文本')

  harness.behaviors.api = (method) => method === 'chat.postMessage'
    ? apiReply({ ok: false, error: 'ratelimited' }, { status: 429, headers: { 'retry-after': '3' } })
    : undefined
  await assert.rejects(adapter.send('D123', 'b'.repeat(3200)), (error) => {
    assert.ok(error instanceof DeliveryRejected)
    assert.equal(error.retryAfterMs, 3000)
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  harness.behaviors.api = (method) => method === 'chat.postMessage'
    ? apiReply({ ok: false, error: 'internal_error' }, { status: 500 })
    : undefined
  await assert.rejects(adapter.send('D123', 'c'.repeat(3200)), (error) => {
    assert.equal(error instanceof DeliveryRejected, false)
    assert.match(error.message, /送达未知/)
    return true
  })
  await adapter.stop()
})

test('M5 部分送达：后续消息失败时不报 DeliveryRejected（避免自动重发刷屏）', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  const lines = Array.from({ length: 60 }, (_, index) => `L${index}_${'q'.repeat(1990)}`)
  let callCount = 0
  harness.behaviors.api = (method) => {
    if (method !== 'chat.postMessage') return undefined
    callCount += 1
    if (callCount === 2) return apiReply({ ok: false, error: 'internal_error' }, { status: 500 })
    return undefined
  }
  await assert.rejects(adapter.send('D123', lines.join('\n')), (error) => {
    assert.equal(error instanceof DeliveryRejected, false, '部分送达必须按送达未知处理')
    assert.match(error.message, /1\/2/)
    assert.match(error.message, /送达未知/)
    return true
  })
  assert.equal(chatCalls(harness).length, 2, '失败后不再发第三条')
  await adapter.stop()
})

test('M5 安全：日志只记长度/块数，不含正文；token 仍脱敏', async () => {
  const harness = createHarness()
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  await adapter.start()
  const marker = 'M5_SECRET_BODY_MARKER'
  await adapter.send('D123', `${marker} ${'x'.repeat(3200)}`)
  assert.ok(logs.some((line) => /长文分块发送：length=\d+ blocks=\d+ messages=\d+/.test(line)), '只记长度/块数')
  const text = JSON.stringify(logs)
  assert.ok(!text.includes(marker), '日志不含正文')
  assert.ok(!text.includes('x'.repeat(50)), '日志不含正文片段')
  assert.ok(!text.includes(BOT_TOKEN) && !text.includes(APP_TOKEN))
  await adapter.stop()
})
