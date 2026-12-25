// dsh-im · 命令离线测试（node --test，不触网）
// 覆盖：/sessions /session /workspaces /workspace /models /model /reasoning /menu /help 的
// 成功、边界与服务缺失降级；命令只依赖 ctx.get 的服务接口，全部用假实现。
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { ChatCommands, parseCommand } from '../lib/engine/commands.js'

const SESSION_A = 'im:telegram_a:dm:111:100'
const SESSION_B = 'im:telegram_a:dm:111:200'

function makeHost ({ missing = [], workspaceRegistry } = {}) {
  const calls = { selectModel: [], cancel: [], adopt: [], rotate: [], attach: [], renameSession: [], fork: [], setMuted: [], setDetached: [] }
  const services = {
    sessionController: {
      list: async () => ({
        items: [
          { sessionId: SESSION_A, cwd: '/tmp/a', running: true, projections: { values: { title: '登录页排查' } } },
          { sessionId: SESSION_B, cwd: '/tmp/b', running: false, projections: { values: { title: '重构设置页' } } },
        ],
      }),
      modelCatalog: async () => ({
        default: { provider: 'deepseek', model: 'v4' },
        groups: [
          { id: 'deepseek', name: 'DeepSeek', models: [{ id: 'v4', name: 'V4', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' } }, { id: 'v3', name: 'V3', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' } }] },
          { id: 'zai', name: 'GLM', models: [{ id: 'glm-4', name: 'GLM-4' }] },
        ],
      }),
      selectModel: async (request) => { calls.selectModel.push(request); return { selected: request } },
      cancel: async (request) => { calls.cancel.push(request); return { accepted: true } },
      rename: async (request) => { calls.renameSession.push(request); return { title: request.title } },
      fork: async (request) => { calls.fork.push(request); return { sessionId: 'im:forked:1' } },
    },
    workspaceRegistry: workspaceRegistry || {
      list: () => [
        { path: '/tmp/a', title: 'A 工作区' },
        { path: '/tmp/b' },
      ],
    },
    agents: {
      get: (sessionId) => sessionId === SESSION_A
        ? {
            session: {
              events: [
                { type: 'model/selection', data: { provider: 'deepseek', model: 'v4', reasoningEffort: 'high' } },
                { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: '帮我看登录页' }] } } },
                { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: '已定位到路由问题' }] } } },
              ],
            },
          }
        : undefined,
    },
    commands: {
      list: () => [{ name: 'compact' }, { name: 'goal' }],
      execute: async () => ({ result: { kind: 'success', text: '宿主命令已执行' } }),
    },
  }
  const ctx = {
    get: (name) => (missing.includes(name) ? undefined : services[name]),
    agents: services.agents,
  }
  const store = {
    records: new Map(),
    getBySessionId (sessionId) { return this.records.get(sessionId) },
    update () {},
    list: () => [],
  }
  const router = {
    find: () => ({ sessionId: SESSION_A, accountId: 'telegram_a', kind: 'dm', chatId: '111', title: '当前会话', cwd: '/tmp/a' }),
    store,
    adopt: (input) => { calls.adopt.push(input); return { sessionId: input.sessionId } },
    rotate: async (input) => { calls.rotate.push(input); return { sessionId: 'im:new' } },
    attachWorkspace: async (sessionId, cwd) => { calls.attach.push({ sessionId, cwd }) },
    rename: async (sessionId, title) => { return true },
    setMuted: (sessionId, muted) => { calls.setMuted.push({ sessionId, muted }); return true },
    setDetached: (sessionId) => { calls.setDetached.push(sessionId); return true },
  }
  const journal = { data: { entries: {} }, get: () => undefined, save: () => {} }
  const commands = new ChatCommands({
    ctx,
    router,
    journal,
    log: () => {},
    hooks: {
      exportSession: async ({ record }) => {
        calls.exportCalls = (calls.exportCalls || 0) + 1
        return `已导出 ${record?.sessionId}`
      },
    },
  })
  return { commands, calls, ctx, router, services, store, journal }
}

async function run (host, text, { account = { id: 'telegram_a', commandPermissions: { dm: { enabled: true }, group: { enabled: true } } }, kind = 'dm', chatId = '111', userId = 'u1' } = {}) {
  const command = parseCommand(text)
  assert.ok(command, `不是命令: ${text}`)
  return await host.commands.execute({
    command,
    account,
    kind,
    chatId,
    userId,
    binding: undefined,
  })
}

test('help 列出新增命令', async () => {
  const host = makeHost()
  const text = await run(host, '/help')
  assert.match(text, /\/sessions/)
  assert.match(text, /\/workspace/)
  assert.match(text, /\/model/)
  assert.match(text, /\/menu/)
})

test('/sessions 列出最近会话（带序号与运行中标记）', async () => {
  const host = makeHost()
  const text = await run(host, '/sessions')
  assert.match(text, /1\. 登录页排查（运行中/)
  assert.match(text, /2\. 重构设置页/)
})

test('/session 按序号接续到 adopt', async () => {
  const host = makeHost()
  const text = await run(host, '/session 2')
  assert.equal(host.calls.adopt.length, 1)
  assert.equal(host.calls.adopt[0].sessionId, SESSION_B)
  assert.match(text, /已接续会话/)
})

test('/session 越界与占用提示', async () => {
  const host = makeHost()
  assert.match(await run(host, '/session 9'), /找不到会话/)
  host.store.records.set(SESSION_B, { sessionId: SESSION_B, accountId: 'telegram_a', kind: 'dm', chatId: '999', accountId2: '' })
  assert.match(await run(host, '/session 2'), /已被另一个聊天绑定/)
})

test('/workspaces 列表与 /workspace 新建', async () => {
  const host = makeHost()
  const list = await run(host, '/workspaces')
  assert.match(list, /A 工作区/)
  assert.match(list, /\/tmp\/b/)
  const out = await run(host, '/workspace 2')
  assert.equal(host.calls.rotate.length, 1)
  assert.equal(host.calls.rotate[0].cwd, '/tmp/b')
  assert.match(out, /已在新工作区新建会话/)
  assert.match(await run(host, '/workspace /nope'), /找不到工作区/)
})

test('/workspaces 与 /workspace 兼容 DSH 0.4 的 environment 形状', async () => {
  const dirs = { 'env-a': '/tmp/a', 'env-b': '/tmp/b' }
  const workspaceRegistry = {
    list: () => [
      { id: 'w1', title: 'A 工作区', defaultEnvironmentId: 'env-a' },
      { id: 'w2', defaultEnvironmentId: 'env-b' },
    ],
    environments: { mainDirectory: (id) => dirs[id] },
  }
  const host = makeHost({ workspaceRegistry })
  const list = await run(host, '/workspaces')
  assert.match(list, /A 工作区/)
  assert.match(list, /\/tmp\/b/)
  await run(host, '/workspace 2')
  assert.equal(host.calls.rotate[0].cwd, '/tmp/b')
  await run(host, '/workspace /tmp/a')
  assert.equal(host.calls.rotate[1].cwd, '/tmp/a')
})

test('/models 列表与 /model 选择', async () => {
  const host = makeHost()
  const list = await run(host, '/models')
  assert.match(list, /deepseek\/v4/)
  assert.match(list, /zai\/glm-4/)
  const out = await run(host, '/model 3')
  assert.equal(host.calls.selectModel[0].provider, 'zai')
  assert.equal(host.calls.selectModel[0].model, 'glm-4')
  assert.match(out, /已切换模型/)
  assert.match(await run(host, '/model 99'), /找不到模型/)
  assert.match(await run(host, '/model deepseek/v4'), /已切换模型/)
})

test('/model 需要当前会话', async () => {
  const host = makeHost()
  host.router.find = () => undefined
  assert.match(await run(host, '/model 1'), /还没有会话/)
})

test('/reasoning 展示与切换', async () => {
  const host = makeHost()
  const shown = await run(host, '/reasoning')
  assert.match(shown, /推理强度/)
  assert.match(shown, /可选：low \/ high/)
  const out = await run(host, '/reasoning low')
  assert.equal(host.calls.selectModel[0].reasoningEffort, 'low')
  assert.equal(host.calls.selectModel[0].provider, 'deepseek')
  assert.match(await run(host, '/reasoning turbo'), /未知推理档位/)
})

test('/menu 返回按钮选项', async () => {
  const host = makeHost()
  const result = await run(host, '/menu')
  assert.equal(typeof result, 'object')
  assert.ok(Array.isArray(result.choices) && result.choices.length >= 4)
  assert.ok(result.choices.every((item) => item.label && item.value.startsWith('/')))
})

test('服务缺失时降级为明确文案', async () => {
  const host = makeHost({ missing: ['sessionController', 'workspaceRegistry'] })
  assert.match(await run(host, '/sessions'), /未提供 sessionController/)
  assert.match(await run(host, '/workspaces'), /未提供 workspaceRegistry/)
  assert.match(await run(host, '/models'), /未提供 sessionController/)
})

test('/rename 调宿主改名并更新映射', async () => {
  const host = makeHost()
  const out = await run(host, '/rename 新标题')
  assert.equal(host.calls.renameSession[0].title, '新标题')
  assert.match(out, /已重命名/)
  assert.match(await run(host, '/rename'), /用法/)
})

test('/fork 分叉并 adopt 新会话', async () => {
  const host = makeHost()
  const out = await run(host, '/fork')
  assert.equal(host.calls.fork.length, 1)
  assert.equal(host.calls.adopt[0].sessionId, 'im:forked:1')
  assert.match(out, /已分叉/)
})

test('/mute /unmute /unbind', async () => {
  const host = makeHost()
  assert.match(await run(host, '/mute'), /已静音/)
  assert.equal(host.calls.setMuted[0].muted, true)
  assert.match(await run(host, '/unmute'), /已恢复/)
  assert.equal(host.calls.setMuted[1].muted, false)
  assert.match(await run(host, '/unbind'), /已解除/)
  assert.equal(host.calls.setDetached.length, 1)
})

test('/history 读会话事件', async () => {
  const host = makeHost()
  const out = await run(host, '/history')
  assert.match(out, /用户：帮我看登录页/)
  assert.match(out, /助手：已定位到路由问题/)
})

test('/export 委托引擎导出', async () => {
  const host = makeHost()
  const out = await run(host, '/export')
  assert.equal(host.calls.exportCalls, 1)
  assert.match(out, /已导出/)
})

test('/stop 无会话时提示空闲', async () => {
  const host = makeHost()
  host.router.find = () => undefined
  assert.match(await run(host, '/stop'), /没有正在执行/)
})
