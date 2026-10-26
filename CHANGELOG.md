# Changelog

格式：每个版本一个 `## <semver> — <YYYY-MM-DD>` 标题；GitHub Release 正文由 `scripts/release-notes.mjs` 从当前版本条目自动抽取，不手写。分类固定用：新增 / 变更 / 修复 / 移除 / 安全 / 已知限制（无内容的分类省略）。

## 0.1.0 — 2026-10-26

首个 M0 版本：**Telegram ↔ 本机 DSH** 的可靠闭环。

### 新增

- **Telegram 渠道**：HTTP 长轮询（`getUpdates` + offset 游标持久化）、入站去重、私聊/群聊 @ 判定、长回答按 4000 字符分片、只读连接诊断；检测到 bot 配置过 webhook 时拒绝启动并提示先删除。
- **IM 引擎**：准入（私聊默认仅已批准、群聊必须 @）、命令（`/help /id /status /stop /new /clear` + `/delivery` 查看与手动重试 + 宿主命令透传）、工具审批与交互提问接管（发起者校验、5 分钟超时按取消）、3 秒合并窗口、同一聊天串行队列、聊天 ↔ DSH 会话持久映射、三态投递 + 交付 journal。
- **设置 → IM 助理**：账号增删 / 启停 / 重连 / 诊断，模型 / 工作区 / 权限预设 / 发送方式（排队或 steer），私聊准入与「待批准私聊」，命令权限（dm / group 两个开关），默认设置。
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
