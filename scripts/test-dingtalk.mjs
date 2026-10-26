// dsh-im · 钉钉渠道适配器离线测试（node --test，全程不触网）
//
// 假 sdk（DWClient）+ 假 fetch 模拟钉钉 OpenAPI / sessionWebhook / 媒体下载：
// 不读真实凭据、不建真实 WebSocket、不访问 dingtalk.com。
// 运行：node --test scripts/test-dingtalk.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  DeliveryRejected,
  MAX_INPUT_FILES_BYTES,
  MAX_INPUT_IMAGES,
  assertAdapter,
} from '../lib/channels/contract.js'
import { createDingtalkChannel } from '../lib/channels/dingtalk.js'

// 假凭据 / 假 token（一眼可辨的测试值）；测试会断言它们不出现在日志 / 错误 / status / probe 里。
const CLIENT_ID = 'ding_test_client_id_not_real'
const CLIENT_SECRET = 'TEST-DINGTALK-SECRET-NOT-A-REAL-ONE'
const ACCESS_TOKEN = 'test-access-token-not-real'
const WEBHOOK_URL = 'https://example.invalid/webhook/robot?access_token=TEST-WEBHOOK-TOKEN&timestamp=1&sign=FAKE'
const DOWNLOAD_URL = 'https://example.invalid/media/file-1'
const API = 'https://api.dingtalk.com'

const PNG_BYTES = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
const NOT_IMAGE_BYTES = new TextEncoder().encode('definitely not an image')
const FILE_BYTES = new TextEncoder().encode('%PDF-1.7 fake document')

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

function response (data, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    json: async () => data,
    arrayBuffer: async () => new ArrayBuffer(0),
  }
}

function bytesResponse (bytes, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    json: async () => ({}),
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  }
}

function reply (spec) {
  if (typeof spec === 'function') return spec()
  // 已经是伪造的 Response（带 status/json）时直接使用，不要二次包装
  if (spec && typeof spec === 'object' && typeof spec.json === 'function' && typeof spec.status === 'number') return spec
  return response(spec)
}

/**
 * 假 SDK + 假 fetch 的测试夹具。
 * state.* 可被单个测试覆盖：token / download / mediaBytes / webhook / cardCreate / cardDeliver /
 * active / emotion / connected / connectError。
 */
function createHarness (overrides = {}) {
  const calls = {
    clientParams: [],
    listeners: [],
    connects: 0,
    disconnects: 0,
    acks: [],
    requests: [],
    webhookPosts: [],
    activeSends: [],
    cards: [],
    uploads: [],
  }
  const state = {
    connected: true,
    connectError: null,
    token: { accessToken: ACCESS_TOKEN, expireIn: 7200 },
    download: { downloadUrl: DOWNLOAD_URL },
    mediaBytes: PNG_BYTES,
    webhook: { errcode: 0, errmsg: 'ok' },
    cardCreate: {},
    cardDeliver: {},
    active: { processQueryKey: 'pq_test' },
    upload: { errcode: 0, errmsg: 'ok', media_id: 'media_id_test' },
    emotion: { success: true },
    ...overrides,
  }
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    const record = {
      url: href,
      method: init.method || 'GET',
      headers: init.headers || {},
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    }
    calls.requests.push(record)
    if (href === `${API}/v1.0/oauth2/accessToken`) return reply(state.token)
    if (href.startsWith('https://oapi.dingtalk.com/media/upload')) {
      // 趁临时文件还在，立刻把 multipart 里的 media 读出来（sendFile 返回后文件已被清理）
      const record = { url: href, headers: init.headers || {}, body: init.body }
      if (init.body instanceof FormData) {
        const media = init.body.get('media')
        if (media && typeof media.arrayBuffer === 'function') {
          record.mediaName = media.name
          record.mediaBytes = new Uint8Array(await media.arrayBuffer())
        }
      }
      calls.uploads.push(record)
      return reply(state.upload)
    }
    if (href === `${API}/v1.0/robot/messageFiles/download`) return reply(state.download)
    if (href === DOWNLOAD_URL) {
      const bytes = typeof state.mediaBytes === 'function' ? state.mediaBytes() : state.mediaBytes
      return bytesResponse(bytes, 200, state.mediaHeaders || {})
    }
    if (href.startsWith('https://example.invalid/webhook/')) {
      calls.webhookPosts.push(record)
      return reply(state.webhook)
    }
    if (href === `${API}/v1.0/card/instances`) {
      calls.cards.push(record)
      return reply(state.cardCreate)
    }
    if (href === `${API}/v1.0/card/instances/deliver`) {
      calls.cards.push(record)
      return reply(state.cardDeliver)
    }
    if (href === `${API}/v1.0/robot/oToMessages/batchSend` || href === `${API}/v1.0/robot/groupMessages/send`) {
      calls.activeSends.push(record)
      return reply(state.active)
    }
    if (href === `${API}/v1.0/robot/emotion/reply`) return reply(state.emotion)
    throw new Error(`未预期的 fetch：${href}`)
  }

  class DWClient {
    constructor (opts) {
      calls.clientParams.push(opts)
      this.connected = false
      this.registered = false
    }

    registerCallbackListener (topic, callback) {
      calls.listeners.push({ topic, callback })
      return this
    }

    async connect () {
      calls.connects += 1
      if (state.connectError) throw state.connectError
      this.connected = state.connected
      this.registered = state.connected
    }

    disconnect () {
      calls.disconnects += 1
      this.connected = false
      this.registered = false
    }

    socketCallBackResponse (id, data) {
      calls.acks.push({ id, data })
    }
  }

  const sdk = { DWClient, TOPIC_ROBOT: '/v1.0/im/bot/messages/get', TOPIC_CARD: '/v1.0/card/instances/callback' }
  let streamCounter = 0

  function listener (topic) {
    const found = calls.listeners.find((item) => item.topic === topic)
    assert.ok(found, `未注册回调：${topic}`)
    return found.callback
  }

  function emitRobot (payload) {
    streamCounter += 1
    listener(sdk.TOPIC_ROBOT)({ headers: { messageId: `robot_${streamCounter}`, topic: sdk.TOPIC_ROBOT }, data: JSON.stringify(payload) })
  }

  function emitCard (payload) {
    streamCounter += 1
    listener(sdk.TOPIC_CARD)({ headers: { messageId: `card_${streamCounter}`, topic: sdk.TOPIC_CARD }, data: JSON.stringify(payload) })
  }

  return { sdk, fetchImpl, calls, state, emitRobot, emitCard, listener }
}

function makeChannel (harness, options = {}) {
  return createDingtalkChannel({
    accountId: 'dingtalk_test0001',
    label: options.label === undefined ? '测试钉钉' : options.label,
    config: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, ...(options.config || {}) },
    log: options.log,
    tmpDir: options.tmpDir,
    sdk: harness.sdk,
    fetchImpl: harness.fetchImpl,
  })
}

function dmPayload (opts = {}) {
  const { text = '你好', messageId = 'msg_dm_1', staffId = 'staff_001', ...rest } = opts
  return {
    msgtype: 'text',
    text: { content: text },
    msgId: messageId,
    senderStaffId: staffId,
    senderId: `sid_${staffId}`,
    conversationType: '1',
    sessionWebhook: WEBHOOK_URL,
    sessionWebhookExpiredTime: Date.now() + 3_600_000,
    ...rest,
  }
}

function groupPayload (opts = {}) {
  const { text = '@机器人 你好', messageId = 'msg_group_1', staffId = 'staff_002', ...rest } = opts
  return {
    msgtype: 'text',
    text: { content: text },
    msgId: messageId,
    senderStaffId: staffId,
    senderId: `sid_${staffId}`,
    conversationType: '2',
    conversationId: 'cid_group_001',
    sessionWebhook: WEBHOOK_URL,
    sessionWebhookExpiredTime: Date.now() + 3_600_000,
    ...rest,
  }
}


// ---------------------------------------------------------------- 契约与工厂

test('契约：字段齐全、默认 label 取 registry；缺 clientId / clientSecret 创建即失败', () => {
  const adapter = makeChannel(createHarness())
  assert.doesNotThrow(() => assertAdapter(adapter))
  assert.equal(adapter.id, 'dingtalk_test0001')
  assert.equal(adapter.platform, 'dingtalk')
  assert.equal(adapter.label, '测试钉钉')
  assert.equal(adapter.maxMessageLength, 4000)
  assert.equal(adapter.status(), '未启动')
  assert.equal(adapter.canDeliverDeferred(), false)
  assert.equal(typeof adapter.probe, 'function')
  assert.equal(typeof adapter.sendChoices, 'function')
  assert.equal(typeof adapter.addStatusReaction, 'function')
  assert.equal(makeChannel(createHarness(), { label: '' }).label, '钉钉')

  assert.throws(() => createDingtalkChannel({ config: { clientSecret: CLIENT_SECRET } }), /clientId/i)
  assert.throws(() => createDingtalkChannel({ config: { clientId: CLIENT_ID } }), /clientSecret/i)
  assert.throws(() => createDingtalkChannel(), /clientId/i)
})

// ---------------------------------------------------------------- 生命周期

test('start 幂等：只换一次 token、只连一次、注册 robot+card；stop 幂等且可重启', async () => {
  const h = createHarness()
  const adapter = makeChannel(h)
  try {
    await Promise.all([adapter.start(), adapter.start()])
    assert.equal(adapter.status(), 'Stream 已连接')
    assert.equal(adapter.canDeliverDeferred(), true)
    assert.equal(h.calls.clientParams.length, 1)
    assert.equal(h.calls.clientParams[0].clientId, CLIENT_ID)
    assert.equal(h.calls.clientParams[0].autoReconnect, true)
    assert.equal(h.calls.connects, 1)
    assert.deepEqual(h.calls.listeners.map((item) => item.topic), ['/v1.0/im/bot/messages/get', '/v1.0/card/instances/callback'])
    assert.equal(h.calls.requests.filter((item) => item.url === `${API}/v1.0/oauth2/accessToken`).length, 1)
    assert.equal(h.calls.requests[0].body.appKey, CLIENT_ID)
    assert.equal(h.calls.requests[0].body.appSecret, CLIENT_SECRET) // 只在内存里交给钉钉

    await adapter.start() // 已运行：不重复建连
    assert.equal(h.calls.connects, 1)

    const checks = await adapter.probe()
    assert.deepEqual(checks.map((check) => check.id), ['credentials', 'bot', 'stream'])
    assert.deepEqual(checks.map((check) => check.status), ['passed', 'passed', 'passed'])
    assert.equal(h.calls.connects, 1)

    await adapter.stop()
    assert.equal(adapter.status(), '已停止')
    assert.equal(adapter.canDeliverDeferred(), false)
    assert.equal(h.calls.disconnects, 1)
    await adapter.stop()
    assert.equal(h.calls.disconnects, 1)

    await adapter.start()
    assert.equal(adapter.status(), 'Stream 已连接')
    assert.equal(h.calls.connects, 2)
  } finally {
    await adapter.stop()
  }
})

test('start 失败：连接抛错 / 未真正连上都让 start 失败并断开；token 失败也失败', async () => {
  // connect() 抛错
  const failing = createHarness({ connectError: new Error('get endpoint failed') })
  const adapter1 = makeChannel(failing)
  await assert.rejects(adapter1.start(), /get endpoint failed/)
  assert.match(adapter1.status(), /^错误：/)
  assert.equal(adapter1.canDeliverDeferred(), false)

  // autoReconnect 下 connect() 会吞错：connected=false 时必须视为启动失败
  const silent = createHarness({ connected: false })
  const adapter2 = makeChannel(silent)
  await assert.rejects(adapter2.start(), /Stream 连接失败/)
  assert.equal(adapter2.status(), '错误：钉钉 Stream 连接失败')
  assert.equal(silent.calls.disconnects, 1)

  // token 换取失败
  const badToken = createHarness({ token: response({ code: 'InvalidAuthentication', message: 'bad app secret' }, 400) })
  const adapter3 = makeChannel(badToken)
  await assert.rejects(adapter3.start(), /oauth2\/accessToken|失败/)
  assert.equal(badToken.calls.connects, 0)
})

// ---------------------------------------------------------------- 入站

test('入站 text：私聊 chatId=发送人、群聊 chatId=conversationId，addressed 恒 true，并 ACK', async () => {
  const h = createHarness()
  const adapter = makeChannel(h)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    h.emitRobot(dmPayload({ text: '私聊你好', messageId: 'msg_dm_1' }))
    h.emitRobot(groupPayload({ text: '@机器人 群聊' }))
    // 不支持的类型直接忽略
    h.emitRobot({ ...dmPayload(), msgtype: 'audio', text: undefined, content: { downloadCode: 'x' } })
    await waitFor(() => seen.length === 2, '两条消息')
    await tick(20)
    assert.equal(seen.length, 2)

    const [dm, group] = seen
    assert.equal(dm.chatId, 'staff_001')
    assert.equal(dm.userId, 'staff_001')
    assert.equal(dm.kind, 'dm')
    assert.equal(dm.addressed, true)
    assert.equal(dm.text, '私聊你好')
    assert.equal(dm.messageId, 'msg_dm_1')
    assert.equal(dm.context.messageType, 'text')

    assert.equal(group.chatId, 'cid_group_001')
    assert.equal(group.userId, 'staff_002')
    assert.equal(group.kind, 'group')
    assert.equal(group.addressed, true)
    assert.equal(group.messageId, 'msg_group_1')
    assert.equal(group.context.conversationId, 'cid_group_001')

    assert.ok(h.calls.acks.length >= 3, '每条回调都要 ACK')
    assert.equal(h.calls.acks[0].id, 'robot_1')
  } finally {
    await adapter.stop()
  }
})

test('入站 richText：文本按行拼接、图片下载（≤4 张 / 魔数校验 / access token 走 header）', async () => {
  const h = createHarness()
  const adapter = makeChannel(h)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    h.emitRobot(groupPayload({
      msgtype: 'richText',
      text: undefined,
      content: {
        richText: [
          { type: 'text', text: '第一段' },
          { type: 'picture', downloadCode: 'code_1' },
          { type: 'text', text: '第二段' },
        ],
      },
    }))
    await waitFor(() => seen.length === 1, '富文本消息')
    const msg = seen[0]
    assert.equal(msg.text, '第一段\n第二段')
    assert.equal(msg.media.length, 1)
    assert.equal(msg.media[0].kind, 'image')
    assert.equal(msg.media[0].mediaType, 'image/png')
    assert.ok(msg.media[0].data instanceof Uint8Array)

    const downloadCall = h.calls.requests.find((item) => item.url === `${API}/v1.0/robot/messageFiles/download`)
    assert.equal(downloadCall.body.robotCode, CLIENT_ID)
    assert.equal(downloadCall.body.downloadCode, 'code_1')
    assert.equal(downloadCall.headers['x-acs-dingtalk-access-token'], ACCESS_TOKEN)
  } finally {
    await adapter.stop()
  }
})

test('入站 picture：格式不符时回提示、不投递空消息；file 下载后 name 只留 basename', async () => {
  const h = createHarness()
  const adapter = makeChannel(h)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    // 坏图：回提示，不投递
    h.state.mediaBytes = NOT_IMAGE_BYTES
    h.emitRobot(groupPayload({ msgtype: 'picture', text: undefined, content: { downloadCode: 'bad_img' } }))
    await waitFor(() => h.calls.webhookPosts.length >= 1, '坏图提示')
    const hint = h.calls.webhookPosts[0].body
    assert.ok(JSON.stringify(hint).includes('图片'))
    assert.equal(seen.length, 0)

    // 文件：正常下载
    h.state.mediaBytes = FILE_BYTES
    h.emitRobot(dmPayload({
      msgtype: 'file',
      text: undefined,
      content: { downloadCode: 'file_code', fileName: '../../etc/report.pdf', fileSize: FILE_BYTES.length },
    }))
    await waitFor(() => seen.length === 1, '文件消息')
    assert.equal(seen[0].text, '')
    assert.equal(seen[0].media.length, 1)
    assert.equal(seen[0].media[0].kind, 'file')
    assert.equal(seen[0].media[0].name, 'report.pdf')
    assert.deepEqual([...seen[0].media[0].data], [...FILE_BYTES])

    // 文件超过 20MB：按 fileSize 提前拒绝，只回提示
    h.emitRobot(dmPayload({
      msgtype: 'file',
      text: undefined,
      content: { downloadCode: 'big_file', fileName: 'big.zip', fileSize: MAX_INPUT_FILES_BYTES + 1 },
    }))
    await waitFor(() => h.calls.webhookPosts.length >= 2, '超限提示')
    assert.match(JSON.stringify(h.calls.webhookPosts.at(-1).body), /20 MB/)
    assert.equal(seen.length, 1)
  } finally {
    await adapter.stop()
  }
})

test('入站图片超过 4 张：只保留前 4 张并提示', async () => {
  const h = createHarness()
  const adapter = makeChannel(h)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    const richText = Array.from({ length: MAX_INPUT_IMAGES + 1 }, (_, index) => ({ type: 'picture', downloadCode: `code_${index}` }))
    h.emitRobot(groupPayload({ msgtype: 'richText', text: undefined, content: { richText } }))
    await waitFor(() => seen.length === 1, '多图消息')
    assert.equal(seen[0].media.length, MAX_INPUT_IMAGES)
    await waitFor(() => h.calls.webhookPosts.some((post) => JSON.stringify(post.body).includes('最多接收')), '数量上限提示')
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 发送

test('send：有 sessionWebhook 时优先 markdown；被明确拒收降级纯文本；无 webhook 走主动发送', async () => {
  const h = createHarness()
  const adapter = makeChannel(h)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    h.emitRobot(groupPayload())
    await waitFor(() => seen.length === 1, '记录会话目标')

    // 1) markdown 成功
    await adapter.send('cid_group_001', '**hello**')
    let post = h.calls.webhookPosts.at(-1)
    assert.equal(post.body.msgtype, 'markdown')
    assert.equal(post.body.markdown.text, '**hello**')
    assert.ok(post.body.markdown.title)

    // 2) markdown 被拒（errcode != 0）→ 降级纯文本
    let webhookCalls = 0
    h.state.webhook = () => {
      webhookCalls += 1
      return webhookCalls === 1
        ? response({ errcode: 40035, errmsg: 'bad markdown' })
        : response({ errcode: 0, errmsg: 'ok' })
    }
    await adapter.send('cid_group_001', '正文别丢')
    const posts = h.calls.webhookPosts.slice(-2)
    assert.equal(posts[0].body.msgtype, 'markdown')
    assert.equal(posts[1].body.msgtype, 'text')
    assert.equal(posts[1].body.text.content, '正文别丢')

    // 3) 没有 webhook（新会话只收到过无 webhook 的消息）→ 主动发送 API
    h.emitRobot({
      msgtype: 'text', text: { content: 'hi' }, msgId: 'msg_no_hook',
      senderStaffId: 'staff_003', conversationType: '1',
    })
    await waitFor(() => seen.length === 2, '记录无 webhook 会话目标')
    await adapter.send('staff_003', '主动发送')
    const active = h.calls.activeSends.at(-1)
    assert.equal(active.body.robotCode, CLIENT_ID)
    assert.deepEqual(active.body.userIds, ['staff_003'])
    assert.equal(active.body.msgKey, 'sampleMarkdown')
    assert.equal(active.headers['x-acs-dingtalk-access-token'], ACCESS_TOKEN)

    // 4) 主动 markdown 被拒 → 降级 sampleText
    h.state.active = (() => {
      let n = 0
      return () => {
        n += 1
        return n === 1 ? response({ code: 'InvalidParameter', message: 'bad markdown' }, 400) : response({ processQueryKey: 'pq' })
      }
    })()
    await adapter.send('staff_003', '纯文本兜底')
    const activePosts = h.calls.activeSends.slice(-2)
    assert.equal(activePosts[0].body.msgKey, 'sampleMarkdown')
    assert.equal(activePosts[1].body.msgKey, 'sampleText')
    assert.equal(JSON.parse(activePosts[1].body.msgParam).content, '纯文本兜底')
  } finally {
    await adapter.stop()
  }
})

test('send 错误分类：429 → DeliveryRejected（带 retryAfterMs），403 → DeliveryRejected，网络/5xx → 送达未知', async () => {
  const h = createHarness()
  const adapter = makeChannel(h)
  try {
    await adapter.start()
    h.emitRobot(groupPayload())
    await tick(20)

    h.state.webhook = () => response({ errcode: 130101, errmsg: 'send too fast' }, 200)
    await assert.rejects(adapter.send('cid_group_001', 'hi'), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      return true
    })

    h.state.webhook = () => response({ errcode: 500, errmsg: 'unknown' }, 429, { 'retry-after': '3' })
    await assert.rejects(adapter.send('cid_group_001', 'hi'), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      assert.equal(error.retryAfterMs, 3000)
      return true
    })

    // 5xx：送达未知，且不是 DeliveryRejected
    h.state.webhook = () => response({ errcode: 500, errmsg: 'internal' }, 500)
    await assert.rejects(adapter.send('cid_group_001', 'hi'), (error) => {
      assert.equal(error instanceof DeliveryRejected, false)
      assert.match(error.message, /送达未知/)
      return true
    })

    // 网络错误（错误文本里故意带 clientSecret）：普通 Error 且脱敏
    h.state.webhook = () => { const error = new Error(`socket hang up (${CLIENT_SECRET})`); throw error }
    await assert.rejects(adapter.send('cid_group_001', 'hi'), (error) => {
      assert.equal(error instanceof DeliveryRejected, false)
      assert.ok(!error.message.includes(CLIENT_SECRET))
      return true
    })

    // 没有任何会话目标：普通 Error，不发请求
    const before = h.calls.requests.length
    await assert.rejects(adapter.send('unknown_chat', 'hi'))
    assert.equal(h.calls.requests.length, before)
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 卡片与状态表情

test('sendChoices：发互动卡片（按钮 id=token + request），回调归一化成 actionToken，伪造令牌忽略', async () => {
  const h = createHarness()
  const adapter = makeChannel(h)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    h.emitRobot(groupPayload())
    await tick(20)

    await adapter.sendChoices('cid_group_001', '请选择', [
      { label: '批准', token: 'tok_approve' },
      { label: '拒绝', token: 'tok_deny' },
    ])
    const create = h.calls.cards.find((item) => item.url === `${API}/v1.0/card/instances`)
    assert.ok(create)
    assert.ok(create.body.outTrackId.startsWith('dsh_'))
    assert.equal(create.body.callbackType, 'STREAM')
    assert.equal(create.body.cardTemplateId, '382e4302-551d-4880-bf29-a30acfab2e71.schema')
    const cardParams = create.body.cardData.cardParamMap
    assert.equal(cardParams.staticMsgContent, '请选择')
    const flow = JSON.parse(cardParams.sys_full_json_obj)
    assert.deepEqual(flow.msgButtons.map((button) => button.id), ['tok_approve', 'tok_deny'])
    assert.equal(flow.msgButtons[0].request, true)
    assert.equal(flow.msgButtons[0].text, '批准')
    const deliver = h.calls.cards.find((item) => item.url === `${API}/v1.0/card/instances/deliver`)
    assert.equal(deliver.body.openSpaceId, 'dtv1.card//IM_GROUP.cid_group_001')
    assert.equal(deliver.body.imGroupOpenDeliverModel.robotCode, CLIENT_ID)

    const outTrackId = create.body.outTrackId
    // 伪造令牌：不派发
    h.emitCard({
      type: 'actionCallback',
      userIdType: 1,
      outTrackId,
      userId: 'staff_002',
      content: JSON.stringify({ cardPrivateData: { actionIds: ['tok_forged'] } }),
    })
    await tick(30)
    assert.equal(seen.length, 1, '伪造令牌不能触发 handler')

    // 合法点击
    h.emitCard({
      type: 'actionCallback',
      userIdType: 1,
      outTrackId,
      userId: 'staff_002',
      content: JSON.stringify({ cardPrivateData: { actionIds: ['tok_approve'] } }),
    })
    await waitFor(() => seen.length === 2, '按钮回调')
    const callback = seen[1]
    assert.equal(callback.actionToken, 'tok_approve')
    assert.equal(callback.text, '')
    assert.equal(callback.chatId, 'cid_group_001')
    assert.equal(callback.userId, 'staff_002')
    assert.equal(callback.kind, 'group')
    assert.equal(callback.addressed, true)
    assert.ok(h.calls.acks.length >= 3)
  } finally {
    await adapter.stop()
  }
})

test('sendChoices：卡片被明确拒收时降级文字编号；线上限流 / 网络失败不降级', async () => {
  const h = createHarness()
  const adapter = makeChannel(h)
  try {
    await adapter.start()
    h.emitRobot(groupPayload())
    await tick(20)

    // 卡片创建被拒 → 文字编号
    h.state.cardCreate = response({ code: 'InvalidParameter', message: 'bad card' }, 400)
    await adapter.sendChoices('cid_group_001', '请选择', [{ label: '批准', token: 'tok_a' }])
    const fallback = h.calls.webhookPosts.at(-1).body
    assert.equal(fallback.msgtype, 'markdown')
    assert.match(fallback.markdown.text, /1\. 批准/)
    assert.match(fallback.markdown.text, /回复序号/)

    // 卡片创建 429 → DeliveryRejected，不降级
    const beforePosts = h.calls.webhookPosts.length
    h.state.cardCreate = response({ code: 'Throttling', message: 'too many' }, 429, { 'retry-after': '2' })
    await assert.rejects(adapter.sendChoices('cid_group_001', '请选择', [{ label: '批准', token: 'tok_a' }]), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      assert.equal(error.retryAfterMs, 2000)
      return true
    })
    assert.equal(h.calls.webhookPosts.length, beforePosts)

    // 卡片网络失败 → 普通 Error，不降级
    h.state.cardCreate = () => { throw new Error('ECONNRESET') }
    await assert.rejects(adapter.sendChoices('cid_group_001', '请选择', [{ label: '批准', token: 'tok_a' }]), (error) => {
      assert.equal(error instanceof DeliveryRejected, false)
      return true
    })
    assert.equal(h.calls.webhookPosts.length, beforePosts)
  } finally {
    await adapter.stop()
  }
})

test('addStatusReaction：原消息表情回执；失败只记日志不抛', async () => {
  const h = createHarness()
  const logs = []
  const adapter = makeChannel(h, { log: (line) => logs.push(line) })
  try {
    await adapter.start()
    h.emitRobot(groupPayload())
    await tick(20)
    const anchor = { chatId: 'cid_group_001', messageId: 'msg_group_1', context: { conversationId: 'cid_group_001' } }

    await adapter.addStatusReaction(anchor, 'processing')
    const replyCall = h.calls.requests.filter((item) => item.url === `${API}/v1.0/robot/emotion/reply`).at(-1)
    assert.equal(replyCall.body.openMsgId, 'msg_group_1')
    assert.equal(replyCall.body.openConversationId, 'cid_group_001')
    assert.equal(replyCall.body.textEmotion.text, '处理中')
    assert.equal(replyCall.headers['x-acs-dingtalk-access-token'], ACCESS_TOKEN)

    await adapter.addStatusReaction(anchor, 'success')
    assert.equal(h.calls.requests.filter((item) => item.url === `${API}/v1.0/robot/emotion/reply`).at(-1).body.textEmotion.text, '完成')

    h.state.emotion = response({ success: false }, 400)
    await adapter.addStatusReaction(anchor, 'error')
    assert.ok(logs.some((line) => line.includes('状态表情失败')))

    // 缺 messageId / conversationId 时静默跳过
    await adapter.addStatusReaction({ chatId: 'cid_group_001' }, 'processing')
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- 诊断与安全

test('probe：只读校验 token / 身份 + 本地 Stream 状态；不建连接不发消息', async () => {
  const h = createHarness()
  const adapter = makeChannel(h)
  const checks = await adapter.probe()
  assert.deepEqual(checks.map((check) => check.id), ['credentials', 'bot', 'stream'])
  assert.deepEqual(checks.map((check) => check.status), ['passed', 'passed', 'unverified'])
  assert.equal(checks[2].reason, 'not-started')
  assert.equal(h.calls.connects, 0)
  assert.equal(h.calls.webhookPosts.length, 0)
  assert.equal(h.calls.activeSends.length, 0)

  try {
    await adapter.start()
    const after = await adapter.probe()
    assert.equal(after[2].status, 'passed')
    assert.equal(h.calls.connects, 1)
  } finally {
    await adapter.stop()
  }

  // 预取消的 signal：不触网
  const controller = new AbortController()
  controller.abort()
  const aborted = await makeChannel(createHarness()).probe(controller.signal)
  assert.equal(aborted[0].reason, 'aborted')
  assert.equal(aborted[2].status, 'unverified')

  // token 失败 → credentials failed，bot unverified
  const bad = makeChannel(createHarness({ token: response({ code: 'InvalidAuthentication' }, 403) }))
  const badChecks = await bad.probe()
  assert.equal(badChecks[0].status, 'failed')
  assert.equal(badChecks[0].reason, 'forbidden')
  assert.equal(badChecks[1].reason, 'credentials-unavailable')
})

test('安全：clientSecret / access token / sessionWebhook 不出现在日志、错误、status、probe 里', async () => {
  const logs = []
  const h = createHarness()
  // token 响应故意回显 secret 与 token，验证脱敏兜底
  h.state.token = response({ code: 'InvalidAuthentication', message: `bad secret ${CLIENT_SECRET} ${ACCESS_TOKEN}` }, 400)
  const adapter = makeChannel(h, { log: (line) => logs.push(line) })
  await assert.rejects(adapter.start(), (error) => {
    assert.ok(!error.message.includes(CLIENT_SECRET))
    assert.ok(!error.message.includes(ACCESS_TOKEN))
    return true
  })
  assert.ok(!adapter.status().includes(CLIENT_SECRET))
  assert.ok(logs.every((line) => !line.includes(CLIENT_SECRET) && !line.includes(ACCESS_TOKEN)))

  const checks = await adapter.probe()
  const dump = JSON.stringify(checks)
  assert.ok(!dump.includes(CLIENT_SECRET))
  assert.ok(!dump.includes(ACCESS_TOKEN))

  // 入站后 webhook URL（含 access_token 查询参数）不能进日志/status
  const webhookHarness = createHarness()
  const webhookAdapter = makeChannel(webhookHarness, { log: (line) => logs.push(line) })
  try {
    await webhookAdapter.start()
    webhookHarness.emitRobot(groupPayload())
    await tick(30)
    assert.ok(logs.every((line) => !line.includes('TEST-WEBHOOK-TOKEN')))
    assert.ok(!webhookAdapter.status().includes('TEST-WEBHOOK-TOKEN'))
  } finally {
    await webhookAdapter.stop()
  }
})

// ---------------------------------------------------------------- 出站文件

function tempBase () {
  return mkdtempSync(join(tmpdir(), 'dsh-dingtalk-test-'))
}

test('sendFile：写临时文件(0600) → media/upload 换 media_id → 主动发送 sampleFile；用完清理', async () => {
  const base = tempBase()
  const h = createHarness()
  const adapter = makeChannel(h, { tmpDir: base })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    h.emitRobot(groupPayload())
    await waitFor(() => seen.length === 1, '会话目标')

    await adapter.sendFile('cid_group_001', { name: '../../etc/report.pdf', data: FILE_BYTES })

    // 1) 上传：multipart media 字段，文件名已 basename 化
    assert.equal(h.calls.uploads.length, 1)
    const upload = h.calls.uploads[0]
    assert.match(upload.url, /^https:\/\/oapi\.dingtalk\.com\/media\/upload\?access_token=/)
    assert.match(upload.url, /type=file/)
    assert.ok(upload.body instanceof FormData)
    assert.equal(upload.mediaName, 'report.pdf')
    assert.deepEqual([...upload.mediaBytes], [...FILE_BYTES])

    // 2) 发送：sampleFile + msgParam(mediaId/fileName/fileType)
    const sent = h.calls.activeSends.at(-1)
    assert.equal(sent.url, `${API}/v1.0/robot/groupMessages/send`)
    assert.equal(sent.body.robotCode, CLIENT_ID)
    assert.equal(sent.body.msgKey, 'sampleFile')
    assert.equal(sent.body.openConversationId, 'cid_group_001')
    assert.deepEqual(JSON.parse(sent.body.msgParam), {
      mediaId: 'media_id_test',
      fileName: 'report.pdf',
      fileType: 'pdf',
    })
    assert.equal(sent.headers['x-acs-dingtalk-access-token'], ACCESS_TOKEN)

    // 3) 临时目录清理干净
    assert.deepEqual(readdirSync(base), [])
  } finally {
    await adapter.stop()
    rmSync(base, { recursive: true, force: true })
  }
})

test('sendFile：私聊走 oToMessages/batchSend，无扩展名文件 fileType 为空串', async () => {
  const base = tempBase()
  const h = createHarness()
  const adapter = makeChannel(h, { tmpDir: base })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    h.emitRobot(dmPayload())
    await waitFor(() => seen.length === 1, '私聊会话目标')
    await adapter.sendFile('staff_001', { name: 'README', data: new Uint8Array([1, 2, 3]) })
    const sent = h.calls.activeSends.at(-1)
    assert.equal(sent.url, `${API}/v1.0/robot/oToMessages/batchSend`)
    assert.deepEqual(sent.body.userIds, ['staff_001'])
    assert.equal(JSON.parse(sent.body.msgParam).fileName, 'README')
    assert.equal(JSON.parse(sent.body.msgParam).fileType, '')
    assert.deepEqual(readdirSync(base), [])
  } finally {
    await adapter.stop()
    rmSync(base, { recursive: true, force: true })
  }
})

test('sendFile：超过 20MB / 空文件 / 无会话目标都在本地拒绝且不发请求', async () => {
  const base = tempBase()
  const h = createHarness()
  const adapter = makeChannel(h, { tmpDir: base })
  try {
    await adapter.start()
    await assert.rejects(adapter.sendFile('staff_001', { name: 'big.bin', data: new Uint8Array(MAX_INPUT_FILES_BYTES + 1) }), /20 MB/)
    await assert.rejects(adapter.sendFile('staff_001', { name: 'empty.bin', data: new Uint8Array(0) }), /文件内容为空/)
    await assert.rejects(adapter.sendFile('', { name: 'a.bin', data: new Uint8Array([1]) }), /chatId 为空/)
    await assert.rejects(adapter.sendFile('staff_001', { name: 'a.bin', data: new Uint8Array([1]) }), /没有可用的会话目标/)
    assert.equal(h.calls.uploads.length, 0)
    assert.deepEqual(readdirSync(base), [])
  } finally {
    await adapter.stop()
    rmSync(base, { recursive: true, force: true })
  }
})

test('sendFile 错误分类：上传/发送的 400/403/429 → DeliveryRejected，5xx/网络 → 送达未知，临时文件都清理', async () => {
  const base = tempBase()
  const h = createHarness()
  const adapter = makeChannel(h, { tmpDir: base })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    h.emitRobot(groupPayload())
    await waitFor(() => seen.length === 1, '会话目标')
    const file = { name: 'a.txt', data: new Uint8Array([1, 2, 3]) }

    // 上传业务拒绝（errcode != 0）
    h.state.upload = { errcode: 40035, errmsg: 'invalid media' }
    await assert.rejects(adapter.sendFile('cid_group_001', file), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      return true
    })
    assert.deepEqual(readdirSync(base), [])

    // 上传 HTTP 429 + Retry-After
    h.state.upload = response({ errcode: 130101, errmsg: 'too many' }, 429, { 'retry-after': '2' })
    await assert.rejects(adapter.sendFile('cid_group_001', file), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      assert.equal(error.retryAfterMs, 2000)
      return true
    })
    assert.deepEqual(readdirSync(base), [])

    // 上传 5xx → 送达未知
    h.state.upload = response({ errcode: 500, errmsg: 'internal' }, 500)
    await assert.rejects(adapter.sendFile('cid_group_001', file), (error) => {
      assert.equal(error instanceof DeliveryRejected, false)
      assert.match(error.message, /送达未知/)
      return true
    })
    assert.deepEqual(readdirSync(base), [])

    // 上传网络错误：错误文本带 secret/token，必须脱敏
    h.state.upload = () => { throw new Error(`fetch failed ${CLIENT_SECRET} ${ACCESS_TOKEN}`) }
    await assert.rejects(adapter.sendFile('cid_group_001', file), (error) => {
      assert.equal(error instanceof DeliveryRejected, false)
      assert.ok(!error.message.includes(CLIENT_SECRET))
      assert.ok(!error.message.includes(ACCESS_TOKEN))
      const causeText = error.cause instanceof Error ? error.cause.message : ''
      assert.ok(!causeText.includes(CLIENT_SECRET) && !causeText.includes(ACCESS_TOKEN))
      return true
    })
    assert.deepEqual(readdirSync(base), [])

    // 上传成功、发送 403 → DeliveryRejected
    h.state.upload = { errcode: 0, media_id: 'media_id_test' }
    h.state.active = response({ code: 'Forbidden', message: 'no permission' }, 403)
    await assert.rejects(adapter.sendFile('cid_group_001', file), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      return true
    })
    assert.deepEqual(readdirSync(base), [])

    // 发送 429 → DeliveryRejected + retryAfterMs
    h.state.active = response({ code: 'Throttling', message: 'too many' }, 429, { 'retry-after': '3' })
    await assert.rejects(adapter.sendFile('cid_group_001', file), (error) => {
      assert.ok(error instanceof DeliveryRejected)
      assert.equal(error.retryAfterMs, 3000)
      return true
    })
    assert.deepEqual(readdirSync(base), [])

    // 发送 5xx → 送达未知
    h.state.active = response({ code: 'InternalError', message: 'oops' }, 500)
    await assert.rejects(adapter.sendFile('cid_group_001', file), (error) => {
      assert.equal(error instanceof DeliveryRejected, false)
      return true
    })
    assert.deepEqual(readdirSync(base), [])
  } finally {
    await adapter.stop()
    rmSync(base, { recursive: true, force: true })
  }
})

test('sendFile：signal 已取消时本地直接失败，不发请求且清理临时文件', async () => {
  const base = tempBase()
  const h = createHarness()
  const adapter = makeChannel(h, { tmpDir: base })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    h.emitRobot(groupPayload())
    await waitFor(() => seen.length === 1, '会话目标')
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(adapter.sendFile('cid_group_001', { name: 'a.txt', data: new Uint8Array([1]) }, controller.signal), /已取消/)
    assert.equal(h.calls.uploads.length, 0)
    assert.deepEqual(readdirSync(base), [])
  } finally {
    await adapter.stop()
    rmSync(base, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- SDK 缺包

let sdkInstalled = true
try {
  await import('dingtalk-stream')
} catch {
  sdkInstalled = false
}

test('缺少可选依赖 dingtalk-stream 时给出清晰错误', { skip: sdkInstalled ? '本机已安装该 SDK，跳过' : false }, async () => {
  const adapter = createDingtalkChannel({
    accountId: 'dingtalk_nosdk',
    config: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
    log: () => {},
  })
  await assert.rejects(adapter.start(), /请安装可选依赖 dingtalk-stream/)
  assert.match(adapter.status(), /^错误：/)
})
