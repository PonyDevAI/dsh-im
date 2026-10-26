// dsh-im · 飞书 / Lark 渠道适配器离线测试（node --test，全程不触网）
//
// 所有 SDK 调用都由注入的假 sdk 模拟：不读真实凭据、不建真实 WebSocket、不访问 open.feishu.cn。
// 运行：node --test scripts/test-feishu.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DeliveryRejected, MAX_IMAGE_BYTES, MAX_INPUT_IMAGES, assertAdapter } from '../lib/channels/contract.js'
import { createFeishuChannel, isFeishuBotMentioned } from '../lib/channels/feishu.js'

// 假凭据（一眼可辨的测试值）；测试会断言 appSecret 不出现在任何日志 / 错误 / status / probe 结果里。
const APP_ID = 'cli_test000000000000'
const APP_SECRET = 'TEST-APP-SECRET-NOT-A-REAL-ONE'
const BOT_OPEN_ID = 'ou_test_bot_0001'
const BOT_NAME = '测试机器人'
const USER_OPEN_ID = 'ou_test_user_0001'
const TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal'
const BOT_PATH = '/open-apis/bot/v3/info'

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const JPEG_BYTES = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const NOT_IMAGE_BYTES = new TextEncoder().encode('definitely not an image')

// ---------------------------------------------------------------- 测试基础设施

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor (predicate, label, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await tick(5)
  }
  throw new Error(`等待超时：${label}`)
}

/** 模拟 SDK 的 Readable：async iterable + destroy。 */
function streamOf (chunks) {
  return {
    async * [Symbol.asyncIterator] () {
      for (const chunk of chunks) yield chunk
    },
    destroy () {},
  }
}

function resourceOf (chunks, headers = {}) {
  return { headers, getReadableStream: () => streamOf(chunks) }
}

/** 模拟 SDK / axios 的 HTTP 失败形态。 */
function apiError (status, code, msg, headers = {}) {
  const error = new Error(`Request failed with status code ${status}`)
  error.response = { status, data: { code, msg }, headers }
  return error
}

/**
 * 假 SDK：Client / EventDispatcher / WSClient。
 * state.token / state.bot / state.message / state.resource / state.reaction 可被单个测试覆盖。
 */
function createHarness (overrides = {}) {
  const calls = {
    requests: [],
    messages: [],
    resources: [],
    reactions: [],
    clientParams: [],
    wsParams: [],
    dispatcherParams: null,
    closeParams: [],
    wsStarts: 0,
    wsCloses: 0,
  }
  const handlers = {}
  const state = {
    token: { code: 0, msg: 'ok', tenant_access_token: 't-FAKE-token-000000000000', expire: 7200 },
    bot: { code: 0, msg: 'ok', bot: { open_id: BOT_OPEN_ID, app_name: BOT_NAME } },
    message: async () => ({ code: 0, msg: 'ok', data: { message_id: 'om_sent' } }),
    resource: async () => resourceOf([PNG_BYTES]),
    reaction: async () => ({ code: 0, msg: 'ok', data: { reaction_id: 'reaction_1' } }),
    wsConnectionState: 'connected',
    ...overrides,
  }

  const request = async (options) => {
    if (options.url === TOKEN_PATH) return state.token
    if (options.url === BOT_PATH) return state.bot
    throw new Error(`未预期的 request：${options.url}`)
  }
  const im = {
    message: { create: (payload) => { calls.messages.push(payload); return state.message(payload) } },
    messageResource: { get: (payload) => { calls.resources.push(payload); return state.resource(payload) } },
    messageReaction: { create: (payload) => { calls.reactions.push(payload); return state.reaction(payload) } },
  }
  class Client {
    constructor (params) { calls.clientParams.push(params) }
    request (options) { calls.requests.push(options); return request(options) }
    get im () { return im }
  }
  class EventDispatcher {
    constructor (params) { calls.dispatcherParams = params }
    register (map) { Object.assign(handlers, map); return this }
  }
  class WSClient {
    constructor (params) { calls.wsParams.push(params) }
    start ({ eventDispatcher }) { calls.wsStarts += 1; assert.ok(eventDispatcher); return Promise.resolve() }
    close (params) { calls.wsCloses += 1; calls.closeParams.push(params) }
    getConnectionStatus () { return { state: state.wsConnectionState } }
  }
  return {
    LoggerLevel: { error: 1 },
    Client,
    EventDispatcher,
    WSClient,
    __calls: calls,
    __handlers: handlers,
    __state: state,
  }
}

function makeChannel (sdk, options = {}) {
  return createFeishuChannel({
    accountId: 'feishu_test0001',
    label: options.label === undefined ? '测试飞书' : options.label,
    config: { appId: APP_ID, appSecret: APP_SECRET, ...(options.config || {}) },
    log: options.log,
    sdk,
  })
}

function emitEvent (sdk, key, data) {
  const handler = sdk.__handlers[key]
  assert.equal(typeof handler, 'function', `事件未注册：${key}`)
  return handler(data)
}

function sender (openId = USER_OPEN_ID, senderType = 'user') {
  return { sender_id: { open_id: openId }, sender_type: senderType }
}

function messageEvent (message, opts = {}) {
  return {
    sender: opts.sender || sender(),
    ...(opts.eventId ? { event_id: opts.eventId } : {}),
    message,
  }
}

function textEvent ({ chatId = 'oc_dm_1', chatType = 'p2p', text = '你好', mentions = [], messageId = 'om_1', from = USER_OPEN_ID } = {}) {
  return messageEvent({
    message_id: messageId,
    chat_id: chatId,
    chat_type: chatType,
    message_type: 'text',
    content: JSON.stringify({ text }),
    mentions,
  }, { sender: sender(from) })
}

function botMention (key = '@_user_1') {
  return { key, id: { open_id: BOT_OPEN_ID }, name: BOT_NAME }
}

function otherMention (key = '@_user_2') {
  return { key, id: { open_id: 'ou_other_person_0001' }, name: '别人' }
}

function textOf (payload) {
  return JSON.parse(payload.data.content).text
}

function hintTexts (calls) {
  return calls.messages
    .filter((payload) => payload.data.msg_type === 'text')
    .map((payload) => textOf(payload))
    .filter((text) => text.includes('图片'))
}

// ---------------------------------------------------------------- 契约与工厂

test('契约：字段齐全、平台 id 固定 feishu、飞书 / Lark 只差 label；缺凭据创建即失败', () => {
  const sdk = createHarness()
  const adapter = makeChannel(sdk)
  assert.doesNotThrow(() => assertAdapter(adapter))
  assert.equal(adapter.id, 'feishu_test0001')
  assert.equal(adapter.platform, 'feishu')
  assert.equal(adapter.label, '测试飞书')
  assert.equal(adapter.maxMessageLength, 4000)
  assert.equal(adapter.status(), '未启动')
  assert.equal(adapter.canDeliverDeferred(), false)
  assert.equal(typeof adapter.probe, 'function')
  assert.equal(typeof adapter.sendChoices, 'function')
  assert.equal(typeof adapter.addStatusReaction, 'function')

  // 默认 label 按 domain 取 registry（飞书 / Lark）
  assert.equal(makeChannel(createHarness(), { label: '' }).label, '飞书')
  const lark = createFeishuChannel({
    accountId: 'feishu_lark0001',
    config: { appId: APP_ID, appSecret: APP_SECRET, domain: 'lark' },
    sdk: createHarness(),
  })
  assert.equal(lark.platform, 'feishu')
  assert.equal(lark.label, 'Lark')

  assert.throws(() => createFeishuChannel({ config: { appSecret: APP_SECRET } }), /appId/i)
  assert.throws(() => createFeishuChannel({ config: { appId: APP_ID } }), /appSecret/i)
  assert.throws(() => createFeishuChannel(), /appId/i)
})

test('群 @ 判定纯函数：只有 mention 本 bot 的 open_id 才算', () => {
  assert.equal(isFeishuBotMentioned([botMention()], BOT_OPEN_ID), true)
  assert.equal(isFeishuBotMentioned([otherMention()], BOT_OPEN_ID), false)
  assert.equal(isFeishuBotMentioned([], BOT_OPEN_ID), false)
  assert.equal(isFeishuBotMentioned(undefined, BOT_OPEN_ID), false)
  assert.equal(isFeishuBotMentioned([botMention()], ''), false)
})

// ---------------------------------------------------------------- 生命周期

test('start 幂等：只校验一次凭据 / bot、只起一个长连接；stop 幂等且可重启', async () => {
  const sdk = createHarness()
  const adapter = makeChannel(sdk)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await Promise.all([adapter.start(), adapter.start()])
    assert.equal(adapter.status(), '长连接已建立')
    assert.equal(adapter.canDeliverDeferred(), true)
    assert.equal(sdk.__calls.clientParams.length, 1)
    assert.equal(sdk.__calls.wsStarts, 1)
    assert.equal(sdk.__calls.requests.filter((item) => item.url === TOKEN_PATH).length, 1)
    assert.equal(sdk.__calls.requests.filter((item) => item.url === BOT_PATH).length, 1)
    assert.equal(sdk.__calls.clientParams[0].domain, 'https://open.feishu.cn')
    assert.equal(sdk.__calls.clientParams[0].appSecret, APP_SECRET) // 只在内存里交给 SDK

    await adapter.start() // 已在运行：不再重复建连
    assert.equal(sdk.__calls.wsStarts, 1)

    // probe 不建新连接、不发消息
    const checks = await adapter.probe()
    assert.deepEqual(checks.map((check) => check.id), ['credentials', 'bot', 'long-connection'])
    assert.deepEqual(checks.map((check) => check.status), ['passed', 'passed', 'passed'])
    assert.equal(sdk.__calls.wsStarts, 1)
    assert.equal(sdk.__calls.messages.length, 0)

    await adapter.stop()
    assert.equal(adapter.status(), '已停止')
    assert.equal(adapter.canDeliverDeferred(), false)
    assert.equal(sdk.__calls.wsCloses, 1)
    assert.equal(sdk.__calls.closeParams[0].force, true)
    const before = seen.length
    emitEvent(sdk, 'im.message.receive_v1', textEvent())
    await tick(30)
    assert.equal(seen.length, before, 'stop 之后的事件必须忽略')

    await adapter.stop() // 重复 stop 安全
    assert.equal(sdk.__calls.wsCloses, 1)

    // 停止后可以重新启动
    await adapter.start()
    assert.equal(adapter.status(), '长连接已建立')
    assert.equal(sdk.__calls.clientParams.length, 2)
    assert.equal(sdk.__calls.wsStarts, 2)
  } finally {
    await adapter.stop()
  }
})

test('start 失败：凭据无效 / bot info 失败 / 长连接未建立 → 抛脱敏错误，不残留连接', async () => {
  // 凭据无效（tenant_access_token code != 0）
  const badCredentials = createHarness({ token: { code: 10003, msg: 'invalid param' } })
  const adapter1 = makeChannel(badCredentials)
  await assert.rejects(adapter1.start(), /校验应用凭据|10003/)
  assert.match(adapter1.status(), /^错误：/)
  assert.equal(badCredentials.__calls.wsStarts, 0)

  // bot info 失败（应用没有机器人能力）
  const badBot = createHarness({ bot: { code: 10018, msg: 'no permission' } })
  const adapter2 = makeChannel(badBot)
  await assert.rejects(adapter2.start(), /读取机器人信息|10018/)
  assert.equal(badBot.__calls.wsStarts, 0)

  // 长连接没有真正建立：start 必须给出确定结论并关掉 SDK 客户端
  const notConnected = createHarness({ wsConnectionState: 'failed' })
  const adapter3 = makeChannel(notConnected)
  await assert.rejects(adapter3.start(), /长连接建立失败/)
  assert.match(adapter3.status(), /^错误：/)
  assert.equal(notConnected.__calls.wsCloses, 1)
  assert.equal(adapter3.canDeliverDeferred(), false)
})

test('bot info 拿不到 open_id：启动不失败，但 status 提示、群聊 @ 一律 addressed=false', async () => {
  const sdk = createHarness({ bot: { code: 0, msg: 'ok', bot: { app_name: '无名机器人' } } })
  const adapter = makeChannel(sdk)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    assert.match(adapter.status(), /open_id/)
    emitEvent(sdk, 'im.message.receive_v1', textEvent({ chatId: 'oc_group', chatType: 'group', text: '@_user_1 hi', mentions: [botMention()] }))
    emitEvent(sdk, 'im.message.receive_v1', textEvent({ chatId: 'oc_dm', chatType: 'p2p', text: '私聊' }))
    await waitFor(() => seen.length === 2, '两条消息')
    assert.equal(seen[0].addressed, false)
    assert.equal(seen[0].kind, 'group')
    assert.equal(seen[1].addressed, true)
    assert.equal(seen[1].kind, 'dm')
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 入站归一化

test('入站 text：私聊直通、群聊 @ 本 bot 才 addressed、@ 别人 / 无 @ 不触发，机器人自己发的忽略', async () => {
  const sdk = createHarness()
  const adapter = makeChannel(sdk)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    emitEvent(sdk, 'im.message.receive_v1', textEvent({ chatId: 'oc_dm', text: '私聊你好', messageId: 'om_1' }))
    emitEvent(sdk, 'im.message.receive_v1', textEvent({ chatId: 'oc_group', chatType: 'group', text: '@_user_1 /help', mentions: [botMention()], messageId: 'om_2' }))
    emitEvent(sdk, 'im.message.receive_v1', textEvent({ chatId: 'oc_group', chatType: 'group', text: '@_user_2 hi', mentions: [otherMention()], messageId: 'om_3' }))
    emitEvent(sdk, 'im.message.receive_v1', textEvent({ chatId: 'oc_group', chatType: 'group', text: '没有 at', mentions: [], messageId: 'om_4' }))
    // 机器人 / 应用自己发的消息
    emitEvent(sdk, 'im.message.receive_v1', {
      sender: sender(BOT_OPEN_ID, 'app'),
      message: { message_id: 'om_6', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: 'loop' }), mentions: [] },
    })
    // 不支持的类型忽略
    emitEvent(sdk, 'im.message.receive_v1', {
      sender: sender(),
      message: { message_id: 'om_7', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'audio', content: '{}', mentions: [] },
    })
    await waitFor(() => seen.length === 4, '4 条有效消息')
    await tick(20)
    assert.equal(seen.length, 4)

    const [dm, mention, other, chatter] = seen
    assert.equal(dm.chatId, 'oc_dm')
    assert.equal(dm.kind, 'dm')
    assert.equal(dm.addressed, true)
    assert.equal(dm.text, '私聊你好')
    assert.equal(dm.userId, USER_OPEN_ID)
    assert.equal(dm.messageId, 'om_1')

    assert.equal(mention.addressed, true)
    assert.equal(mention.text, '/help') // mention 占位符被去掉，命令可解析
    assert.equal(mention.kind, 'group')

    assert.equal(other.addressed, false)
    assert.equal(other.text, '@别人 hi') // 别人的 mention 换成可读名字
    assert.equal(chatter.addressed, false)
  } finally {
    await adapter.stop()
  }
})

test('入站 post：标题首行、嵌套 span 合并、图片下载并归一化', async () => {
  const sdk = createHarness()
  const adapter = makeChannel(sdk)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    emitEvent(sdk, 'im.message.receive_v1', messageEvent({
      message_id: 'om_post',
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      message_type: 'post',
      mentions: [],
      content: JSON.stringify({
        title: '日报',
        content: [
          [{ tag: 'text', text: '第一段 ' }, { tag: 'at', user_id: BOT_OPEN_ID, user_name: BOT_NAME }, { tag: 'text', text: '继续' }],
          [{ tag: 'a', text: '链接', href: 'https://example.com' }, { tag: 'img', image_key: 'img_key_1' }],
        ],
      }),
    }))
    await waitFor(() => seen.length === 1, '富文本消息')
    const msg = seen[0]
    assert.equal(msg.text, '日报\n第一段 继续\n链接')
    assert.equal(msg.kind, 'dm')
    assert.equal(msg.addressed, true)
    assert.equal(msg.media.length, 1)
    assert.equal(msg.media[0].kind, 'image')
    assert.equal(msg.media[0].mediaType, 'image/png')
    assert.ok(msg.media[0].data instanceof Uint8Array)
    assert.equal(sdk.__calls.resources[0].path.message_id, 'om_post')
    assert.equal(sdk.__calls.resources[0].path.file_key, 'img_key_1')
    assert.equal(sdk.__calls.resources[0].params.type, 'image')
  } finally {
    await adapter.stop()
  }
})

test('入站 image：下载字节 → 魔数归一化；失败回提示且不丢同条文字；超过数量上限只取前 4 张', async () => {
  const sdk = createHarness()
  sdk.__state.resource = async () => resourceOf([JPEG_BYTES])
  const adapter = makeChannel(sdk)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    // 1) 正常图片
    emitEvent(sdk, 'im.message.receive_v1', messageEvent({
      message_id: 'om_image', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'image',
      content: JSON.stringify({ image_key: 'img_ok' }), mentions: [],
    }))
    await waitFor(() => seen.length === 1, '图片消息')
    assert.equal(seen[0].text, '')
    assert.equal(seen[0].media.length, 1)
    assert.equal(seen[0].media[0].mediaType, 'image/jpeg')

    // 2) 图片下载成功但不是图片格式（或超限）：回提示、保留文字
    sdk.__state.resource = async () => resourceOf([NOT_IMAGE_BYTES])
    emitEvent(sdk, 'im.message.receive_v1', messageEvent({
      message_id: 'om_post_bad',
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      message_type: 'post',
      mentions: [],
      content: JSON.stringify({ title: '文字还在', content: [[{ tag: 'img', image_key: 'img_bad' }]] }),
    }))
    await waitFor(() => seen.length === 2, '坏图消息仍投递文字')
    assert.equal(seen[1].text, '文字还在')
    assert.equal(seen[1].media, undefined)
    await waitFor(() => hintTexts(sdk.__calls).length >= 1, '坏图提示')
    assert.match(hintTexts(sdk.__calls).join('\n'), /图片/)

    // 3) 超过 4 张：只保留前 4 张，并提示
    sdk.__state.resource = async () => resourceOf([PNG_BYTES])
    const keys = Array.from({ length: MAX_INPUT_IMAGES + 1 }, (_, index) => `img_${index}`)
    emitEvent(sdk, 'im.message.receive_v1', messageEvent({
      message_id: 'om_many',
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      message_type: 'post',
      mentions: [],
      content: JSON.stringify({ title: '好多图', content: keys.map((key) => [{ tag: 'img', image_key: key }]) }),
    }))
    await waitFor(() => seen.length === 3, '多图消息')
    assert.equal(seen[2].text, '好多图')
    assert.equal(seen[2].media.length, MAX_INPUT_IMAGES)
    await waitFor(() => hintTexts(sdk.__calls).some((text) => text.includes('最多接收')), '数量上限提示')

    // 4) 声明 content-length 超限：不下载直接提示
    sdk.__state.resource = async () => resourceOf([PNG_BYTES], { 'content-length': String(MAX_IMAGE_BYTES + 1) })
    const before = seen.length
    emitEvent(sdk, 'im.message.receive_v1', messageEvent({
      message_id: 'om_big', chat_id: 'oc_dm', chat_type: 'p2p', message_type: 'image',
      content: JSON.stringify({ image_key: 'img_big' }), mentions: [],
    }))
    await tick(50)
    assert.equal(seen.length, before, '图片-only 失败不投递空消息')
  } finally {
    await adapter.stop()
  }
})

test('入站 file：只识别元数据不下载，文件名只留 basename', async () => {
  const sdk = createHarness()
  const adapter = makeChannel(sdk)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    emitEvent(sdk, 'im.message.receive_v1', messageEvent({
      message_id: 'om_file',
      chat_id: 'oc_dm',
      chat_type: 'p2p',
      message_type: 'file',
      content: JSON.stringify({ file_key: 'file_key_1', file_name: '../../etc/passwd' }),
      mentions: [],
    }))
    await waitFor(() => seen.length === 1, '文件消息')
    assert.equal(seen[0].text, '')
    assert.deepEqual(seen[0].media, [{ kind: 'file', name: 'passwd' }])
    assert.equal(sdk.__calls.resources.length, 0, 'M1 不下载文件')
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 出站

test('send：纯文本 payload 正确；空正文不发请求；400/429/业务码 → DeliveryRejected，5xx/网络 → 送达未知', async () => {
  const sdk = createHarness()
  const adapter = makeChannel(sdk)
  try {
    await adapter.start()
    await adapter.send('oc_dm_1', 'hello **飞书**')
    const payload = sdk.__calls.messages[0]
    assert.deepEqual(payload.params, { receive_id_type: 'chat_id' })
    assert.equal(payload.data.receive_id, 'oc_dm_1')
    assert.equal(payload.data.msg_type, 'text')
    assert.equal(payload.data.content, JSON.stringify({ text: 'hello **飞书**' }))

    // 空正文 / 空 chatId：本地直接报错，不发请求
    const count = sdk.__calls.messages.length
    await assert.rejects(adapter.send('oc_dm_1', ''))
    await assert.rejects(adapter.send('', 'hi'))
    assert.equal(sdk.__calls.messages.length, count)

    // HTTP 400 → 明确拒收
    sdk.__state.message = async () => { throw apiError(400, 230002, 'bot is not in the chat') }
    await assert.rejects(adapter.send('oc_dm_1', 'hi'), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      assert.equal(error.code, 'delivery/rejected')
      assert.ok(!error.message.includes(APP_SECRET))
      return true
    })

    // HTTP 429 + Retry-After → DeliveryRejected，带 retryAfterMs
    sdk.__state.message = async () => { throw apiError(429, 99991400, 'too many request', { 'retry-after': '3' }) }
    await assert.rejects(adapter.send('oc_dm_1', 'hi'), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      assert.equal(error.retryAfterMs, 3000)
      return true
    })

    // HTTP 200 但业务码是限流码 → 也按拒收处理
    sdk.__state.message = async () => ({ code: 230020, msg: 'frequency limit' })
    await assert.rejects(adapter.send('oc_dm_1', 'hi'), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      assert.equal(error.retryAfterMs, 0)
      return true
    })

    // HTTP 5xx → 送达未知（普通 Error，不是 DeliveryRejected）
    sdk.__state.message = async () => { throw apiError(500, 10500, 'internal error') }
    await assert.rejects(adapter.send('oc_dm_1', 'hi'), (error) => {
      assert.equal(error instanceof DeliveryRejected, false)
      assert.match(error.message, /送达未知/)
      return true
    })

    // 网络错误且错误文本里带 appSecret：message 与 cause 都必须脱敏
    sdk.__state.message = async () => { throw new Error(`socket hang up (${APP_SECRET})`) }
    await assert.rejects(adapter.send('oc_dm_1', 'hi'), (error) => {
      assert.equal(error instanceof DeliveryRejected, false)
      assert.ok(!error.message.includes(APP_SECRET))
      const causeText = error.cause instanceof Error ? error.cause.message : ''
      assert.ok(!causeText.includes(APP_SECRET))
      return true
    })
  } finally {
    await adapter.stop()
  }
})

test('appSecret 不出现在日志 / 错误 / status / probe 结果里', async () => {
  const logs = []
  const sdk = createHarness({ token: { code: 10014, msg: `invalid app_secret ${APP_SECRET}` } })
  const adapter = makeChannel(sdk, { log: (line) => logs.push(line) })
  await assert.rejects(adapter.start(), (error) => {
    assert.ok(!error.message.includes(APP_SECRET))
    return true
  })
  assert.match(adapter.status(), /^错误：/)
  assert.ok(!adapter.status().includes(APP_SECRET))
  assert.ok(logs.every((line) => !line.includes(APP_SECRET)))
  const checks = await adapter.probe()
  assert.ok(!JSON.stringify(checks).includes(APP_SECRET))
  assert.equal(checks[0].id, 'credentials')
  assert.equal(checks[0].status, 'failed')
})

// ---------------------------------------------------------------- 按钮卡片与状态表情

test('sendChoices：卡片结构正确、按钮 value 带 token；卡片被拒时降级纯文本编号，限流则直接抛', async () => {
  const sdk = createHarness()
  const adapter = makeChannel(sdk)
  try {
    await adapter.start()
    await adapter.sendChoices('oc_group_1', '请选择', [
      { label: '批准', token: 'tok_approve' },
      { label: '拒绝', token: 'tok_deny' },
    ])
    const card = sdk.__calls.messages[0]
    assert.equal(card.data.msg_type, 'interactive')
    const content = JSON.parse(card.data.content)
    assert.equal(content.elements[0].tag, 'markdown')
    assert.equal(content.elements[0].content, '请选择')
    const buttons = content.elements.slice(1)
    assert.equal(buttons.length, 2)
    assert.equal(buttons[0].tag, 'action')
    assert.equal(buttons[0].actions[0].tag, 'button')
    assert.equal(buttons[0].actions[0].text.content, '批准')
    assert.deepEqual(buttons[0].actions[0].value, { token: 'tok_approve', group: false })

    // 卡片被明确拒收 → 降级纯文本 + 编号（不抛）
    let attempts = 0
    sdk.__state.message = async () => {
      attempts += 1
      if (attempts === 1) throw apiError(400, 230001, 'card invalid')
      return { code: 0, msg: 'ok', data: { message_id: 'om_text' } }
    }
    sdk.__calls.messages.length = 0
    await adapter.sendChoices('oc_group_1', '请选择', [{ label: '批准', token: 'tok_approve' }])
    assert.equal(sdk.__calls.messages.length, 2)
    assert.equal(sdk.__calls.messages[1].data.msg_type, 'text')
    const fallback = textOf(sdk.__calls.messages[1])
    assert.match(fallback, /1\. 批准/)
    assert.match(fallback, /回复序号/)

    // 限流 → 直接交给引擎退避，不再发纯文本
    sdk.__state.message = async () => { throw apiError(429, 99991400, 'too many') }
    sdk.__calls.messages.length = 0
    await assert.rejects(adapter.sendChoices('oc_group_1', '请选择', [{ label: '批准', token: 'tok_approve' }]), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      return true
    })
    assert.equal(sdk.__calls.messages.length, 1)
  } finally {
    await adapter.stop()
  }
})

test('card.action.trigger：归一化成 actionToken 入站消息（chatId/userId/messageId/kind 还原）', async () => {
  const sdk = createHarness()
  const adapter = makeChannel(sdk)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    emitEvent(sdk, 'card.action.trigger', {
      operator: { open_id: USER_OPEN_ID },
      action: { value: { token: 'tok_approve', group: true }, tag: 'button' },
      context: { open_chat_id: 'oc_group_1', open_message_id: 'om_card' },
    })
    await waitFor(() => seen.length === 1, '按钮回调')
    const msg = seen[0]
    assert.equal(msg.actionToken, 'tok_approve')
    assert.equal(msg.text, '')
    assert.equal(msg.chatId, 'oc_group_1')
    assert.equal(msg.messageId, 'om_card')
    assert.equal(msg.userId, USER_OPEN_ID)
    assert.equal(msg.kind, 'group')
    assert.equal(msg.addressed, true)
  } finally {
    await adapter.stop()
  }
})

test('addStatusReaction：处理中 / 完成 / 失败用对应表情；失败只记日志不抛', async () => {
  const sdk = createHarness()
  const logs = []
  const adapter = makeChannel(sdk, { log: (line) => logs.push(line) })
  try {
    await adapter.start()
    await adapter.addStatusReaction({ chatId: 'oc_dm', messageId: 'om_1' }, 'processing')
    assert.equal(sdk.__calls.reactions[0].path.message_id, 'om_1')
    assert.equal(sdk.__calls.reactions[0].data.reaction_type.emoji_type, 'OnIt')
    await adapter.addStatusReaction({ chatId: 'oc_dm', messageId: 'om_1' }, 'success')
    assert.equal(sdk.__calls.reactions[1].data.reaction_type.emoji_type, 'DONE')
    await adapter.addStatusReaction({ chatId: 'oc_dm', messageId: 'om_1' }, 'error')
    assert.equal(sdk.__calls.reactions[2].data.reaction_type.emoji_type, 'ERROR')

    sdk.__state.reaction = async () => { throw apiError(400, 230001, 'reaction rejected') }
    await adapter.addStatusReaction({ chatId: 'oc_dm', messageId: 'om_1' }, 'processing')
    assert.ok(logs.some((line) => line.includes('状态表情失败')))
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 诊断

test('probe：未启动时只读校验凭据 / bot，连接项 unverified；建立了长连接才 passed', async () => {
  const sdk = createHarness()
  const adapter = makeChannel(sdk)
  const [credentials, bot, connection] = await adapter.probe()
  assert.equal(credentials.id, 'credentials')
  assert.equal(credentials.status, 'passed')
  assert.equal(bot.id, 'bot')
  assert.equal(bot.status, 'passed')
  assert.equal(connection.id, 'long-connection')
  assert.equal(connection.status, 'unverified')
  assert.equal(connection.reason, 'not-started')
  assert.equal(sdk.__calls.wsStarts, 0)
  assert.equal(sdk.__calls.messages.length, 0)

  try {
    await adapter.start()
    const checks = await adapter.probe()
    assert.equal(checks[2].status, 'passed')
    assert.equal(sdk.__calls.wsStarts, 1)
  } finally {
    await adapter.stop()
  }

  // 预取消的 signal：不触网，全部 unverified
  const controller = new AbortController()
  controller.abort()
  const aborted = await makeChannel(createHarness()).probe(controller.signal)
  assert.equal(aborted[0].reason, 'aborted')
  assert.equal(aborted[1].reason, 'aborted')
  assert.equal(aborted[2].status, 'unverified')

  // 凭据失败：credentials failed，bot unverified
  const bad = makeChannel(createHarness({ token: { code: 10003, msg: 'invalid param' } }))
  const badChecks = await bad.probe()
  assert.equal(badChecks[0].status, 'failed')
  assert.equal(badChecks[1].status, 'unverified')
  assert.equal(badChecks[1].reason, 'credentials-unavailable')
})

// ---------------------------------------------------------------- SDK 缺包

let sdkInstalled = true
try {
  await import('@larksuiteoapi/node-sdk')
} catch {
  sdkInstalled = false
}

test('缺少可选依赖 @larksuiteoapi/node-sdk 时给出清晰错误', { skip: sdkInstalled ? '本机已安装该 SDK，跳过' : false }, async () => {
  const adapter = createFeishuChannel({
    accountId: 'feishu_nosdk',
    config: { appId: APP_ID, appSecret: APP_SECRET },
    log: () => {},
  })
  await assert.rejects(adapter.start(), /请安装可选依赖 @larksuiteoapi\/node-sdk/)
  assert.match(adapter.status(), /^错误：/)
})
