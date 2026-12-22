// dsh-im · Telegram 渠道适配器离线测试（node --test，全程不触网）
//
// 所有 Bot API 调用都由注入的 fetchImpl 模拟：不读真实凭据、不访问 api.telegram.org。
// 运行：node --test scripts/test-telegram.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { DeliveryRejected, MAX_IMAGE_BYTES, assertAdapter, isDefiniteSendFailure } from '../lib/channels/contract.js'
import { createTelegramChannel, parseTelegramChatId } from '../lib/channels/telegram.js'

// 假 token（非真实凭据）；测试会断言它不出现在任何日志 / 错误 / status / probe 结果里。
const TOKEN = '123456789:TEST-TOKEN-not-a-real-one'
const BOT = { id: 42, is_bot: true, username: 'TestBot', first_name: 'Test' }
const API_HOST = 'https://api.telegram.org'

// ---------------------------------------------------------------- 测试基础设施

function tmpDir () {
  return mkdtempSync(join(tmpdir(), 'dsh-im-tg-'))
}

function response (data, status = 200) {
  return { ok: status >= 200 && status < 300, status, headers: new Map(), json: async () => data }
}

function ok (result) {
  return response({ ok: true, result })
}

function apiError (code, description, parameters) {
  return response({
    ok: false,
    error_code: code,
    ...(description ? { description } : {}),
    ...(parameters ? { parameters } : {}),
  }, code)
}

function abortError () {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/** 图片下载响应：支持 arrayBuffer（不读流）与带 getReader 的流两种形态。 */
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

/** 最小合法 PNG / JPEG 魔数（契约按字节魔数判类型，不需要完整图片）。 */
function pngBytes (padding = 32) {
  const bytes = new Uint8Array(8 + padding)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return bytes
}

function jpegBytes (padding = 32) {
  const bytes = new Uint8Array(3 + padding)
  bytes.set([0xff, 0xd8, 0xff])
  return bytes
}

/** 把一段字节包成「流式」响应体，用来覆盖边读边卡上限的分支。 */
function streamBody (bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let offset = 0
  return {
    getReader () {
      return {
        async read () {
          if (offset >= data.length) return { done: true, value: undefined }
          const chunk = data.slice(offset, Math.min(offset + 4, data.length))
          offset += chunk.length
          return { done: false, value: chunk }
        },
        async cancel () {},
        releaseLock () {},
      }
    },
  }
}

/** 长轮询队列：没有更新时挂起；stop() 的 abort 会立刻让它 reject，模拟真实 fetch 的中断。 */
function createUpdateQueue () {
  const buffered = []
  const waiters = []
  return {
    push (updates) {
      const waiter = waiters.shift()
      if (waiter) waiter(updates)
      else buffered.push(updates)
    },
    next (signal) {
      if (buffered.length > 0) return Promise.resolve(buffered.shift())
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          signal?.removeEventListener('abort', onAbort)
          const index = waiters.indexOf(deliver)
          if (index >= 0) waiters.splice(index, 1)
        }
        const deliver = (updates) => {
          cleanup()
          resolve(updates)
        }
        const onAbort = () => {
          cleanup()
          reject(abortError())
        }
        if (signal?.aborted) {
          onAbort()
          return
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        waiters.push(deliver)
      })
    },
  }
}

/**
 * 假 fetch：按 URL 路由并记录每次调用的 URL / body / init。
 * Bot API 按 URL 尾部 method 路由；带 token 的文件下载 URL 统一路由到 'download'。
 */
function createFetchRouter (routes) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    const method = /\/file\/bot[^/]+\//.test(target) ? 'download' : target.split('/').pop()
    const record = { method, url: target, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}'), init }
    calls.push(record)
    const route = routes[method]
    if (!route) throw new Error(`未预期的 Telegram 方法：${method}`)
    return route(record.body, init, record)
  }
  return {
    fetchImpl,
    calls,
    method (name) { return calls.filter((call) => call.method === name) },
    last (name) { const list = this.method(name); return list[list.length - 1] },
  }
}

function baseRoutes (updates, overrides = {}) {
  return {
    getMe: async () => ok(BOT),
    getWebhookInfo: async () => ok({ url: '' }),
    getUpdates: async (_body, init) => ok(await updates.next(init?.signal)),
    sendMessage: async () => ok({ message_id: 1 }),
    // 入站图片下载：getFile → 文件 URL（默认给 JPEG 魔数，够契约校验用）
    getFile: async () => ok({ file_path: 'photos/file_1.jpg', file_size: 1024 }),
    download: async () => bytesResponse(jpegBytes()),
    answerCallbackQuery: async () => ok(true),
    sendChatAction: async () => ok(true),
    setMessageReaction: async () => ok(true),
    editForumTopic: async () => ok(true),
    ...overrides,
  }
}

function makeChannel (router, { cursorDir, log, token = TOKEN, extra = {} } = {}) {
  return createTelegramChannel({
    accountId: 'telegram_test0001',
    label: '测试 TG',
    config: { token, ...extra },
    cursorDir,
    log,
    fetchImpl: router.fetchImpl,
  })
}

// 默认 8s：CI 上三个测试文件并行 + 高负载时，轮询/下载桩的调度可能超过 3s；
// 断言本身是事件驱动的，超时只是「还没发生」的兜底，不当成性能断言。
async function waitFor (predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待超时：${label}`)
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

// ---------------------------------------------------------------- 契约与工厂

test('契约：字段齐全，初始未启动；缺 token 创建即失败', () => {
  const dir = tmpDir()
  try {
    const adapter = makeChannel(createFetchRouter({}), { cursorDir: dir })
    assert.doesNotThrow(() => assertAdapter(adapter))
    assert.equal(adapter.id, 'telegram_test0001')
    assert.equal(adapter.platform, 'telegram')
    assert.equal(adapter.label, '测试 TG')
    assert.equal(adapter.maxMessageLength, 4000)
    assert.equal(adapter.status(), '未启动')
    assert.equal(adapter.canDeliverDeferred(), false)
    assert.equal(typeof adapter.probe, 'function')

    assert.throws(() => createTelegramChannel({ config: {} }), /token/i)
    assert.throws(() => createTelegramChannel(), /token/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('chatId 编解码：普通会话与论坛 topic', () => {
  assert.deepEqual(parseTelegramChatId('-1001:7'), { chatId: -1001, threadId: 7 })
  assert.deepEqual(parseTelegramChatId('777'), { chatId: 777 })
  assert.deepEqual(parseTelegramChatId('@mychannel'), { chatId: '@mychannel' })
  assert.throws(() => parseTelegramChatId(''))
})

// ---------------------------------------------------------------- 生命周期

test('start 幂等：只校验一次身份、不重复起轮询；stop 后不再发请求', async () => {
  const dir = tmpDir()
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    await adapter.start()
    await waitFor(() => router.method('getUpdates').length >= 1, '首轮 getUpdates')

    assert.equal(adapter.status(), '已连接 @TestBot')
    assert.equal(adapter.canDeliverDeferred(), true)
    assert.equal(router.method('getMe').length, 1)
    assert.equal(router.method('getWebhookInfo').length, 1)
    assert.equal(router.last('getUpdates').body.timeout, 25)
    assert.equal(router.last('getUpdates').body.offset, 0)

    await adapter.start() // 幂等：不重复校验、不重复起循环
    await tick(20)
    assert.equal(router.method('getMe').length, 1)
    assert.equal(router.method('getUpdates').length, 1)
    assert.equal(adapter.canDeliverDeferred(), true)

    await adapter.stop()
    assert.equal(adapter.status(), '已停止')
    assert.equal(adapter.canDeliverDeferred(), false)
    const callsAfterStop = router.calls.length
    await tick(50)
    assert.equal(router.calls.length, callsAfterStop, 'stop 之后不能再发起请求')

    await adapter.stop() // 重复 stop 安全
    assert.equal(adapter.status(), '已停止')

    // stop 之后可以重新 start；并发 start 也只做一次身份校验、只起一个轮询
    await Promise.all([adapter.start(), adapter.start()])
    assert.equal(adapter.status(), '已连接 @TestBot')
    assert.equal(adapter.canDeliverDeferred(), true)
    assert.equal(router.method('getMe').length, 2)
    await waitFor(() => router.method('getUpdates').length === 2, '重启后的 getUpdates')
    await adapter.stop()
    assert.equal(adapter.status(), '已停止')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('已配置 Webhook 时 start 直接失败，且不进入轮询', async () => {
  const updates = createUpdateQueue()
  const logs = []
  const router = createFetchRouter(baseRoutes(updates, {
    getWebhookInfo: async () => ok({ url: 'https://example.invalid/hook' }),
  }))
  const adapter = makeChannel(router, { log: (line) => logs.push(line) })

  await assert.rejects(adapter.start(), /Webhook/i)
  assert.match(adapter.status(), /^错误：/)
  assert.equal(adapter.canDeliverDeferred(), false)
  assert.equal(router.method('getUpdates').length, 0)
  assert.ok(logs.every((line) => !line.includes(TOKEN)))
})

// ---------------------------------------------------------------- 入站归一化

test('入站归一化：私聊 / 群回复 / @mention / topic / 媒体 / 忽略项', async () => {
  const dir = tmpDir()
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router, { cursorDir: dir })
  const messages = []
  adapter.setMessageHandler((msg) => messages.push(msg))
  try {
    await adapter.start()
    updates.push([
      // 私聊
      {
        update_id: 100,
        message: { message_id: 5, chat: { id: 777, type: 'private' }, from: { id: 9, username: 'alice', first_name: 'Alice' }, text: '你好' },
      },
      // 群聊：回复机器人的消息 → addressed
      {
        update_id: 101,
        message: {
          message_id: 6, chat: { id: -1001, type: 'supergroup' }, from: { id: 10, first_name: 'Bob' },
          text: '回复机器人', reply_to_message: { from: { id: 42 } },
        },
      },
      // 群聊：显式 @mention（大小写不敏感）→ addressed，正文去掉 @
      {
        update_id: 102,
        message: {
          message_id: 7, chat: { id: -1001, type: 'group' }, from: { id: 11, first_name: 'Carol' },
          text: '@TestBot help me', entities: [{ type: 'mention', offset: 0, length: 8 }],
        },
      },
      // 群聊：没 @ 也没回复 → addressed=false，交给 engine 忽略
      {
        update_id: 103,
        message: {
          message_id: 8, chat: { id: -1001, type: 'group' }, from: { id: 12, first_name: 'Dave' },
          text: '随便聊聊', entities: [],
        },
      },
      // 论坛 topic：chatId = <chat.id>:<message_thread_id>
      {
        update_id: 104,
        message: {
          message_id: 9, chat: { id: -1001, type: 'supergroup' }, from: { id: 13, first_name: 'Eve' },
          text: '@testbot ping', entities: [{ type: 'mention', offset: 0, length: 8 }], message_thread_id: 7,
        },
      },
      // edited_message 必须忽略（且 offset 仍推进）
      {
        update_id: 105,
        edited_message: { message_id: 10, chat: { id: 777, type: 'private' }, from: { id: 9 }, text: '编辑过' },
      },
      // 文件：只识别元数据，不下载；文件名只保留 basename
      {
        update_id: 106,
        message: {
          message_id: 11, chat: { id: 777, type: 'private' }, from: { id: 9 }, caption: '看这个文件',
          document: { file_id: 'doc1', mime_type: 'application/pdf', file_name: '../../etc/passwd' },
        },
      },
      // 图片 + caption 里的 @mention
      {
        update_id: 107,
        message: {
          message_id: 12, chat: { id: -1001, type: 'group' }, from: { id: 9 },
          caption: '@TestBot 看图', caption_entities: [{ type: 'mention', offset: 0, length: 8 }],
          photo: [{ file_id: 'small', width: 90, height: 90 }, { file_id: 'large', width: 800, height: 600 }],
        },
      },
    ])

    await waitFor(() => messages.length === 7, '7 条归一化消息')
    // offset 推进 + cursor.json 原子落盘（0600）
    const cursorPath = join(dir, 'cursor.json')
    await waitFor(() => router.last('getUpdates')?.body.offset === 108, 'offset 推进到 108')
    await waitFor(() => {
      try { return JSON.parse(readFileSync(cursorPath, 'utf8')).offset === 108 } catch { return false }
    }, 'cursor.json 落盘')
    assert.equal(statSync(cursorPath).mode & 0o777, 0o600)

    const [dm, reply, mention, chatter, topic, doc, photo] = messages
    assert.equal(dm.chatId, '777')
    assert.equal(dm.kind, 'dm')
    assert.equal(dm.addressed, true)
    assert.equal(dm.userId, '9')
    assert.equal(dm.username, 'alice')
    assert.equal(dm.messageId, '5')
    assert.equal(dm.text, '你好')

    assert.equal(reply.chatId, '-1001')
    assert.equal(reply.kind, 'group')
    assert.equal(reply.addressed, true)
    assert.equal(reply.userId, '10')
    assert.equal(reply.username, 'Bob') // 没有 username 时回退 first_name

    assert.equal(mention.addressed, true)
    assert.equal(mention.text, 'help me')
    assert.equal(chatter.addressed, false)
    assert.equal(chatter.text, '随便聊聊')

    assert.equal(topic.chatId, '-1001:7')
    assert.equal(topic.addressed, true)
    assert.equal(topic.text, 'ping')

    assert.equal(doc.text, '看这个文件')
    assert.equal(doc.media.length, 1)
    assert.equal(doc.media[0].kind, 'file')
    assert.equal(doc.media[0].mediaType, 'application/pdf')
    assert.equal(doc.media[0].name, 'passwd')
    // M2：非图片 document 下载字节（baseRoutes 的下载桩返回 JPEG 魔数字节，文件不校验魔数）
    assert.ok(doc.media[0].data instanceof Uint8Array)
    assert.ok(doc.media[0].data.length > 0)

    assert.equal(photo.text, '看图')
    assert.equal(photo.addressed, true)
    assert.equal(photo.media.length, 1)
    assert.equal(photo.media[0].kind, 'image')
    // M1：图片按字节魔数（JPEG）定类型，并带着下载到的字节交给宿主
    assert.equal(photo.media[0].mediaType, 'image/jpeg')
    assert.ok(photo.media[0].data instanceof Uint8Array)
    assert.ok(photo.media[0].data.length > 0)
    // photo 的多档尺寸里取像素面积最大的一档（800×600 的 large）
    assert.equal(router.last('getFile').body.file_id, 'large')
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('handler 抛错只丢单条，不打断轮询', async () => {
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const logs = []
  const adapter = makeChannel(router, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => {
    seen.push(msg.text)
    if (msg.text === 'boom') throw new Error('handler 挂了')
  })
  try {
    await adapter.start()
    updates.push([
      { update_id: 200, message: { message_id: 20, chat: { id: 1, type: 'private' }, from: { id: 2 }, text: 'boom' } },
      { update_id: 201, message: { message_id: 21, chat: { id: 1, type: 'private' }, from: { id: 2 }, text: 'still alive' } },
    ])
    await waitFor(() => seen.length === 2, 'handler 处理两条')
    await waitFor(() => router.last('getUpdates')?.body.offset === 202, 'offset 推进到 202')
    assert.deepEqual(seen, ['boom', 'still alive'])
    assert.equal(adapter.canDeliverDeferred(), true)
    assert.match(adapter.status(), /已连接/)
    assert.ok(logs.some((line) => line.includes('处理消息失败')))
  } finally {
    await adapter.stop()
  }
})

test('媒体字段异常不丢正文', async () => {
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    const message = { message_id: 30, chat: { id: 55, type: 'private' }, from: { id: 9 }, text: '正文还在' }
    Object.defineProperty(message, 'document', { get () { throw new Error('媒体字段坏了') } })
    updates.push([{ update_id: 300, message }])
    await waitFor(() => seen.length === 1, '消息仍被投递')
    assert.equal(seen[0].text, '正文还在')
    assert.equal(seen[0].media, undefined)
  } finally {
    await adapter.stop()
  }
})

test('offset 从 cursor.json 恢复', async () => {
  const dir = tmpDir()
  writeFileSync(join(dir, 'cursor.json'), JSON.stringify({ offset: 555 }))
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    await adapter.start()
    await waitFor(() => router.method('getUpdates').length >= 1, 'getUpdates')
    assert.equal(router.last('getUpdates').body.offset, 555)
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('轮询请求失败按 3s 退避，不是热循环', async () => {
  const logs = []
  const router = createFetchRouter({
    getMe: async () => ok(BOT),
    getWebhookInfo: async () => ok({ url: '' }),
    getUpdates: async () => { throw new Error('ECONNRESET') },
  })
  const adapter = makeChannel(router, { log: (line) => logs.push(line) })
  try {
    await adapter.start()
    await waitFor(() => router.method('getUpdates').length === 1, '第一次 getUpdates')
    await tick(150)
    assert.equal(router.method('getUpdates').length, 1, '退避期间不应立刻重试')
    assert.match(adapter.status(), /轮询异常/)
    assert.equal(adapter.canDeliverDeferred(), true, '循环仍在重试，可继续补发')
    assert.ok(logs.some((line) => line.includes('3s 后重试')))
  } finally {
    await adapter.stop()
  }
  assert.equal(adapter.status(), '已停止')
})

// ---------------------------------------------------------------- 出站

test('send：纯文本、支持 topic thread、不启用 parse_mode', async () => {
  const router = createFetchRouter({ sendMessage: async () => ok({ message_id: 1 }) })
  const adapter = makeChannel(router)

  await adapter.send('-1001:7', 'hello **world**')
  let body = router.last('sendMessage').body
  assert.equal(body.chat_id, -1001)
  assert.equal(body.message_thread_id, 7)
  assert.equal(body.text, 'hello **world**')
  assert.equal(body.disable_web_page_preview, true)
  assert.equal('parse_mode' in body, false)

  await adapter.send('777', '私聊')
  body = router.last('sendMessage').body
  assert.equal(body.chat_id, 777)
  assert.equal('message_thread_id' in body, false)
  assert.equal(body.text, '私聊')
})

test('429 → DeliveryRejected，retryAfterMs 来自 retry_after', async () => {
  const router = createFetchRouter({
    sendMessage: async () => apiError(429, 'Too Many Requests: retry after 3', { retry_after: 3 }),
  })
  const adapter = makeChannel(router)
  await assert.rejects(adapter.send('777', 'hi'), (error) => {
    assert.ok(error instanceof DeliveryRejected)
    assert.equal(error.code, 'delivery/rejected')
    assert.equal(error.retryAfterMs, 3000)
    assert.equal(isDefiniteSendFailure(error), true)
    assert.ok(!error.message.includes(TOKEN))
    return true
  })
})

test('400/403 → DeliveryRejected；5xx/网络错误 → 送达未知（非 DeliveryRejected）', async () => {
  let reply = () => ok({ message_id: 1 })
  const router = createFetchRouter({ sendMessage: async () => reply() })
  const adapter = makeChannel(router)

  reply = () => apiError(400, 'Bad Request: chat not found')
  await assert.rejects(adapter.send('777', 'hi'), (error) => {
    assert.ok(error instanceof DeliveryRejected)
    assert.equal(error.retryAfterMs, 0)
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  reply = () => apiError(403, 'Forbidden: bot was blocked by the user')
  await assert.rejects(adapter.send('777', 'hi'), (error) => {
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  reply = () => apiError(500, 'Internal Server Error')
  await assert.rejects(adapter.send('777', 'hi'), (error) => {
    assert.equal(isDefiniteSendFailure(error), false)
    assert.ok(error instanceof Error)
    assert.match(error.message, /送达未知/)
    return true
  })

  // 网络层直接抛错，且错误文本里故意带 token：message 与 cause 都必须脱敏
  reply = () => { throw new Error(`socket hang up while POST ${API_HOST}/bot${TOKEN}/sendMessage`) }
  await assert.rejects(adapter.send('777', 'hi'), (error) => {
    assert.equal(error instanceof DeliveryRejected, false)
    assert.ok(!error.message.includes(TOKEN))
    assert.ok(!error.message.includes('TEST-TOKEN'))
    const causeText = error.cause instanceof Error ? error.cause.message : ''
    assert.ok(!causeText.includes(TOKEN), 'cause 也必须脱敏')
    return true
  })

  // 空正文不发请求
  const before = router.calls.length
  await assert.rejects(adapter.send('777', ''))
  assert.equal(router.calls.length, before)
})

// ---------------------------------------------------------------- 脱敏与诊断

test('token 不出现在日志 / 错误 / status / probe 结果里', async () => {
  const logs = []
  // 平台不会回显 token，这里故意让 description 带上，验证脱敏兜底
  const router = createFetchRouter({
    getMe: async () => apiError(401, `Unauthorized bot${TOKEN}`),
  })
  const adapter = makeChannel(router, { log: (line) => logs.push(line) })

  await assert.rejects(adapter.start(), (error) => {
    assert.ok(!error.message.includes(TOKEN))
    assert.ok(!error.message.includes('TEST-TOKEN'))
    return true
  })
  assert.match(adapter.status(), /^错误：/)
  assert.ok(!adapter.status().includes(TOKEN))
  assert.ok(logs.every((line) => !line.includes(TOKEN)))
  assert.ok(logs.every((line) => !line.includes('TEST-TOKEN')))

  const checks = await adapter.probe()
  assert.deepEqual(checks.map((check) => check.id), ['credentials', 'bot', 'webhook'])
  assert.equal(checks[1].status, 'failed')
  assert.equal(checks[1].reason, 'unauthorized')
  assert.equal(checks[2].status, 'unverified')
  assert.equal(checks[2].reason, 'bot-unavailable')
  assert.ok(!JSON.stringify(checks).includes(TOKEN))
  assert.ok(!JSON.stringify(checks).includes('TEST-TOKEN'))
})

test('probe：只读 getMe + getWebhookInfo，不建轮询、不发消息', async () => {
  const router = createFetchRouter(baseRoutes(createUpdateQueue()))
  const checks = await makeChannel(router).probe()
  assert.deepEqual(checks.map((check) => check.id), ['credentials', 'bot', 'webhook'])
  assert.deepEqual(checks.map((check) => check.status), ['passed', 'passed', 'passed'])
  assert.equal(router.method('getUpdates').length, 0)
  assert.equal(router.method('sendMessage').length, 0)
  assert.ok(checks.every((check) => !('reason' in check)))
  assert.equal(typeof checks[0].durationMs, 'number')

  // webhook 冲突
  const hookRouter = createFetchRouter(baseRoutes(createUpdateQueue(), {
    getWebhookInfo: async () => ok({ url: 'https://example.invalid/hook' }),
  }))
  const hookChecks = await makeChannel(hookRouter).probe()
  assert.equal(hookChecks[2].status, 'failed')
  assert.equal(hookChecks[2].reason, 'webhook-configured')

  // 已取消的 signal：不做请求，给出 unverified
  const controller = new AbortController()
  controller.abort()
  const abortedAdapter = makeChannel(createFetchRouter({}))
  const abortedChecks = await abortedAdapter.probe(controller.signal)
  assert.deepEqual(abortedChecks.map((check) => check.status), ['passed', 'unverified', 'unverified'])
  assert.equal(abortedChecks[1].reason, 'aborted')
  assert.equal(abortedChecks[2].reason, 'aborted')
})

// ---------------------------------------------------------------- M1 图片入站

test('图片入站：photo 取最大档 → getFile → 禁止重定向下载 → 魔数校验后带字节', async () => {
  const updates = createUpdateQueue()
  const jpeg = jpegBytes(64)
  const router = createFetchRouter(baseRoutes(updates, {
    getFile: async () => ok({ file_path: 'photos/file_9.jpg', file_size: jpeg.length }),
    download: async () => bytesResponse(jpeg, { headers: { 'content-length': String(jpeg.length) } }),
  }))
  const adapter = makeChannel(router)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    updates.push([{
      update_id: 400,
      message: {
        message_id: 400,
        chat: { id: 777, type: 'private' },
        from: { id: 9, username: 'alice' },
        caption: '这张图',
        photo: [
          { file_id: 'small', width: 90, height: 90, file_size: 100 },
          { file_id: 'big', width: 1280, height: 960, file_size: jpeg.length },
          { file_id: 'mid', width: 320, height: 240, file_size: 300 },
        ],
      },
    }])
    await waitFor(() => seen.length === 1, '图片消息')
    const msg = seen[0]
    assert.equal(msg.text, '这张图')
    assert.equal(msg.media.length, 1)
    assert.equal(msg.media[0].kind, 'image')
    assert.equal(msg.media[0].mediaType, 'image/jpeg') // 按魔数，不按 mime 声明
    assert.deepEqual(Array.from(msg.media[0].data), Array.from(jpeg))

    assert.equal(router.method('getFile').length, 1)
    assert.equal(router.last('getFile').body.file_id, 'big')
    const download = router.last('download')
    assert.equal(download.init.redirect, 'error', '带 token 的下载 URL 禁止跟随重定向')
    assert.match(download.url, /^https:\/\/api\.telegram\.org\/file\/bot/)
    assert.ok(download.url.endsWith('/photos/file_9.jpg'))
    assert.equal(router.method('sendMessage').length, 0, '成功下载不回提示')
  } finally {
    await adapter.stop()
  }
})

test('图片入站：image/* document 下载（流式边读边限）；非图片 document 走文件下载', async () => {
  const updates = createUpdateQueue()
  const png = pngBytes(40)
  const router = createFetchRouter(baseRoutes(updates, {
    getFile: async () => ok({ file_path: 'documents/file_7.png', file_size: png.length }),
    // 没有 content-length、只有流：覆盖边读边卡上限的分支
    download: async () => bytesResponse(png, { body: streamBody(png) }),
  }))
  const adapter = makeChannel(router)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    updates.push([
      {
        update_id: 410,
        message: {
          message_id: 410,
          chat: { id: 777, type: 'private' },
          from: { id: 9 },
          document: { file_id: 'img-doc', mime_type: 'image/png', file_name: '../../pics/a.png', file_size: png.length },
        },
      },
      {
        update_id: 411,
        message: {
          message_id: 411,
          chat: { id: 777, type: 'private' },
          from: { id: 9 },
          text: '看 pdf',
          document: { file_id: 'pdf-doc', mime_type: 'application/pdf', file_name: 'a.pdf' },
        },
      },
    ])
    await waitFor(() => seen.length === 2, '两条消息')
    const [imageDoc, pdfDoc] = seen
    assert.equal(imageDoc.text, '')
    assert.equal(imageDoc.media.length, 1)
    assert.equal(imageDoc.media[0].kind, 'image')
    assert.equal(imageDoc.media[0].mediaType, 'image/png')
    assert.equal(imageDoc.media[0].name, 'a.png')
    assert.deepEqual(Array.from(imageDoc.media[0].data), Array.from(png))
    assert.match(router.method('download')[0].url, /\/documents\/file_7\.png$/)

    // M2：非图片 document 也下载字节，kind='file'，文字保留
    assert.equal(pdfDoc.text, '看 pdf')
    assert.equal(pdfDoc.media[0].kind, 'file')
    assert.equal(pdfDoc.media[0].mediaType, 'application/pdf')
    assert.equal(pdfDoc.media[0].name, 'a.pdf')
    assert.ok(pdfDoc.media[0].data instanceof Uint8Array)
    assert.ok(pdfDoc.media[0].data.length > 0)
    assert.equal(router.method('getFile').length, 2, '图片与文件都下载')
  } finally {
    await adapter.stop()
  }
})

test('图片超限：声明 file_size 超限直接回提示，不下载、文字不丢', async () => {
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const logs = []
  const adapter = makeChannel(router, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    updates.push([{
      update_id: 420,
      message: {
        message_id: 420,
        chat: { id: 777, type: 'private' },
        from: { id: 9 },
        caption: '超大图',
        photo: [{ file_id: 'huge', width: 10, height: 10, file_size: MAX_IMAGE_BYTES + 1 }],
      },
    }])
    await waitFor(() => seen.length === 1, '文字仍被投递')
    assert.equal(seen[0].text, '超大图')
    assert.equal(seen[0].media, undefined)
    assert.equal(seen[0].context.imageError, true)
    assert.equal(router.method('getFile').length, 0, '超限不该再请求 getFile')
    assert.equal(router.method('download').length, 0)
    const hint = router.last('sendMessage')
    assert.match(hint.body.text, /10MB/)
    assert.match(hint.body.text, /已忽略/)
    assert.equal(hint.body.chat_id, 777)
    assert.ok(logs.every((line) => !line.includes(TOKEN)))
  } finally {
    await adapter.stop()
  }
})

test('图片超限：content-length 超过上限也拒绝（不信任 getFile 的 file_size）', async () => {
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates, {
    getFile: async () => ok({ file_path: 'photos/big.jpg', file_size: 1024 }),
    download: async () => bytesResponse(jpegBytes(), { headers: { 'content-length': String(MAX_IMAGE_BYTES + 1) } }),
  }))
  const adapter = makeChannel(router)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    updates.push([{
      update_id: 430,
      message: {
        message_id: 430, chat: { id: 777, type: 'private' }, from: { id: 9 },
        caption: '还是文字', photo: [{ file_id: 'x', width: 1, height: 1, file_size: 10 }],
      },
    }])
    await waitFor(() => seen.length === 1, '文字仍被投递')
    assert.equal(seen[0].text, '还是文字')
    assert.equal(seen[0].media, undefined)
    assert.match(router.last('sendMessage').body.text, /10MB/)
  } finally {
    await adapter.stop()
  }
})

test('图片下载失败：拒绝重定向、回提示、文字不丢、token 不进日志/错误', async () => {
  const updates = createUpdateQueue()
  let downloadCalls = 0
  const router = createFetchRouter(baseRoutes(updates, {
    getFile: async () => ok({ file_path: 'photos/file_1.jpg', file_size: 100 }),
    download: async () => {
      downloadCalls += 1
      // redirect:'error' 下 fetch 会以 TypeError 拒绝，这里故意把带 token 的 URL 塞进错误
      throw new Error(`fetch failed: redirected to https://evil.example/bot${TOKEN}/file/photos/file_1.jpg`)
    },
  }))
  const logs = []
  const adapter = makeChannel(router, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => {
    seen.push(msg)
    if (msg.text === 'boom') throw new Error('handler 挂了')
  })
  try {
    await adapter.start()
    updates.push([
      {
        update_id: 440,
        message: {
          message_id: 440, chat: { id: 777, type: 'private' }, from: { id: 9 },
          caption: '下载失败也要处理文字', photo: [{ file_id: 'f', width: 2, height: 2, file_size: 50 }],
        },
      },
      { update_id: 441, message: { message_id: 441, chat: { id: 777, type: 'private' }, from: { id: 9 }, text: 'boom' } },
      { update_id: 442, message: { message_id: 442, chat: { id: 777, type: 'private' }, from: { id: 9 }, text: 'still alive' } },
    ])
    await waitFor(() => seen.length === 3, '继续处理后续消息')
    assert.equal(seen[0].text, '下载失败也要处理文字')
    assert.equal(seen[0].media, undefined)
    assert.equal(seen[0].context.imageError, true)
    assert.equal(downloadCalls, 1, '下载失败不重试、也不跟随重定向发第二次请求')
    assert.equal(router.last('download').init.redirect, 'error')
    assert.deepEqual(seen.map((msg) => msg.text), ['下载失败也要处理文字', 'boom', 'still alive'])

    const hint = router.last('sendMessage') // 最后一条 sendMessage 是第二张图的提示
    assert.match(hint.body.text, /下载失败/)
    const text = JSON.stringify(logs)
    assert.ok(!text.includes(TOKEN))
    assert.ok(!text.includes('TEST-TOKEN'))
    assert.ok(!text.includes('evil.example'))
    assert.ok(logs.some((line) => line.includes('图片获取失败')))
  } finally {
    await adapter.stop()
  }
})

test('图片格式不符（魔数不是图片）→ 回提示且不投递假图', async () => {
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates, {
    getFile: async () => ok({ file_path: 'documents/fake.jpg', file_size: 20 }),
    download: async () => bytesResponse(new TextEncoder().encode('<html>not an image</html>')),
  }))
  const adapter = makeChannel(router)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    updates.push([{
      update_id: 450,
      message: {
        message_id: 450, chat: { id: 777, type: 'private' }, from: { id: 9 },
        caption: '文字保留', photo: [{ file_id: 'fake', width: 1, height: 1 }],
      },
    }])
    await waitFor(() => seen.length === 1, '文字仍被投递')
    assert.equal(seen[0].text, '文字保留')
    assert.equal(seen[0].media, undefined)
    assert.match(router.last('sendMessage').body.text, /格式不受支持/)
  } finally {
    await adapter.stop()
  }
})

test('群里没 @bot 的图片：不下载、不提示，仍按元数据投递给引擎判准入', async () => {
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    updates.push([{
      update_id: 460,
      message: {
        message_id: 460, chat: { id: -1001, type: 'group' }, from: { id: 12 },
        photo: [{ file_id: 'p', width: 100, height: 100 }],
      },
    }])
    await waitFor(() => seen.length === 1, '未 addressed 消息仍投递')
    assert.equal(seen[0].addressed, false)
    assert.equal(seen[0].text, '')
    assert.equal(seen[0].media[0].kind, 'image')
    assert.equal(seen[0].media[0].data, undefined)
    assert.equal(router.method('getFile').length, 0)
    assert.equal(router.method('sendMessage').length, 0)
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- M1 按钮回调

test('按钮回调：私聊/群聊归一化，先 answerCallbackQuery 再交给 handler', async () => {
  const updates = createUpdateQueue()
  const order = []
  const router = createFetchRouter(baseRoutes(updates, {
    answerCallbackQuery: async (body) => { order.push(`answer:${body.callback_query_id}`); return ok(true) },
  }))
  const adapter = makeChannel(router)
  const seen = []
  adapter.setMessageHandler((msg) => { order.push('handler'); seen.push(msg) })
  try {
    await adapter.start()
    updates.push([
      {
        update_id: 500,
        callback_query: {
          id: 'cb-1',
          from: { id: 9, username: 'alice', first_name: 'Alice' },
          data: 'cabc123',
          message: { message_id: 60, chat: { id: 777, type: 'private' }, text: '选一个' },
        },
      },
      {
        update_id: 501,
        callback_query: {
          id: 'cb-2',
          from: { id: 10, first_name: 'Bob' },
          data: 'cdef456',
          message: {
            message_id: 61, chat: { id: -1001, type: 'supergroup' }, message_thread_id: 7, text: '选一个',
          },
        },
      },
    ])
    await waitFor(() => seen.length === 2, '两个回调')
    await waitFor(() => router.last('getUpdates')?.body.offset === 502, 'offset 推进')

    const [dm, group] = seen
    assert.equal(dm.text, '')
    assert.equal(dm.actionToken, 'cabc123')
    assert.equal(dm.chatId, '777')
    assert.equal(dm.userId, '9')
    assert.equal(dm.username, 'alice')
    assert.equal(dm.kind, 'dm')
    assert.equal(dm.addressed, true)
    assert.equal(dm.messageId, '60')
    assert.equal(dm.context.callbackQueryId, 'cb-1')
    assert.equal(dm.context.chatType, 'private')

    assert.equal(group.text, '')
    assert.equal(group.actionToken, 'cdef456')
    assert.equal(group.chatId, '-1001:7')
    assert.equal(group.userId, '10')
    assert.equal(group.username, 'Bob')
    assert.equal(group.kind, 'group')
    assert.equal(group.addressed, true)
    assert.equal(group.messageId, '61')

    assert.deepEqual(router.method('answerCallbackQuery').map((call) => call.body.callback_query_id), ['cb-1', 'cb-2'])
    // 回执必须先于业务处理（否则用户按钮一直转圈）
    assert.deepEqual(order, ['answer:cb-1', 'handler', 'answer:cb-2', 'handler'])

    const pollBody = router.last('getUpdates').body
    assert.deepEqual(pollBody.allowed_updates, ['message', 'callback_query'])
  } finally {
    await adapter.stop()
  }
})

test('回调回执失败只记日志，回调照常处理；无 data / 无 message / bot 点击都忽略', async () => {
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates, {
    answerCallbackQuery: async () => { throw new Error(`answer failed bot${TOKEN}`) },
  }))
  const logs = []
  const adapter = makeChannel(router, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    updates.push([
      // 回执接口故障：仍要处理
      {
        update_id: 510,
        callback_query: {
          id: 'cb-ok', from: { id: 9 }, data: 'ctoken1',
          message: { message_id: 70, chat: { id: 777, type: 'private' } },
        },
      },
      // 无 data：answer 后忽略
      {
        update_id: 511,
        callback_query: {
          id: 'cb-nodata', from: { id: 9 }, message: { message_id: 71, chat: { id: 777, type: 'private' } },
        },
      },
      // 缺 message（无法归一化消息锚点）：answer 后忽略
      {
        update_id: 512,
        callback_query: { id: 'cb-nomsg', from: { id: 9 }, data: 'ctoken2' },
      },
      // bot 自己的点击：忽略
      {
        update_id: 513,
        callback_query: {
          id: 'cb-bot', from: { id: 42, is_bot: true }, data: 'ctoken3',
          message: { message_id: 72, chat: { id: 777, type: 'private' } },
        },
      },
    ])
    await waitFor(() => router.last('getUpdates')?.body.offset === 514, 'offset 推进到 514')
    await waitFor(() => seen.length === 1, '只处理一个有效回调')
    assert.equal(seen[0].actionToken, 'ctoken1')
    assert.equal(router.method('answerCallbackQuery').length, 4, '每个回调都先回执')
    assert.ok(logs.some((line) => line.includes('按钮回执失败')))
    assert.ok(logs.some((line) => line.includes('缺少 data')))
    assert.ok(logs.every((line) => !line.includes(TOKEN)))
    assert.equal(adapter.canDeliverDeferred(), true)
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- M1 按钮发送

test('sendChoices：inline_keyboard、callback_data=token、每行 ≤2、支持 topic', async () => {
  const router = createFetchRouter({ sendMessage: async () => ok({ message_id: 9 }) })
  const adapter = makeChannel(router)
  const buttons = [
    { label: '继续', token: 'c0001' },
    { label: '停止', token: 'c0002' },
    { label: '查看详情', token: 'c0003' },
    { label: '重试', token: 'c0004' },
    { label: '取消', token: 'c0005' },
  ]
  await assert.doesNotReject(adapter.sendChoices('-1001:7', '请选择操作', buttons))
  const body = router.last('sendMessage').body
  assert.equal(body.chat_id, -1001)
  assert.equal(body.message_thread_id, 7)
  assert.equal(body.text, '请选择操作')
  assert.equal(body.disable_web_page_preview, true)
  assert.equal(body.reply_markup.inline_keyboard.length, 3)
  assert.deepEqual(body.reply_markup.inline_keyboard.map((row) => row.length), [2, 2, 1])
  assert.deepEqual(body.reply_markup.inline_keyboard[0], [
    { text: '继续', callback_data: 'c0001' },
    { text: '停止', callback_data: 'c0002' },
  ])
  assert.deepEqual(body.reply_markup.inline_keyboard[2], [{ text: '取消', callback_data: 'c0005' }])
  assert.deepEqual(body.reply_markup.inline_keyboard.flat().map((cell) => cell.callback_data), buttons.map((button) => button.token))

  // 超长 token（>64 字节）是硬错误：不发请求，也不截断（截断会让 token 永远匹配不上）
  const before = router.calls.length
  await assert.rejects(adapter.sendChoices('777', 'x', [{ label: 'a', token: 'c'.repeat(65) }]), /64 字节/)
  await assert.rejects(adapter.sendChoices('777', 'x', []))
  await assert.rejects(adapter.sendChoices('777', 'x', [{ label: '', token: 'c1' }]), /label/)
  await assert.rejects(adapter.sendChoices('777', 'x', [{ label: 'a', token: '' }]), /token/)
  await assert.rejects(adapter.sendChoices('777', '', buttons), /正文为空/)
  assert.equal(router.calls.length, before, '校验失败不发请求')

  // 按钮文字按 UTF-8 字节截断到 64 字节，且不切出半个汉字
  await adapter.sendChoices('777', 'x', [{ label: '中'.repeat(30), token: 'c9' }])
  const cell = router.last('sendMessage').body.reply_markup.inline_keyboard[0][0]
  assert.ok(Buffer.byteLength(cell.text, 'utf8') <= 64)
  assert.ok(!cell.text.includes('\uFFFD'))
  assert.equal(cell.text, '中'.repeat(21))
})

test('图片下载：非法 file_path（路径穿越 / 无扩展名 / 空段）直接拒绝，不发下载请求', async () => {
  const updates = createUpdateQueue()
  const unsafePaths = ['../../etc/passwd.jpg', 'photos/no-extension', '/absolute/x.jpg', 'photos//x.jpg']
  let fileIndex = 0
  const router = createFetchRouter(baseRoutes(updates, {
    getFile: async () => ok({ file_path: unsafePaths[fileIndex], file_size: 10 }),
  }))
  const adapter = makeChannel(router)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    for (let index = 0; index < unsafePaths.length; index += 1) {
      updates.push([{
        update_id: 470 + index,
        message: {
          message_id: 470 + index,
          chat: { id: 777, type: 'private' },
          from: { id: 9 },
          caption: `路径 ${index}`,
          photo: [{ file_id: `p${index}`, width: 2, height: 2 }],
        },
      }])
      // 每条都要等它处理完，才能保证 getFile 返回对应的非法路径
      await waitFor(() => seen.length === index + 1, `第 ${index + 1} 条消息`)
      fileIndex = index + 1
    }
    assert.equal(router.method('getFile').length, unsafePaths.length)
    assert.equal(router.method('download').length, 0, '非法 file_path 绝不拼接下载 URL')
    assert.deepEqual(seen.map((msg) => msg.text), unsafePaths.map((_, index) => `路径 ${index}`))
    assert.ok(seen.every((msg) => msg.context.imageError === true))
    assert.equal(router.method('sendMessage').length, unsafePaths.length, '每条都回了提示')
    assert.ok(router.method('sendMessage').every((call) => /下载失败/.test(call.body.text)))
  } finally {
    await adapter.stop()
  }
})

test('sendChoices 错误分类与 send 一致：429/400/403 可重试，5xx/网络为送达未知', async () => {
  let reply = () => ok({ message_id: 1 })
  const router = createFetchRouter({ sendMessage: async () => reply() })
  const adapter = makeChannel(router)
  const buttons = [{ label: 'a', token: 'c1' }]

  reply = () => apiError(429, 'Too Many Requests: retry after 2', { retry_after: 2 })
  await assert.rejects(adapter.sendChoices('777', 'hi', buttons), (error) => {
    assert.ok(error instanceof DeliveryRejected)
    assert.equal(error.retryAfterMs, 2000)
    assert.equal(isDefiniteSendFailure(error), true)
    assert.match(error.message, /sendChoices/)
    return true
  })

  reply = () => apiError(400, 'Bad Request: message is not modified')
  await assert.rejects(adapter.sendChoices('777', 'hi', buttons), (error) => {
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  reply = () => apiError(403, 'Forbidden: bot was blocked by the user')
  await assert.rejects(adapter.sendChoices('777', 'hi', buttons), (error) => {
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  reply = () => apiError(500, 'Internal Server Error')
  await assert.rejects(adapter.sendChoices('777', 'hi', buttons), (error) => {
    assert.equal(error instanceof DeliveryRejected, false)
    assert.match(error.message, /送达未知/)
    return true
  })

  reply = () => { throw new Error(`socket hang up POST ${API_HOST}/bot${TOKEN}/sendMessage`) }
  await assert.rejects(adapter.sendChoices('777', 'hi', buttons), (error) => {
    assert.equal(error instanceof DeliveryRejected, false)
    assert.ok(!error.message.includes(TOKEN))
    assert.ok(!(error.cause instanceof Error) || !error.cause.message.includes(TOKEN))
    return true
  })

  // chatId 非法：本地就拒绝，不发请求
  const before = router.calls.length
  await assert.rejects(adapter.sendChoices('', 'hi', buttons), /chatId/)
  assert.equal(router.calls.length, before)
})

// ---------------------------------------------------------------- M1 状态反馈

test('sendAction：typing + topic，失败只记日志不抛错', async () => {
  let fail = false
  const router = createFetchRouter({
    sendChatAction: async () => {
      if (fail) throw new Error(`sendChatAction failed bot${TOKEN}`)
      return ok(true)
    },
  })
  const logs = []
  const adapter = makeChannel(router, { log: (line) => logs.push(line) })

  await assert.doesNotReject(adapter.sendAction('-1001:7', 'typing'))
  const body = router.last('sendChatAction').body
  assert.equal(body.chat_id, -1001)
  assert.equal(body.message_thread_id, 7)
  assert.equal(body.action, 'typing')

  fail = true
  await assert.doesNotReject(adapter.sendAction('777', 'typing'))
  await assert.doesNotReject(adapter.sendAction('777'))
  await assert.doesNotReject(adapter.sendAction('777', 'upload_photo')) // 不支持的动作直接忽略
  assert.ok(logs.some((line) => line.includes('typing 状态发送失败')))
  assert.ok(logs.some((line) => line.includes('不支持的动作')))
  assert.ok(logs.every((line) => !line.includes(TOKEN)))
  assert.equal(adapter.typingIntervalMs, 5000)
})

test('addStatusReaction：状态→表情映射、cancelled 移除、缺 messageId 跳过、失败只记日志', async () => {
  let fail = false
  const router = createFetchRouter({
    setMessageReaction: async () => {
      if (fail) throw new Error(`setMessageReaction failed bot${TOKEN}`)
      return ok(true)
    },
  })
  const logs = []
  const adapter = makeChannel(router, { log: (line) => logs.push(line) })
  const chatId = '-1001:7'

  for (const [state, emoji] of [['queued', '👀'], ['processing', '👀'], ['waiting', '🤔'], ['success', '👍'], ['error', '👎']]) {
    assert.equal(await adapter.addStatusReaction({ chatId, messageId: '88' }, state), emoji)
    const body = router.last('setMessageReaction').body
    assert.equal(body.chat_id, -1001) // topic 会话只发 chat_id，不带 thread
    assert.equal(body.message_id, 88)
    assert.deepEqual(body.reaction, [{ type: 'emoji', emoji }])
  }

  // cancelled：移除 reaction
  await adapter.addStatusReaction({ chatId, messageId: '89' }, 'cancelled')
  assert.deepEqual(router.last('setMessageReaction').body.reaction, [])

  // 缺 messageId / 非数字锚点 / 未知状态：不发请求
  const before = router.calls.length
  await assert.doesNotReject(adapter.addStatusReaction({ chatId }, 'success'))
  await assert.doesNotReject(adapter.addStatusReaction({ chatId, messageId: 'callback:abc' }, 'success'))
  await assert.doesNotReject(adapter.addStatusReaction({ chatId, messageId: '0' }, 'success'))
  await assert.doesNotReject(adapter.addStatusReaction({ chatId, messageId: '90' }, 'unknown-state'))
  await assert.doesNotReject(adapter.addStatusReaction(null, 'success'))
  assert.equal(router.calls.length, before, '缺锚点/未知状态不发请求')

  // 失败只记日志
  fail = true
  await assert.doesNotReject(adapter.addStatusReaction({ chatId, messageId: '91' }, 'error'))
  assert.ok(logs.some((line) => line.includes('状态表情发送失败')))
  assert.ok(logs.every((line) => !line.includes(TOKEN)))
})

test('M1/M2 能力面：可选方法都挂在 adapter 上，且不影响原有必选方法', () => {
  const adapter = makeChannel(createFetchRouter({}))
  assert.equal(typeof adapter.sendChoices, 'function')
  assert.equal(typeof adapter.sendFile, 'function')
  assert.equal(typeof adapter.sendAction, 'function')
  assert.equal(typeof adapter.addStatusReaction, 'function')
  assert.equal(adapter.typingIntervalMs, 5000)
  assert.doesNotThrow(() => assertAdapter(adapter))
  assert.equal(typeof adapter.send, 'function')
  assert.equal(typeof adapter.probe, 'function')
})

// ---------------------------------------------------------------- M2 文件入站

const MAX_FILE_BYTES = 20 * 1024 * 1024

/** 任意文件字节（PDF 魔数 + 填充；文件入站不校验魔数，这里只为贴近真实）。 */
function fileBytes (padding = 40) {
  const bytes = new Uint8Array(5 + padding)
  bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]) // %PDF-
  for (let index = 5; index < bytes.length; index += 1) bytes[index] = index % 251
  return bytes
}

test('文件入站：document 下载成功 → media kind=file + data + basename + mediaType，文字保留', async () => {
  const updates = createUpdateQueue()
  const pdf = fileBytes(120)
  const router = createFetchRouter(baseRoutes(updates, {
    getFile: async () => ok({ file_path: 'documents/file_9.pdf', file_size: pdf.length }),
    download: async () => bytesResponse(pdf, { headers: { 'content-length': String(pdf.length) } }),
  }))
  const adapter = makeChannel(router)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    updates.push([{
      update_id: 600,
      message: {
        message_id: 600,
        chat: { id: 777, type: 'private' },
        from: { id: 9, username: 'alice' },
        caption: '看这个报告',
        document: { file_id: 'doc-1', mime_type: 'application/pdf', file_name: '../../etc/quarterly.pdf', file_size: pdf.length },
      },
    }])
    await waitFor(() => seen.length === 1, '文件消息')
    const msg = seen[0]
    assert.equal(msg.text, '看这个报告', '文字与文件都要保留')
    assert.equal(msg.media.length, 1)
    assert.equal(msg.media[0].kind, 'file')
    assert.equal(msg.media[0].mediaType, 'application/pdf')
    assert.equal(msg.media[0].name, 'quarterly.pdf', '文件名只保留 basename')
    assert.deepEqual(Array.from(msg.media[0].data), Array.from(pdf))

    assert.equal(router.method('getFile').length, 1)
    assert.equal(router.last('getFile').body.file_id, 'doc-1')
    const download = router.last('download')
    assert.equal(download.init.redirect, 'error', '带 token 的下载 URL 禁止跟随重定向')
    assert.ok(download.url.endsWith('/documents/file_9.pdf'))
    assert.equal(router.method('sendMessage').length, 0, '成功下载不回提示')
  } finally {
    await adapter.stop()
  }
})

test('文件入站文件名清洗：缺 file_name 用 file_path basename，超长截断，控制字符剔除', async () => {
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates, {
    getFile: async () => ok({ file_path: 'documents/file_path_name.zip', file_size: 10 }),
    download: async () => bytesResponse(fileBytes(10)),
  }))
  const adapter = makeChannel(router)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    updates.push([
      // 没有 file_name → 回退 file_path 的 basename
      {
        update_id: 610,
        message: {
          message_id: 610, chat: { id: 777, type: 'private' }, from: { id: 9 },
          document: { file_id: 'a', mime_type: 'application/zip' },
        },
      },
      // 超长文件名 → 截断到 120 字符以内；控制字符被剔除
      {
        update_id: 611,
        message: {
          message_id: 611, chat: { id: 777, type: 'private' }, from: { id: 9 },
          document: { file_id: 'b', mime_type: 'text/plain', file_name: `${'长'.repeat(200)}\u0007.txt` },
        },
      },
    ])
    await waitFor(() => seen.length === 2, '两条文件消息')
    assert.equal(seen[0].media[0].name, 'file_path_name.zip')
    const longName = seen[1].media[0].name
    assert.ok(longName.length <= 120, '文件名长度截断')
    assert.ok(!longName.includes('\u0007'), '控制字符被剔除')
    assert.ok(longName.endsWith('.txt'))
  } finally {
    await adapter.stop()
  }
})

test('文件超 20MB：声明大小 / content-length 超限都回提示且文字不丢', async () => {
  const updates = createUpdateQueue()
  let mode = 'declared'
  const router = createFetchRouter(baseRoutes(updates, {
    getFile: async () => ok({ file_path: 'documents/big.bin', file_size: mode === 'declared' ? MAX_FILE_BYTES + 1 : 1024 }),
    download: async () => bytesResponse(fileBytes(10), { headers: { 'content-length': String(MAX_FILE_BYTES + 1) } }),
  }))
  const logs = []
  const adapter = makeChannel(router, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    updates.push([{
      update_id: 620,
      message: {
        message_id: 620, chat: { id: 777, type: 'private' }, from: { id: 9 },
        text: '超大文件也要有文字',
        document: { file_id: 'big', mime_type: 'application/octet-stream', file_name: 'big.bin', file_size: MAX_FILE_BYTES + 1 },
      },
    }])
    await waitFor(() => seen.length === 1, '文字仍被投递')
    assert.equal(seen[0].text, '超大文件也要有文字')
    assert.equal(seen[0].media, undefined)
    assert.equal(seen[0].context.fileError, true)
    assert.equal(router.method('getFile').length, 0, '声明超限不该再请求 getFile')
    assert.equal(router.method('download').length, 0)
    assert.match(router.last('sendMessage').body.text, /20MB/)
    assert.match(router.last('sendMessage').body.text, /已忽略这个文件/)

    // content-length 超限：getFile 的 file_size 很小，但响应头超限
    mode = 'header'
    updates.push([{
      update_id: 621,
      message: {
        message_id: 621, chat: { id: 777, type: 'private' }, from: { id: 9 },
        text: '第二种超限',
        document: { file_id: 'big2', mime_type: 'application/octet-stream', file_name: 'big2.bin', file_size: 1024 },
      },
    }])
    await waitFor(() => seen.length === 2, '第二条文字')
    assert.equal(seen[1].text, '第二种超限')
    assert.equal(seen[1].media, undefined)
    assert.equal(router.method('download').length, 1)
    assert.match(router.last('sendMessage').body.text, /20MB/)
    assert.ok(logs.every((line) => !line.includes(TOKEN)))
  } finally {
    await adapter.stop()
  }
})

test('文件下载非 200 / 重定向被拒：回提示、文字不丢、不重试、token 不进日志', async () => {
  const updates = createUpdateQueue()
  let mode = 'status'
  const router = createFetchRouter(baseRoutes(updates, {
    getFile: async () => ok({ file_path: 'documents/doc.pdf', file_size: 100 }),
    download: async () => {
      if (mode === 'status') return bytesResponse(fileBytes(5), { status: 404 })
      // redirect:'error' 下 fetch 以 TypeError 拒绝；故意把 token 塞进错误文本，验证日志脱敏
      throw new Error(`fetch failed: redirect to https://evil.example/bot${TOKEN}/file/documents/doc.pdf`)
    },
  }))
  const logs = []
  const adapter = makeChannel(router, { log: (line) => logs.push(line) })
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    // 逐条推：两条一起推时轮询会连续处理，mode 来不及切换
    updates.push([{
      update_id: 630,
      message: {
        message_id: 630, chat: { id: 777, type: 'private' }, from: { id: 9 },
        text: '404 也要有文字',
        document: { file_id: 'd1', mime_type: 'application/pdf', file_name: 'doc.pdf' },
      },
    }])
    await waitFor(() => seen.length === 1, '第一条')
    mode = 'redirect'
    updates.push([{
      update_id: 631,
      message: {
        message_id: 631, chat: { id: 777, type: 'private' }, from: { id: 9 },
        text: '重定向也要有文字',
        document: { file_id: 'd2', mime_type: 'application/pdf', file_name: 'doc.pdf' },
      },
    }])
    await waitFor(() => seen.length === 2, '第二条')
    assert.deepEqual(seen.map((msg) => msg.text), ['404 也要有文字', '重定向也要有文字'])
    assert.ok(seen.every((msg) => msg.media === undefined && msg.context.fileError === true))
    assert.equal(router.method('download').length, 2, '每条只尝试一次，不重试')
    assert.ok(router.method('download').every((call) => call.init.redirect === 'error'))
    assert.match(router.last('sendMessage').body.text, /文件下载失败/)
    const text = JSON.stringify(logs)
    assert.ok(!text.includes(TOKEN))
    assert.ok(!text.includes('TEST-TOKEN'))
    assert.ok(!text.includes('evil.example'))
    assert.equal(adapter.canDeliverDeferred(), true)
  } finally {
    await adapter.stop()
  }
})

test('文件入站：群里没 @bot 不下载不提示；voice/audio 只回提示、不进 media', async () => {
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router)
  const seen = []
  adapter.setMessageHandler((msg) => seen.push(msg))
  try {
    await adapter.start()
    // 逐条推 + 事件驱动等待：不依赖两条 update 的处理先后，CI 高负载下也不会等固定时长。
    updates.push([{
      update_id: 640,
      message: {
        message_id: 640, chat: { id: -1001, type: 'group' }, from: { id: 12 },
        document: { file_id: 'g1', mime_type: 'application/pdf', file_name: 'group.pdf' },
      },
    }])
    await waitFor(() => seen.length === 1, '只有未 addressed 的群文件被投递')
    updates.push([{
      update_id: 641,
      message: {
        message_id: 641, chat: { id: 777, type: 'private' }, from: { id: 9 },
        voice: { file_id: 'v1', mime_type: 'audio/ogg', file_size: 1000, duration: 3 },
      },
    }])
    await waitFor(() => router.method('sendMessage').length === 1, 'voice 回了一条提示')
    // 未 addressed：保留元数据占位交给引擎判准入（不下载、不提示）
    assert.equal(seen[0].addressed, false)
    assert.equal(seen[0].media[0].kind, 'file')
    assert.equal(seen[0].media[0].name, 'group.pdf')
    assert.equal(seen[0].media[0].data, undefined)
    // voice：没有字节，不能进 media（引擎会把 kind:'file' 当文件上传，没有 data 会整条失败）
    assert.match(router.last('sendMessage').body.text, /暂不支持该类型的媒体/)
    assert.equal(router.method('getFile').length, 0, '未 addressed 与 voice 都不下载')
    // 约束：addressed 消息里 kind:'file' 必须有 data（否则 engine 会当空文件上传）
    assert.ok(seen.filter((msg) => msg.addressed).every((msg) => (msg.media || []).every((item) => item.kind !== 'file' || item.data instanceof Uint8Array)))
  } finally {
    await adapter.stop()
  }
})

// ---------------------------------------------------------------- M2 文件出站

test('sendFile：multipart 字段 document/chat_id/message_thread_id，文件名清理与截断', async () => {
  const router = createFetchRouter({ sendDocument: async () => ok({ message_id: 77 }) })
  const adapter = makeChannel(router)
  const pdf = fileBytes(64)
  const controller = new AbortController()
  await assert.doesNotReject(adapter.sendFile('-1001:7', { name: '../../etc/report.pdf', data: pdf }, controller.signal))

  const call = router.last('sendDocument')
  assert.ok(call.url.endsWith('/sendDocument'))
  assert.equal(call.init.method, 'POST')
  assert.equal(call.init.headers, undefined, '不要把 content-type 写死：boundary 由 FormData 生成')
  assert.ok(call.init.signal instanceof AbortSignal)
  assert.ok(call.init.body instanceof FormData)
  assert.equal(call.init.body.get('chat_id'), '-1001')
  assert.equal(call.init.body.get('message_thread_id'), '7')
  const part = call.init.body.get('document')
  assert.equal(part.name, 'report.pdf', '文件名只保留 basename')
  assert.equal(part.size, pdf.length)
  assert.deepEqual(Array.from(new Uint8Array(await part.arrayBuffer())), Array.from(pdf))

  // 非 topic 不带 message_thread_id；空文件名回退 file；超长文件名截断到 120 字符
  await adapter.sendFile('777', { name: '', data: pdf })
  let body = router.last('sendDocument').init.body
  assert.equal(body.has('message_thread_id'), false)
  assert.equal(body.get('document').name, 'file')

  await adapter.sendFile('777', { name: `${'x'.repeat(200)}.pdf`, data: pdf })
  body = router.last('sendDocument').init.body
  assert.equal(body.get('document').name.length, 120)
})

test('sendFile 分类：429/400/403 → DeliveryRejected，5xx/网络 → 送达未知，token 脱敏', async () => {
  let reply = () => ok({ message_id: 1 })
  const router = createFetchRouter({ sendDocument: async () => reply() })
  const adapter = makeChannel(router)
  const pdf = fileBytes(8)

  reply = () => apiError(429, 'Too Many Requests: retry after 5', { retry_after: 5 })
  await assert.rejects(adapter.sendFile('777', { name: 'a.pdf', data: pdf }), (error) => {
    assert.ok(error instanceof DeliveryRejected)
    assert.equal(error.retryAfterMs, 5000)
    assert.equal(isDefiniteSendFailure(error), true)
    assert.match(error.message, /sendFile/)
    assert.ok(!error.message.includes(TOKEN))
    return true
  })

  reply = () => apiError(400, 'Bad Request: file too big')
  await assert.rejects(adapter.sendFile('777', { name: 'a.pdf', data: pdf }), (error) => {
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  reply = () => apiError(403, 'Forbidden: bot was blocked by the user')
  await assert.rejects(adapter.sendFile('777', { name: 'a.pdf', data: pdf }), (error) => {
    assert.equal(isDefiniteSendFailure(error), true)
    return true
  })

  reply = () => apiError(500, 'Internal Server Error')
  await assert.rejects(adapter.sendFile('777', { name: 'a.pdf', data: pdf }), (error) => {
    assert.equal(error instanceof DeliveryRejected, false)
    assert.match(error.message, /送达未知/)
    return true
  })

  reply = () => { throw new Error(`socket hang up POST ${API_HOST}/bot${TOKEN}/sendDocument`) }
  await assert.rejects(adapter.sendFile('777', { name: 'a.pdf', data: pdf }), (error) => {
    assert.equal(error instanceof DeliveryRejected, false)
    assert.ok(!error.message.includes(TOKEN))
    assert.ok(!(error.cause instanceof Error) || !error.cause.message.includes(TOKEN))
    return true
  })
})

test('sendFile 参数校验：非 Uint8Array / 空内容 / 非法 chatId 都不发请求', async () => {
  const router = createFetchRouter({ sendDocument: async () => ok({ message_id: 1 }) })
  const adapter = makeChannel(router)

  await assert.rejects(adapter.sendFile('777', { name: 'a.pdf', data: 'not-bytes' }), /Uint8Array/)
  await assert.rejects(adapter.sendFile('777', { name: 'a.pdf', data: new Uint8Array(0) }), /内容为空/)
  await assert.rejects(adapter.sendFile('', { name: 'a.pdf', data: fileBytes(4) }), /chatId/)
  await assert.rejects(adapter.sendFile('777', null), /Uint8Array/)
  assert.equal(router.method('sendDocument').length, 0, '校验失败不发请求')

  // ArrayBuffer 与 Buffer（Uint8Array 子类）都可以
  await assert.doesNotReject(adapter.sendFile('777', { name: 'a.bin', data: fileBytes(4).buffer }))
  await assert.doesNotReject(adapter.sendFile('777', { name: 'b.bin', data: Buffer.from(fileBytes(4)) }))
  assert.equal(router.method('sendDocument').length, 2)
})

test('群聊触发策略：mentionPolicy=always 与 freeChatGroups 放宽免 @', async () => {
  const dir = tmpDir()
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router, { cursorDir: dir, extra: { mentionPolicy: 'always' } })
  const messages = []
  adapter.setMessageHandler((msg) => messages.push(msg))
  try {
    await adapter.start()
    updates.push([{ update_id: 1, message: { message_id: 1, chat: { id: -1002, type: 'supergroup' }, from: { id: 5, first_name: 'A' }, text: '免 @ 说话' } }])
    await waitFor(() => messages.length >= 1, 'always 策略群消息投递')
    assert.equal(messages[0].addressed, true)

    const dir2 = tmpDir()
    const updates2 = createUpdateQueue()
    const router2 = createFetchRouter(baseRoutes(updates2))
    const adapter2 = makeChannel(router2, { cursorDir: dir2, extra: { freeChatGroups: '-1003, -1004' } })
    const messages2 = []
    adapter2.setMessageHandler((msg) => messages2.push(msg))
    await adapter2.start()
    updates2.push([{ update_id: 2, message: { message_id: 2, chat: { id: -1003, type: 'group' }, from: { id: 6, first_name: 'B' }, text: '这个群免 @' } }])
    await waitFor(() => messages2.length >= 1, 'freeChatGroups 群消息投递')
    assert.equal(messages2[0].addressed, true)
    await adapter2.stop()
  } finally {
    await adapter.stop()
  }
})

test('话题标题同步 setTopicTitle：论坛话题调 editForumTopic；普通群不调', async () => {
  const dir = tmpDir()
  const updates = createUpdateQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    await adapter.start()
    assert.equal(await adapter.setTopicTitle('-1001:7', '新  标题\n多余'), true)
    assert.deepEqual(router.last('editForumTopic').body, { chat_id: -1001, message_thread_id: 7, name: '新 标题 多余' })
    assert.equal(await adapter.setTopicTitle('-1001', 'x'), false)
    assert.equal(router.method('editForumTopic').length, 1)
  } finally {
    await adapter.stop()
  }
})
