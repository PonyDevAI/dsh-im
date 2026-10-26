// dsh-im · Telegram 渠道适配器离线测试（node --test，全程不触网）
//
// 所有 Bot API 调用都由注入的 fetchImpl 模拟：不读真实凭据、不访问 api.telegram.org。
// 运行：node --test scripts/test-telegram.mjs
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { DeliveryRejected, assertAdapter, isDefiniteSendFailure } from '../lib/channels/contract.js'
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

/** 假 fetch：按 URL 尾部的 method 路由，并记录每次调用的 URL / body / init。 */
function createFetchRouter (routes) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const method = String(url).split('/').pop()
    const record = { method, url, body: JSON.parse(typeof init.body === 'string' ? init.body : '{}'), init }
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
    ...overrides,
  }
}

function makeChannel (router, { cursorDir, log, token = TOKEN } = {}) {
  return createTelegramChannel({
    accountId: 'telegram_test0001',
    label: '测试 TG',
    config: { token },
    cursorDir,
    log,
    fetchImpl: router.fetchImpl,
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
    assert.equal(doc.media[0].data, undefined)

    assert.equal(photo.text, '看图')
    assert.equal(photo.addressed, true)
    assert.equal(photo.media.length, 1)
    assert.equal(photo.media[0].kind, 'image')
    assert.equal(photo.media[0].mediaType, 'image/jpeg')
    assert.equal(photo.media[0].data, undefined)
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
