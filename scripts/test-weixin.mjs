// dsh-im · 微信 iLink 渠道适配器离线测试（node --test，全程不触网）
//
// 所有 iLink / CDN 调用都由注入的 fetchImpl 模拟：不读真实凭据、不访问 weixin.qq.com。
// 媒体用本文件内生成的 AES-128-ECB 密文，覆盖「解密 → 魔数校验 → 归一化」整条链路。
// 运行：node --test scripts/test-weixin.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  DeliveryRejected,
  MAX_IMAGE_BYTES,
  assertAdapter,
  isDefiniteSendFailure,
} from '../lib/channels/contract.js'
import {
  STATE_FILE_NAME,
  aesEcbPaddedSize,
  buildCdnDownloadUrl,
  createWeixinChannel,
  decryptAesEcb,
  encryptAesEcb,
  parseAesKey,
  sanitizeFileName,
} from '../lib/channels/weixin.js'

// 假凭据（一眼假 + 带 EXAMPLE 标记，隐私门禁与测试断言都依赖这一点）。
const TOKEN = 'WEIXIN_BOT_TOKEN_EXAMPLE_not-a-real-token-0001'
const SYNC_BUF = 'SYNC_BUF_EXAMPLE_second-cursor-002'
const CONTEXT_TOKEN = 'CONTEXT_TOKEN_EXAMPLE_conv-0003'
const AES_KEY = Buffer.from('0123456789abcdef', 'utf8') // 16 字节假 key
const AES_KEY_B64 = AES_KEY.toString('base64')
const USER_ID = 'wxid_example_user_0004'
const BASE_HOST = 'ilinkai.weixin.qq.com'
const CDN_HOST = 'novac2c.cdn.weixin.qq.com'

// ---------------------------------------------------------------- 测试基础设施

function tmpDir () {
  return mkdtempSync(join(tmpdir(), 'dsh-im-wx-'))
}

function headerMap (headers = {}) {
  return new Map(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]))
}

function jsonResponse (data, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headerMap(headers),
    json: async () => data,
  }
}

function bytesResponse (bytes, { status = 200, headers = {} } = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headerMap(headers),
    arrayBuffer: async () => data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
  }
}

function abortError () {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/** 长轮询队列：没有批次时挂起；stop() 的 abort 立刻让它 reject（模拟真实 fetch 被中断）。 */
function createUpdatesQueue () {
  const buffered = []
  const waiters = []
  return {
    push (batch) {
      const waiter = waiters.shift()
      if (waiter) waiter(batch)
      else buffered.push(batch)
    },
    next (signal) {
      if (buffered.length > 0) return Promise.resolve(buffered.shift())
      return new Promise((resolve, reject) => {
        const cleanup = () => {
          signal?.removeEventListener('abort', onAbort)
          const index = waiters.indexOf(deliver)
          if (index >= 0) waiters.splice(index, 1)
        }
        const deliver = (batch) => {
          cleanup()
          resolve(batch)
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
 * 假 fetch：按 URL 路径路由（getupdates / sendmessage / getconfig / sendtyping / cdn），
 * 记录每次调用的路径、body 与原始 init，便于断言「没有发不该发的请求」。
 */
function createFetchRouter (routes) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const target = String(url)
    const parsed = new URL(target)
    const route = parsed.hostname === CDN_HOST
      ? (parsed.pathname.endsWith('/upload') ? 'cdn-upload' : 'cdn')
      : parsed.pathname.replace('/ilink/bot/', '')
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    const record = { route, url: target, body, init, headers: init.headers || {} }
    calls.push(record)
    const handler = routes[route]
    if (!handler) throw new Error(`未预期的微信 iLink 请求：${route}`)
    return handler(body, init, record)
  }
  return {
    fetchImpl,
    calls,
    method (route) { return calls.filter((call) => call.route === route) },
    last (route) { const list = this.method(route); return list[list.length - 1] },
  }
}

/** 一条 iLink 文本消息（item_list 里 type=1）。 */
function textMessage (text, overrides = {}) {
  return {
    message_type: 1,
    from_user_id: USER_ID,
    context_token: CONTEXT_TOKEN,
    message_id: 'msg-example-1',
    create_time_ms: 1_700_000_000_000,
    item_list: [{ type: 1, text_item: { text } }],
    ...overrides,
  }
}

/** 一条图片消息：CDN 返回 AES-128-ECB 密文，key 放在 media.aes_key（base64）。 */
function imageMessage (plaintext) {
  return {
    message_type: 1,
    from_user_id: USER_ID,
    context_token: CONTEXT_TOKEN,
    message_id: 'msg-example-img',
    item_list: [{
      type: 2,
      image_item: {
        media: {
          encrypt_query_param: 'EXAMPLE_ENCRYPTED_QUERY_PARAM',
          aes_key: AES_KEY_B64,
          encrypt_type: 1,
        },
      },
    }],
  }
}

function fileMessage (plaintext, fileName = 'report.pdf') {
  return {
    message_type: 1,
    from_user_id: USER_ID,
    context_token: CONTEXT_TOKEN,
    message_id: 'msg-example-file',
    item_list: [{
      type: 4,
      file_item: {
        media: {
          encrypt_query_param: 'EXAMPLE_ENCRYPTED_QUERY_PARAM',
          aes_key: AES_KEY_B64,
          encrypt_type: 1,
        },
        file_name: fileName,
      },
    }],
  }
}

function pngBytes (padding = 32) {
  const bytes = new Uint8Array(8 + padding)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return bytes
}

function encrypt (plaintext) {
  return encryptAesEcb(plaintext, AES_KEY)
}

function baseRoutes (updates, overrides = {}) {
  return {
    getupdates: async (_body, init) => jsonResponse(await updates.next(init?.signal)),
    sendmessage: async () => jsonResponse({ ret: 0, errcode: 0 }),
    getconfig: async () => jsonResponse({ ret: 0, errcode: 0, typing_ticket: 'EXAMPLE_TYPING_TICKET' }),
    sendtyping: async () => jsonResponse({ ret: 0, errcode: 0 }),
    getuploadurl: async () => jsonResponse({ ret: 0, errcode: 0, upload_param: 'EXAMPLE_UPLOAD_PARAM' }),
    'cdn-upload': async () => jsonResponse({ ret: 0, errcode: 0 }, 200, { 'x-encrypted-param': 'EXAMPLE_DOWNLOAD_PARAM' }),
    cdn: async () => bytesResponse(encrypt(pngBytes())),
    ...overrides,
  }
}

function makeChannel (router, { cursorDir, log, token = TOKEN, allowedUserId, baseUrl, pollBackoffMs, pollTimeoutMs } = {}) {
  return createWeixinChannel({
    accountId: 'weixin_test0001',
    label: '测试微信',
    config: { botToken: token, allowedUserId, baseUrl, pollBackoffMs, pollTimeoutMs },
    cursorDir,
    log,
    fetchImpl: router.fetchImpl,
  })
}

async function waitFor (predicate, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`等待超时：${label}`)
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

/** 收集日志，返回数组与「拼好的文本」；断言脱敏时两步都要看。 */
function createLogSink () {
  const lines = []
  return {
    lines,
    log: (line) => lines.push(String(line)),
    text: () => lines.join('\n'),
  }
}

// ---------------------------------------------------------------- 契约与工厂

test('契约：字段齐全、初始未启动；缺 botToken 创建即失败', () => {
  const dir = tmpDir()
  try {
    const router = createFetchRouter({})
    const adapter = makeChannel(router, { cursorDir: dir })
    assert.doesNotThrow(() => assertAdapter(adapter))
    assert.equal(adapter.id, 'weixin_test0001')
    assert.equal(adapter.platform, 'weixin')
    assert.equal(adapter.label, '测试微信')
    assert.equal(adapter.maxMessageLength, 4000)
    assert.equal(adapter.skipInterimText, true)
    assert.equal(adapter.status(), '未启动')
    assert.equal(adapter.canDeliverDeferred(), false)
    assert.equal(typeof adapter.probe, 'function')
    assert.equal(typeof adapter.sendAction, 'function')
    // M4：出站文件已实现；未实现的仍是按钮 / 状态表情（契约允许缺省，engine 自动降级）
    assert.equal(typeof adapter.sendFile, 'function')
    assert.equal(adapter.addStatusReaction, undefined)
    assert.equal(adapter.sendChoices, undefined)

    assert.throws(() => createWeixinChannel({ config: {} }), /botToken/i)
    assert.throws(() => createWeixinChannel({ config: { botToken: '   ' } }), /botToken/i)
    assert.throws(() => createWeixinChannel(), /botToken/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('AES-128-ECB：padding 长度、加解密往返、aes_key 两种编码', () => {
  const plain = Buffer.from('hello weixin', 'utf8')
  assert.equal(aesEcbPaddedSize(plain.length), 16)
  assert.equal(aesEcbPaddedSize(16), 32)
  const cipher = encrypt(plain)
  assert.equal(cipher.length, aesEcbPaddedSize(plain.length))
  assert.deepEqual(decryptAesEcb(cipher, AES_KEY), plain)

  // base64(16 原始字节) 与 base64(32 字符 hex) 都要能解析
  assert.deepEqual(parseAesKey(AES_KEY.toString('base64')), AES_KEY)
  assert.deepEqual(parseAesKey(Buffer.from(AES_KEY.toString('hex'), 'ascii').toString('base64')), AES_KEY)
  assert.throws(() => parseAesKey(''), /aes_key/)
  assert.throws(() => parseAesKey(Buffer.from('too-short').toString('base64')), /格式/)
  assert.throws(() => decryptAesEcb(cipher, Buffer.alloc(8)), /16 字节/)

  assert.equal(sanitizeFileName('a/b/c.txt'), 'c.txt')
  assert.equal(sanitizeFileName('..'), '')
  assert.equal(sanitizeFileName('bad\u0000name.pdf'), 'badname.pdf')
  assert.equal(buildCdnDownloadUrl('a b'), 'https://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=a%20b')
})

// ---------------------------------------------------------------- 入站

test('文本入站：归一化成 dm/addressed，带 userId/messageId/context', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const sink = createLogSink()
  const adapter = makeChannel(router, { cursorDir: dir, log: sink.log })
  const received = []
  adapter.setMessageHandler((message) => { received.push(message) })
  try {
    await adapter.start()
    assert.equal(adapter.status(), '已连接（长轮询收消息中）')
    updates.push({ get_updates_buf: 'buf-1', msgs: [textMessage('你好，帮我看看这个分支')] })
    await waitFor(() => received.length === 1, '入站文本')

    assert.equal(received[0].chatId, USER_ID)
    assert.equal(received[0].userId, USER_ID)
    assert.equal(received[0].text, '你好，帮我看看这个分支')
    assert.equal(received[0].kind, 'dm')
    assert.equal(received[0].addressed, true)
    assert.equal(received[0].messageId, 'msg-example-1')
    assert.equal(received[0].media, undefined)
    // 第一条请求带空游标 + 协议版本（后续轮次会带上新游标，所以断言第一次调用）
    const firstPoll = router.method('getupdates')[0]
    assert.equal(firstPoll.body.get_updates_buf, '')
    assert.equal(firstPoll.body.base_info.channel_version, '1.0.0')
    assert.equal(firstPoll.init.method, 'POST')
    assert.equal(firstPoll.headers.Authorization, `Bearer ${TOKEN}`)
    assert.equal(firstPoll.headers['iLink-App-ClientVersion'], '1')
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('白名单三态：配置 allowedUserId → authorizes(true/false)；未配置 → undefined 交给 engine', () => {
  const dir = tmpDir()
  try {
    const router = createFetchRouter({})
    const scoped = makeChannel(router, { cursorDir: dir, allowedUserId: USER_ID })
    assert.equal(scoped.authorizes(USER_ID), true)
    assert.equal(scoped.authorizes('wxid_example_other_9999'), false)
    assert.equal(scoped.authorizes(''), false)

    const open = makeChannel(router, { cursorDir: dir })
    assert.equal(open.authorizes(USER_ID), undefined)
    assert.equal(open.authorizes('wxid_example_other_9999'), undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('图片入站：CDN 密文 → AES 解密 → 魔数校验 → kind:image', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const plain = pngBytes(64)
  const router = createFetchRouter(baseRoutes(updates, {
    cdn: async (body, init, record) => {
      assert.match(record.url, /^https:\/\/novac2c\.cdn\.weixin\.qq\.com\/c2c\/download\?encrypted_query_param=/)
      assert.equal(record.init.redirect, 'manual')
      return bytesResponse(encrypt(plain))
    },
  }))
  const adapter = makeChannel(router, { cursorDir: dir })
  const received = []
  adapter.setMessageHandler((message) => { received.push(message) })
  try {
    await adapter.start()
    updates.push({ get_updates_buf: 'buf-1', msgs: [imageMessage(plain)] })
    await waitFor(() => received.length === 1, '入站图片')
    assert.equal(received[0].media.length, 1)
    assert.equal(received[0].media[0].kind, 'image')
    assert.equal(received[0].media[0].mediaType, 'image/png')
    assert.deepEqual(Buffer.from(received[0].media[0].data), Buffer.from(plain))
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('图片失败：解密后的字节不是图片 → 回提示、文字照常投递', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const router = createFetchRouter(baseRoutes(updates, {
    cdn: async () => bytesResponse(encrypt(Buffer.from('not-an-image-at-all', 'utf8'))),
  }))
  const adapter = makeChannel(router, { cursorDir: dir })
  const received = []
  adapter.setMessageHandler((message) => { received.push(message) })
  try {
    await adapter.start()
    const message = imageMessage(Buffer.from('x'))
    message.item_list.push({ type: 1, text_item: { text: '顺便说一句' } })
    updates.push({ get_updates_buf: 'buf-1', msgs: [message] })
    await waitFor(() => received.length === 1, '图片失败但保留文字')
    assert.equal(received[0].text, '顺便说一句')
    assert.equal(received[0].media, undefined)
    await waitFor(() => router.method('sendmessage').length === 1, '失败提示')
    assert.match(router.last('sendmessage').body.msg.item_list[0].text_item.text, /图片格式不受支持/)
    // 提示消息也必须是私聊、带 context_token
    assert.equal(router.last('sendmessage').body.msg.to_user_id, USER_ID)
    assert.equal(router.last('sendmessage').body.msg.context_token, CONTEXT_TOKEN)
    assert.equal(router.last('sendmessage').body.msg.message_type, 2)
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('图片上限：只保留前 4 张并回一次提示', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const plain = pngBytes(16)
  const router = createFetchRouter(baseRoutes(updates, {
    cdn: async () => bytesResponse(encrypt(plain)),
  }))
  const adapter = makeChannel(router, { cursorDir: dir })
  const received = []
  adapter.setMessageHandler((message) => { received.push(message) })
  try {
    await adapter.start()
    const message = imageMessage(plain)
    message.item_list = Array.from({ length: 5 }, () => imageMessage(plain).item_list[0])
    updates.push({ get_updates_buf: 'buf-1', msgs: [message] })
    await waitFor(() => received.length === 1, '5 张图截断为 4')
    assert.equal(received[0].media.length, 4)
    await waitFor(() => router.method('sendmessage').length === 1, '超限提示')
    assert.match(router.last('sendmessage').body.msg.item_list[0].text_item.text, /一次最多 4 张图片/)
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('文件入站：解密 → kind:file + name + mediaType', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const plain = Buffer.from('%PDF-1.4 EXAMPLE file body', 'utf8')
  const router = createFetchRouter(baseRoutes(updates, {
    cdn: async () => bytesResponse(encrypt(plain)),
  }))
  const adapter = makeChannel(router, { cursorDir: dir })
  const received = []
  adapter.setMessageHandler((message) => { received.push(message) })
  try {
    await adapter.start()
    updates.push({ get_updates_buf: 'buf-1', msgs: [fileMessage(plain, '季度报告.pdf')] })
    await waitFor(() => received.length === 1, '入站文件')
    const media = received[0].media[0]
    assert.equal(media.kind, 'file')
    assert.equal(media.name, '季度报告.pdf')
    assert.equal(media.mediaType, 'application/pdf')
    assert.deepEqual(Buffer.from(media.data), plain)
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('文件超限：content-length 声明超过 20MB → 不下载、回提示', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const router = createFetchRouter(baseRoutes(updates, {
    cdn: async () => bytesResponse(new Uint8Array(0), { headers: { 'content-length': String(21 * 1024 * 1024) } }),
  }))
  const adapter = makeChannel(router, { cursorDir: dir })
  const received = []
  adapter.setMessageHandler((message) => { received.push(message) })
  try {
    await adapter.start()
    const message = fileMessage(Buffer.from('ignored'))
    message.item_list[0].file_item.media = { encrypt_query_param: 'EXAMPLE_PARAM', aes_key: AES_KEY_B64, encrypt_type: 1 }
    message.item_list.push({ type: 1, text_item: { text: '文件太大了吧' } })
    updates.push({ get_updates_buf: 'buf-1', msgs: [message] })
    await waitFor(() => received.length === 1, '超限但保留文字')
    assert.equal(received[0].media, undefined)
    assert.equal(received[0].text, '文件太大了吧')
    await waitFor(() => router.method('sendmessage').length === 1, '超限提示')
    assert.match(router.last('sendmessage').body.msg.item_list[0].text_item.text, /文件超过 20MB/)
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('CDN 安全：拒绝重定向与 http/IP 直连', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const router = createFetchRouter(baseRoutes(updates, {
    cdn: async () => ({ ok: false, status: 302, headers: headerMap({ location: 'https://example.com/x' }), json: async () => ({}) }),
  }))
  const adapter = makeChannel(router, { cursorDir: dir })
  const received = []
  adapter.setMessageHandler((message) => { received.push(message) })
  try {
    await adapter.start()
    updates.push({ get_updates_buf: 'buf-1', msgs: [imageMessage(Buffer.from('x'))] })
    await waitFor(() => router.method('sendmessage').length === 1, '重定向被拒后的提示')
    assert.equal(received.length, 0, '只有图片且下载失败：不投递空消息')
    assert.match(router.last('sendmessage').body.msg.item_list[0].text_item.text, /图片下载失败/)
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 游标持久化

test('游标持久化：syncBuf 落盘 0600，新实例从落盘值继续；状态文件不含 token', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    await adapter.start()
    updates.push({ get_updates_buf: SYNC_BUF, msgs: [textMessage('第一次')] })
    await waitFor(() => readSyncBuf(dir) === SYNC_BUF, '游标落盘')
    await adapter.stop()

    const statePath = join(dir, STATE_FILE_NAME)
    assert.equal(statSync(statePath).mode & 0o777, 0o600)
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    const raw = readFileSync(statePath, 'utf8')
    assert.ok(raw.includes(SYNC_BUF))
    assert.ok(!raw.includes(TOKEN), '状态文件里不能出现 botToken')
    assert.ok(!raw.includes('WEIXIN_BOT_TOKEN'), '状态文件里不能出现 token 片段')

    // 新实例（模拟进程重启）：第一个 getupdates 必须带上落盘的游标
    const updates2 = createUpdatesQueue()
    const router2 = createFetchRouter(baseRoutes(updates2))
    const adapter2 = makeChannel(router2, { cursorDir: dir })
    await adapter2.start()
    await waitFor(() => router2.method('getupdates').length >= 1, '重启后的首轮轮询')
    assert.equal(router2.last('getupdates').body.get_updates_buf, SYNC_BUF)
    await adapter2.stop()
  } finally {
    await adapter.stop().catch(() => {})
    rmSync(dir, { recursive: true, force: true })
  }
})

function readSyncBuf (dir) {
  try {
    return JSON.parse(readFileSync(join(dir, STATE_FILE_NAME), 'utf8')).syncBuf
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------- 生命周期

test('start 幂等 / stop 幂等 / stop 后不再发请求', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    await Promise.all([adapter.start(), adapter.start()])
    await waitFor(() => router.method('getupdates').length === 1, '首轮 getupdates')
    assert.equal(adapter.canDeliverDeferred(), true)

    await adapter.start() // 已在运行：不重复起轮询
    await tick(20)
    assert.equal(router.method('getupdates').length, 1)

    await adapter.stop()
    assert.equal(adapter.status(), '已停止')
    assert.equal(adapter.canDeliverDeferred(), false)
    const afterStop = router.calls.length
    await tick(60)
    assert.equal(router.calls.length, afterStop, 'stop 之后不能再发起请求')

    await adapter.stop() // 重复 stop 安全
    assert.equal(adapter.status(), '已停止')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stop 中断挂起中的长轮询，且不留悬挂任务', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    await adapter.start()
    await waitFor(() => router.method('getupdates').length === 1, '进入长轮询')
    await adapter.stop() // 请求还挂着：abort 必须让它立刻结束
    assert.equal(adapter.status(), '已停止')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('登录态连续失效 3 次：停止轮询、状态报错、再次 start 要求重新扫码', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const sink = createLogSink()
  const router = createFetchRouter(baseRoutes(updates, {
    getupdates: async () => jsonResponse({ ret: -14, errcode: -14 }),
  }))
  const adapter = makeChannel(router, { cursorDir: dir, log: sink.log, pollBackoffMs: 5 })
  try {
    await adapter.start()
    await waitFor(() => adapter.status().includes('错误'), '三次失效后进入错误态')
    assert.match(adapter.status(), /登录态已失效/)
    assert.equal(adapter.canDeliverDeferred(), false)
    assert.equal(router.method('getupdates').length, 3, '恰好尝试 3 次后停止')

    const callsAtFatal = router.calls.length
    await tick(60)
    assert.equal(router.calls.length, callsAtFatal, '致命错误后不再发起请求')

    // 同一实例不自动复活：必须重新扫码（manager 重建适配器后才拿到新 token）
    await assert.rejects(adapter.start(), /重新扫码/)
    // 日志只记次数，不记 token / syncBuf
    assert.match(sink.text(), /登录态失效（3\/3）/)
    assert.ok(!sink.text().includes(TOKEN))
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('非失效错误：5s（可注入）退避后继续轮询，不进入错误态', async () => {
  const dir = tmpDir()
  let failures = 0
  const updates = createUpdatesQueue()
  const router = createFetchRouter(baseRoutes(updates, {
    getupdates: async (_body, init) => {
      failures += 1
      if (failures <= 2) return jsonResponse({ ret: 0 }, 500)
      return jsonResponse(await updates.next(init?.signal))
    },
  }))
  const sink = createLogSink()
  const adapter = makeChannel(router, { cursorDir: dir, log: sink.log, pollBackoffMs: 5 })
  const received = []
  adapter.setMessageHandler((message) => { received.push(message) })
  try {
    await adapter.start()
    await waitFor(() => router.method('getupdates').length >= 3, '失败两次后重试')
    updates.push({ get_updates_buf: 'buf-1', msgs: [textMessage('恢复后的消息')] })
    await waitFor(() => received.length === 1, '恢复后继续收消息')
    assert.equal(router.method('getupdates').length >= 3, true)
    assert.ok(sink.text().includes('长轮询失败'))
    assert.ok(sink.text().includes('长轮询已恢复'))
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 出站与错误分类

test('send：纯文本走 sendmessage，带 context_token / message_type / item_list', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    await adapter.start()
    // 先收一条消息，拿到 context_token（回复必须带）
    updates.push({ get_updates_buf: 'buf-1', msgs: [textMessage('在吗')] })
    await waitFor(() => router.method('getupdates').length >= 2, '首批处理完')
    await adapter.send(USER_ID, '在的，请讲')
    const body = router.last('sendmessage').body
    assert.equal(body.msg.to_user_id, USER_ID)
    assert.equal(body.msg.message_type, 2)
    assert.equal(body.msg.message_state, 2)
    assert.equal(body.msg.context_token, CONTEXT_TOKEN)
    assert.match(body.msg.client_id, /^dsh-im:\d+:[0-9a-f]{12}$/)
    assert.deepEqual(body.msg.item_list, [{ type: 1, text_item: { text: '在的，请讲' } }])
    assert.equal(body.base_info.channel_version, '1.0.0')
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('send 错误分类：400/403/429/401 → DeliveryRejected；5xx/网络 → 送达未知', async () => {
  const dir = tmpDir()
  const cases = [
    { name: '429 限流', route: async () => jsonResponse({}, 429, { 'retry-after': '2' }), rejected: true, retryAfterMs: 2000 },
    { name: '400 拒收', route: async () => jsonResponse({ ret: 1001, errcode: 1001 }, 400), rejected: true },
    { name: '403 拒收', route: async () => jsonResponse({}, 403), rejected: true },
    { name: '401 未授权', route: async () => jsonResponse({}, 401), rejected: true },
    { name: 'ret=-2 入队失败', route: async () => jsonResponse({ ret: -2, errcode: 0 }), rejected: true },
    { name: 'ret=-14 登录失效', route: async () => jsonResponse({ ret: -14, errcode: -14 }), rejected: true },
    { name: '500 服务端', route: async () => jsonResponse({ ret: 0 }, 500), rejected: false },
    { name: '网络中断', route: async () => { throw new Error('socket hang up') }, rejected: false },
  ]
  for (const item of cases) {
    const router = createFetchRouter({ sendmessage: item.route })
    const adapter = makeChannel(router, { cursorDir: dir })
    try {
      let caught
      try {
        await adapter.send(USER_ID, '失败了')
      } catch (error) {
        caught = error
      }
      assert.ok(caught instanceof Error, `${item.name}: 必须抛错`)
      assert.equal(isDefiniteSendFailure(caught), item.rejected, `${item.name}: 分类`)
      if (item.retryAfterMs !== undefined) assert.equal(caught.retryAfterMs, item.retryAfterMs)
      assert.ok(!caught.message.includes(TOKEN), `${item.name}: 错误不带 token`)
      assert.ok(!caught.message.includes('Bearer'), `${item.name}: 错误不带 Authorization`)
    } finally {
      await adapter.stop()
    }
  }
  rmSync(dir, { recursive: true, force: true })
})

test('send：空正文在本地抛错，不发请求；空 chatId 也本地抛错', async () => {
  const dir = tmpDir()
  const router = createFetchRouter({ sendmessage: async () => jsonResponse({ ret: 0 }) })
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    await assert.rejects(adapter.send(USER_ID, ''), /正文为空/)
    await assert.rejects(adapter.send('', 'x'), /chatId/)
    assert.equal(router.method('sendmessage').length, 0)
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendAction：typing ticket 缓存 5 分钟内复用（只 getconfig 一次）', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const router = createFetchRouter(baseRoutes(updates))
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    await adapter.start()
    updates.push({ get_updates_buf: 'buf-1', msgs: [textMessage('你好')] })
    await waitFor(() => router.method('getupdates').length >= 2, '拿到 context_token')

    await adapter.sendAction(USER_ID, 'typing')
    await adapter.sendAction(USER_ID, 'typing')
    assert.equal(router.method('getconfig').length, 1, 'ticket 在 TTL 内复用')
    assert.equal(router.method('sendtyping').length, 2)
    assert.equal(router.last('sendtyping').body.ilink_user_id, USER_ID)
    assert.equal(router.last('sendtyping').body.status, 1)

    await adapter.sendAction(USER_ID, 'upload_document') // 不支持的动作：只记日志
    assert.equal(router.method('sendtyping').length, 2)
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendAction 失败只记日志，不影响正文投递', async () => {
  const dir = tmpDir()
  const sink = createLogSink()
  const router = createFetchRouter(baseRoutes(createUpdatesQueue(), {
    getconfig: async () => jsonResponse({ ret: 500, errcode: 500 }),
  }))
  const adapter = makeChannel(router, { cursorDir: dir, log: sink.log })
  try {
    await adapter.sendAction(USER_ID, 'typing')
    assert.ok(sink.text().includes('typing 状态发送失败（忽略）'))
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 诊断

test('probe：只读（只调 getconfig），三项全通过，不回凭据/ticket', async () => {
  const dir = tmpDir()
  const router = createFetchRouter(baseRoutes(createUpdatesQueue()))
  const adapter = makeChannel(router, { cursorDir: dir, allowedUserId: USER_ID })
  try {
    const checks = await adapter.probe()
    assert.deepEqual(checks.map((check) => check.id), ['credentials', 'config', 'login'])
    assert.equal(checks.every((check) => check.status === 'passed'), true)
    assert.equal(router.method('getupdates').length, 0, 'probe 不能建轮询')
    assert.equal(router.method('sendmessage').length, 0, 'probe 不能发消息')
    assert.equal(router.method('getconfig').length, 1)
    const text = JSON.stringify(checks)
    assert.ok(!text.includes(TOKEN))
    assert.ok(!text.includes('EXAMPLE_TYPING_TICKET'))
    assert.ok(!text.includes(USER_ID))
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('probe：缺 allowedUserId → login unverified；token 失效 → login failed', async () => {
  const dir = tmpDir()
  const noUser = makeChannel(createFetchRouter(baseRoutes(createUpdatesQueue())), { cursorDir: dir })
  const checks1 = await noUser.probe()
  assert.deepEqual(checks1.find((check) => check.id === 'login'), { id: 'login', status: 'unverified', reason: 'missing-user' })
  await noUser.stop()

  const router = createFetchRouter(baseRoutes(createUpdatesQueue(), {
    getconfig: async () => jsonResponse({ ret: -14, errcode: -14 }),
  }))
  const stale = makeChannel(router, { cursorDir: dir, allowedUserId: USER_ID })
  const checks2 = await stale.probe()
  assert.equal(checks2.find((check) => check.id === 'login').status, 'failed')
  assert.equal(checks2.find((check) => check.id === 'login').reason, 'token-invalid')
  await stale.stop()
  rmSync(dir, { recursive: true, force: true })
})

test('probe：不安全的 baseUrl → config failed；start 直接拒绝', async () => {
  const dir = tmpDir()
  const router = createFetchRouter(baseRoutes(createUpdatesQueue()))
  for (const [baseUrl, reason] of [
    ['http://ilinkai.weixin.qq.com', 'insecure-base-url'],
    ['https://203.0.113.5', 'unexpected-base-url'],
    ['https://example.com', 'unexpected-base-url'],
  ]) {
    const adapter = makeChannel(router, { cursorDir: dir, allowedUserId: USER_ID, baseUrl })
    const checks = await adapter.probe()
    assert.equal(checks.find((check) => check.id === 'config').reason, reason, baseUrl)
    assert.equal(checks.find((check) => check.id === 'login').reason, 'missing-credentials')
    await assert.rejects(adapter.start(), /网关地址不可用/)
    await adapter.stop()
  }
  rmSync(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------- 脱敏

test('脱敏：token / syncBuf / context_token 不进日志、status、错误', async () => {
  const dir = tmpDir()
  const updates = createUpdatesQueue()
  const sink = createLogSink()
  const router = createFetchRouter(baseRoutes(updates, {
    // 故意把敏感串塞进底层错误：适配器只记录分类摘要，不应把原文带进日志。
    getupdates: async () => {
      throw new Error(`boom ${TOKEN} ${SYNC_BUF} ${CONTEXT_TOKEN}`)
    },
  }))
  const adapter = makeChannel(router, { cursorDir: dir, log: sink.log, pollBackoffMs: 5 })
  adapter.setMessageHandler(() => {})
  try {
    await adapter.start()
    await waitFor(() => sink.text().includes('长轮询失败'), '错误日志')
    const status = adapter.status()
    const logText = sink.text()
    for (const secret of [TOKEN, SYNC_BUF, CONTEXT_TOKEN]) {
      assert.ok(!logText.includes(secret), `日志不能出现 ${secret}`)
      assert.ok(!status.includes(secret), `status 不能出现 ${secret}`)
    }
    // 底层原文只留在 cause 上（供宿主调试），不落日志、不进 status
    assert.ok(!logText.includes('boom'))
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('脱敏：redact() 兜底把进入日志的字符串里的 token 换成 ***', async () => {
  const dir = tmpDir()
  const sink = createLogSink()
  const router = createFetchRouter(baseRoutes(createUpdatesQueue()))
  const adapter = makeChannel(router, { cursorDir: dir, log: sink.log })
  try {
    // sendAction 的非法动作名会进日志；把 token 当动作名传进来，验证脱敏兜底。
    await adapter.sendAction(USER_ID, TOKEN)
    assert.ok(sink.text().includes('sendAction 不支持的动作'))
    assert.ok(!sink.text().includes(TOKEN))
    assert.ok(sink.text().includes('***'))
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('脱敏：send 失败的错误信息不含 token / Authorization', async () => {
  const dir = tmpDir()
  const router = createFetchRouter({
    sendmessage: async () => jsonResponse({ ret: 1001, errcode: 1001, errmsg: `bad ${TOKEN}` }, 400),
  })
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    let caught
    try {
      await adapter.send(USER_ID, 'hi')
    } catch (error) {
      caught = error
    }
    assert.ok(caught instanceof DeliveryRejected)
    assert.ok(!caught.message.includes(TOKEN))
    // 平台 errmsg 不进错误（可能含用户内容）
    assert.ok(!caught.message.includes('bad '))
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 出站文件（M4 sendFile）

const OUTBOUND_TMP_PREFIX = 'dsh-im-wx-out-'

/** 当前系统临时目录里本适配器创建的出站目录（用来断言「上传期间存在、结束后必删」）。 */
function outboundTmpDirs () {
  try {
    return readdirSync(tmpdir()).filter((name) => name.startsWith(OUTBOUND_TMP_PREFIX))
  } catch {
    return []
  }
}

function pdfBytes (padding = 32) {
  const bytes = new Uint8Array(5 + padding)
  bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d]) // %PDF-
  for (let index = 5; index < bytes.length; index += 1) bytes[index] = index % 251
  return bytes
}

test('sendFile：文件 → getuploadurl → CDN AES 加密上传 → file_item', async () => {
  const dir = tmpDir()
  const router = createFetchRouter(baseRoutes(createUpdatesQueue()))
  const adapter = makeChannel(router, { cursorDir: dir })
  const bytes = pdfBytes(48)
  try {
    await adapter.sendFile(USER_ID, { name: '../../季度报告.pdf', data: bytes })

    // getuploadurl：media_type 3（文件）/ 原文字节数 / md5 / PKCS7 后长度 / 随机 key 与 filekey
    const upload = router.last('getuploadurl').body
    assert.equal(upload.media_type, 3)
    assert.equal(upload.to_user_id, USER_ID)
    assert.equal(upload.rawsize, bytes.length)
    assert.equal(upload.rawfilemd5, createHash('md5').update(Buffer.from(bytes)).digest('hex'))
    assert.equal(upload.filesize, aesEcbPaddedSize(bytes.length))
    assert.equal(upload.no_need_thumb, true)
    assert.match(upload.aeskey, /^[0-9a-f]{32}$/)
    assert.match(upload.filekey, /^[0-9a-f]{32}$/)

    // CDN 上传：POST 密文，URL 带 upload_param + filekey；用 getuploadurl 的 aeskey 必须能解回原文
    const cdnCall = router.last('cdn-upload')
    assert.equal(cdnCall.init.method, 'POST')
    assert.equal(cdnCall.init.headers['content-type'], 'application/octet-stream')
    assert.match(cdnCall.url, /\/upload\?encrypted_query_param=EXAMPLE_UPLOAD_PARAM&filekey=[0-9a-f]{32}$/)
    const ciphertext = cdnCall.init.body
    assert.ok(Buffer.isBuffer(ciphertext) || ciphertext instanceof Uint8Array)
    assert.equal(ciphertext.length, aesEcbPaddedSize(bytes.length))
    assert.deepEqual(decryptAesEcb(Buffer.from(ciphertext), Buffer.from(upload.aeskey, 'hex')), Buffer.from(bytes))

    // sendmessage：file_item + 清洗后的 basename + 加密下载引用
    const message = router.last('sendmessage').body
    assert.equal(message.msg.to_user_id, USER_ID)
    assert.equal(message.msg.message_type, 2)
    assert.equal(message.msg.message_state, 2)
    const item = message.msg.item_list[0]
    assert.equal(item.type, 4)
    assert.equal(item.file_item.file_name, '季度报告.pdf')
    assert.equal(item.file_item.len, String(bytes.length))
    assert.equal(item.file_item.media.encrypt_query_param, 'EXAMPLE_DOWNLOAD_PARAM')
    assert.equal(item.file_item.media.encrypt_type, 1)
    // 出站 aes_key 约定 base64(hex 字符串)（官方插件同款）
    assert.equal(item.file_item.media.aes_key, Buffer.from(upload.aeskey, 'ascii').toString('base64'))
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendFile：按扩展名路由 image_item / video_item / file_item', async () => {
  const dir = tmpDir()
  const router = createFetchRouter(baseRoutes(createUpdatesQueue()))
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    await adapter.sendFile(USER_ID, { name: 'photo.PNG', data: pngBytes(16) })
    assert.equal(router.last('getuploadurl').body.media_type, 1)
    const imageItem = router.last('sendmessage').body.msg.item_list[0]
    assert.equal(imageItem.type, 2)
    assert.equal(typeof imageItem.image_item.mid_size, 'number')
    assert.equal(imageItem.image_item.media.encrypt_type, 1)

    await adapter.sendFile(USER_ID, { name: 'clip.mp4', data: new Uint8Array([0, 1, 2, 3]) })
    assert.equal(router.last('getuploadurl').body.media_type, 2)
    const videoItem = router.last('sendmessage').body.msg.item_list[0]
    assert.equal(videoItem.type, 5)
    assert.equal(typeof videoItem.video_item.video_size, 'number')

    await adapter.sendFile(USER_ID, { name: 'notes.txt', data: new Uint8Array([104, 105]) })
    assert.equal(router.last('getuploadurl').body.media_type, 3)
    assert.equal(router.last('sendmessage').body.msg.item_list[0].type, 4)
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendFile：超限 20MB / 空内容 / 非字节 → 本地普通错误，不发任何请求', async () => {
  const dir = tmpDir()
  const router = createFetchRouter(baseRoutes(createUpdatesQueue()))
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    await assert.rejects(
      adapter.sendFile(USER_ID, { name: 'big.bin', data: new Uint8Array(20 * 1024 * 1024 + 1) }),
      /20MB/,
    )
    await assert.rejects(adapter.sendFile(USER_ID, { name: 'empty.bin', data: new Uint8Array(0) }), /内容为空/)
    await assert.rejects(adapter.sendFile(USER_ID, { name: 'x.bin', data: 'not-bytes' }), /内容为空/)
    await assert.rejects(adapter.sendFile('', { name: 'a.bin', data: new Uint8Array(1) }), /chatId/)
    assert.equal(router.calls.length, 0, '本地校验失败不能发起任何请求')
    assert.equal(outboundTmpDirs().length, 0, '本地校验失败不能留下临时目录')
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendFile：文件名只留 basename 并截断到 120 字符', async () => {
  const dir = tmpDir()
  const router = createFetchRouter(baseRoutes(createUpdatesQueue()))
  const adapter = makeChannel(router, { cursorDir: dir })
  const bytes = new Uint8Array([1, 2, 3])
  try {
    await adapter.sendFile(USER_ID, { name: '/tmp/evil/../x.pdf', data: bytes })
    assert.equal(router.last('sendmessage').body.msg.item_list[0].file_item.file_name, 'x.pdf')
    assert.equal(router.last('cdn-upload').init.body.length, aesEcbPaddedSize(bytes.length))

    await adapter.sendFile(USER_ID, { name: `${'a'.repeat(200)}.pdf`, data: bytes })
    assert.equal(router.last('sendmessage').body.msg.item_list[0].file_item.file_name.length, 120)

    // 空文件名回退 'file'（不让路径/控制字符上线）
    await adapter.sendFile(USER_ID, { name: '', data: bytes })
    assert.equal(router.last('sendmessage').body.msg.item_list[0].file_item.file_name, 'file')
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendFile 上传失败分类：getuploadurl 400 → 拒收；CDN 429 → 限流；CDN 5xx/网络 → 未知', async () => {
  const dir = tmpDir()
  const bytes = new Uint8Array([9, 9, 9])
  async function attempt (routes) {
    const router = createFetchRouter(baseRoutes(createUpdatesQueue(), routes))
    const adapter = makeChannel(router, { cursorDir: dir })
    let caught
    try {
      await adapter.sendFile(USER_ID, { name: 'a.bin', data: bytes })
    } catch (error) {
      caught = error
    } finally {
      await adapter.stop()
    }
    return { caught, router }
  }
  try {
    const rejected = await attempt({ getuploadurl: async () => jsonResponse({ ret: 1001, errcode: 1001 }, 400) })
    assert.equal(isDefiniteSendFailure(rejected.caught), true, 'getuploadurl 400 = 明确拒收')
    assert.equal(rejected.router.method('cdn-upload').length, 0, '拿不到上传地址就不上传')

    const limited = await attempt({ 'cdn-upload': async () => jsonResponse({}, 429, { 'retry-after': '2' }) })
    assert.equal(isDefiniteSendFailure(limited.caught), true)
    assert.equal(limited.caught.retryAfterMs, 2000)

    const serverError = await attempt({ 'cdn-upload': async () => jsonResponse({ ret: 0 }, 500) })
    assert.equal(isDefiniteSendFailure(serverError.caught), false, '5xx = 送达未知')
    assert.match(serverError.caught.message, /送达未知/)
    assert.equal(serverError.router.method('sendmessage').length, 0)

    const network = await attempt({ 'cdn-upload': async () => { throw new Error('socket hang up') } })
    assert.equal(isDefiniteSendFailure(network.caught), false)
    assert.match(network.caught.message, /送达未知/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendFile 发送失败分类：sendmessage 403 → 拒收；500 → 未知', async () => {
  const dir = tmpDir()
  const bytes = new Uint8Array([7])
  async function attempt (status) {
    const router = createFetchRouter(baseRoutes(createUpdatesQueue(), {
      sendmessage: async () => jsonResponse({ ret: 0 }, status),
    }))
    const adapter = makeChannel(router, { cursorDir: dir })
    let caught
    try {
      await adapter.sendFile(USER_ID, { name: 'a.bin', data: bytes })
    } catch (error) {
      caught = error
    } finally {
      await adapter.stop()
    }
    return caught
  }
  try {
    const rejected = await attempt(403)
    assert.equal(isDefiniteSendFailure(rejected), true)
    const unknown = await attempt(500)
    assert.equal(isDefiniteSendFailure(unknown), false)
    assert.match(unknown.message, /送达未知/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendFile：临时文件 0600、上传期间存在、结束后必删', async () => {
  const dir = tmpDir()
  const before = new Set(outboundTmpDirs())
  let observed
  const bytes = pdfBytes(24)
  const router = createFetchRouter(baseRoutes(createUpdatesQueue(), {
    getuploadurl: async () => {
      // 在上传请求发出的瞬间快照临时目录：那时文件必然还在
      const created = outboundTmpDirs().filter((name) => !before.has(name))
      observed = created.map((name) => {
        const dirPath = join(tmpdir(), name)
        const entries = readdirSync(dirPath)
        const filePath = join(dirPath, entries[0])
        // 目录在 sendFile 返回后必删，所以内容/权限必须在 hook 内读取并快照下来
        return { entries, mode: statSync(filePath).mode & 0o777, content: readFileSync(filePath) }
      })
      return jsonResponse({ ret: 0, upload_param: 'EXAMPLE_UPLOAD_PARAM' })
    },
  }))
  const adapter = makeChannel(router, { cursorDir: dir })
  try {
    await adapter.sendFile(USER_ID, { name: 'report.pdf', data: Buffer.from(bytes) })
    assert.equal(observed.length, 1, '上传期间应有且只有一个出站临时目录')
    assert.deepEqual(observed[0].entries, ['report.pdf'])
    assert.equal(observed[0].mode, 0o600, '临时文件必须 0600')
    assert.deepEqual(observed[0].content, Buffer.from(bytes))
    assert.equal(
      outboundTmpDirs().filter((name) => !before.has(name)).length,
      0,
      '结束后临时目录必须删除',
    )
  } finally {
    await adapter.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendFile：aeskey / filekey / 上传参数 / token 不进日志与错误', async () => {
  const dir = tmpDir()
  const sink = createLogSink()
  const router = createFetchRouter(baseRoutes(createUpdatesQueue(), {
    sendmessage: async () => jsonResponse({ ret: 500, errcode: 500 }, 500),
  }))
  const adapter = makeChannel(router, { cursorDir: dir, log: sink.log })
  let caught
  try {
    await adapter.sendFile(USER_ID, { name: 'a.bin', data: new Uint8Array([1, 2, 3, 4]) })
  } catch (error) {
    caught = error
  } finally {
    await adapter.stop()
  }
  try {
    const upload = router.last('getuploadurl').body
    assert.ok(caught instanceof Error)
    for (const secret of [TOKEN, upload.aeskey, upload.filekey, 'EXAMPLE_UPLOAD_PARAM', 'EXAMPLE_DOWNLOAD_PARAM']) {
      assert.ok(!caught.message.includes(secret), `错误不能包含 ${secret}`)
      assert.ok(!sink.text().includes(secret), `日志不能包含 ${secret}`)
    }
    assert.ok(!caught.message.includes('Bearer'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
