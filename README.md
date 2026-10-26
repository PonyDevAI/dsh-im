# dsh-im

[![npm](https://img.shields.io/npm/v/@ponydev/dsh-im)](https://www.npmjs.com/package/@ponydev/dsh-im)
[![license](https://img.shields.io/npm/l/@ponydev/dsh-im)](LICENSE)

**DeepSeek Harness（DSH）Web 插件：把即时通讯接到本机 DSH，在聊天里下任务、收回复、批工具、答问题。**

一个聊天 = 一个可回看的 DSH 会话。手机上发一句需求，本机 agent 开始执行；要批工具、要选方案、要停任务，都在聊天里回一句即可；回到电脑打开 DSH Web，同一场会话还在。

**M0 只实现 Telegram**；飞书 / Lark / 钉钉 / 企业微信 / 微信 / QQ / Discord / Slack 在 roadmap（M1–M4）。

## 安装

要求：

- DSH `>=0.2.1-rc.2 <0.3.0`
- Node.js `>=22.5`（宿主自带，一般无需单独安装）

```bash
# CLI
dsh plugin --profile web add @ponydev/dsh-im

# 或在 DSH Web「插件」页搜索 @ponydev/dsh-im 安装
```

安装后重启 DSH Web 宿主并刷新页面。本地开发用 `link:` 安装：

```bash
dsh plugin --profile web add link:/path/to/dsh-im
```

升级：在 Web「插件」页更新，或重新执行安装命令后重启宿主、刷新页面。

## 快速开始（Telegram）

1. **建 Bot**：Telegram 里找 [@BotFather](https://t.me/BotFather) → 发 `/newbot` → 按提示起名字和用户名 → 拿到 **Bot Token**（形如 `123456789:AAH...`，只显示一次，注意保存）。
2. **确认没有 webhook**：本插件用 HTTP 长轮询收消息，配了 webhook 的 bot 会收不到更新，适配器会拒绝启动。打开 `https://api.telegram.org/bot<token>/deleteWebhook`（把 `<token>` 换成你的 Bot Token）确认已删除。
3. **添加账号**：DSH Web → 设置 → **IM 助理** → Telegram → 添加账号 → 粘贴 Bot Token → 保存。凭据只存在本机 Host（宿主凭据服务，或 0600 权限的兜底文件），浏览器不回显明文。
4. **批准私聊**：在 Telegram 里私聊你的 bot 发一句话（或 `/id`）。私聊默认「仅已批准用户」可用，首次消息会收到「已申请访问」，在 设置 → IM 助理 → **待批准私聊** 里点「批准」。
5. **群聊**：把 bot 拉进群，`@你的bot 任务内容` 即可下任务（群聊**必须 @**，回复 bot 的消息也算）。群内任何人都能下任务，但审批/提问答复只认该任务发起者。

不需要公网入口、不需要 webhook：所有渠道都走**出站长连接**。

## 命令

M0（0.1）内置命令：

| 命令 | 作用 |
|---|---|
| `/help` | 帮助：内置命令 + 宿主已注册命令 |
| `/id` | 显示当前 chatId / userId（配白名单、排查问题用） |
| `/status` | 当前会话与任务状态（运行中、排队数、工作区、模型、权限） |
| `/stop` | 停止当前任务（旁路处理，不排在任务队列后面） |
| `/new`（`/clear`） | 换一个新会话，旧会话保留可回看 |
| `/delivery [retry <id>]` | 查看未送达结果 / 手动重试（送达未知不会自动重发，只能走这里） |
| 宿主命令透传 | `/compact`、`/feedback`、`/goal` 等宿主注册的命令直接可用 |

后续里程碑补：`/sessions`、`/session`、`/workspace`、`/model`、`/reasoning`、`/history`、`/menu`、`/export`、`/rename`、`/mute`、`/unbind`。未实现的命令会明确回复「该命令将在 x.y 提供」，不会静默忽略。

命令只在「整条消息以 `/` 开头且命令名在表内」时执行；普通文本里出现 `/new` 不会误触发。账号级可以分别关闭私聊 / 群聊命令（`commandPermissions.dm / group`，默认都开）。

## 权限与安全边界

- **管理面认证**：`/im` 下所有请求先过宿主 `ctx.connection.admit`（Host / Origin + 登录态），未认证 401/403；写请求还要求 `x-dsh-im-client: 1`，请求体上限 1 MiB、只收 JSON，防跨站调用。
- **私聊准入**：默认 `privateAccess: 'approved'`——只有白名单用户能驱动 agent；未批准的人只进「待批准私聊」，不进 agent、不落会话历史。改成允许所有私聊用户需手动打开，UI 有风险提示。
- **群聊**：消息必须真的叫到 bot（@ 或回复 bot 消息）才处理；漏 @ 的消息直接忽略、不回复。
- **审批与提问**：工具审批 / 交互提问在本会话里由 IM 接管，但**只接受任务发起者的答复**；群里其他人回复无效。审批 5 分钟不回按取消处理；旧提示的一次性 token 不能批新审批。
- **三种权限互相独立**：准入（谁能用）/ 命令权限（哪种聊天能用 `/` 命令）/ 工具审批（单次工具调用是否放行，由 DSH 宿主决定）。IM 是入口，不是权限放大器。
- **凭据**：优先宿主 `ctx.credentials`（key 形如 `dsh-im/<accountId>/<field>`）；宿主没有该服务时退到 `$DSH_HOME/im/secrets.json`（0600，仅当前用户）。`accounts.json` 只存 `<field>Ref`，接口回包只给字段名，日志统一脱敏。
- **投递三态**：每次发送的结果归为 `delivered` / `rejected` / `unknown`。只有**平台明确拒收**（`DeliveryRejected`，如限流、权限不足）才自动退避重试；**送达未知绝不自动重发**（避免你收到两条），只能手动 `/delivery retry`。
- **远程访问**：不需要把管理面暴露公网。远程用 Tailscale / HTTPS 反向代理 + 宿主 `trustedHosts`，并在该地址登录；插件不额外开口。
- **不提交隐私**：仓库门禁禁止真实凭据、真实聊天 ID、本机绝对路径、私有主机名；截图只能由离线 harness 用假数据生成并登记。

## 数据目录

默认 `$DSH_HOME/im`（即 `~/.dsh/im`，可用 cordis 配置 `stateDir` 覆盖），目录 0700、文件 0600、全部原子写：

```
$DSH_HOME/im/
├── accounts.json                 # 账号 / 白名单 / 待批准 / 默认设置
├── sessions.json                 # 聊天 ↔ DSH 会话映射
├── deliveries.json               # 交付 journal（补发用，7 天 / 1000 条）
├── seen.json                     # 入站去重窗口（2000 条）
├── secrets.json                  # 仅当宿主无 credentials 服务时存在
├── im.log                        # 轮转日志（2 MiB × 3）
└── accounts/<accountId>/cursor.json   # 平台游标（Telegram offset）
```

## 配置

`cordis.patch.yml` 插入插件行（插件 id `im`）：

```yaml
- insert:
    - id: im
      name: '@ponydev/dsh-im'
      config:
        stateDir: ''          # 空 = $DSH_HOME/im
        cwd: ''               # 空 = 宿主进程 cwd
        mergeTimeoutSecs: 3   # 同一聊天连续消息的合并窗口
        provider: ''          # 空 = 宿主默认模型
        model: ''
```

模型 / 工作区 / 权限 / 私聊准入 / 命令权限 / 发送方式（排队或插话 steer）都在 设置 → IM 助理 里按账号配置；Host 是唯一真相源。

## Roadmap

| 里程碑 | 内容 | 状态 |
|---|---|---|
| M0（0.1.0） | Telegram 闭环：长轮询、私聊准入、群聊 @、审批/提问、合并窗口、三态投递、设置页与 IM 频道面板 | ✅ 本版 |
| M1（0.2.0） | 飞书、Lark（WebSocket 长连接、@ 判定、SDK 懒加载） | 计划 |
| M2（0.3.0） | 文件收发、后台补发、按钮菜单、`/export`、限流 | 计划 |
| M3（0.4.0） | 钉钉、企业微信、微信 iLink、QQ + 扫码接入（微信默认关闭） | 计划 |
| M4（0.5.0） | Discord、Slack | 计划 |

永远不做：插件自更新、多租户 / SaaS、公网 webhook 入口、逆向个人号协议。

## 开发与门禁

```bash
npm run check                            # 语法 + i18n 键一致 + 隐私门禁 + 截图来源门禁
npm run smoke                            # 离线引擎冒烟（fake channel，不触网）
node --test scripts/test-telegram.mjs    # Telegram 归一化 / 分片等单测
npm run check-i18n                       # 单独跑 i18n（zh/en 键完全一致）
npm run release-notes -- /tmp/notes.md   # 从 CHANGELOG 抽当前版本作为 Release 正文
```

`npm run check` 内含两道隐私门禁：`scripts/check-privacy.mjs`（本机绝对路径 / 私有主机名 / 真实凭据）与 `scripts/check-shots.mjs`（docs 下每张截图必须在 `docs/screenshots/MANIFEST.md` 登记，且来源为 `scripts/*.mjs`）。CI 重复执行以上检查；失败不合并。

架构与取舍见 [docs/DESIGN.md](docs/DESIGN.md)，Host ⇄ Client 协议见 [docs/api-contract.md](docs/api-contract.md)，项目规范见 [AGENTS.md](AGENTS.md)，发布流程见 [RELEASE.md](RELEASE.md)。

## 结构

```
lib/index.js       Host 入口：/im 路由、connection.admit 认证围栏、启动链、日志
lib/api.js         管理面端点（state / account.* / session.* / delivery.retry）
lib/accounts.js    账号 / 白名单 / 待批准 + accounts.json 原子读写
lib/credentials.js 凭据桥（ctx.credentials 优先，0600 secrets.json 兜底）
lib/store.js       原子 JSON 状态（0600，tmp + fsync + rename）
lib/engine/        准入、命令、队列、会话映射、审批、提问、投递 journal
lib/channels/      渠道契约（contract.js）、平台元数据（registry.js）、telegram.js
lib/client.js      手写 ModuleLoader bundle：设置页 + IM 频道面板 + 会话行标识 + i18n
cordis.patch.yml   bundle patch（插入 id: im + 默认配置）
scripts/           门禁与离线测试（check-i18n / check-privacy / check-shots / release-notes / smoke）
docs/              设计、协议、截图登记
```

## License

MIT
