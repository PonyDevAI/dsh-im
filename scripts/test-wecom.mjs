// dsh-im · 企业微信渠道适配器离线测试（node --test，全程不触网）
//
// 所有 WebSocket（SDK）与 HTTP（fetch）都由注入的假实现驱动：不读真实凭据、不连企业微信。
// 运行：node --test scripts/test-wecom.mjs
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { DeliveryRejected, assertAdapter, isDefiniteSendFailure } from '../lib/channels/contract.js'
import { createWecomChannel } from '../lib/channels/wecom.js'

// 假凭据（非真实）；测试断言它不出现在任何日志 / 错误 / status / probe 结果里。
const BOT_ID = 'bot_test_123456'
const SECRET = 'TEST_SECRET_VALUE_not_real'
const MEDIA_AES_KEY = 'TEST_AES_KEY_0001'
const API_IMAGE_URL = 'https://wecom.example.invalid/media/img-1?signature=TEST_SIG'

// ---------------------------------------------------------------- 测试基础设施

function bytesResponse (bytes, { status = 200, headers = {}, body = null } = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const headerMap = new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headerMap,
    arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
    ...(body ? { body } : {}),
  }
}

function streamBody (bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let offset = 0
  return {
    getReader () {
      return {
        async read () {
          if (offset >= data.length) return { done: true, value: undefined }
          const chunk = data.slice(offset, Math.min(offset + 16, data.length))
          offset += chunk.length
          return { done: false, value: chunk }
        },
        async cancel () {},
        releaseLock () {},
      }
    },
  }
}

function pngBytes (padding = 24) {
  const bytes = new Uint8Array(8 + padding)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return bytes
}

function jpegBytes (padding = 24) {
  const bytes = new Uint8Array(3 + padding)
  bytes.set([0xff, 0xd8, 0xff])
  return bytes
}

function fileBytes (padding = 32) {
  const bytes = new Uint8Array(5 + padding)
  bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]) // %PDF-
  for (let index = 5; index < bytes.length; index += 1) bytes[index] = index % 251
  return bytes
}

/**
 * 假 SDK + 假 fetch 的测试夹具。
 * 行为全部可通过 harness.behaviors 在运行中改写（replyStream/sendMessage/reply/updateTemplateCard/
 * fetch/decrypt/authError），并记录每次调用，便于断言 payload 与调用次数。
 */
function createHarness () {
  const behaviors = {
    authError: null,
    replyStream: null,
    sendMessage: null,
    reply: null,
    updateTemplateCard: null,
    uploadMedia: null,
    replyMedia: null,
    fetch: null,
    decrypt: null,
  }
  const clients = []
  const decryptCalls = []
  const fetchCalls = []
  let streamSeq = 0

  class FakeWSClient {
    constructor (options) {
      this.options = options
      this.handlers = new Map()
      this.isConnected = false
      this.calls = {
        replyStream: [],
        sendMessage: [],
        reply: [],
        updateTemplateCard: [],
        uploadMedia: [],
        replyMedia: [],
        connect: 0,
        disconnect: 0,
      }
      clients.push(this)
    }

    on (event, fn) {
      const list = this.handlers.get(event) || []
      list.push(fn)
      this.handlers.set(event, list)
      return this
    }

    emit (event, payload) {
      for (const fn of this.handlers.get(event) || []) {
        try { fn(payload) } catch { /* 测试里不让 handler 抛错影响 emit */ }
      }
    }

    connect () {
      this.calls.connect += 1
      this.isConnected = true
      queueMicrotask(() => {
        if (behaviors.authError) {
          this.emit('error', behaviors.authError)
          return
        }
        this.emit('connected')
        this.emit('authenticated')
      })
      return this
    }

    disconnect () {
      this.calls.disconnect += 1
      this.isConnected = false
    }

    async replyStream (frame, streamId, content, finish) {
      this.calls.replyStream.push({ frame, streamId, content, finish })
      if (typeof behaviors.replyStream === 'function') return behaviors.replyStream({ frame, streamId, content, finish })
      return { errcode: 0 }
    }

    async sendMessage (chatId, body) {
      this.calls.sendMessage.push({ chatId, body })
      if (typeof behaviors.sendMessage === 'function') return behaviors.sendMessage({ chatId, body })
      return { errcode: 0 }
    }

    async reply (frame, body, cmd) {
      this.calls.reply.push({ frame, body, cmd })
      if (typeof behaviors.reply === 'function') return behaviors.reply({ frame, body, cmd })
      return { errcode: 0 }
    }

    async updateTemplateCard (frame, card) {
      this.calls.updateTemplateCard.push({ frame, card })
      if (typeof behaviors.updateTemplateCard === 'function') return behaviors.updateTemplateCard({ frame, card })
      return { errcode: 0 }
    }

    async uploadMedia (data, options) {
      this.calls.uploadMedia.push({ data, options })
      if (typeof behaviors.uploadMedia === 'function') return behaviors.uploadMedia({ data, options })
      return { media_id: 'EXAMPLE_MEDIA_ID' }
    }

    async replyMedia (frame, type, mediaId) {
      this.calls.replyMedia.push({ frame, type, mediaId })
      if (typeof behaviors.replyMedia === 'function') return behaviors.replyMedia({ frame, type, mediaId })
      return { errcode: 0 }
    }
  }

  const sdk = {
    WSClient: FakeWSClient,
    generateReqId: (prefix) => `${prefix}_${++streamSeq}`,
    decryptFile (buffer, aesKey) {
      decryptCalls.push({ aesKey, size: buffer?.length })
      if (typeof behaviors.decrypt === 'function') return behaviors.decrypt(buffer, aesKey)
      return Buffer.from(buffer)
    },
  }

  const fetchImpl = async (url, init = {}) => {
    fetchCalls.push({ url, init })
    if (typeof behaviors.fetch === 'function') return behaviors.fetch({ url, init })
    return bytesResponse(jpegBytes())
  }

  return {
    behaviors,
    sdk,
    fetchImpl,
    clients,
    decryptCalls,
    fetchCalls,
    get client () { return clients[clients.length - 1] },
  }
}

function makeAdapter (harness, { log, config } = {}) {
  return createWecomChannel({
    accountId: 'wecom_test0001',
    label: '测试企业微信',
    config: config || { botId: BOT_ID, secret: SECRET },
    log,
    sdk: harness.sdk,
    fetchImpl: harness.fetchImpl,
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

function frame (body, reqId = 'req_test_1') {
  return { cmd: 'aibot_msg_callback', headers: { req_id: reqId }, body }
}

function textBody (overrides = {}) {
  return {
    msgid: 'msg_test_1',
    aibotid: BOT_ID,
    chattype: 'single',
    from: { userid: 'user_1' },
    msgtype: 'text',
    text: { content: '你好' },
    ...overrides,
  }
}

function imageItem (suffix, overrides = {}) {
  return {
    msgtype: 'image',
    image: { url: `${API_IMAGE_URL}-${suffix}`, aeskey: MEDIA_AES_KEY, ...overrides },
  }
}

// ---------------------------------------------------------------- 契约与工厂

test('契约与工厂：字段齐全、skipMerge、缺凭据创建即失败', () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  assert.doesNotThrow(() => assertAdapter(adapter))
  assert.equal(adapter.id, 'wecom_test0001')
  assert.equal(adapter.platform, 'wecom')
  assert.equal(adapter.label, '测试企业微信')
  assert.equal(adapter.maxMessageLength, 4000)
  assert.equal(adapter.skipMerge, true, '回调型通道必须跳过合并窗口')
  assert.equal(adapter.status(), '未启动')
  assert.equal(adapter.canDeliverDeferred(), false)
  assert.equal(typeof adapter.probe, 'function')
  assert.equal(typeof adapter.sendChoices, 'function')

  assert.throws(() => createWecomChannel({ config: { secret: SECRET }, sdk: harness.sdk }), /botId/i)
  assert.throws(() => createWecomChannel({ config: { botId: BOT_ID }, sdk: harness.sdk }), /secret/i)
  assert.throws(() => createWecomChannel({ sdk: harness.sdk }), /botId/i)
})

// ---------------------------------------------------------------- 生命周期

test('start 幂等 / stop 幂等 / 可重启；状态字符串正确', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  await adapter.start() // 幂等：不重复建连接
  assert.equal(harness.clients.length, 1)
  assert.equal(harness.client.calls.connect, 1)
  assert.equal(adapter.status(), '长连接已建立')
  assert.equal(adapter.canDeliverDeferred(), true)

  await adapter.stop()
  await adapter.stop() // 幂等
  assert.equal(harness.client.calls.disconnect, 1)
  assert.equal(adapter.status(), '已停止')
  assert.equal(adapter.canDeliverDeferred(), false)

  await adapter.start() // 停止后可重启
  assert.equal(harness.clients.length, 2)
  assert.equal(harness.client.calls.connect, 1)
  assert.equal(adapter.status(), '长连接已建立')
  await adapter.stop()
})

test('start 鉴权失败：明确报错、状态为错误，不进入运行态', async () => {
  const harness = createHarness()
  harness.behaviors.authError = new Error('invalid credential')
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  await assert.rejects(adapter.start(), /鉴权失败/)
  assert.match(adapter.status(), /^错误：/)
  assert.equal(adapter.canDeliverDeferred(), false)
  assert.ok(logs.every((line) => !line.includes(SECRET)))
})

test('stop 之后不再处理入站帧', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.client.emit('message', frame(textBody({ msgid: 'before_stop' })))
  await waitFor(() => seen.length === 1, 'stop 前消息')
  await adapter.stop()
  harness.client.emit('message', frame(textBody({ msgid: 'after_stop' })))
  await tick(30)
  assert.equal(seen.length, 1)
})

// ---------------------------------------------------------------- 入站归一化

test('入站 text：私聊 / 群聊归一化，群聊 addressed 恒为 true', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.client.emit('message', frame(textBody({ msgid: 'm_dm' }), 'req_dm'))
  harness.client.emit('message', frame(textBody({
    msgid: 'm_group', chattype: 'group', chatid: 'chat_group_1', text: { content: '群消息' },
  }), 'req_group'))
  await waitFor(() => seen.length === 2, '两条消息')

  const [dm, group] = seen
  assert.equal(dm.chatId, 'user_1')
  assert.equal(dm.userId, 'user_1')
  assert.equal(dm.kind, 'dm')
  assert.equal(dm.addressed, true)
  assert.equal(dm.text, '你好')
  assert.equal(dm.messageId, 'm_dm')
  assert.equal(dm.context.msgtype, 'text')
  assert.equal(dm.context.chattype, 'single')

  assert.equal(group.chatId, 'chat_group_1')
  assert.equal(group.kind, 'group')
  assert.equal(group.addressed, true, '平台只在 @ 机器人时推送')
  assert.equal(group.text, '群消息')
  assert.equal(group.messageId, 'm_group')
})

test('入站 mixed：text 拼接 + 图片下载解密（redirect:error，AES key 不进日志）', async () => {
  const harness = createHarness()
  const plain = jpegBytes(40)
  harness.behaviors.fetch = async () => bytesResponse(plain)
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.client.emit('message', frame({
    msgid: 'm_mixed',
    aibotid: BOT_ID,
    chattype: 'single',
    from: { userid: 'user_1' },
    msgtype: 'mixed',
    mixed: {
      msg_item: [
        { msgtype: 'text', text: { content: '看看这两张' } },
        imageItem('a'),
        imageItem('b'),
        { msgtype: 'text', text: { content: '谢谢' } },
      ],
    },
  }))
  await waitFor(() => seen.length === 1, '混排消息')
  const msg = seen[0]
  assert.equal(msg.text, '看看这两张\n谢谢')
  assert.equal(msg.media.length, 2)
  assert.equal(msg.media[0].kind, 'image')
  assert.equal(msg.media[0].mediaType, 'image/jpeg')
  assert.deepEqual(Array.from(msg.media[0].data), Array.from(plain))
  assert.equal(harness.fetchCalls.length, 2)
  for (const call of harness.fetchCalls) assert.equal(call.init.redirect, 'error', '下载禁止跟随重定向')
  assert.equal(harness.decryptCalls.length, 2)
  assert.ok(harness.decryptCalls.every((call) => call.aesKey === MEDIA_AES_KEY))
  // URL 签名 / AES key 不进日志
  const text = JSON.stringify(logs)
  assert.ok(!text.includes(MEDIA_AES_KEY))
  assert.ok(!text.includes('TEST_SIG'))
  assert.ok(!text.includes(SECRET))
})

test('入站 image：超过 10MB / 下载失败 / 解密失败都只回提示且不丢文字', async () => {
  const harness = createHarness()
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()

  const mixedWithImage = (msgid, text, imageSuffix) => ({
    msgid, aibotid: BOT_ID, chattype: 'single', from: { userid: 'user_1' }, msgtype: 'mixed',
    mixed: { msg_item: [{ msgtype: 'text', text: { content: text } }, imageItem(imageSuffix)] },
  })

  // 1) 声明超限（content-length > 10MB）
  harness.behaviors.fetch = async () => bytesResponse(jpegBytes(), { headers: { 'content-length': String(10 * 1024 * 1024 + 100_000) } })
  harness.client.emit('message', frame(mixedWithImage('m_big', '大图也要有文字', 'big')))
  await waitFor(() => seen.length === 1, '超限消息')
  assert.equal(seen[0].text, '大图也要有文字')
  assert.equal(seen[0].media, undefined)

  // 2) 下载失败（500）
  harness.behaviors.fetch = async () => bytesResponse(jpegBytes(), { status: 500 })
  harness.client.emit('message', frame(mixedWithImage('m_500', '下载失败文字', 'err')))
  await waitFor(() => seen.length === 2, '下载失败消息')
  assert.equal(seen[1].text, '下载失败文字')
  assert.equal(seen[1].media, undefined)

  // 3) 解密失败
  harness.behaviors.fetch = async () => bytesResponse(jpegBytes())
  harness.behaviors.decrypt = () => { throw new Error('AES decrypt boom secret=TEST_SECRET_VALUE_not_real') }
  harness.client.emit('message', frame(mixedWithImage('m_dec', '解密失败文字', 'dec')))
  await waitFor(() => seen.length === 3, '解密失败消息')
  assert.equal(seen[2].text, '解密失败文字')
  assert.equal(seen[2].media, undefined)

  // 4) 纯图片（无文字）失败：用当前回调帧回提示，不投递给 engine
  const repliesBefore = harness.client.calls.replyStream.length
  harness.client.emit('message', frame(textBody({ msgid: 'm_pure_fail', msgtype: 'image', text: undefined, image: imageItem('pure').image })))
  await waitFor(() => harness.client.calls.replyStream.length > repliesBefore, '纯图片失败提示')
  await tick(20)
  assert.equal(seen.length, 3, '没有可投递内容时不进 handler')

  // 提示走主动推送（不是回调帧），文字仍交给 handler
  assert.ok(harness.client.calls.sendMessage.some((call) => /图片/.test(call.body?.markdown?.content ?? '')))
  const text = JSON.stringify(logs)
  assert.ok(text.includes('media-too-large'))
  assert.ok(text.includes('media-download-failed'))
  assert.ok(text.includes('media-decrypt-failed'))
  assert.ok(!text.includes(MEDIA_AES_KEY))
  assert.ok(!text.includes(SECRET))
  assert.ok(!text.includes('AES decrypt boom'), '解密异常正文不进日志')
})

test('入站 mixed 超过 4 张图片：只取前 4 张并提示', async () => {
  const harness = createHarness()
  harness.behaviors.fetch = async () => bytesResponse(pngBytes())
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.client.emit('message', frame({
    msgid: 'm_many',
    aibotid: BOT_ID,
    chattype: 'single',
    from: { userid: 'user_1' },
    msgtype: 'mixed',
    mixed: {
      msg_item: [
        { msgtype: 'text', text: { content: '五张图' } },
        imageItem('1'), imageItem('2'), imageItem('3'), imageItem('4'), imageItem('5'),
      ],
    },
  }))
  await waitFor(() => seen.length === 1, '混排消息')
  assert.equal(seen[0].media.length, 4)
  assert.equal(harness.fetchCalls.length, 4, '第 5 张不下载')
  assert.ok(harness.client.calls.sendMessage.some((call) => /最多接收 4 张图片/.test(call.body?.markdown?.content ?? '')))
})

test('入站 file：下载解密 + basename；超 20MB 回提示且文字不丢', async () => {
  const harness = createHarness()
  const pdf = fileBytes(60)
  harness.behaviors.fetch = async () => bytesResponse(pdf)
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()

  harness.client.emit('message', frame({
    msgid: 'm_file',
    aibotid: BOT_ID,
    chattype: 'single',
    from: { userid: 'user_1' },
    msgtype: 'file',
    file: { url: API_IMAGE_URL, aeskey: MEDIA_AES_KEY, filename: '../../etc/report.pdf' },
  }, 'req_file'))
  await waitFor(() => seen.length === 1, '文件消息')
  assert.equal(seen[0].text, '')
  assert.equal(seen[0].media.length, 1)
  assert.equal(seen[0].media[0].kind, 'file')
  assert.equal(seen[0].media[0].name, 'report.pdf', '文件名只保留 basename')
  assert.deepEqual(Array.from(seen[0].media[0].data), Array.from(pdf))
  assert.equal('mediaType' in seen[0].media[0], false, '企业微信文件不带可信 MIME')

  // 超过 20MB 的纯文件：没有文字可投递 → 用回调帧回提示，不进 handler
  harness.behaviors.fetch = async () => bytesResponse(pdf, { headers: { 'content-length': String(20 * 1024 * 1024 + 100_000) } })
  const repliesBefore = harness.client.calls.replyStream.length
  harness.client.emit('message', frame({
    msgid: 'm_file_big',
    aibotid: BOT_ID,
    chattype: 'single',
    from: { userid: 'user_1' },
    msgtype: 'file',
    file: { url: API_IMAGE_URL, aeskey: MEDIA_AES_KEY, file_name: 'big.bin' },
  }, 'req_file_big'))
  await waitFor(() => harness.client.calls.replyStream.length > repliesBefore, '超限提示')
  await tick(20)
  assert.equal(seen.length, 1, '超限且无文字时不投递')
  assert.ok(harness.client.calls.replyStream.some((call) => /20MB/.test(call.content)))
  const text = JSON.stringify(logs)
  assert.ok(!text.includes(MEDIA_AES_KEY))
  assert.ok(!text.includes(SECRET))
})

test('入站 voice：有转写进 text；无转写用 voice-text 占位交给引擎提示', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.client.emit('message', frame(textBody({ msgid: 'v_with', msgtype: 'voice', text: undefined, voice: { content: '语音转写内容' } })))
  harness.client.emit('message', frame(textBody({ msgid: 'v_without', msgtype: 'voice', text: undefined, voice: { content: '' } })))
  await waitFor(() => seen.length === 2, '两条语音消息')
  assert.equal(seen[0].text, '语音转写内容')
  assert.equal(seen[0].media, undefined)
  // 无转写的语音：用 voice-text 媒体占位交给引擎的「不支持媒体」提示，而不是静默丢
  assert.equal(seen[1].text, '')
  assert.equal(seen[1].media.length, 1)
  assert.equal(seen[1].media[0].kind, 'voice-text')
})

test('入站：忽略帧缺会话 / 未知 chattype；handler 抛错不影响后续消息', async () => {
  const harness = createHarness()
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => {
    seen.push(msg.text)
    if (msg.text === 'boom') throw new Error('handler 挂了')
  })
  await adapter.start()
  harness.client.emit('message', frame({ msgid: 'bad_1', chattype: 'single', from: {}, msgtype: 'text', text: { content: 'x' } }))
  harness.client.emit('message', frame({ msgid: 'bad_2', chattype: 'robot', from: { userid: 'u' }, msgtype: 'text', text: { content: 'x' } }))
  harness.client.emit('message', frame(textBody({ msgid: 'ok_1', text: { content: 'boom' } })))
  harness.client.emit('message', frame(textBody({ msgid: 'ok_2', text: { content: 'still alive' } })))
  await waitFor(() => seen.length === 2, '两条有效消息')
  assert.deepEqual(seen, ['boom', 'still alive'])
  assert.ok(logs.some((line) => line.includes('处理消息失败')))
  assert.equal(adapter.canDeliverDeferred(), true)
})

test('入站去重：同一 msgid 只投递一次', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  const body = textBody({ msgid: 'dup_1' })
  harness.client.emit('message', frame(body, 'req_dup_1'))
  harness.client.emit('message', frame(body, 'req_dup_2'))
  await tick(40)
  assert.equal(seen.length, 1)
})

// ---------------------------------------------------------------- 卡片回调

test('模板卡片回调：归一化成 actionToken，5 秒窗口内更新卡片', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.client.emit('event.template_card_event', {
    cmd: 'aibot_event_callback',
    headers: { req_id: 'req_card_1' },
    body: {
      msgid: 'evt_card_1',
      aibotid: BOT_ID,
      chattype: 'single',
      from: { userid: 'user_1' },
      msgtype: 'event',
      event: { eventtype: 'template_card_event', event_key: 'c_token_abc', task_id: 'ctask001' },
    },
  })
  await waitFor(() => seen.length === 1, '卡片回调')
  const msg = seen[0]
  assert.equal(msg.text, '')
  assert.equal(msg.actionToken, 'c_token_abc')
  assert.equal(msg.chatId, 'user_1')
  assert.equal(msg.userId, 'user_1')
  assert.equal(msg.kind, 'dm')
  assert.equal(msg.addressed, true)
  assert.equal(msg.messageId, 'evt_card_1')
  assert.equal(msg.context.event, 'template_card_event')
  assert.equal(msg.context.taskId, 'ctask001')

  await waitFor(() => harness.client.calls.updateTemplateCard.length === 1, '卡片更新')
  const update = harness.client.calls.updateTemplateCard[0]
  assert.equal(update.frame.headers.req_id, 'req_card_1')
  assert.equal(update.card.card_type, 'text_notice')
  assert.equal(update.card.task_id, 'ctask001')
})

test('卡片更新失败只记日志、不重试；群聊卡片回调 kind=group', async () => {
  const harness = createHarness()
  const logs = []
  harness.behaviors.updateTemplateCard = async () => { throw new Error('card update timeout') }
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.client.emit('event.template_card_event', {
    cmd: 'aibot_event_callback',
    headers: { req_id: 'req_card_2' },
    body: {
      msgid: 'evt_card_2',
      aibotid: BOT_ID,
      chattype: 'group',
      chatid: 'chat_group_2',
      from: { userid: 'user_2' },
      msgtype: 'event',
      event: { eventtype: 'template_card_event', event_key: 'c_token_xyz', task_id: 'ctask002' },
    },
  })
  await waitFor(() => seen.length === 1, '群聊卡片回调')
  await waitFor(() => logs.some((line) => line.includes('5 秒窗口')), '降级日志')
  assert.equal(seen[0].chatId, 'chat_group_2')
  assert.equal(seen[0].kind, 'group')
  assert.equal(harness.client.calls.updateTemplateCard.length, 1, '不重试')
})

test('卡片事件缺 event_key / 缺会话时忽略，不抛错', async () => {
  const harness = createHarness()
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  harness.client.emit('event.template_card_event', {
    headers: { req_id: 'bad_card' },
    body: { msgid: 'bad_1', chattype: 'single', from: { userid: 'user_1' }, msgtype: 'event', event: { eventtype: 'template_card_event' } },
  })
  await tick(30)
  assert.equal(seen.length, 0)
  assert.ok(logs.some((line) => line.includes('忽略一帧卡片事件')))
})

// ---------------------------------------------------------------- 出站

test('send：有回调帧走被动 replyStream；没有帧走主动 markdown 推送', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  // 先来一条入站消息，产生待回复帧
  harness.client.emit('message', frame(textBody({ msgid: 'm_reply', chattype: 'single', from: { userid: 'user_reply' } }), 'req_reply'))
  await waitFor(() => harness.client.calls.replyStream.length === 0 && adapter.status() === '长连接已建立', '启动就绪')
  // 给入站处理一点时间记住帧（handler 未设置也会 rememberFrame）
  await tick(30)
  await adapter.send('user_reply', '这是回复')
  const reply = harness.client.calls.replyStream.find((call) => call.content === '这是回复')
  assert.ok(reply, '应复用回调帧')
  assert.equal(reply.frame.headers.req_id, 'req_reply')
  assert.equal(reply.finish, true)

  // 没有待回复帧 → 主动推送
  await adapter.send('user_noframe', '主动消息')
  const pushed = harness.client.calls.sendMessage.find((call) => call.chatId === 'user_noframe')
  assert.ok(pushed)
  assert.equal(pushed.body.msgtype, 'markdown')
  assert.equal(pushed.body.markdown.content, '主动消息')
})

test('send 降级：回调过期（846605）→ 主动推送；TTL 过期 → 主动推送', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  harness.behaviors.replyStream = async () => { throw Object.assign(new Error('callback expired'), { errcode: 846605 }) }
  harness.client.emit('message', frame(textBody({ msgid: 'm_expired', from: { userid: 'user_expired' } }), 'req_expired'))
  await tick(30)
  await assert.doesNotReject(adapter.send('user_expired', '过期后主动推送'))
  assert.ok(harness.client.calls.sendMessage.some((call) => call.chatId === 'user_expired' && call.body.markdown.content === '过期后主动推送'))

  // TTL：把时钟往前拨 121s，待回复帧过期 → 直接主动推送
  harness.behaviors.replyStream = null
  harness.client.emit('message', frame(textBody({ msgid: 'm_ttl', from: { userid: 'user_ttl' } }), 'req_ttl'))
  await tick(30)
  const realNow = Date.now
  try {
    Date.now = () => realNow() + 121_000
    await adapter.send('user_ttl', 'TTL 之后')
  } finally {
    Date.now = realNow
  }
  assert.ok(harness.client.calls.sendMessage.some((call) => call.chatId === 'user_ttl'))
  assert.ok(!harness.client.calls.replyStream.some((call) => call.content === 'TTL 之后'))
})

test('单聊天回调帧超过 20 条：清空待回复帧、改走主动推送', async () => {
  const harness = createHarness()
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  await adapter.start()
  for (let index = 1; index <= 21; index += 1) {
    harness.client.emit('message', frame(textBody({ msgid: `m_burst_${index}`, text: { content: `第 ${index} 条` } }), `req_burst_${index}`))
  }
  await waitFor(() => seen.length === 21, '21 条入站消息')
  await adapter.send('user_1', '第 21 条之后的回复')
  assert.ok(harness.client.calls.sendMessage.some((call) => call.body?.markdown?.content === '第 21 条之后的回复'))
  assert.ok(logs.some((line) => line.includes('超过上限')))
})

test('send 错误分类：429/400/403 → DeliveryRejected，5xx/网络 → 送达未知，token 脱敏', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()

  harness.behaviors.sendMessage = async () => { throw Object.assign(new Error('rate limited'), { errcode: 429, retry_after: 3 }) }
  await assert.rejects(adapter.send('user_err', 'hi'), (error) => {
    assert.ok(error instanceof DeliveryRejected)
    assert.equal(error.retryAfterMs, 3000)
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  harness.behaviors.sendMessage = async () => { throw Object.assign(new Error('bad request'), { httpStatus: 400 }) }
  await assert.rejects(adapter.send('user_err', 'hi'), (error) => {
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  harness.behaviors.sendMessage = async () => { throw Object.assign(new Error('forbidden'), { status: 403 }) }
  await assert.rejects(adapter.send('user_err', 'hi'), (error) => {
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  harness.behaviors.sendMessage = async () => { throw Object.assign(new Error('server error'), { status: 500 }) }
  await assert.rejects(adapter.send('user_err', 'hi'), (error) => {
    assert.equal(error instanceof DeliveryRejected, false)
    assert.match(error.message, /送达未知/)
    return true
  })

  harness.behaviors.sendMessage = async () => { throw new Error(`socket hang up secret=${SECRET}`) }
  await assert.rejects(adapter.send('user_err', 'hi'), (error) => {
    assert.equal(error instanceof DeliveryRejected, false)
    assert.ok(!error.message.includes(SECRET))
    const causeText = error.cause instanceof Error ? error.cause.message : ''
    assert.ok(!causeText.includes(SECRET))
    return true
  })
})

// ---------------------------------------------------------------- 按钮

test('sendChoices：先发文本+编号，再发 template_card（按钮 key=token）', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  const buttons = [
    { label: '批准', token: 'c_approve_1' },
    { label: '拒绝', token: 'c_reject_2' },
  ]
  await assert.doesNotReject(adapter.sendChoices('user_choice', '请选择操作', buttons))
  const pushed = harness.client.calls.sendMessage
  const textPush = pushed.find((call) => call.body?.markdown)
  assert.ok(textPush, '文本 + 编号先发出')
  assert.match(textPush.body.markdown.content, /请选择操作/)
  assert.match(textPush.body.markdown.content, /1\. 批准/)
  assert.match(textPush.body.markdown.content, /2\. 拒绝/)

  const cardPush = pushed.find((call) => call.body?.msgtype === 'template_card')
  assert.ok(cardPush)
  const card = cardPush.body.template_card
  assert.equal(card.card_type, 'button_interaction')
  assert.equal(typeof card.task_id, 'string')
  assert.ok(card.task_id.length > 0)
  assert.equal(card.button_list.length, 2)
  assert.deepEqual(card.button_list.map((button) => button.key), ['c_approve_1', 'c_reject_2'])
  assert.deepEqual(card.button_list.map((button) => button.text), ['批准', '拒绝'])
  assert.ok(card.button_list.every((button) => button.style === 1))
})

test('sendChoices 降级：卡片被拒收只记日志（文本已含编号）；未知错误继续抛', async () => {
  const harness = createHarness()
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  await adapter.start()
  // 文本正常，卡片 400 拒收
  harness.behaviors.sendMessage = async ({ body }) => {
    if (body?.msgtype === 'template_card') throw Object.assign(new Error('card rejected'), { httpStatus: 400 })
    return { errcode: 0 }
  }
  await assert.doesNotReject(adapter.sendChoices('user_choice', '请选择', [{ label: '好', token: 'c_ok' }]))
  assert.ok(logs.some((line) => line.includes('操作卡片被拒收')))

  // 卡片 500（送达未知）→ 抛普通错误
  harness.behaviors.sendMessage = async ({ body }) => {
    if (body?.msgtype === 'template_card') throw Object.assign(new Error('server error'), { status: 500 })
    return { errcode: 0 }
  }
  await assert.rejects(adapter.sendChoices('user_choice', '请选择', [{ label: '好', token: 'c_ok' }]), (error) => {
    assert.equal(error instanceof DeliveryRejected, false)
    return true
  })

  // 超过 6 个按钮：让引擎降级文字菜单
  const many = Array.from({ length: 7 }, (_, index) => ({ label: `选项${index + 1}`, token: `c_${index + 1}` }))
  await assert.rejects(adapter.sendChoices('user_choice', '太多按钮', many), /最多 6 个/)
})

test('sendChoices：按钮为空时退化为纯文本；有回调帧时文本走被动回复', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  await adapter.start()
  await assert.doesNotReject(adapter.sendChoices('user_plain', '没有按钮', []))
  assert.ok(harness.client.calls.sendMessage.some((call) => call.body?.markdown?.content === '没有按钮'))

  harness.client.emit('message', frame(textBody({ msgid: 'm_choice_frame', from: { userid: 'user_choice_frame' } }), 'req_choice_frame'))
  await tick(30)
  await adapter.sendChoices('user_choice_frame', '带按钮', [{ label: '好', token: 'c_frame_1' }])
  const reply = harness.client.calls.replyStream.find((call) => /1\. 好/.test(call.content))
  assert.ok(reply, '编号文本复用回调帧')
  assert.equal(reply.frame.headers.req_id, 'req_choice_frame')
})

// ---------------------------------------------------------------- 安全与诊断

test('secret / AES key 不进日志、错误、status，SDK logger 被静音', async () => {
  const harness = createHarness()
  harness.behaviors.authError = new Error(`invalid credential secret=${SECRET} aeskey=${MEDIA_AES_KEY}`)
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  await assert.rejects(adapter.start(), (error) => {
    assert.ok(!error.message.includes(SECRET))
    assert.ok(!error.message.includes(MEDIA_AES_KEY))
    return true
  })
  assert.ok(!adapter.status().includes(SECRET))
  assert.ok(!adapter.status().includes(MEDIA_AES_KEY))

  // SDK 自带 logger：只应出现固定脱敏提示
  const client = harness.clients[0]
  client.options.logger.error(`request failed secret=${SECRET} aeskey=${MEDIA_AES_KEY}`)
  client.options.logger.debug?.(`debug secret=${SECRET}`)
  const text = JSON.stringify(logs)
  assert.ok(!text.includes(SECRET))
  assert.ok(!text.includes(MEDIA_AES_KEY))
  assert.ok(logs.some((line) => line.includes('敏感详情已隐藏')))

  const checks = await adapter.probe()
  assert.ok(!JSON.stringify(checks).includes(SECRET))
  assert.deepEqual(checks.map((check) => check.id), ['credentials', 'connection', 'heartbeat'])
})

test('probe：未启动 → unverified；运行中 ping 回执 passed；鉴权失败回静态原因码', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const idle = await adapter.probe()
  assert.deepEqual(idle.map((check) => check.id), ['credentials', 'connection', 'heartbeat'])
  assert.equal(idle[0].status, 'passed')
  assert.equal(idle[1].status, 'unverified')
  assert.equal(idle[1].reason, 'not-started')
  assert.equal(idle[2].status, 'unverified')
  assert.equal(idle[2].reason, 'not-connected')

  await adapter.start()
  const connected = await adapter.probe()
  assert.deepEqual(connected.map((check) => check.status), ['passed', 'passed', 'passed'])
  assert.equal(harness.client.calls.reply.length, 1)
  assert.equal(harness.client.calls.reply[0].cmd, 'ping')
  assert.equal(harness.client.calls.sendMessage.length, 0, '诊断不发消息')
  assert.equal(harness.client.calls.connect, 1, '诊断不建新连接')

  harness.behaviors.reply = async () => { throw Object.assign(new Error('invalid token'), { errcode: 40014 }) }
  const unauthorized = await adapter.probe()
  assert.equal(unauthorized[2].status, 'failed')
  assert.equal(unauthorized[2].reason, 'unauthorized')

  harness.behaviors.reply = async () => { throw Object.assign(new Error('rate limited'), { errcode: 45009 }) }
  const limited = await adapter.probe()
  assert.equal(limited[2].status, 'unverified')
  assert.equal(limited[2].reason, 'rate-limited')

  harness.behaviors.reply = async () => { throw Object.assign(new Error('timeout'), { code: 'timeout' }) }
  const timeout = await adapter.probe()
  assert.equal(timeout[2].status, 'unverified')
  assert.equal(timeout[2].reason, 'timeout')

  // 已取消的 signal
  const controller = new AbortController()
  controller.abort()
  const aborted = await adapter.probe(controller.signal)
  assert.equal(aborted[2].status, 'unverified')
  assert.equal(aborted[2].reason, 'aborted')

  // SDK 断开重连中：不 ping，直接给 unverified
  harness.client.isConnected = false
  const replyCallsBefore = harness.client.calls.reply.length
  const reconnecting = await adapter.probe()
  assert.equal(reconnecting[1].status, 'unverified')
  assert.equal(reconnecting[1].reason, 'reconnecting')
  assert.equal(reconnecting[2].status, 'unverified')
  assert.equal(reconnecting[2].reason, 'not-connected')
  assert.equal(harness.client.calls.reply.length, replyCallsBefore, '断开时不发 ping')
})

test('媒体下载失败日志只含静态原因码（不含 URL / 签名 / AES key）', async () => {
  const harness = createHarness()
  harness.behaviors.fetch = async () => { throw new Error(`connect failed ${API_IMAGE_URL} aeskey=${MEDIA_AES_KEY}`) }
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  await adapter.start()
  harness.client.emit('message', frame(textBody({ msgid: 'm_fail', msgtype: 'image', text: { content: '文字仍在' }, image: imageItem('fail').image })))
  await waitFor(() => logs.some((line) => line.includes('media-download-failed')), '静态原因码日志')
  const text = JSON.stringify(logs)
  assert.ok(!text.includes(MEDIA_AES_KEY))
  assert.ok(!text.includes('TEST_SIG'))
  assert.ok(!text.includes('wecom.example.invalid'))
  assert.ok(!text.includes(SECRET))
})

// ---------------------------------------------------------------- 出站文件（M4 sendFile）

const OUTBOUND_TMP_PREFIX = 'dsh-im-wc-out-'

/** 当前系统临时目录里本适配器创建的出站目录（断言「上传期间存在、结束后必删」）。 */
function outboundTmpDirs () {
  try {
    return readdirSync(tmpdir()).filter((name) => name.startsWith(OUTBOUND_TMP_PREFIX))
  } catch {
    return []
  }
}

/** 让 adapter 收到一条入站消息（rememberFrame 之后才有待回复回调帧）。 */
async function receiveText (harness, adapter, seen, msgid = 'm_outbound') {
  harness.client.emit('message', frame(textBody({ msgid }), `req_${msgid}`))
  await waitFor(() => seen.length === 1, `入站消息 ${msgid}`)
}

test('sendFile：复用文本回复用过的回调帧 replyMedia（解析 basename、不占主动推送）', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    await receiveText(harness, adapter, seen)
    await adapter.send('user_1', '文件已生成')

    const bytes = Buffer.from('%PDF-1.4 EXAMPLE outbound', 'utf8')
    await adapter.sendFile('user_1', { name: '../../季度报表.pdf', data: bytes })

    const upload = harness.client.calls.uploadMedia[0]
    assert.ok(Buffer.isBuffer(upload.data), 'uploadMedia 收 Buffer')
    assert.deepEqual(upload.data, bytes)
    assert.deepEqual(upload.options, { type: 'file', filename: '季度报表.pdf' })

    const reply = harness.client.calls.replyMedia[0]
    assert.equal(reply.type, 'file')
    assert.equal(reply.mediaId, 'EXAMPLE_MEDIA_ID')
    assert.equal(reply.frame, harness.client.calls.replyStream[0].frame, '必须复用文本回复的同一个回调帧')
    assert.equal(harness.client.calls.sendMessage.length, 0, '有帧时不走主动推送')
  } finally {
    await adapter.stop()
  }
})

test('sendFile：没先发文字时复用待回复帧；没有帧则降级主动 file 推送', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    await receiveText(harness, adapter, seen, 'm_file_only')
    await adapter.sendFile('user_1', { name: 'a.bin', data: new Uint8Array([1, 2, 3]) })
    assert.equal(harness.client.calls.replyMedia.length, 1, '待回复帧仍在：直接 replyMedia')
    assert.equal(harness.client.calls.sendMessage.length, 0)

    // 另一个从未发过消息的会话：没有回调帧 → 主动推送 file 消息
    await adapter.sendFile('user_noframe', { name: 'b.pdf', data: new Uint8Array([4, 5]) })
    assert.equal(harness.client.calls.replyMedia.length, 1)
    const pushed = harness.client.calls.sendMessage.find((call) => call.chatId === 'user_noframe')
    assert.equal(pushed.body.msgtype, 'file')
    assert.deepEqual(pushed.body.file, { media_id: 'EXAMPLE_MEDIA_ID' })
  } finally {
    await adapter.stop()
  }
})

test('sendFile：回调帧过期（846605）降级主动推送；SDK 缺 replyMedia 也降级', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    await receiveText(harness, adapter, seen, 'm_expired')
    harness.behaviors.replyMedia = async () => { throw Object.assign(new Error('callback expired'), { errcode: 846605 }) }
    await adapter.sendFile('user_1', { name: 'a.pdf', data: new Uint8Array([1]) })
    assert.equal(harness.client.calls.replyMedia.length, 1)
    const pushed = harness.client.calls.sendMessage.find((call) => call.chatId === 'user_1' && call.body.msgtype === 'file')
    assert.ok(pushed, '过期后必须降级为主动 file 推送')

    harness.behaviors.replyMedia = null
    harness.client.replyMedia = undefined // 模拟旧版 SDK 没有 replyMedia
    await adapter.sendFile('user_2', { name: 'b.pdf', data: new Uint8Array([2]) })
    assert.ok(harness.client.calls.sendMessage.some((call) => call.chatId === 'user_2' && call.body.msgtype === 'file'))
  } finally {
    await adapter.stop()
  }
})

test('sendFile：超限 20MB / 空内容 / 非字节 / 空 chatId → 本地错误，不上传不发送', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  try {
    await adapter.start()
    await assert.rejects(
      adapter.sendFile('user_1', { name: 'big.bin', data: new Uint8Array(20 * 1024 * 1024 + 1) }),
      /20MB/,
    )
    await assert.rejects(adapter.sendFile('user_1', { name: 'empty.bin', data: new Uint8Array(0) }), /内容为空/)
    await assert.rejects(adapter.sendFile('user_1', { name: 'x.bin', data: 'not-bytes' }), /内容为空/)
    await assert.rejects(adapter.sendFile('', { name: 'a.bin', data: new Uint8Array(1) }), /chatId/)
    assert.equal(harness.client.calls.uploadMedia.length, 0)
    assert.equal(outboundTmpDirs().length, 0, '本地校验失败不能留下临时目录')
  } finally {
    await adapter.stop()
  }
})

test('sendFile：文件名只留 basename 并截断到 120 字符', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  try {
    await adapter.start()
    await adapter.sendFile('user_1', { name: '/tmp/evil/../x.pdf', data: new Uint8Array([1]) })
    assert.equal(harness.client.calls.uploadMedia[0].options.filename, 'x.pdf')

    await adapter.sendFile('user_1', { name: `${'a'.repeat(200)}.pdf`, data: new Uint8Array([1]) })
    assert.equal(harness.client.calls.uploadMedia[1].options.filename.length, 120)

    await adapter.sendFile('user_1', { name: '', data: new Uint8Array([1]) })
    assert.equal(harness.client.calls.uploadMedia[2].options.filename, 'file')
  } finally {
    await adapter.stop()
  }
})

test('sendFile 上传失败分类：400/403/429 → 拒收（429 带 retryAfterMs）；5xx/网络 → 未知', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  async function attempt (behavior) {
    harness.behaviors.uploadMedia = behavior
    let caught
    try {
      await adapter.sendFile('user_upload_err', { name: 'a.bin', data: new Uint8Array([1]) })
    } catch (error) {
      caught = error
    }
    return caught
  }
  try {
    await adapter.start()
    assert.equal(isDefiniteSendFailure(await attempt(async () => { throw Object.assign(new Error('bad'), { httpStatus: 400 }) })), true)
    assert.equal(isDefiniteSendFailure(await attempt(async () => { throw Object.assign(new Error('forbidden'), { status: 403 }) })), true)
    const limited = await attempt(async () => { throw Object.assign(new Error('rate limited'), { errcode: 429, retry_after: 2 }) })
    assert.equal(isDefiniteSendFailure(limited), true)
    assert.equal(limited.retryAfterMs, 2000)
    const unknown = await attempt(async () => { throw Object.assign(new Error('server'), { httpStatus: 500 }) })
    assert.equal(isDefiniteSendFailure(unknown), false)
    assert.match(unknown.message, /送达未知/)
    const offline = await attempt(async () => { throw new Error('socket hang up') })
    assert.equal(isDefiniteSendFailure(offline), false)
    assert.match(offline.message, /送达未知/)
    // 上传失败不应走到 replyMedia / 主动推送
    assert.equal(harness.client.calls.replyMedia.length, 0)
  } finally {
    await adapter.stop()
  }
})

test('sendFile 发送失败分类：replyMedia 403 → 拒收；降级主动推送 400 拒收 / 500 未知', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    await receiveText(harness, adapter, seen, 'm_send_err')
    harness.behaviors.replyMedia = async () => { throw Object.assign(new Error('bad request'), { httpStatus: 400 }) }
    const rejected = await (async () => {
      try {
        await adapter.sendFile('user_1', { name: 'a.bin', data: new Uint8Array([1]) })
      } catch (error) {
        return error
      }
      return undefined
    })()
    assert.equal(isDefiniteSendFailure(rejected), true, 'replyMedia 400 = 明确拒收')

    harness.behaviors.replyMedia = null
    harness.behaviors.sendMessage = async () => { throw Object.assign(new Error('bad request'), { httpStatus: 400 }) }
    const pushedRejected = await (async () => {
      try {
        await adapter.sendFile('user_push400', { name: 'a.bin', data: new Uint8Array([1]) })
      } catch (error) {
        return error
      }
      return undefined
    })()
    assert.equal(isDefiniteSendFailure(pushedRejected), true)

    harness.behaviors.sendMessage = async () => { throw Object.assign(new Error('server'), { httpStatus: 500 }) }
    const pushedUnknown = await (async () => {
      try {
        await adapter.sendFile('user_push500', { name: 'a.bin', data: new Uint8Array([1]) })
      } catch (error) {
        return error
      }
      return undefined
    })()
    assert.equal(isDefiniteSendFailure(pushedUnknown), false)
    assert.match(pushedUnknown.message, /送达未知/)
  } finally {
    await adapter.stop()
  }
})

test('sendFile：临时文件 0600、上传期间存在、结束后必删', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness)
  const before = new Set(outboundTmpDirs())
  const bytes = Buffer.from('%PDF-1.4 temp check', 'utf8')
  let observed
  try {
    await adapter.start()
    harness.behaviors.uploadMedia = async ({ data, options }) => {
      // 上传发生在临时文件生命周期内：此刻快照目录内容 / 权限 / 字节
      const created = outboundTmpDirs().filter((name) => !before.has(name))
      observed = created.map((name) => {
        const dirPath = join(tmpdir(), name)
        const entries = readdirSync(dirPath)
        const filePath = join(dirPath, entries[0])
        return { entries, mode: statSync(filePath).mode & 0o777, content: readFileSync(filePath) }
      })
      assert.deepEqual(data, bytes)
      assert.equal(options.filename, 'r.pdf')
      return { media_id: 'EXAMPLE_MEDIA_ID' }
    }
    await adapter.sendFile('user_1', { name: 'r.pdf', data: bytes })
    assert.equal(observed.length, 1, '上传期间应有且只有一个出站临时目录')
    assert.deepEqual(observed[0].entries, ['r.pdf'])
    assert.equal(observed[0].mode, 0o600, '临时文件必须 0600')
    assert.deepEqual(observed[0].content, bytes)
    assert.equal(
      outboundTmpDirs().filter((name) => !before.has(name)).length,
      0,
      '结束后临时目录必须删除',
    )
  } finally {
    await adapter.stop()
  }
})

test('sendFile：SDK 缺 uploadMedia → 明确报错；日志/错误不含 secret 或临时内容', async () => {
  const harness = createHarness()
  const logs = []
  const adapter = makeAdapter(harness, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    await receiveText(harness, adapter, seen, 'm_redact')
    harness.client.uploadMedia = undefined
    await assert.rejects(adapter.sendFile('user_1', { name: 'a.bin', data: new Uint8Array([1]) }), /uploadMedia/)

    harness.client.uploadMedia = async () => ({ media_id: 'EXAMPLE_MEDIA_ID' })
    harness.behaviors.replyMedia = async () => { throw Object.assign(new Error(`boom ${SECRET} ${BOT_ID}`), { httpStatus: 500 }) }
    const caught = await (async () => {
      try {
        await adapter.sendFile('user_1', { name: 'a.bin', data: new Uint8Array([1]) })
      } catch (error) {
        return error
      }
      return undefined
    })()
    assert.ok(caught instanceof Error)
    for (const secret of [SECRET, BOT_ID]) {
      assert.ok(!caught.message.includes(secret), `错误不能包含 ${secret}`)
      assert.ok(!logs.join('\n').includes(secret), `日志不能包含 ${secret}`)
    }
  } finally {
    await adapter.stop()
  }
})

test('私有化部署 wsUrl：传给 WSClient；非法地址在启动时拒绝', async () => {
  const harness = createHarness()
  const adapter = makeAdapter(harness, { config: { botId: BOT_ID, secret: SECRET, wsUrl: 'wss://wecom-private.example/ws' } })
  await adapter.start()
  assert.equal(harness.clients[0].options.wsUrl, 'wss://wecom-private.example/ws')
  await adapter.stop()
  const bad = makeAdapter(createHarness(), { config: { botId: BOT_ID, secret: SECRET, wsUrl: 'ftp://bad' } })
  await assert.rejects(() => bad.start(), /wsUrl/)
})
