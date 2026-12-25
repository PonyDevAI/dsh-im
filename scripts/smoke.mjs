// dsh-im · 离线冒烟（不触网、不依赖宿主）
//
// 覆盖：分片、准入、会话映射、账号/凭据引用、审批/提问解析、投递三态、API 围栏、
//       引擎「入站 → 合并 → 注入」与「assistant 事件 → 分片投递」的最小闭环。
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { splitText } from '../lib/engine/delivery.js'
import { DeliveryJournal, Deliverer } from '../lib/engine/delivery.js'
import { decideAccess, decidePrivateAccess, canAnswerInteraction, canRunCommands } from '../lib/engine/access.js'
import { splitSegments, randomSegmentDelay } from '../lib/engine/segments.js'
import { assistantText, isInterimPreamble } from '../lib/engine/assistant-text.js'
import { KeyedSerialQueue, MergeWindow } from '../lib/engine/queue.js'
import { SessionStore, SessionRouter, createImSessionId, parseImSessionId, sessionKeyOf } from '../lib/engine/sessions.js'
import { ChannelManager } from '../lib/manager.js'
import { AccountsStore, accountIdOf, normalizeSettings } from '../lib/accounts.js'
import { CredentialBridge } from '../lib/credentials.js'
import { SeenStore } from '../lib/engine/seen.js'
import { ApprovalBroker, parseApprovalVerdict } from '../lib/engine/approvals.js'
import { QuestionBroker, parseQuestionAnswer } from '../lib/engine/questions.js'
import { parseCommand } from '../lib/engine/commands.js'
import { ImEngine } from '../lib/engine/engine.js'
import { createApiHandler } from '../lib/api.js'
import { DeliveryRejected } from '../lib/channels/contract.js'
import { getChannelMeta, listChannelMeta } from '../lib/channels/registry.js'
import { compareVersions, isNewer, checkForUpdate, resetUpdateCache } from '../lib/update-check.js'

let passed = 0
const failures = []
async function test (name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${name}`)
  } catch (error) {
    failures.push({ name, error })
    console.error(`FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`)
  }
}

const root = mkdtempSync(join(tmpdir(), 'dsh-im-smoke-'))
const stateDir = join(root, 'im')
process.env.DSH_HOME = join(root, 'home')

console.log('\n[dsh-im smoke] 纯函数与解析')

await test('分片：短文本不切', () => {
  assert.deepEqual(splitText('hello', 4000), ['hello'])
})

await test('分片：长文本按上限切且带域名前缀', () => {
  const text = Array.from({ length: 400 }, (_, i) => `第 ${i} 行：这是一段用于测试分片的文本。`).join('\n')
  const parts = splitText(text, 500)
  assert.ok(parts.length > 1)
  for (const part of parts) assert.ok(part.length <= 620, `分片超长: ${part.length}`)
  assert.match(parts[0], /^\(\d+\/\d+\)/)
})

await test('分片：围栏代码块被补全', () => {
  const body = Array.from({ length: 200 }, (_, i) => `const v${i} = ${i}`).join('\n')
  const parts = splitText('说明\n```js\n' + body + '\n```\n结束', 400)
  assert.ok(parts.length > 1)
  for (const part of parts.filter((item) => item.includes('```'))) {
    assert.equal((part.match(/```/g) || []).length % 2, 0, '围栏未闭合')
  }
})

await test('分片：表格分片重复表头', () => {
  const rows = Array.from({ length: 120 }, (_, i) => `| r${i} | ${'x'.repeat(30)} |`).join('\n')
  const table = `| a | b |\n| - | - |\n${rows}`
  const parts = splitText(table + '\n\n尾巴', 400)
  const tables = parts.filter((part) => part.trimStart().startsWith('|'))
  assert.ok(tables.length >= 2)
  for (const part of tables) assert.match(part, /^\| a \| b \|/)
})

await test('准入：群聊未被 @ 忽略', () => {
  assert.equal(decideAccess({ kind: 'group', addressed: false }).action, 'ignore')
  assert.equal(decideAccess({ kind: 'group', addressed: true }).action, 'continue')
  assert.equal(decideAccess({ kind: 'dm' }).action, 'continue')
})

await test('准入：群聊账号级 groupAccess（all / approved / disabled）', () => {
  assert.equal(decideAccess({ kind: 'group', addressed: true, groupAccess: 'all', userAllowed: false }).action, 'continue')
  assert.equal(decideAccess({ kind: 'group', addressed: true, groupAccess: 'approved', userAllowed: false }).action, 'ignore')
  assert.equal(decideAccess({ kind: 'group', addressed: true, groupAccess: 'approved', userAllowed: true }).action, 'continue')
  assert.equal(decideAccess({ kind: 'group', addressed: true, groupAccess: 'disabled', userAllowed: true }).action, 'ignore')
  assert.equal(decideAccess({ kind: 'dm', addressed: true, groupAccess: 'disabled', userAllowed: true }).action, 'continue')
  assert.equal(decideAccess({ kind: 'group', addressed: false, groupAccess: 'all', userAllowed: true }).action, 'ignore')
})

await test('准入：私聊 approved/all/渠道白名单三态', () => {
  assert.equal(decidePrivateAccess({ userId: 'u1', privateAccess: 'approved', allowed: [] }), 'pending')
  assert.equal(decidePrivateAccess({ userId: 'u1', privateAccess: 'approved', allowed: ['u1'] }), 'allow')
  assert.equal(decidePrivateAccess({ userId: 'u1', privateAccess: 'all', allowed: [] }), 'allow')
  assert.equal(decidePrivateAccess({ userId: 'u1', privateAccess: 'approved', allowed: [], channelAuthorizes: () => true }), 'allow')
  assert.equal(decidePrivateAccess({ userId: 'u1', privateAccess: 'approved', allowed: ['u1'], channelAuthorizes: () => false }), 'deny')
  assert.equal(decidePrivateAccess({ userId: '', privateAccess: 'all', allowed: [] }), 'deny')
})

await test('权限：命令只看 dm/group；审批只认发起者', () => {
  assert.equal(canRunCommands({ commandPermissions: { dm: { enabled: true }, group: { enabled: false } }, kind: 'dm' }), true)
  assert.equal(canRunCommands({ commandPermissions: { dm: { enabled: true }, group: { enabled: false } }, kind: 'group' }), false)
  assert.equal(canAnswerInteraction({ kind: 'group', actorUserId: 'u1', messageUserId: 'u2' }), false)
  assert.equal(canAnswerInteraction({ kind: 'group', actorUserId: 'u1', messageUserId: 'u1' }), true)
  assert.equal(canAnswerInteraction({ kind: 'group', actorUserId: '', messageUserId: 'u2' }), true)
})

await test('命令解析', () => {
  assert.deepEqual(parseCommand('/new'), { name: 'new', input: '' })
  assert.deepEqual(parseCommand('/clear  '), { name: 'new', input: '' })
  assert.deepEqual(parseCommand('/delivery retry abc'), { name: 'delivery', input: 'retry abc' })
  assert.equal(parseCommand('看看 /new 这个'), undefined)
  assert.equal(parseCommand('hello'), undefined)
})

await test('审批关键词', () => {
  assert.equal(parseApprovalVerdict('批准'), 'approved')
  assert.equal(parseApprovalVerdict('YES'), 'approved')
  assert.equal(parseApprovalVerdict('拒绝'), 'rejected')
  assert.equal(parseApprovalVerdict('随便'), undefined)
})

await test('提问解析：单选/多选/自定义', () => {
  const item = { options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multiSelect: false }
  assert.deepEqual(parseQuestionAnswer('2', item), { status: 'ok', selected: ['B'], custom: '' })
  assert.deepEqual(parseQuestionAnswer('A', item), { status: 'ok', selected: ['A'], custom: '' })
  assert.deepEqual(parseQuestionAnswer('自定义答案', item), { status: 'ok', selected: [], custom: '自定义答案' })
  assert.equal(parseQuestionAnswer('4', item).status, 'invalid')
  assert.equal(parseQuestionAnswer('1,2', item).status, 'invalid')
  const multi = { options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multiSelect: true }
  assert.deepEqual(parseQuestionAnswer('1，3', multi), { status: 'ok', selected: ['A', 'C'], custom: '' })
})

console.log('\n[dsh-im smoke] 存储与会话映射')

await test('会话 id 生成/解析', () => {
  const sid = createImSessionId('telegram_ab12', 'group', 'chat:topic')
  const parsed = parseImSessionId(sid)
  assert.equal(parsed.accountId, 'telegram_ab12')
  assert.equal(parsed.kind, 'group')
  assert.equal(parsed.platform, 'telegram')
  assert.equal(parseImSessionId('not-an-im-session'), undefined)
})

await test('SessionStore：换绑保留历史', () => {
  const store = new SessionStore({ stateDir })
  store.load()
  const key = sessionKeyOf('telegram_x', 'dm', 'u1')
  store.upsert(key, { sessionId: createImSessionId('telegram_x', 'dm', 'u1'), accountId: 'telegram_x', kind: 'dm', chatId: 'u1', title: 'a', updatedAt: new Date().toISOString() })
  const first = store.get(key).sessionId
  store.upsert(key, { sessionId: createImSessionId('telegram_x', 'dm', 'u1'), accountId: 'telegram_x', kind: 'dm', chatId: 'u1', title: 'b', updatedAt: new Date().toISOString() })
  assert.notEqual(store.get(key).sessionId, first)
  assert.ok(store.data.history[`history:${first}`], '旧会话应进 history')
})

await test('工作区目录：DSH 0.4 environment 形状（attachWorkspace）', async () => {
  const attached = []
  const registry = {
    list: () => [
      { id: 'w1', title: 'A', defaultEnvironmentId: 'env-a', attachSession: async (id) => { attached.push(['w1', id]) } },
      { id: 'w2', title: 'B', defaultEnvironmentId: 'env-b', attachSession: async (id) => { attached.push(['w2', id]) } },
    ],
    environments: { mainDirectory: (id) => (id === 'env-a' ? '/tmp/a' : '/tmp/b') },
  }
  const ctx = { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }
  const router = new SessionRouter({ ctx, store: new SessionStore({ stateDir: join(root, 'ws-040') }), resolveConfig: () => ({}), log: () => {} })
  assert.equal(await router.attachWorkspace('im:x', '/tmp/b'), true)
  assert.deepEqual(attached, [['w2', 'im:x']])
})

await test('设置页 catalog：DSH 0.4 工作区目录', async () => {
  const registry = {
    list: () => [{ id: 'w1', title: 'A', defaultEnvironmentId: 'env-a' }],
    environments: { mainDirectory: (id) => (id === 'env-a' ? '/tmp/a' : undefined) },
  }
  const ctx = { get: (name) => (name === 'workspaceRegistry' ? registry : undefined) }
  const manager = new ChannelManager({ ctx, stateDir, accounts: null, credentials: null, router: null, engine: null, log: () => {} })
  const data = await manager.catalog()
  assert.deepEqual(data.workspaces, [{ path: '/tmp/a', title: 'A' }])
})

await test('AccountsStore：账号创建/稳定 id/白名单/待批准', () => {
  const store = new AccountsStore({ stateDir })
  store.load()
  const id1 = accountIdOf('telegram', { token: 'bot123:secret-token' })
  const id2 = accountIdOf('telegram', { token: 'bot123:secret-token' })
  assert.equal(id1, id2)
  assert.match(id1, /^telegram_[0-9a-f]{12}$/)
  const created = store.create({ platform: 'telegram', config: { tokenRef: 'dsh-im/x/token' }, settings: { label: '我的 Bot' } })
  store.addPending(created.account.id, 'u1', 'someone')
  assert.equal(store.pendingList().length, 1)
  assert.equal(store.isAllowed(created.account.id, 'u1'), false)
  store.addAllowed(created.account.id, 'u1')
  assert.equal(store.isAllowed(created.account.id, 'u1'), true)
  assert.equal(store.pendingList().length, 0)
  const normalized = normalizeSettings({ sendMode: 'steer', privateAccess: 'all', commandPermissions: { dm: { enabled: false }, group: { enabled: true } } })
  assert.equal(normalized.sendMode, 'steer')
  assert.equal(normalized.privateAccess, 'all')
  assert.equal(normalized.commandPermissions.dm.enabled, false)
  assert.equal(normalizeSettings({ sendMode: 'whatever' }).sendMode, 'queue')
  assert.equal(normalizeSettings({ privateAccess: 'all', groupAccess: 'approved' }).groupAccess, 'approved')
  assert.equal(normalizeSettings({ groupAccess: 'disabled' }).groupAccess, 'disabled')
  assert.equal(normalizeSettings({ groupAccess: 'bogus' }).groupAccess, 'all')
  assert.equal(normalizeSettings({}).groupAccess, 'all')
  store.update(created.account.id, { settings: { groupAccess: 'approved' } })
  assert.equal(store.view(store.get(created.account.id)).groupAccess, 'approved')
})

await test('凭据桥：宿主无 credentials 时落 0600 文件并可读回', async () => {
  const bridge = new CredentialBridge({ ctx: { get: () => undefined }, stateDir, log: () => {} })
  await bridge.set('telegram_abc', 'token', 'bot123:secret')
  assert.equal(bridge.usesHostService, false)
  assert.equal(await bridge.get('telegram_abc', 'token'), 'bot123:secret')
  assert.equal(await bridge.get('telegram_abc', 'nope'), undefined)
})

await test('SeenStore：写入后判重', () => {
  const seen = new SeenStore({ stateDir }).load()
  assert.equal(seen.add('a:1'), false)
  assert.equal(seen.add('a:1'), true)
})

console.log('\n[dsh-im smoke] 队列 / 审批 / 提问 / 投递')

await test('KeyedSerialQueue：同 key 串行、不同 key 并行', async () => {
  const queue = new KeyedSerialQueue()
  const order = []
  const task = (label) => async () => {
    order.push(`${label}:start`)
    await new Promise((resolve) => setTimeout(resolve, 5))
    order.push(`${label}:end`)
  }
  await Promise.all([queue.run('a', task('a1')), queue.run('a', task('a2')), queue.run('b', task('b1'))])
  assert.ok(order.indexOf('a1:end') < order.indexOf('a2:start'), '同 key 必须串行')
  assert.ok(order.indexOf('b1:start') < order.indexOf('a1:end'), '不同 key 应并行')
  assert.deepEqual(order.filter((item) => item.startsWith('a2')), ['a2:start', 'a2:end'])
})

await test('MergeWindow：窗口内合并、超时 flush', async () => {
  const flushed = []
  const window = new MergeWindow({ timeoutMs: 500, onFlush: (key, items) => flushed.push({ key, items }) })
  window.ingest('k', { text: 'a' })
  window.ingest('k', { text: 'b' })
  await window.flush('k')
  assert.equal(flushed.length, 1)
  assert.deepEqual(flushed[0].items.map((item) => item.text), ['a', 'b'])
  window.dispose()
})

await test('ApprovalBroker：wait→activate→answer', async () => {
  const broker = new ApprovalBroker({ waitMs: 200, log: () => {} })
  const { token, wait } = broker.begin({ sessionId: 's1', accountId: 'a', chatId: 'c', actorUserId: 'u1', promptText: 'p' })
  assert.equal(broker.answer({ sessionId: 's1', userId: 'u1', text: '批准' }), 'not-ready')
  assert.equal(broker.activate('s1', token), true)
  assert.equal(broker.answer({ sessionId: 's1', userId: 'u2', text: '批准' }), 'wrong-user')
  assert.equal(broker.answer({ sessionId: 's1', userId: 'u1', text: '批准' }), 'approved')
  assert.equal(await wait, 'allowed-once')
})

await test('ApprovalBroker：超时按取消', async () => {
  const broker = new ApprovalBroker({ waitMs: 20, log: () => {} })
  const { wait } = broker.begin({ sessionId: 's2', accountId: 'a', chatId: 'c', actorUserId: 'u1', promptText: 'p' })
  await new Promise((resolve) => setTimeout(resolve, 60))
  assert.equal(broker.has('s2'), false)
  assert.equal(await wait, 'cancelled')
})

await test('QuestionBroker：多题串行 + 最终答案', async () => {
  const broker = new QuestionBroker({ log: () => {} })
  const questions = [
    { id: 'q1', question: '选一个', options: [{ label: 'A' }, { label: 'B' }] },
    { id: 'q2', question: '多选', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: true },
  ]
  const { token, wait } = broker.begin({ sessionId: 's3', accountId: 'a', chatId: 'c', actorUserId: 'u1', questions })
  broker.activate('s3', token)
  const first = broker.answer({ sessionId: 's3', userId: 'u1', text: '1' })
  assert.equal(first.status, 'answered')
  assert.equal(first.index, 1)
  const second = broker.answer({ sessionId: 's3', userId: 'u1', text: '1,2' })
  assert.equal(second.status, 'done')
  const answer = await wait
  assert.deepEqual(answer.answers, [
    { id: 'q1', selected: ['A'] },
    { id: 'q2', selected: ['X', 'Y'] },
  ])
})

await test('DeliveryJournal + Deliverer：成功分片', async () => {
  const journal = new DeliveryJournal({ stateDir: join(root, 'journal1'), log: () => {} })
  const deliverer = new Deliverer({ journal, log: () => {}, retryDelaysMs: [0] })
  const sent = []
  const adapter = { maxMessageLength: 400, send: async (chatId, text) => { sent.push(text) } }
  const text = Array.from({ length: 120 }, (_, i) => `line-${i} 这一段用于确保超过单个分片长度上限`).join('\n')
  const result = await deliverer.deliver({ adapter, chatId: 'c1', text, requestId: 'r1', accountId: 'a1', sessionId: 's1' })
  assert.equal(result.outcome, 'sent')
  assert.ok(sent.length > 1)
  assert.equal(journal.get('r1').state, 'sent')
})

await test('DeliveryJournal + Deliverer：明确拒收 → rejected；未知错误 → unknown 且不重试', async () => {
  const journal = new DeliveryJournal({ stateDir: join(root, 'journal2'), log: () => {} })
  const deliverer = new Deliverer({ journal, log: () => {}, retryDelaysMs: [0] })
  let calls = 0
  const adapter = { maxMessageLength: 1000, send: async () => { calls += 1; throw new DeliveryRejected('429') } }
  const rejected = await deliverer.deliver({ adapter, chatId: 'c', text: 'x', requestId: 'r2', accountId: 'a', sessionId: 's' })
  assert.equal(rejected.outcome, 'rejected')
  assert.equal(journal.get('r2').state, 'rejected')
  let unknownCalls = 0
  const flaky = { maxMessageLength: 1000, send: async () => { unknownCalls += 1; throw new Error('socket hang up') } }
  const unknown = await deliverer.deliver({ adapter: flaky, chatId: 'c', text: 'x', requestId: 'r3', accountId: 'a', sessionId: 's' })
  assert.equal(unknown.outcome, 'unknown')
  assert.equal(journal.get('r3').state, 'unknown')
  assert.equal(unknownCalls, 1, '送达未知绝不能自动重试')
})

await test('版本比较：预发布 < 正式，patch/minor/major 正确', () => {
  assert.equal(compareVersions('0.6.5', '0.6.4'), 1)
  assert.equal(compareVersions('0.6.4', '0.6.5'), -1)
  assert.equal(compareVersions('1.0.0', '0.9.9'), 1)
  assert.equal(compareVersions('0.6.0-rc.1', '0.6.0'), -1)
  assert.equal(compareVersions('0.6.0', '0.6.0-rc.2'), 1)
  assert.equal(compareVersions('v0.6.5', '0.6.5'), 0)
  assert.equal(isNewer('0.6.6', '0.6.5'), true)
  assert.equal(isNewer('0.6.5', '0.6.5'), false)
})

await test('检查更新：registry 可用/404/网络失败三种结果都不抛', async () => {
  resetUpdateCache()
  const ok = await checkForUpdate({ force: true, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ version: '9.9.9' }) }) })
  assert.equal(ok.latest, '9.9.9')
  assert.equal(ok.updateAvailable, true)
  assert.equal(ok.error, undefined)
  resetUpdateCache()
  const missing = await checkForUpdate({ force: true, fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({}) }) })
  assert.equal(missing.latest, null)
  assert.match(missing.error, /registry/)
  resetUpdateCache()
  const offline = await checkForUpdate({ force: true, fetchImpl: async () => { throw new Error('offline') } })
  assert.equal(offline.updateAvailable, false)
  assert.ok(offline.error)
  resetUpdateCache()
})

console.log('\n[dsh-im smoke] API 围栏')

function fakeResponse () {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead (status, headers) { this.status = status; this.headers = headers || {} },
    end (body) { this.body = body ?? '' },
  }
}

function fakeRequest ({ body = {}, method = 'POST', headers = {} } = {}) {
  const chunks = [Buffer.from(JSON.stringify(body))]
  return {
    method,
    headers,
    on (event, handler) {
      if (event === 'data') handler(chunks[0])
      if (event === 'end') handler()
    },
  }
}

await test('API：未认证 401、方法 405、未知端点 404、写操作缺客户端头 403', async () => {
  const manager = {
    state: async () => ({ contractVersion: 1, version: '0.6.5', accounts: [], platforms: [], pending: [], sessions: [], defaults: {}, catalog: { providers: [], workspaces: [], permissions: [], agentPresets: [] } }),
    checkUpdate: async () => ({ current: '0.6.5', latest: '0.6.5', updateAvailable: false }),
  }
  const rejectHandler = createApiHandler({ manager, connection: { admit: () => ({ rejection: 401 }) }, log: { warn: () => {} } })
  const res1 = fakeResponse()
  await rejectHandler(fakeRequest({ body: { endpoint: 'state' } }), res1)
  assert.equal(res1.status, 401)

  const allowHandler = createApiHandler({ manager, connection: { admit: () => ({ peer: {} }) }, log: { warn: () => {} } })
  const res2 = fakeResponse()
  await allowHandler(fakeRequest({ body: { endpoint: 'state' }, method: 'GET' }), res2)
  assert.equal(res2.status, 405)

  const res3 = fakeResponse()
  await allowHandler(fakeRequest({ body: { endpoint: 'nope' } }), res3)
  assert.equal(res3.status, 404)

  const res4 = fakeResponse()
  await allowHandler(fakeRequest({ body: { endpoint: 'account.remove', payload: { accountId: 'x' } } }), res4)
  assert.equal(res4.status, 403)

  const res5 = fakeResponse()
  await allowHandler(fakeRequest({ body: { endpoint: 'state' } }), res5)
  assert.equal(res5.status, 200)
  assert.equal(JSON.parse(res5.body).value.version, '0.6.5')
  const res6 = fakeResponse()
  await allowHandler(fakeRequest({ body: { endpoint: 'update-check', payload: { force: true } } }), res6)
  assert.equal(res6.status, 200)
  assert.equal(JSON.parse(res6.body).value.current, '0.6.5')
})

await test('API：qr.* 端点（客户端头 + 委托 manager）', async () => {
  const calls = []
  const pairing = { platform: 'feishu', phase: 'waiting', qrImage: 'data:image/png;base64,AAAA', expiresAt: Date.now() + 60_000, pollIntervalMs: 2000 }
  const manager = {
    state: async () => ({ contractVersion: 1, version: '0.6.5', accounts: [], platforms: [], pending: [], sessions: [], defaults: {}, catalog: { providers: [], workspaces: [], permissions: [], agentPresets: [] } }),
    checkUpdate: async (force) => ({ current: '0.6.5', latest: '0.6.5', updateAvailable: false, force: force === true }),
    startQr: async (platform, settings) => { calls.push({ endpoint: 'start', platform, settings }); return pairing },
    qrStatus: (platform) => { calls.push({ endpoint: 'status', platform }); return pairing },
    qrCancel: (platform) => { calls.push({ endpoint: 'cancel', platform }); return { platform, phase: 'idle' } },
  }
  const handler = createApiHandler({ manager, connection: { admit: () => ({ peer: {} }) }, log: { warn: () => {} } })
  const res1 = fakeResponse()
  await handler(fakeRequest({ body: { endpoint: 'qr.start', payload: { platform: 'feishu' } } }), res1)
  assert.equal(res1.status, 403, '写端点必须带客户端头')
  const res2 = fakeResponse()
  await handler(fakeRequest({ body: { endpoint: 'qr.start', payload: { platform: 'feishu' } }, headers: { 'x-dsh-im-client': '1' } }), res2)
  assert.equal(res2.status, 200)
  assert.equal(JSON.parse(res2.body).value.pairing.phase, 'waiting')
  assert.equal(calls[0].endpoint, 'start')
  const res3 = fakeResponse()
  await handler(fakeRequest({ body: { endpoint: 'qr.status', payload: { platform: 'feishu' } } }), res3)
  assert.equal(res3.status, 200)
  const res4 = fakeResponse()
  await handler(fakeRequest({ body: { endpoint: 'qr.cancel', payload: { platform: 'feishu' } }, headers: { 'x-dsh-im-client': '1' } }), res4)
  assert.equal(JSON.parse(res4.body).value.pairing.phase, 'idle')
})

console.log('\n[dsh-im smoke] 引擎最小闭环')

function fakeAgentHost (calls, services = {}) {
  const agents = new Map()
  return {
    get: (name) => services[name],
    agents: {
      create: async ({ sessionId }) => {
        const agent = {
          session: { id: sessionId, append: () => {} },
          followup: (message) => calls.push({ kind: 'followup', sessionId, message }),
          steer: (message) => calls.push({ kind: 'steer', sessionId, message }),
        }
        agents.set(sessionId, agent)
        return { agent, dispose: async () => {} }
      },
      get: (sessionId) => agents.get(sessionId),
      resume: async () => { throw new Error('not used') },
      withoutInitiator: (fn) => fn(),
    },
  }
}

let engineIndex = 0
async function buildEngine (options = {}) {
  const calls = []
  const ctx = fakeAgentHost(calls, options.services || {})
  const stateDir = join(root, `engine-${engineIndex += 1}`)
  const accounts = new AccountsStore({ stateDir })
  accounts.load()
  const account = accounts.create({
    platform: 'telegram',
    config: { tokenRef: 'dsh-im/x/token' },
    settings: { cwd: root, mergeTimeoutSecs: 1 },
  }).account
  const sessionStore = new SessionStore({ stateDir })
  sessionStore.load()
  const router = new SessionRouter({ ctx, store: sessionStore, resolveConfig: () => ({ cwd: root, assistant: {}, agentPreset: 'standard', permission: '', sendMode: 'queue', mergeTimeoutSecs: 1 }), log: () => {} })
  const journal = new DeliveryJournal({ stateDir, log: () => {} })
  const deliverer = new Deliverer({ journal, log: () => {}, retryDelaysMs: [0] })
  const seen = new SeenStore({ stateDir })
  seen.load()
  const engine = new ImEngine({ ctx, accounts, router, journal, deliverer, seen, config: { mergeTimeoutSecs: 1, rateLimitPerMinute: 30, dailyInjectCap: 300, ...(options.config || {}) }, log: () => {} })
  return { calls, accounts, account, router, journal, engine, ctx }
}

await test('引擎：入站 → 合并 → 注入会话', async () => {
  const { calls, accounts, account, router, engine } = await buildEngine()
  accounts.addAllowed(account.id, 'u1')
  const sent = []
  const adapter = {
    id: account.id,
    platform: 'telegram',
    label: 'Bot',
    maxMessageLength: 4000,
    status: () => '已连接',
    start: () => {},
    stop: () => {},
    setMessageHandler: () => {},
    send: async (chatId, text) => { sent.push({ chatId, text }) },
  }
  engine.registerAdapter(account.id, adapter)
  await engine.onAdapterMessage(account.id, { chatId: '42', userId: 'u1', username: 'pony', text: '帮我看看登录页', kind: 'dm', addressed: true, messageId: 'm1' })
  await engine.merge.flush(`${account.id}\u0000dm\u000042`)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'followup')
  const record = router.find(account.id, 'dm', '42')
  assert.ok(record?.sessionId?.startsWith('im:'))
  assert.equal(record.ownerUserId, 'u1')

  // assistant 事件 → 投递回聊天
  await engine.onSessionEvent({ id: record.sessionId }, {
    type: 'assistant/message',
    data: { message: { role: 'assistant', content: [{ type: 'text', text: '已经改好了' }] } },
  })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].chatId, '42')
  assert.equal(sent[0].text, '已经改好了')
  engine.dispose()
})

await test('引擎：去重（同一 messageId 只处理一次）', async () => {
  const { calls, accounts, account, engine } = await buildEngine()
  accounts.addAllowed(account.id, 'u1')
  const adapter = {
    id: account.id, platform: 'telegram', label: 'Bot', maxMessageLength: 4000,
    status: () => '', start: () => {}, stop: () => {}, setMessageHandler: () => {}, send: async () => {},
  }
  engine.registerAdapter(account.id, adapter)
  const message = { chatId: '43', userId: 'u1', text: 'hi', kind: 'dm', addressed: true, messageId: 'same-1' }
  await engine.onAdapterMessage(account.id, message)
  await engine.onAdapterMessage(account.id, message)
  await engine.merge.flush(`${account.id}\u0000dm\u000043`)
  assert.equal(calls.length, 1)
  engine.dispose()
})

await test('引擎：未批准私聊 → 待批准、不注入', async () => {
  const { calls, accounts, account, engine } = await buildEngine()
  accounts.update(account.id, { settings: { privateAccess: 'approved' } })
  accounts.state.allowlist[account.id] = []
  const sent = []
  const adapter = {
    id: account.id, platform: 'telegram', label: 'Bot', maxMessageLength: 4000,
    status: () => '', start: () => {}, stop: () => {}, setMessageHandler: () => {}, send: async (chatId, text) => { sent.push(text) },
  }
  engine.registerAdapter(account.id, adapter)
  await engine.onAdapterMessage(account.id, { chatId: '44', userId: 'stranger', text: 'hi', kind: 'dm', addressed: true, messageId: 'm2' })
  assert.equal(calls.length, 0)
  assert.equal(accounts.pendingList().length, 1)
  assert.match(sent[0] || '', /申请/)
  engine.dispose()
})

await test('引擎：按钮回调把 token 回填为命令', async () => {
  const { accounts, account, router, engine } = await buildEngine()
  accounts.addAllowed(account.id, 'u1')
  const sent = []
  const adapter = {
    id: account.id, platform: 'telegram', label: 'Bot', maxMessageLength: 4000,
    status: () => '', start: () => {}, stop: () => {}, setMessageHandler: () => {},
    send: async (chatId, text) => { sent.push(text) },
  }
  engine.registerAdapter(account.id, adapter)
  await engine.onAdapterMessage(account.id, { chatId: '55', userId: 'u1', text: 'hi', kind: 'dm', addressed: true, messageId: 'm1' })
  await engine.merge.flush(`${account.id}\u0000dm\u000055`)
  const record = router.find(account.id, 'dm', '55')
  const token = engine.choices.create({ kind: 'command', sessionId: record.sessionId, chatId: '55', accountId: account.id, value: '/status' })
  await engine.onAdapterMessage(account.id, { chatId: '55', userId: 'u1', text: '', kind: 'dm', addressed: true, messageId: 'bot-msg-1', actionToken: token })
  assert.ok(sent.some((text) => /会话：im:/.test(text)), '按钮回调应执行 /status')
  engine.dispose()
})

await test('引擎：图片消息走 sessionController.prompt 并携带 base64', async () => {
  const prompts = []
  const services = {
    sessionController: { prompt: async (request) => { prompts.push(request); return { accepted: true } } },
  }
  const { accounts, account, engine } = await buildEngine({ services })
  accounts.addAllowed(account.id, 'u1')
  const adapter = {
    id: account.id, platform: 'telegram', label: 'Bot', maxMessageLength: 4000,
    status: () => '', start: () => {}, stop: () => {}, setMessageHandler: () => {}, send: async () => {},
  }
  engine.registerAdapter(account.id, adapter)
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
  await engine.onAdapterMessage(account.id, {
    chatId: '56', userId: 'u1', text: '帮我看这张图', kind: 'dm', addressed: true, messageId: 'm-img',
    media: [{ kind: 'image', data: png, mediaType: 'image/png', name: 'a.png' }],
  })
  assert.equal(prompts.length, 1)
  const image = prompts[0].content.find((part) => part.type === 'image')
  assert.ok(image, '应包含图片 part')
  assert.equal(image.mediaType, 'image/png')
  assert.ok(image.data.length > 0)
  assert.equal(prompts[0].content.find((part) => part.type === 'text').text, '帮我看这张图')
  engine.dispose()
})

await test('引擎：无按钮能力时菜单降级编号，回数字可回填命令', async () => {
  const services = {
    sessionController: { list: async () => ({ items: [] }) },
  }
  const { accounts, account, engine } = await buildEngine({ services })
  accounts.addAllowed(account.id, 'u1')
  const sent = []
  const adapter = {
    id: account.id, platform: 'telegram', label: 'Bot', maxMessageLength: 4000,
    status: () => '', start: () => {}, stop: () => {}, setMessageHandler: () => {},
    send: async (chatId, text) => { sent.push(text) },
  }
  engine.registerAdapter(account.id, adapter)
  await engine.onAdapterMessage(account.id, { chatId: '57', userId: 'u1', text: '/menu', kind: 'dm', addressed: true, messageId: 'm1' })
  assert.ok(sent.some((text) => /IM 操作菜单/.test(text) && /1\. 会话列表/.test(text)))
  await engine.onAdapterMessage(account.id, { chatId: '57', userId: 'u1', text: '1', kind: 'dm', addressed: true, messageId: 'm2' })
  assert.ok(sent.some((text) => /宿主还没有会话/.test(text)), '回数字应执行 /sessions')
  engine.dispose()
})

await test('引擎：入站文件走 fileUploads 换 receiptId 并提交', async () => {
  const uploads = []
  const prompts = []
  const services = {
    fileUploads: {
      uploadStream: async ({ sessionId, name, data }) => {
        const chunks = []
        for await (const chunk of data) chunks.push(Buffer.from(chunk))
        uploads.push({ sessionId, name, bytes: Buffer.concat(chunks) })
        return { receiptId: 'rcpt-1' }
      },
    },
    sessionController: { prompt: async (request) => { prompts.push(request); return { accepted: true } } },
  }
  const { accounts, account, engine } = await buildEngine({ services })
  accounts.addAllowed(account.id, 'u1')
  const adapter = {
    id: account.id, platform: 'telegram', label: 'Bot', maxMessageLength: 4000,
    status: () => '', start: () => {}, stop: () => {}, setMessageHandler: () => {}, send: async () => {},
  }
  engine.registerAdapter(account.id, adapter)
  const bytes = new Uint8Array([1, 2, 3, 4, 5])
  await engine.onAdapterMessage(account.id, {
    chatId: '61', userId: 'u1', text: '看下这份表', kind: 'dm', addressed: true, messageId: 'm-f1',
    media: [{ kind: 'file', data: bytes, name: '/etc/passwd.txt' }],
  })
  assert.equal(uploads.length, 1)
  assert.equal(uploads[0].name, 'passwd.txt', '文件名必须只保留 basename')
  assert.equal(uploads[0].bytes.length, 5)
  assert.equal(prompts.length, 1)
  const filePart = prompts[0].content.find((part) => part.type === 'file')
  assert.equal(filePart?.receiptId, 'rcpt-1')
  assert.match(prompts[0].content.find((part) => part.type === 'text').text, /看下这份表/)
  engine.dispose()
})

await test('引擎：文件累计超 20MiB 拒绝提交', async () => {
  const services = { fileUploads: { uploadStream: async () => ({ receiptId: 'x' }) }, sessionController: { prompt: async () => ({ accepted: true }) } }
  const { accounts, account, engine } = await buildEngine({ services })
  accounts.addAllowed(account.id, 'u1')
  const sent = []
  const adapter = {
    id: account.id, platform: 'telegram', label: 'Bot', maxMessageLength: 4000,
    status: () => '', start: () => {}, stop: () => {}, setMessageHandler: () => {}, send: async (chatId, text) => { sent.push(text) },
  }
  engine.registerAdapter(account.id, adapter)
  await engine.onAdapterMessage(account.id, {
    chatId: '62', userId: 'u1', text: '', kind: 'dm', addressed: true, messageId: 'm-f2',
    media: [{ kind: 'file', data: new Uint8Array(21 * 1024 * 1024), name: 'big.bin' }],
  })
  assert.ok(sent.some((text) => /20 MiB|文件/.test(text)), '应提示超限')
  engine.dispose()
})

await test('引擎：本回合写入的文件在回复后回传', async () => {
  const readPaths = []
  const services = {
    workspaceFiles: {
      readAll: async (scope, path) => {
        readPaths.push({ scope, path })
        return { data: Buffer.from('# hello'), offset: 0, eof: true }
      },
    },
  }
  const { accounts, account, engine } = await buildEngine({ services })
  accounts.addAllowed(account.id, 'u1')
  const files = []
  const adapter = {
    id: account.id, platform: 'telegram', label: 'Bot', maxMessageLength: 4000,
    status: () => '', start: () => {}, stop: () => {}, setMessageHandler: () => {}, send: async () => {},
    sendFile: async (chatId, file) => { files.push({ chatId, ...file }) },
  }
  engine.registerAdapter(account.id, adapter)
  await engine.onAdapterMessage(account.id, { chatId: '63', userId: 'u1', text: '生成报告', kind: 'dm', addressed: true, messageId: 'm1' })
  await engine.merge.flush(`${account.id}\u0000dm\u000063`)
  const record = engine.router.find(account.id, 'dm', '63')
  const closing = { type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '写好了' }] } } }
  const session = {
    id: record.sessionId,
    header: { cwd: root },
    events: [
      { type: 'tool/call', data: { turn: 1, name: 'write', callId: 'c1', arguments: JSON.stringify({ file_path: 'report.md', content: '# hello' }) } },
      { type: 'tool/result', surfaceOp: 'append', data: { turn: 1, message: { source: { callId: 'c1' } } } },
      closing,
    ],
  }
  await engine.onSessionEvent(session, closing)
  assert.equal(readPaths.length, 1)
  assert.equal(readPaths[0].path, 'report.md')
  assert.equal(files.length, 1)
  assert.equal(files[0].name, 'report.md')
  assert.equal(Buffer.from(files[0].data).toString(), '# hello')
  engine.dispose()
})

await test('引擎：每分钟消息限流只提示一次', async () => {
  const { accounts, account, engine } = await buildEngine({ config: { rateLimitPerMinute: 2 } })
  accounts.addAllowed(account.id, 'u1')
  const sent = []
  const adapter = {
    id: account.id, platform: 'telegram', label: 'Bot', maxMessageLength: 4000,
    status: () => '', start: () => {}, stop: () => {}, setMessageHandler: () => {}, send: async (chatId, text) => { sent.push(text) },
  }
  engine.registerAdapter(account.id, adapter)
  for (let i = 0; i < 4; i += 1) {
    await engine.onAdapterMessage(account.id, { chatId: '64', userId: 'u1', text: `m${i}`, kind: 'dm', addressed: true, messageId: `m-${i}` })
  }
  assert.equal(sent.filter((text) => /消息太频繁/.test(text)).length, 1, '限流提示只应发一次')
  engine.dispose()
})

await test('引擎：/export 复用宿主内部路由并把 ZIP 发回聊天', async () => {
  const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])
  const services = {
    connection: {
      createSharedFetchHandler: () => ({
        fetch: async (request) => new Response(zip, { status: 200, headers: { 'content-type': 'application/zip' } }),
      }),
    },
  }
  const { accounts, account, engine } = await buildEngine({ services })
  accounts.addAllowed(account.id, 'u1')
  const sent = []
  const sentFiles = []
  const adapter = {
    id: account.id, platform: 'telegram', label: 'Bot', maxMessageLength: 4000,
    status: () => '', start: () => {}, stop: () => {}, setMessageHandler: () => {},
    send: async (chatId, text) => { sent.push(text) },
    sendFile: async (chatId, file) => { sentFiles.push(file) },
  }
  engine.registerAdapter(account.id, adapter)
  await engine.onAdapterMessage(account.id, { chatId: '65', userId: 'u1', text: 'hi', kind: 'dm', addressed: true, messageId: 'm1' })
  await engine.merge.flush(`${account.id}\u0000dm\u000065`)
  const record = engine.router.find(account.id, 'dm', '65')
  const text = await engine.exportSession({ account, kind: 'dm', chatId: '65', record })
  assert.match(text, /已导出/)
  assert.equal(sentFiles.length, 1)
  assert.match(sentFiles[0].name, /\.zip$/)
  assert.equal(sentFiles[0].data.length, zip.length)
  engine.dispose()
})

await test('渠道元数据：9 平台、telegram 已实现', () => {
  const platforms = listChannelMeta().map((meta) => meta.platform)
  assert.deepEqual(platforms, ['feishu', 'lark', 'dingtalk', 'wecom', 'weixin', 'qq', 'telegram', 'discord', 'slack'])
  assert.equal(getChannelMeta('telegram').implemented, true)
  assert.equal(getChannelMeta('feishu').implemented, true)
  assert.equal(getChannelMeta('lark').implemented, true)
  assert.equal(getChannelMeta('dingtalk').implemented, true)
  assert.equal(getChannelMeta('wecom').implemented, true)
  assert.equal(getChannelMeta('weixin').implemented, true)
  assert.equal(getChannelMeta('qq').implemented, true)
  assert.equal(getChannelMeta('discord').implemented, true)
  assert.equal(getChannelMeta('slack').implemented, true)
})

await test('apply()：Host 装配不抛错、注册 /im 路由、可干净卸载', async () => {
  const { apply } = await import('../lib/index.js')
  const applyState = join(root, 'apply-state')
  const routes = []
  const ctx = {
    logger: () => ({ info: () => {}, warn: () => {}, error: () => {} }),
    on: () => () => {},
    get: () => undefined,
    effect: (fn) => {
      const dispose = fn()
      return () => { if (typeof dispose === 'function') dispose() }
    },
    inject: (services, callback) => {
      callback({
        connection: { admit: () => ({ rejection: 401 }) },
        webServer: { register: (route) => { routes.push(route); return () => {} } },
        effect: (fn) => {
          const dispose = fn()
          return () => { if (typeof dispose === 'function') dispose() }
        },
      })
    },
  }
  const app = apply(ctx, { stateDir: applyState, mergeTimeoutSecs: 1 })
  assert.equal(routes.length, 1)
  assert.equal(routes[0].kind, 'prefix')
  assert.equal(routes[0].path, '/im')
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.ok(existsSync(applyState), '状态目录应被创建')
  await app.manager.dispose()
})

rmSync(root, { recursive: true, force: true })

console.log(`\n[dsh-im smoke] ${passed} 通过, ${failures.length} 失败`)
if (failures.length) {
  for (const failure of failures) console.error(`\n${failure.name}\n${failure.error?.stack || failure.error}`)
  process.exit(1)
}
console.log('[dsh-im smoke] PASSED')

await test('分段回复：<<<MSG>>> 独占一行切分，代码块内不切', () => {
  assert.deepEqual(splitSegments('第一段\n<<<MSG>>>\n第二段', '<<<MSG>>>'), ['第一段', '第二段'])
  assert.deepEqual(splitSegments('第一段\n```\n<<<MSG>>>\n```\n尾巴', '<<<MSG>>>'), ['第一段\n```\n<<<MSG>>>\n```\n尾巴'])
  assert.deepEqual(splitSegments('没有标记', '<<<MSG>>>'), ['没有标记'])
  assert.deepEqual(splitSegments('   ', '<<<MSG>>>'), [])
  const d = randomSegmentDelay(1000, 2000, () => 0)
  assert.ok(d >= 1000 && d <= 2000)
})

await test('只发送最终回复：带工具调用的过渡叙述被抑制，最终答复保留', () => {
  assert.equal(assistantText([{ type: 'text', text: '正在检查配置…' }, { type: 'tool-call' }], true), undefined)
  assert.equal(assistantText([{ type: 'text', text: '已重启服务' }, { type: 'tool-call' }], true), '已重启服务')
  assert.equal(assistantText([{ type: 'text', text: '已重启服务' }], false), '已重启服务')
  assert.equal(assistantText([{ type: 'text', text: 'NO_REPLY' }], true), '')
  assert.equal(isInterimPreamble('准备执行下一步'), true)
  assert.equal(isInterimPreamble('文件已修改完成'), false)
})

