# 截图来源登记（MANIFEST）

`docs/screenshots/`、`docs/mockups/` 下的每张图都必须在本文件登记「文件 ← 生成脚本」，并由 `node scripts/check-shots.mjs` 强制（`npm run check` 会跑）：

- 只能由 `scripts/` 下的离线 harness 用**假数据**生成；禁止真机 / 真实账户截图（聊天 ID、头像、真实任务标题都不行）。
- 示例账号统一用明显假的占位值：`Telegram · Example Bot`、`Example User`、`chatId 1000000001`。
- 新增、替换或删除截图时同步更新本文件，否则门禁失败。

## 登记

> 当前 0 张截图（M0 未附截图）。新增后按下面格式逐行登记，例如：
>
> - `docs/screenshots/01-settings.png` ← `scripts/render-test.mjs`

（暂无）

## 生成方式

```bash
npm run test-ui     # = node scripts/render-test.mjs（本机 Chrome 无头截图，假数据）
```

## 已删除（不要再提交）

暂无。历史上如果出现过真机截图，删除后在此记录日期与原因；需要效果图时先用假数据重新生成并登记。
