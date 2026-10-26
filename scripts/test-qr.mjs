// dsh-im · 扫码 onboarding 离线测试（node --test，全程不触网）
//
// 覆盖：
//   1. 四个 connector（feishu/lark、dingtalk、wecom、weixin）的 pending→scanned→success、
//      expired、failed、传输错误与「错误不含平台正文」；
//   2. PairingHub 状态机：重复 start、轮询调度、expiresAt 过期、saving 不可取消、
//      onSuccess 抛错→failed、cancel 清理 timer、视图不含 credentials/settings/meta。
//
// 所有网络都由注入的 fetchImpl 假响应模拟；qrcode 依赖也可能没装，渲染一律注入假 render。
// 运行：node --test scripts/test-qr.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { createConnector as createFeishu } from '../lib/engine/qr/connectors/feishu.js'
import { createConnector as createDingtalk } from '../lib/engine/qr/connectors/dingtalk.js'
import { createConnector as createWecom } from '../lib/engine/qr/connectors/wecom.js'
import { createConnector as createWeixin } from '../lib/engine/qr/connectors/weixin.js'
import { PairingHub, createPairingHub, FAILURE_CODES, PAIRING_PHASES } from '../lib/engine/qr/hub.js'
import { renderQrDataUrl, isRasterQr, MISSING_QR_DEPENDENCY } from '../lib/engine/qr/render.js'

// ---------------------------------------------------------------- 假数据（一眼可辨的测试值）

const FEISHU_APP_ID = 'cli_test000000000000'
const FEISHU_APP_SECRET = 'TEST-APP-SECRET-NOT-A-REAL-ONE'
const DINGTALK_CLIENT_ID = 'dingtestclient0001'
const DINGTALK_CLIENT_SECRET = 'TEST-CLIENT-SECRET-NOT-A-REAL-ONE'
const WECOM_BOT_ID = 'test-bot-0001'
const WECOM_SECRET = 'TEST-WECOM-SECRET-NOT-A-REAL-ONE'
const WEIXIN_BOT_TOKEN = 'TEST-WEIXIN-TOKEN-NOT-A-REAL-ONE'
const OWNER_OPEN_ID = 'ou_test_owner_0001'
const WEIXIN_OWNER_ID = 'ilink_test_owner_0001'
const DEVICE_CODE = 'TEST-DEVICE-CODE-0001'
const VERIFY_URL = 'https://example.invalid/scan/TEST-DEVICE-CODE-0001'
const WECOM_VERIFY_URL = 'https://work.weixin.qq.com/ai/qc/auth/TEST-SCODE-0001'
const QR_PAYLOAD = 'https://example.invalid/qr/TEST-PAYLOAD-0001'
const FAKE_QR_IMAGE = 'data:image/png;base64,FAKE-QR-IMAGE-NOT-REAL'

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor (predicate, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await tick(5)
  }
  throw new Error(`等待超时：${label}`)
}

function deferred () {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function jsonResponse (data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Map(),
    json: async () => data,
  }
}

/**
 * 按顺序匹配 URL 的假 fetch；记录每次请求（含 method/body）便于断言协议细节。
 * routes[i].match(url, init) → boolean；reply 返回 response 或抛错。
 */
function routeFetch (routes) {
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const href = String(url)
    calls.push({ url: href, init })
    for (const route of routes) {
      if (!route.match(href, init)) continue
      if (typeof route.reply === 'function') return await route.reply(href, init)
      return route.reply
    }
    throw new Error(`测试没有为该请求准备假响应：${href}`)
  }
  fetchImpl.calls = calls
  return fetchImpl
}

function bodyOf (init) {
  return typeof init?.body === 'string' ? init.body : ''
}

function formOf (init) {
  return new URLSearchParams(bodyOf(init))
}

/** 断言错误只有静态原因码，且消息里没有平台正文 / 凭据 / 设备码。 */
function assertStaticError (error, code, forbidden = []) {
  assert.ok(error instanceof Error, '应抛 Error')
  assert.equal(error.code, code)
  const text = `${error.message} ${error.cause ?? ''}`
  for (const value of [DEVICE_CODE, FEISHU_APP_SECRET, DINGTALK_CLIENT_SECRET, WECOM_SECRET, WEIXIN_BOT_TOKEN, QR_PAYLOAD, ...forbidden]) {
    assert.ok(!text.includes(value), `错误信息泄露了敏感值：${value}`)
  }
}

// ================================================================ feishu / lark

function feishuFetch ({ polls, base = 'https://accounts.feishu.cn' } = {}) {
  const queue = Array.isArray(polls) ? [...polls] : [{ error: 'authorization_pending' }]
  return routeFetch([
    {
      match: (url, init) => url === `${base}/oauth/v1/app/registration` && formOf(init).get('action') === 'init',
      reply: () => jsonResponse({ code: 0 }),
    },
    {
      match: (url, init) => url === `${base}/oauth/v1/app/registration` && formOf(init).get('action') === 'begin',
      reply: () => jsonResponse({ device_code: DEVICE_CODE, verification_uri_complete: VERIFY_URL, expire_in: 120, interval: 1 }),
    },
    {
      match: (url, init) => url === `${base}/oauth/v1/app/registration` && formOf(init).get('action') === 'poll',
      reply: () => {
        const next = queue.length > 1 ? queue.shift() : queue[0]
        if (next instanceof Error) throw next
        return jsonResponse(next)
      },
    },
  ])
}

test('feishu connector：init→begin→poll pending 后 success，返回 appId/appSecret 与 ownerOpenId', async () => {
  const fetchImpl = feishuFetch({
    polls: [
      { error: 'authorization_pending' },
      { client_id: FEISHU_APP_ID, client_secret: FEISHU_APP_SECRET, user_info: { open_id: OWNER_OPEN_ID } },
    ],
  })
  const connector = createFeishu({ platform: 'feishu', fetchImpl })
  const started = await connector.start()
  assert.equal(started.qrPayload, VERIFY_URL)
  assert.equal(started.pollIntervalMs, 1000)
  assert.ok(started.expiresAt > Date.now())
  assert.equal(started.meta.deviceCode, DEVICE_CODE)

  // 协议细节：begin 必须带 archetype=PersonalAgent，poll 必须带设备码
  const beginForm = formOf(fetchImpl.calls.find((call) => formOf(call.init).get('action') === 'begin').init)
  assert.equal(beginForm.get('archetype'), 'PersonalAgent')
  assert.equal(beginForm.get('request_user_info'), 'open_id')

  assert.deepEqual(await connector.poll(), { status: 'pending' })
  const polled = await connector.poll()
  assert.equal(polled.status, 'success')
  assert.deepEqual(polled.credentials, { appId: FEISHU_APP_ID, appSecret: FEISHU_APP_SECRET })
  assert.equal(polled.ownerOpenId, OWNER_OPEN_ID)
  // credentials 里不能顺带混入 ownerOpenId
  assert.ok(!('ownerOpenId' in polled.credentials))
  const pollForm = formOf(fetchImpl.calls.at(-1).init)
  assert.equal(pollForm.get('device_code'), DEVICE_CODE)
})

test('feishu connector：slow_down 抬高轮询间隔，expired_token/access_denied 映射为 expired/failed', async () => {
  const slow = createFeishu({ platform: 'feishu', fetchImpl: feishuFetch({ polls: [{ error: 'slow_down' }, { error: 'expired_token' }] }) })
  await slow.start()
  assert.deepEqual(await slow.poll(), { status: 'pending', pollIntervalMs: 10000 })
  assert.deepEqual(await slow.poll(), { status: 'expired' })

  const denied = createFeishu({ platform: 'feishu', fetchImpl: feishuFetch({ polls: [{ error: 'access_denied' }] }) })
  await denied.start()
  const polled = await denied.poll()
  assert.equal(polled.status, 'failed')
  // 平台正文不外传：failed 不带 error 字段
  assert.equal(polled.error, undefined)
})

test('feishu connector：lark 用 accounts.larksuite.com，飞书票号扫出 Lark 租户后轮询切域', async () => {
  const larkFetch = feishuFetch({ base: 'https://accounts.larksuite.com', polls: [{ error: 'authorization_pending' }] })
  const lark = createFeishu({ platform: 'lark', fetchImpl: larkFetch })
  await lark.start()
  assert.ok(larkFetch.calls.every((call) => call.url.startsWith('https://accounts.larksuite.com')))

  // 飞书域拿到的票号，第一次 poll 报 tenant_brand=lark，后续应改走国际站
  const switchFetch = routeFetch([
    {
      match: (url, init) => url === 'https://accounts.feishu.cn/oauth/v1/app/registration' && formOf(init).get('action') !== 'poll',
      reply: (url, init) => formOf(init).get('action') === 'begin'
        ? jsonResponse({ device_code: DEVICE_CODE, verification_uri_complete: VERIFY_URL, expire_in: 60, interval: 1 })
        : jsonResponse({ code: 0 }),
    },
    {
      match: (url) => url === 'https://accounts.feishu.cn/oauth/v1/app/registration',
      reply: () => jsonResponse({ error: 'authorization_pending', user_info: { tenant_brand: 'Lark' } }),
    },
    {
      match: (url) => url === 'https://accounts.larksuite.com/oauth/v1/app/registration',
      reply: () => jsonResponse({ client_id: FEISHU_APP_ID, client_secret: FEISHU_APP_SECRET }),
    },
  ])
  const connector = createFeishu({ platform: 'feishu', fetchImpl: switchFetch })
  await connector.start()
  assert.equal((await connector.poll()).status, 'pending')
  assert.equal((await connector.poll()).status, 'success')
  assert.ok(switchFetch.calls.at(-1).url.startsWith('https://accounts.larksuite.com'))
})

test('feishu connector：传输失败→network，HTTP 500→failed，错误不含平台正文', async () => {
  const offline = routeFetch([{ match: () => true, reply: () => { throw new TypeError('fetch failed') } }])
  const connector = createFeishu({ platform: 'feishu', fetchImpl: offline })
  const error = await connector.start().then(() => null, (err) => err)
  assertStaticError(error, 'network')

  const broken = routeFetch([{ match: () => true, reply: () => jsonResponse({ error: 'SECRET-PLATFORM-BODY' }, 500) }])
  const failed = createFeishu({ platform: 'feishu', fetchImpl: broken })
  const second = await failed.start().then(() => null, (err) => err)
  assertStaticError(second, 'failed', ['SECRET-PLATFORM-BODY'])
})

// ================================================================ dingtalk

function dingtalkFetch ({ polls = [{ status: 'WAITING' }], init = { errcode: 0, nonce: 'TEST-NONCE-0001' } } = {}) {
  const queue = [...polls]
  return routeFetch([
    { match: (url) => url.endsWith('/app/registration/init'), reply: () => jsonResponse(init) },
    {
      match: (url) => url.endsWith('/app/registration/begin'),
      reply: () => jsonResponse({ errcode: 0, device_code: DEVICE_CODE, verification_uri_complete: VERIFY_URL, expires_in: 600, interval: 2 }),
    },
    {
      match: (url) => url.endsWith('/app/registration/poll'),
      reply: () => {
        const next = queue.length > 1 ? queue.shift() : queue[0]
        if (next instanceof Error) throw next
        return jsonResponse(next)
      },
    },
  ])
}

test('dingtalk connector：init(source=DING_DWS_CLAW)→begin→pending 后 success 返回 clientId/clientSecret', async () => {
  const fetchImpl = dingtalkFetch({
    polls: [{ status: 'WAITING' }, { status: 'SUCCESS', client_id: DINGTALK_CLIENT_ID, client_secret: DINGTALK_CLIENT_SECRET }],
  })
  const connector = createDingtalk({ platform: 'dingtalk', fetchImpl })
  const started = await connector.start()
  assert.equal(started.qrPayload, VERIFY_URL)
  assert.equal(started.pollIntervalMs, 2000)
  assert.equal(JSON.parse(bodyOf(fetchImpl.calls[0].init)).source, 'DING_DWS_CLAW')

  assert.equal((await connector.poll()).status, 'pending')
  const polled = await connector.poll()
  assert.equal(polled.status, 'success')
  assert.deepEqual(polled.credentials, { clientId: DINGTALK_CLIENT_ID, clientSecret: DINGTALK_CLIENT_SECRET })
})

test('dingtalk connector：EXPIRED→expired、FAIL→failed，errcode≠0 抛 failed', async () => {
  const expired = createDingtalk({ platform: 'dingtalk', fetchImpl: dingtalkFetch({ polls: [{ status: 'EXPIRED' }] }) })
  await expired.start()
  assert.equal((await expired.poll()).status, 'expired')

  const fail = createDingtalk({ platform: 'dingtalk', fetchImpl: dingtalkFetch({ polls: [{ status: 'FAIL', fail_reason: 'SECRET-PLATFORM-BODY' }] }) })
  await fail.start()
  const polled = await fail.poll()
  assert.equal(polled.status, 'failed')
  assert.equal(polled.error, undefined)

  const denied = createDingtalk({ platform: 'dingtalk', fetchImpl: dingtalkFetch({ init: { errcode: 40078, errmsg: 'SECRET-PLATFORM-BODY' } }) })
  const error = await denied.start().then(() => null, (err) => err)
  assertStaticError(error, 'failed', ['SECRET-PLATFORM-BODY'])
})

// ================================================================ wecom

function wecomFetch ({ polls = [{ data: { status: 'waiting' } }], authUrl = WECOM_VERIFY_URL } = {}) {
  const queue = [...polls]
  return routeFetch([
    {
      match: (url) => url.startsWith('https://work.weixin.qq.com/ai/qc/generate'),
      reply: () => jsonResponse({ data: { scode: 'TEST-SCODE-0001', auth_url: authUrl } }),
    },
    {
      match: (url) => url.startsWith('https://work.weixin.qq.com/ai/qc/query_result'),
      reply: () => {
        const next = queue.length > 1 ? queue.shift() : queue[0]
        if (next instanceof Error) throw next
        return jsonResponse(next)
      },
    },
  ])
}

test('wecom connector：generate→poll pending 后 success 返回 botId/secret', async () => {
  const fetchImpl = wecomFetch({
    polls: [
      { data: { status: 'waiting' } },
      { data: { status: 'success', bot_info: { botid: WECOM_BOT_ID, secret: WECOM_SECRET } } },
    ],
  })
  const connector = createWecom({ platform: 'wecom', fetchImpl })
  const started = await connector.start()
  assert.equal(started.qrPayload, WECOM_VERIFY_URL)
  assert.equal(started.pollIntervalMs, 3000)
  const generateUrl = new URL(fetchImpl.calls[0].url)
  assert.equal(generateUrl.searchParams.get('source'), 'dsh-im')

  assert.equal((await connector.poll()).status, 'pending')
  const polled = await connector.poll()
  assert.equal(polled.status, 'success')
  assert.deepEqual(polled.credentials, { botId: WECOM_BOT_ID, secret: WECOM_SECRET })
  const pollUrl = new URL(fetchImpl.calls.at(-1).url)
  assert.equal(pollUrl.searchParams.get('scode'), 'TEST-SCODE-0001')
})

test('wecom connector：expired/timeout→expired，fail→failed，非企业微信域 auth_url 直接 failed', async () => {
  const expired = createWecom({ platform: 'wecom', fetchImpl: wecomFetch({ polls: [{ data: { status: 'timeout' } }] }) })
  await expired.start()
  assert.equal((await expired.poll()).status, 'expired')

  const failed = createWecom({ platform: 'wecom', fetchImpl: wecomFetch({ polls: [{ data: { status: 'fail' } }] }) })
  await failed.start()
  assert.equal((await failed.poll()).status, 'failed')

  const evil = createWecom({ platform: 'wecom', fetchImpl: wecomFetch({ authUrl: 'https://example.invalid/steal' }) })
  const error = await evil.start().then(() => null, (err) => err)
  assertStaticError(error, 'failed')
})

// ================================================================ weixin

function weixinFetch ({ polls = [{ status: 'waiting' }] } = {}) {
  const queue = [...polls]
  return routeFetch([
    {
      match: (url) => url.includes('/ilink/bot/get_bot_qrcode'),
      reply: () => jsonResponse({ ret: 0, qrcode: 'TEST-QRCODE-0001', qrcode_img_content: QR_PAYLOAD }),
    },
    {
      match: (url) => url.includes('/ilink/bot/get_qrcode_status'),
      reply: () => {
        const next = queue.length > 1 ? queue.shift() : queue[0]
        if (next instanceof Error) throw next
        return jsonResponse(next)
      },
    },
  ])
}

test('weixin connector：pending→scanned→success，回 botToken/bound/allowedUserId/baseUrl 与 ownerOpenId', async () => {
  const fetchImpl = weixinFetch({
    polls: [
      { ret: 0, status: 'scaned' },
      {
        ret: 0,
        status: 'confirmed',
        bot_token: WEIXIN_BOT_TOKEN,
        ilink_user_id: WEIXIN_OWNER_ID,
        baseurl: 'https://ilink.example.invalid',
      },
    ],
  })
  const connector = createWeixin({ platform: 'weixin', fetchImpl })
  const started = await connector.start()
  assert.equal(started.qrPayload, QR_PAYLOAD)
  assert.equal(started.pollIntervalMs, 2000)
  // 设备指纹头存在但不含身份信息
  assert.ok(fetchImpl.calls[0].init.headers['X-WECHAT-UIN'])
  assert.equal(fetchImpl.calls[0].init.method, 'POST')

  assert.deepEqual(await connector.poll(), { status: 'scanned' })
  const polled = await connector.poll()
  assert.equal(polled.status, 'success')
  assert.deepEqual(polled.credentials, {
    botToken: WEIXIN_BOT_TOKEN,
    bound: '1',
    allowedUserId: WEIXIN_OWNER_ID,
    baseUrl: 'https://ilink.example.invalid',
  })
  assert.equal(polled.ownerOpenId, WEIXIN_OWNER_ID)
  assert.equal(new URL(fetchImpl.calls.at(-1).url).searchParams.get('qrcode'), 'TEST-QRCODE-0001')
})

test('weixin connector：ret=1 视为 pending，expired→expired，其余非零 ret/errcode→failed', async () => {
  const pending = createWeixin({ platform: 'weixin', fetchImpl: weixinFetch({ polls: [{ ret: 1, errcode: 0 }] }) })
  await pending.start()
  assert.equal((await pending.poll()).status, 'pending')

  const expired = createWeixin({ platform: 'weixin', fetchImpl: weixinFetch({ polls: [{ ret: 0, status: 'expired' }] }) })
  await expired.start()
  assert.equal((await expired.poll()).status, 'expired')

  const denied = createWeixin({ platform: 'weixin', fetchImpl: weixinFetch({ polls: [{ ret: -1, errcode: 40001 }] }) })
  await denied.start()
  const error = await denied.poll().then(() => null, (err) => err)
  assertStaticError(error, 'failed')

  const offline = routeFetch([{ match: () => true, reply: () => { throw new TypeError('fetch failed') } }])
  const connector = createWeixin({ platform: 'weixin', fetchImpl: offline })
  const network = await connector.start().then(() => null, (err) => err)
  assertStaticError(network, 'network')
})

// ================================================================ render

test('render：空内容直接拒绝；缺可选依赖时抛「请安装可选依赖 qrcode」，装了就返回 data URL', async () => {
  await assert.rejects(() => renderQrDataUrl(''), /二维码内容为空/)
  await assert.rejects(() => renderQrDataUrl(null), /二维码内容为空/)
  assert.equal(isRasterQr(FAKE_QR_IMAGE), true)
  assert.equal(isRasterQr('https://example.invalid/qr'), false)

  const outcome = await renderQrDataUrl(QR_PAYLOAD).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }))
  if (outcome.ok) {
    assert.match(outcome.value, /^data:image\/png;base64,/)
  } else {
    assert.equal(outcome.error.message, MISSING_QR_DEPENDENCY)
    assert.match(outcome.error.message, /请安装可选依赖 qrcode/)
  }
})

// ================================================================ PairingHub

const START = Object.freeze({ qrPayload: QR_PAYLOAD, expiresAt: () => Date.now() + 30_000, pollIntervalMs: 50 })

/**
 * 假 connector 工厂：start/poll 由测试脚本控制，并统计调用次数。
 */
function fakeConnector ({ start, poll } = {}) {
  const state = { starts: 0, polls: 0, cancels: 0, settings: undefined, signals: [] }
  const factory = ({ settings }) => {
    state.settings = settings
    return {
      async start (signal) {
        state.starts += 1
        state.signals.push(signal)
        return await (start ? start(signal) : { ...START, expiresAt: START.expiresAt() })
      },
      async poll (signal) {
        state.polls += 1
        return await (poll ? poll(state.polls, signal) : { status: 'pending' })
      },
      cancel () { state.cancels += 1 },
    }
  }
  factory.state = state
  return factory
}

function makeHub ({ connector, onSuccess, render, log } = {}) {
  const lines = []
  const renders = []
  const hub = new PairingHub({
    log: log ?? { info: (line) => lines.push(line), warn: (line) => lines.push(line), error: (line) => lines.push(line) },
    connectors: { feishu: connector ?? fakeConnector() },
    render: render ?? (async (payload) => { renders.push(payload); return FAKE_QR_IMAGE }),
    onSuccess,
  })
  return { hub, lines, renders }
}

test('PairingHub：start 期间 phase=starting，完成后 waiting；重复 start 不重复发起', async () => {
  const gate = deferred()
  const connector = fakeConnector({ start: () => gate.promise })
  const { hub, renders } = makeHub({ connector })
  try {
    const first = hub.start('feishu', { label: '工作号' })
    // start 是同步登记会话后再 await 的：此刻应已可见 starting
    assert.equal(hub.status('feishu').phase, 'starting')
    assert.deepEqual(hub.status('feishu'), { platform: 'feishu', phase: 'starting' })

    const duplicate = await hub.start('feishu')
    assert.equal(duplicate.phase, 'starting')
    assert.equal(connector.state.starts, 1, '重复 start 不能再次请求平台')

    gate.resolve({ ...START, expiresAt: Date.now() + 30_000 })
    const view = await first
    assert.equal(view.phase, 'waiting')
    assert.equal(view.qrImage, FAKE_QR_IMAGE)
    assert.equal(view.pollIntervalMs, 50)
    assert.ok(view.expiresAt > Date.now())
    assert.deepEqual(renders, [QR_PAYLOAD])
    assert.equal(connector.state.settings.label, '工作号')
    assert.deepEqual(Object.keys(view).sort(), ['expiresAt', 'phase', 'platform', 'pollIntervalMs', 'qrImage'])
  } finally {
    hub.dispose()
  }
})

test('PairingHub：轮询 pending→scanned→success，onSuccess 收到凭据+settings+ownerOpenId 并回填 accountId', async () => {
  const connector = fakeConnector({
    poll: (count) => {
      if (count === 1) return { status: 'pending' }
      if (count === 2) return { status: 'scanned' }
      return {
        status: 'success',
        credentials: { appId: FEISHU_APP_ID, appSecret: FEISHU_APP_SECRET },
        ownerOpenId: OWNER_OPEN_ID,
      }
    },
  })
  const calls = []
  const { hub } = makeHub({
    connector,
    onSuccess: async (platform, payload) => { calls.push({ platform, payload }); return { account: { id: 'feishu_test00000001' } } },
  })
  try {
    await hub.start('feishu', { label: '扫码号' })
    await waitFor(() => hub.status('feishu').phase === 'scanned', 'scanned')
    const view = await waitFor(() => {
      const current = hub.status('feishu')
      return current.phase === 'success' ? current : false
    }, 'success')
    assert.equal(view.accountId, 'feishu_test00000001')
    assert.equal(view.qrImage, undefined, 'success 后不能再暴露二维码')
    assert.equal(connector.state.polls >= 3, true)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].platform, 'feishu')
    assert.deepEqual(calls[0].payload.credentials, { appId: FEISHU_APP_ID, appSecret: FEISHU_APP_SECRET })
    assert.deepEqual(calls[0].payload.settings, { label: '扫码号' })
    assert.equal(calls[0].payload.ownerOpenId, OWNER_OPEN_ID)
  } finally {
    hub.dispose()
  }
})

test('PairingHub：saving 阶段拒绝 cancel，onSuccess 完成后置 success', async () => {
  const gate = deferred()
  const connector = fakeConnector({
    poll: () => ({ status: 'success', credentials: { appId: FEISHU_APP_ID, appSecret: FEISHU_APP_SECRET } }),
  })
  const { hub } = makeHub({ connector, onSuccess: () => gate.promise })
  try {
    await hub.start('feishu')
    await waitFor(() => hub.status('feishu').phase === 'saving', 'saving')
    const refused = hub.cancel('feishu')
    assert.equal(refused.phase, 'saving', 'saving 阶段取消必须被拒绝')
    assert.equal(hub.status('feishu').phase, 'saving')

    gate.resolve({ account: { id: 'feishu_test00000002' } })
    const view = await waitFor(() => {
      const current = hub.status('feishu')
      return current.phase === 'success' ? current : false
    }, 'success')
    assert.equal(view.accountId, 'feishu_test00000002')
    assert.equal(connector.state.cancels >= 1, true, '终态后应通知 connector 清理')
  } finally {
    hub.dispose()
  }
})

test('PairingHub：onSuccess 抛错 → failed / error=failed，且不泄露异常正文', async () => {
  const connector = fakeConnector({
    poll: () => ({ status: 'success', credentials: { appId: FEISHU_APP_ID, appSecret: FEISHU_APP_SECRET } }),
  })
  const { hub, lines } = makeHub({
    connector,
    onSuccess: async () => { throw new Error(`落库失败 ${FEISHU_APP_SECRET} ${DEVICE_CODE}`) },
  })
  try {
    await hub.start('feishu')
    const view = await waitFor(() => {
      const current = hub.status('feishu')
      return current.phase === 'failed' ? current : false
    }, 'failed')
    assert.equal(view.error, 'failed')
    assert.equal(view.qrImage, undefined)
    assert.ok(!lines.join('\n').includes(FEISHU_APP_SECRET), '日志不能出现凭据')
    assert.ok(!lines.join('\n').includes(DEVICE_CODE), '日志不能出现设备码')
  } finally {
    hub.dispose()
  }
})

test('PairingHub：cancel 清掉轮询与过期 timer，视图回 idle', async () => {
  const connector = fakeConnector()
  const { hub } = makeHub({ connector })
  try {
    await hub.start('feishu')
    await waitFor(() => connector.state.polls >= 1, '至少轮询一次')
    const idle = hub.cancel('feishu')
    assert.deepEqual(idle, { platform: 'feishu', phase: 'idle' })
    const pollsAfterCancel = connector.state.polls
    await tick(160)
    assert.equal(connector.state.polls, pollsAfterCancel, '取消后不能再轮询')
    assert.equal(connector.state.cancels >= 1, true)
    assert.equal(hub.size, 0)
    assert.deepEqual(hub.status('feishu'), { platform: 'feishu', phase: 'idle' })
  } finally {
    hub.dispose()
  }
})

test('PairingHub：到达 expiresAt 自动 expired 并清空二维码，refresh 可重新生成', async () => {
  let starts = 0
  const connector = fakeConnector({
    start: () => {
      starts += 1
      return { qrPayload: QR_PAYLOAD, expiresAt: Date.now() + 80, pollIntervalMs: 50 }
    },
  })
  const { hub, renders } = makeHub({ connector })
  try {
    await hub.start('feishu')
    const expired = await waitFor(() => {
      const current = hub.status('feishu')
      return current.phase === 'expired' ? current : false
    }, 'expired')
    assert.equal(expired.error, 'expired')
    assert.equal(expired.qrImage, undefined)
    assert.equal(starts, 1)

    const pollsAfterExpire = connector.state.polls
    await tick(160)
    assert.equal(connector.state.polls, pollsAfterExpire, '过期后轮询必须停止')

    const refreshed = await hub.refresh('feishu')
    assert.equal(refreshed.phase, 'waiting')
    assert.equal(starts, 2, 'refresh 必须重新发起平台请求')
    assert.equal(renders.length, 2)
  } finally {
    hub.dispose()
  }
})

test('PairingHub：connector 报错映射为静态原因码；渲染失败 → failed 且日志保留可读静态原因', async () => {
  const network = fakeConnector({ start: async () => { throw Object.assign(new Error('boom SECRET-PLATFORM-BODY'), { code: 'network' }) } })
  const first = makeHub({ connector: network })
  try {
    const view = await first.hub.start('feishu')
    assert.equal(view.phase, 'failed')
    assert.equal(view.error, 'network')
    assert.ok(!first.lines.join('\n').includes('SECRET-PLATFORM-BODY'))
  } finally {
    first.hub.dispose()
  }

  const renderFail = fakeConnector()
  const second = makeHub({ connector: renderFail, render: async () => { throw new Error(MISSING_QR_DEPENDENCY) } })
  try {
    const view = await second.hub.start('feishu')
    assert.equal(view.phase, 'failed')
    assert.equal(view.error, 'failed')
    assert.ok(!view.qrImage)
    assert.ok(second.lines.join('\n').includes('请安装可选依赖 qrcode'), '渲染失败原因应可读，便于排障')
    assert.ok(!second.lines.join('\n').includes(QR_PAYLOAD), '日志不能出现二维码内容')
  } finally {
    second.hub.dispose()
  }
})

test('PairingHub：视图白名单——任何阶段都不出现 credentials/settings/meta/secret', async () => {
  const connector = fakeConnector({
    poll: () => ({ status: 'success', credentials: { appId: FEISHU_APP_ID, appSecret: FEISHU_APP_SECRET } }),
  })
  const { hub } = makeHub({ connector, onSuccess: async () => ({ account: { id: 'feishu_test00000003' } }) })
  try {
    const phases = new Set()
    const snapshot = () => {
      const view = hub.status('feishu')
      phases.add(view.phase)
      return JSON.stringify(view)
    }
    await hub.start('feishu', { secretSettings: 'TEST-SETTINGS-NOT-A-REAL-ONE' })
    const started = snapshot()
    await waitFor(() => hub.status('feishu').phase === 'success', 'success')
    const done = snapshot()

    for (const json of [started, done]) {
      for (const key of ['credentials', 'settings', 'meta', 'appSecret', 'ownerOpenId', 'secretSettings']) {
        assert.ok(!json.includes(key), `视图不应包含 ${key}`)
      }
      assert.ok(!json.includes(FEISHU_APP_SECRET), '视图不能包含凭据值')
      assert.ok(!json.includes(OWNER_OPEN_ID), '视图不能包含 ownerOpenId')
    }
    const view = hub.status('feishu')
    assert.deepEqual(Object.keys(view).sort(), ['accountId', 'phase', 'platform'])
    assert.equal(phases.has('waiting'), true)
    assert.equal(phases.has('success'), true)
  } finally {
    hub.dispose()
  }
})

test('PairingHub：未知平台抛 unsupported；dispose 清空所有会话且状态回 idle', async () => {
  const { hub } = makeHub()
  try {
    await assert.rejects(() => hub.start('telegram'), (error) => error.code === 'unsupported')
    await assert.rejects(() => hub.start(''), (error) => error.code === 'unsupported')
    assert.equal(FAILURE_CODES.includes('unsupported'), true)
    assert.equal(PAIRING_PHASES.includes('idle'), true)

    await hub.start('feishu')
    hub.dispose()
    assert.deepEqual(hub.status('feishu'), { platform: 'feishu', phase: 'idle' })
    await assert.rejects(() => hub.start('feishu'), /已卸载/)
  } finally {
    hub.dispose()
  }
})

test('PairingHub：createPairingHub 工厂等价可用；日志全程不含二维码/设备码/凭据', async () => {
  const connector = fakeConnector({
    poll: () => ({ status: 'success', credentials: { appId: FEISHU_APP_ID, appSecret: FEISHU_APP_SECRET } }),
  })
  const lines = []
  const hub = createPairingHub({
    log: (line) => lines.push(line),
    connectors: { feishu: connector },
    render: async () => FAKE_QR_IMAGE,
    onSuccess: async () => ({ account: { id: 'feishu_test00000004' } }),
  })
  try {
    const view = await hub.start('feishu')
    assert.equal(view.phase, 'waiting')
    await waitFor(() => hub.status('feishu').phase === 'success', 'success')
    const logText = lines.join('\n')
    for (const secret of [FEISHU_APP_SECRET, DEVICE_CODE, QR_PAYLOAD, FAKE_QR_IMAGE.slice(0, 24), OWNER_OPEN_ID]) {
      assert.ok(!logText.includes(secret), `日志泄露：${secret}`)
    }
    assert.ok(logText.includes('[qr]'), '日志应带 [qr] 前缀便于检索')
    assert.ok(lines.length >= 3, '应有 starting/waiting/success 等阶段日志')
  } finally {
    hub.dispose()
  }
})

test('PairingHub：轮询瞬时失败（<3 次）可恢复，不中断配对', async () => {
  const connector = fakeConnector({
    poll: (count) => {
      if (count <= 2) throw Object.assign(new Error('flaky SECRET-PLATFORM-BODY'), { code: 'network' })
      return { status: 'success', credentials: { appId: FEISHU_APP_ID, appSecret: FEISHU_APP_SECRET } }
    },
  })
  const { hub, lines } = makeHub({ connector, onSuccess: async () => ({ account: { id: 'feishu_test00000005' } }) })
  try {
    await hub.start('feishu')
    const view = await waitFor(() => {
      const current = hub.status('feishu')
      return current.phase === 'success' ? current : false
    }, '瞬时失败后成功')
    assert.equal(view.accountId, 'feishu_test00000005')
    assert.equal(connector.state.polls >= 3, true)
    assert.ok(!lines.join('\n').includes('SECRET-PLATFORM-BODY'), '轮询错误不能把平台正文写进日志')
  } finally {
    hub.dispose()
  }
})

test('PairingHub：轮询连续 3 次失败 → failed/network，并停止空转', async () => {
  const connector = fakeConnector({
    poll: () => { throw Object.assign(new Error('down'), { code: 'network' }) },
  })
  const { hub } = makeHub({ connector })
  try {
    await hub.start('feishu')
    const view = await waitFor(() => {
      const current = hub.status('feishu')
      return current.phase === 'failed' ? current : false
    }, '连续失败后 failed')
    assert.equal(view.error, 'network')
    assert.equal(connector.state.polls, 3)
    await tick(160)
    assert.equal(connector.state.polls, 3, 'failed 后必须停止轮询')
  } finally {
    hub.dispose()
  }
})

test('PairingHub：connector 在 poll 中声明 expired → 直接 expired，不按失败重试', async () => {
  const connector = fakeConnector({
    poll: () => { throw Object.assign(new Error('expired'), { code: 'expired' }) },
  })
  const { hub } = makeHub({ connector })
  try {
    await hub.start('feishu')
    const view = await waitFor(() => {
      const current = hub.status('feishu')
      return current.phase === 'expired' ? current : false
    }, 'poll 抛 expired')
    assert.equal(view.error, 'expired')
    assert.equal(connector.state.polls, 1, 'expired 不应重试')
  } finally {
    hub.dispose()
  }
})
