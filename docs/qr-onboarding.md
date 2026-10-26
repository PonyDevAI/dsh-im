# dsh-im · 扫码接入（QR onboarding）契约（M3）

> 目标：设置页「添加账号」支持扫码完成平台机器人绑定；Host 侧统一 PairingHub，各平台只实现一个极小的 connector。
> 平台范围：飞书 / 钉钉 / 企业微信 / 微信 iLink（QQ 先只支持手填凭据）。全部走**出站 HTTP**，不需要公网回调。
> 参考实现（只读）：`@michengai/dsh-im-connect/src/channels/qr/*` 与 `@michengai/dsh-im-connect/src/channels/qr/hub.ts`。

## 1. 分层

```
设置页（client.js）
   │  POST /im { endpoint: 'qr.start' | 'qr.status' | 'qr.cancel', payload: { platform, settings? } }
   ▼
lib/api.js  ──►  lib/manager.js  ──►  lib/engine/qr/hub.js（PairingHub，单例）
                                       │
                                       ├─ connectors/feishu.js
                                       ├─ connectors/dingtalk.js
                                       ├─ connectors/wecom.js
                                       └─ connectors/weixin.js
```

- **PairingHub**：管理「同一时间每个平台最多一个 pairing 尝试」的状态机与轮询；成功后调用 `onSuccess(platform, { credentials, settings, ownerOpenId? })`（由 manager 注入）。
- **connector**：只做平台设备码/二维码协议；不碰账号存储、不碰适配器启动。
- **API 只回配对状态与二维码 data URL**，绝不回传凭据；成功后只回 `accountId`。

## 2. connector 接口

```js
/**
 * @typedef {object} QrStart
 * @property {string} qrImage       二维码 data URL（data:image/png;base64,...）；由 Host 在本机渲染（优先 qrcode，缺包用内置零依赖编码器）
 * @property {number} expiresAt     过期时间戳（ms）
 * @property {number} pollIntervalMs 建议轮询间隔（ms，500–10000）
 * @property {Record<string,string>} [meta] 只在 Host 内部流转的上下文（如设备码），不进 API
 *
 * @typedef {object} QrPoll
 * @property {'pending'|'scanned'|'success'|'expired'|'failed'} status
 * @property {Record<string,string>} [credentials]  仅 success：平台凭据字段（secret 字段原样）
 * @property {string} [ownerOpenId]                 仅 success：扫码者 id（用于自动加入白名单）
 * @property {string} [error]                       仅 failed：静态原因码（不回平台原文）
 *
 * @typedef {object} QrConnector
 * @property {(signal?: AbortSignal) => Promise<QrStart>} start
 * @property {(signal?: AbortSignal) => Promise<QrPoll>} poll
 * @property {() => void} [cancel]
 */
```

- 每个 connector 文件导出 `createConnector({ platform, settings, fetchImpl, log })`，platform ∈ `feishu|dingtalk|wecom|weixin`。
- 所有网络请求必须支持 `AbortSignal`；默认 10s 超时；失败只回静态原因码（如 `network`、`expired`、`unsupported`），不回平台正文。
- 二维码渲染：`lib/engine/qr/render.js` **优先**用可选依赖 `qrcode`（懒加载，行为不变）；缺包或运行失败时自动回落到 `lib/engine/qr/qr-encode.js` 的**内置零依赖编码器**（byte mode / UTF-8 / 纠错 M / 版本 1–10 自动选版 / 标准 8 掩码罚分 / 手写灰度 PNG + `node:zlib`），因此 `qrcode` 只是可选优化，不是扫码功能的硬依赖。禁止调用外部二维码服务。

## 3. PairingHub

```js
new PairingHub({ log, fetchImpl?, connectors?, render?, onSuccess })
hub.start(platform, settings) -> Promise<PairingView>
hub.status(platform)         -> PairingView
hub.refresh(platform)        -> Promise<PairingView>   // 重新生成二维码
hub.cancel(platform)         -> PairingView
```

`PairingView`（API 可见）：

```ts
type PairingView = {
  platform: string
  phase: 'idle' | 'starting' | 'waiting' | 'scanned' | 'saving' | 'success' | 'expired' | 'failed'
  qrImage?: string
  expiresAt?: number
  pollIntervalMs?: number
  error?: string
  accountId?: string       // 仅 success
}
```

状态机：

- `start`：同平台已有 `starting/waiting/scanned/saving` 时直接返回当前视图（不重复发起）。
- `waiting`：按 connector 的 `pollIntervalMs` 轮询；`scanned` 只更新阶段（微信会返回）。
- `saving`：拿到 credentials 后先进 `saving`，`await onSuccess(...)` 成功再置 `success`；`saving` 期间禁止 cancel（避免“机器人已建但本地没落盘”）。
- 过期：按 `expiresAt` 自动置 `expired`，二维码图清空；可 `refresh` 重新生成。
- `cancel`：清理 connector 与定时器；`saving` 阶段拒绝取消。
- 所有 timer 必须 `unref()`；插件卸载时全部清理。

## 4. manager 注入

- `manager.createAccountFromQr(platform, { credentials, settings, ownerOpenId })`：
  - 按 registry 的字段把 secret 写凭据库、非 secret 留在 config；
  - `accounts.create(...)`；若 `ownerOpenId` 存在 → `accounts.addAllowed(accountId, ownerOpenId)`；
  - 启动适配器（失败写 `lastError`，不抛给扫码回调）；
  - 返回 `{ account, merged }`。
- QR 平台的账号也可以手填凭据（除微信只有扫码）；已存在的同身份账号按 `accountId` 合并。

## 5. API 端点（`POST /im`）

| endpoint | payload | value |
|---|---|---|
| `qr.start` | `{ platform, settings? }` | `{ pairing: PairingView }` |
| `qr.status` | `{ platform }` | `{ pairing: PairingView }` |
| `qr.refresh` | `{ platform }` | `{ pairing: PairingView }` |
| `qr.cancel` | `{ platform }` | `{ pairing: PairingView }` |

- 校验 platform：必须在 registry 中且 `kind` 含 `qr`，否则 400。
- 写请求仍要求 `x-dsh-im-client: 1`。
- 成功后 `pairing.accountId` 指向新账号；client 收到后刷新 `state`。

## 6. Client（设置页「添加账号」）

- `meta.kind === 'qr'`：只显示「扫码绑定」。
- `meta.kind === 'qr-or-credentials'`：`SegmentedTabs`：「扫码绑定」/「手动配置」。
- 扫码面板：二维码 `<img>`、倒计时（基于 `expiresAt`）、「已扫码，请在手机上确认」、重新生成 / 取消按钮；每 `pollIntervalMs`（默认 2s）调 `qr.status`，`success` 后关闭弹窗并刷新账号列表；`expired/failed` 显示原因与重试。
- 组件卸载/弹窗关闭必须停止轮询与倒计时。
- 文案全走 i18n（zh/en 键一致），不硬编码。

## 7. 测试与安全

- 离线测试：connector 注入 `fetchImpl` 假响应，覆盖 pending→scanned→success、过期、失败、取消；PairingHub 用假 connector + 假 render，覆盖重复 start、saving 不可取消、onSuccess 失败回 `failed`。
- 安全：API 不回凭据；日志不打印设备码/二维码内容/secret；二维码渲染只在本机（优先 `qrcode`、缺包用内置编码器），禁止外部服务；内置编码器不把明文写进 PNG（无文本块），超长内容只回静态报错；扫码成功只在 Host 内落库。
