# 贡献指南

## 环境要求

- Node.js 22.5+（CI 使用 Node 24）
- 已安装 DSH（`@deepseek-ai/dsh` ≥ 0.2.1-rc.2）
- 一个可用的 IM 机器人凭据（Telegram Bot Token 最省事；其他平台见 [`docs/telegram.md`](docs/telegram.md) 等渠道文档，扫码流程见 [`docs/qr-onboarding.md`](docs/qr-onboarding.md)）
- 本地开发无需构建（ESM + 手写 ModuleLoader bundle，无打包 / 转译步骤）
- 飞书 / 钉钉 / 企业微信 / 扫码相关的 SDK 已列入 `optionalDependencies`；`link:` 开发时按需 `npm i <包名>`（缺失只影响对应平台）

项目规范见 [`AGENTS.md`](AGENTS.md)，架构与取舍见 [`docs/DESIGN.md`](docs/DESIGN.md)，Host ⇄ Client 协议见 [`docs/api-contract.md`](docs/api-contract.md)。

## 本地开发

```bash
# 1. 链接安装到当前 web profile
dsh plugin --profile web add link:$PWD

# 2. Host 侧（lib/index.js、lib/api.js、lib/engine/**、lib/channels/*.js）改完重启宿主
launchctl kickstart -k gui/$(id -u)/local.deepseek-harness.web

# 3. Client 侧（lib/client.js）改完刷新页面（HMR 通常免刷新）
```

- 离线 UI 自查：`open test-render.html`（假数据，浅/深色 × 中/英，控制台必须 0 错误）。
- 离线联调：`npm run smoke` 用 fake channel 跑完整回路，`npm test` 跑各渠道 / 命令 / 扫码单测，**全程不触网、不需要真实凭据**。
- 真机联调只在你自己环境做，**不要把真实聊天 ID / 账号 / 截图提交进仓库**。

## 提交前检查

```bash
npm run check        # 语法 + i18n + 隐私 + 截图来源 + UI 门禁
npm run smoke        # 离线引擎冒烟（37 项）
npm test             # 全部 test-*.mjs 离线单测（10 组 / 257 项）
npm pack --dry-run   # 发布内容检查
```

CI（`.github/workflows/ci.yml`）在 push `main` / PR 时重复执行以上检查，失败不合并。

## 代码约定（摘要，完整见 [AGENTS.md](AGENTS.md)）

- ESM、核心零运行时依赖、无构建工具；Host 与 Client 不互相 import，Client 不读文件 / 环境变量。
- 新增平台：先在 `lib/channels/registry.js` 补元数据（label / 凭据字段 / secret 标记 / 能力旗标 / 连接类型），再新建 `lib/channels/<platform>.js` 实现 [`contract.js`](lib/channels/contract.js) 的 `ChannelAdapter`，并补脱敏 fixtures 单测；**不要在内核里写平台分支**，平台 SDK 只能在渠道文件内懒加载。
- 状态文件走 `lib/store.js` 的原子写（目录 0700、文件 0600、tmp + fsync + rename）；日志走 `lib/log.js` 的 `redact()`。
- 可选宿主服务一律 `ctx.get(name)` 读取并幂等降级，不写进 `inject`。
- 文案全走 i18n 稳定 key，zh/en 键完全一致（`scripts/check-i18n.mjs` 强制）。
- 错误统一 `{ ok:false, error:{ code, message } }`；不回平台原文、不回凭据。

## 测试分层

| 层 | 做法 |
|---|---|
| 纯函数 | `splitText` / 会话 id / 准入决策 / 命令解析 / 三态判定（`scripts/test-*.mjs`） |
| 渠道归一化 | 脱敏后的平台事件 JSON → `ImMessage` 断言（9 个渠道各一组，假 `fetch` / 假 SDK） |
| 引擎回路 | `scripts/smoke.mjs`：fake channel → 注入 → 合成 agent 事件 → 断言文本/分片/审批/提问/文件/journal |
| 存储 | 原子写、损坏文件备份回落、seen 去重、映射换绑/历史保留 |
| 扫码 | `scripts/test-qr.mjs`：PairingHub 状态机 + 四个 connector（假 HTTP） |
| i18n / UI | `check-i18n.mjs`（键一致）+ `check-ui.mjs`（token / 字号 / 圆角 / 槽位 / require 白名单） |

## UI 门禁（`scripts/check-ui.mjs`）

- 只允许 `require('react')` / `require('react-dom')` / `require('@deepseek-ai/dsh-client-ui-primitives')`；禁止 `console.*`。
- 颜色只能出现在 `var(--dsw-*, fallback)` / `var(--ds-*, fallback)` 里；字号只允许 9.5 / 11 / 12 / 13 / 14 / 16 / 20；圆角只允许 4 / 12 / 16 / 999（另允许 50%）。
- 四个槽位必须注册：`settings.section` / `main` / `sidebar.panellist` / `sidebar.session.row.leading`，且必须 `locale.register(NS, { zh, en })`。
- 新增数值先改规范与脚本，再使用；不要为过门禁而注释规则。

## 安全红线

- 管理面 `/im` 必经 `connection.admit`；写请求必须带 `x-dsh-im-client: 1`；不要新增绕过认证的入口。
- 私聊默认仅已批准；群聊必须 @；审批 / 提问只认任务发起者。
- 凭据优先 `ctx.credentials`、兜底 0600 文件；**禁止**把明文凭据写进 `accounts.json`、接口回包、日志或前端。
- 投递三态：只有 `DeliveryRejected` 可自动重试；**送达未知绝不自动重发**。
- 涉及以上不变量（认证 / 准入 / 审批归属 / 凭据 / 投递）的改动必须在 PR 描述里说明为什么不破坏 `AGENTS.md` 第 5 节。

## 隐私与截图

- 不提交真实凭据、真实聊天 ID、真实账号名、本机绝对路径、私有主机名、`*.tgz`。
- **截图只能由离线 harness（`scripts/render-test.mjs`）用假数据生成**，不得提交真机 / 真实账户截图；新增或更换截图必须在 [`docs/screenshots/MANIFEST.md`](docs/screenshots/MANIFEST.md) 登记「文件 ← 生成脚本」。
- 提交前 `npm run check` 含隐私门禁（`check-privacy` + `check-shots`），命中即失败；不要为通过而放宽规则。

## 提交规范

- Conventional Commits：`feat:` / `fix:` / `docs:` / `ci:` / `chore:` / `refactor:` / `test:`；一个提交只做一件事，说明「为什么」。
- 作者身份使用全局 git config（`Pony <205503242+jmaubay7@users.noreply.github.com>`），不要用 `-c user.email=` 覆盖，不要写 AI 署名。
- 不要删除 / 改写历史 tag，不要手工编辑历史 GitHub Release。

## Issue / PR

- Bug 请附：DSH 版本、平台与渠道、复现步骤、设置页「诊断」结果、相关日志片段（**脱敏后**，删除 token / chatId / 用户 ID / 二维码内容）。
- 新渠道 PR 请附：`docs/<platform>.md`、脱敏 fixtures、`npm test` 与 `npm run smoke` 结果、已知限制。
- **不要**在 issue / PR 里粘贴 Bot Token、App Secret、二维码登录链接或真实聊天截图。
