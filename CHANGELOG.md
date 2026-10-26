# Changelog

格式：每个版本一个 `## <semver> — <YYYY-MM-DD>` 标题；GitHub Release 正文由 `scripts/release-notes.mjs` 从当前版本条目自动抽取，不手写。分类固定用：新增 / 变更 / 修复 / 移除 / 安全 / 已知限制（无内容的分类省略）。

## 0.2.0 — 2026-10-26

M1：**飞书 / Lark + 图片输入 + 按钮回调 + 命令补齐**（仍不做真机联调，全部离线验证）。

### 新增

- **飞书 / Lark 渠道**：`@larksuiteoapi/node-sdk` 懒加载（optionalDependency），WebSocket 长连接 + 事件分发；`im.message.receive_v1` 文本 / 富文本 / 图片 / 文件元数据归一化；群聊按机器人 `open_id` 判定 @；图片经 `messageResource` 下载并按魔数校验；长连接建立前只读校验凭据与 bot 身份；`probe()` 只读诊断。
- **Telegram 图片输入**：`photo`/图片文档 → `getFile` → 下载（禁重定向、≤10 MB、魔数校验）→ 与 Chat 共用图片准入提交。
- **图片注入管线**：图片消息绕开合并窗口，走 `sessionController.prompt` 的 `image` part（base64）；失败回固定提示、不丢文字。
- **按钮回调**：适配器 `sendChoices` + `actionToken` 归一化；审批「批准 / 拒绝」、提问选项、`/menu` 都可点按钮（Telegram inline keyboard、飞书交互卡片）；无按钮能力自动降级文字序号，回数字可回填命令。
- **命令补齐**：`/sessions`、`/session <n|id>`、`/workspaces`、`/workspace <n|path>`、`/models`、`/model <n|provider/model>`、`/reasoning [档位]`、`/menu`。
- **状态反馈**：`sendAction('typing')` 与消息表情（处理中/完成/失败），失败只记日志不影响正文。
- **测试**：Telegram 单测 14 → 29；新增飞书单测 16、命令单测 11；离线 smoke 28 → 31。

### 变更

- 渠道注册表：飞书 / Lark 从「即将支持」改为可用；`createChannel` 按平台把 `domain` 传给飞书适配器。
- 版本升到 `0.2.0`；`engines.dsh` 仍为 `>=0.2.1-rc.2 <0.3.0`。
- CI / Release 门禁统一跑 `npm test`（telegram + feishu + commands）。

### 安全

- 飞书 `appSecret` 全程不落日志/错误/状态/probe；图片下载只由平台返回的 `file_path` 拼接，禁止跟随重定向。
- 按钮 token 一次性、5 分钟过期，Host 侧映射，不信任平台回调里的其它字段；旧按钮失效有明确提示。

### 已知限制

- 未做真机 / 真实开放平台联调（全部假 SDK / 假 fetch 离线验证）。
- 文件收发、`/export`、限流、后台补发完整化在 M2；扫码接入在 M3。
- 飞书文件入站只识别元数据不下载；卡片不支持表格拆分/流式更新；重启后点旧卡片可能按私聊处理（回调缓存丢失）。
- 同一 DSH 实例面向一个人（互信小团队群聊可用）；不做多租户、用户级配额与公网入口。

## 0.1.0 — 2026-10-26

首个 M0 版本：**Telegram ↔ 本机 DSH** 的可靠闭环。

### 新增

- **Telegram 渠道**：HTTP 长轮询（`getUpdates` + offset 游标持久化）、入站去重、私聊/群聊 @ 判定、长回答按 4000 字符分片、只读连接诊断；检测到 bot 配置过 webhook 时拒绝启动并提示先删除。
- **IM 引擎**：准入（私聊默认仅已批准、群聊必须 @）、命令（`/help /id /status /stop /new /clear` + `/delivery` 查看与手动重试 + 宿主命令透传）、工具审批与交互提问接管（发起者校验、5 分钟超时按取消）、3 秒合并窗口、同一聊天串行队列、聊天 ↔ DSH 会话持久映射、三态投递 + 交付 journal。
- **设置 → IM**：账号增删 / 启停 / 重连 / 诊断，模型 / 工作区 / 权限预设 / 发送方式（排队或 steer），私聊准入与「待批准私聊」，命令权限（dm / group 两个开关），默认设置。
- **IM 频道主面板**与会话行平台标识：按平台聚合 IM 会话，点开即跳到对应 DSH 会话；会话行只在 idle 时显示平台图标。
- **i18n**：客户端字典 zh/en 键完全一致，NS `dsh-im`。
- **门禁与 CI**：`check-i18n` / `check-privacy`（本机路径、私有主机名、真实凭据、私钥）/ `check-shots`（截图必须离线 harness 生成并登记）三道门禁 + 离线 smoke + Telegram 单测。
- **发布链**：`v*` tag 触发，npm Trusted Publishing（OIDC，无 `NPM_TOKEN`）+ GitHub Release 正文自动取自本文件。

### 变更

- 状态目录统一为 `$DSH_HOME/im`（目录 0700、文件 0600、全部原子写）；配置项 `stateDir` / `cwd` / `mergeTimeoutSecs` / `provider` / `model` 通过 `cordis.patch.yml` 插入，插件 id `im`、管理面路由前缀 `/im`、i18n NS `dsh-im`。
- 平台注册表已列出全部 9 个平台：M0 只启用 Telegram，飞书 / Lark / 钉钉 / 企业微信 / 微信 / QQ / Discord / Slack 显示「即将支持」，不加载适配器。

### 安全

- 管理面 `/im` 全部走宿主 `connection.admit` 认证围栏，写操作额外要求 `x-dsh-im-client: 1`；请求体上限 1 MiB。
- 凭据优先宿主 `ctx.credentials`，无该服务时退到 `$DSH_HOME/im/secrets.json`（0600）；`accounts.json` 只存 `<field>Ref`，接口回包只给字段名，日志统一脱敏。
- 投递三态：只有平台明确拒收（`DeliveryRejected`）允许自动退避重试；**送达未知绝不自动重发**。
- 不需要公网 webhook：全部出站长连接；远程使用依赖宿主 `trustedHosts` + HTTPS 反代。

### 已知限制

- M0 只有 Telegram；飞书 / Lark 计划在 0.2.0，国内四家计划在 0.4.0，Discord / Slack 计划在 0.5.0。
- 文件收发、后台补发完整化、原生按钮菜单、`/export`、扫码接入在后续里程碑。
- 同一 DSH 实例面向一个人（互信小团队群聊可用）；不做多租户、用户级配额与公网入口。
