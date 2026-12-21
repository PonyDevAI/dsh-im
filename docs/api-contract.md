# dsh-im · Host ⇄ Client API 契约

> Host 在 `lib/api.js` 实现，Client 在 `lib/client.js` 调用。两者只能通过本文件定义的 HTTP 契约交互，不互相 import。
> 所有请求：`POST /im`，`content-type: application/json`；写操作额外带 `x-dsh-im-client: 1`。
> 所有响应：成功 `{ ok: true, value: ... }`；失败 `{ ok: false, error: { code, message } }`（HTTP 200，除认证 401/403、方法 405、路由 404）。

请求体：

```json
{ "endpoint": "state", "payload": {} }
```

## 通用视图

```ts
type AccountView = {
  id: string                  // telegram_ab12cd34ef56
  platform: string            // telegram | feishu | ...
  label: string               // 备注名
  enabled: boolean            // 配置存在（连接意图）
  receiveEnabled: boolean     // 是否接收消息
  online: boolean             // 当前适配器是否在跑
  status: string              // 人类可读状态（已脱敏）
  configuredKeys: string[]    // 已配置的凭据字段名（不含值）
  assistant: { provider: string, model: string, reasoningEffort: string }
  agentPreset: string
  cwd: string
  permission: string
  commandPermissions: { dm: { enabled: boolean }, group: { enabled: boolean } }
  privateAccess: 'approved' | 'all'
  groupAccess: 'all' | 'approved' | 'disabled'
  skipInterimText: boolean
  segmentReply: boolean
  segmentDelayMinSecs: number
  segmentDelayMaxSecs: number
  sessionIdleMinutes: number
  sendMode: 'queue' | 'steer'
  lastError?: string
  lastCheckedAt?: string
  createdAt: string
}

type PendingView = { accountId: string, userId: string, username?: string, time: number }

type SessionView = {
  sessionId: string           // im:<accountId>:<dm|group>:<stamp>:<chatId>
  accountId: string
  kind: 'dm' | 'group'
  chatId: string
  title: string
  updatedAt: string
  muted: boolean
  detached: boolean
}

type PlatformView = {
  platform: string
  label: string
  description: string
  kind: 'qr' | 'credentials' | 'qr-or-credentials'
  implemented: boolean
  maxMessageLength: number
  fields: Array<{ key: string, label: string, secret: boolean }>
  capabilities: Record<string, unknown>
  accountCount: number
  onlineCount: number
}
```

## 端点

| endpoint | payload | 返回 value |
|---|---|---|
| `state` | `{}` | `{ platforms, accounts, pending, sessions, defaults, contractVersion: 1, version, catalog: { providers, workspaces, permissions, agentPresets } }` |
| `update-check` | `{ force?: boolean }` | `{ current, latest, updateAvailable, registry, checkedAt, error?, command }` |
| `account.create` | `{ platform, config: Record<string,string>, settings?: Settings, label?: string }` | `{ account: AccountView, merged: boolean }` |
| `account.settings` | `{ accountId, settings: Settings }` | `{ account: AccountView }` |
| `account.label` | `{ accountId, label }` | `{ account: AccountView }` |
| `account.receive` | `{ accountId, receiveEnabled }` | `{ account: AccountView }` |
| `account.reconnect` | `{ accountId }` | `{ account: AccountView }` |
| `account.diagnose` | `{ accountId }` | `{ checks: Array<{ id: string, status: 'passed'\|'failed'\|'unverified', durationMs?: number, reason?: string }>, checkedAt: string }` |
| `account.remove` | `{ accountId }` | `{ ok: true }` |
| `account.approve` | `{ accountId, userId }` | `{ pending: PendingView[] }` |
| `account.deny` | `{ accountId, userId }` | `{ pending: PendingView[] }` |
| `defaults.set` | `{ defaults: Partial<Defaults> }` | `{ defaults: Defaults }` |
| `session.rename` | `{ sessionId, title }` | `{ sessions: SessionView[] }` |
| `session.remove` | `{ sessionId }` | `{ sessions: SessionView[] }` |
| `delivery.retry` | `{ deliveryId }` | `{ ok: true }` |
| `qr.start` | `{ platform, settings? }` | `{ pairing: PairingView }` |
| `qr.status` | `{ platform }` | `{ pairing: PairingView }` |
| `qr.refresh` | `{ platform }` | `{ pairing: PairingView }` |
| `qr.cancel` | `{ platform }` | `{ pairing: PairingView }` |

```ts
type Settings = {
  provider?: string
  model?: string
  reasoningEffort?: string
  cwd?: string
  permission?: string
  agentPreset?: string
  commandPermissions?: { dm?: { enabled: boolean }, group?: { enabled: boolean } }
  privateAccess?: 'approved' | 'all'
  groupAccess?: 'all' | 'approved' | 'disabled'
  skipInterimText?: boolean
  segmentReply?: boolean
  segmentDelayMinSecs?: number
  segmentDelayMaxSecs?: number
  sessionIdleMinutes?: number
  sendMode?: 'queue' | 'steer'
}

type Defaults = Required<Settings> // 服务端保证字段齐全
```

## 认证与安全

- 所有端点先过 `ctx.connection.admit(req)`；401/403 直接返回。
- 写操作必须带 `x-dsh-im-client: 1`，否则 403。
- payload 上限 1 MiB；非 JSON 400。
- 响应永远不回传 token / appSecret / 平台正文；`configuredKeys` 只回字段名。

## 扫码配对视图（PairingView）

```ts
type PairingView = {
  platform: string
  phase: 'idle' | 'starting' | 'waiting' | 'scanned' | 'saving' | 'success' | 'expired' | 'failed'
  qrImage?: string      // data:image/png;base64,...（Host 本地渲染，不外链）
  expiresAt?: number
  pollIntervalMs?: number
  error?: string        // 静态原因码/脱敏文案
  accountId?: string    // 仅 success
}
```

状态机与 connector 契约见 [qr-onboarding.md](qr-onboarding.md)。API 永远不返回平台凭据。

## 状态刷新约定（Client）

- `state` 轮询：单例请求 + 指数退避（4s 起、上限 60s）+ `document.visibilityState === 'hidden'` 暂停；最后一个订阅者退订时 abort。
- 任何写操作成功后 `invalidate()` 再取一次 `state`，避免读旧值。
- 设置页关闭/组件卸载时必须退订，不能留定时器。
