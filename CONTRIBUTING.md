# Contributing

1. `npm run check && npm run smoke && node --test scripts/test-telegram.mjs` 必须通过；改 UI 再用 `test-render.html` 离线自查（假数据，浅/深色 × 中/英，控制台 0 错误）。
2. 改协议字段先改 [`docs/api-contract.md`](docs/api-contract.md)，Host 与 Client 同步改；两侧不能互相 import。
3. 新增平台：先在 `lib/channels/registry.js` 补元数据，再新建 `lib/channels/<platform>.js` 实现 `contract.js` 的 `ChannelAdapter`，并补脱敏 fixtures 单测；不要在内核里写平台分支，不要把平台 SDK 变成核心依赖。
4. 文案用稳定 i18n key，zh / en 键完全一致（`npm run check-i18n` 强制）；UI 只用 `--dsw-*` token 与 DSH primitives。
5. 安全边界改动（认证、准入、审批归属、凭据、投递三态）必须在 PR 描述里说明为什么不破坏 `AGENTS.md` 第 5 节的不变量。
6. 提交信息用 Conventional Commits（`feat:` / `fix:` / `docs:` / `chore:`）；作者使用全局 git config，不写 AI 署名。
7. 不要提交密钥、真实聊天 ID、真实账号名、本机绝对路径、`*.tgz`。
8. **截图只能由离线 harness（`scripts/render-test.mjs`）用假数据生成**，不得提交真机 / 真实账户截图；新增或更换截图必须在 [`docs/screenshots/MANIFEST.md`](docs/screenshots/MANIFEST.md) 登记「文件 ← 生成脚本」。
9. 提交前必须跑 `npm run check`（其中包含 `scripts/check-privacy.mjs` 与 `scripts/check-shots.mjs` 两道隐私门禁）。
