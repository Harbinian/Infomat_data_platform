---
alwaysApply: true
---

# 项目协作

遵循仓库根目录的 [AGENTS.md](../../AGENTS.md)。按[代码同步规则](../../AGENTS.md#代码同步)，开始或恢复开发前先核对分支和改动，再运行 `npm run sync`。收到更新提醒、联调及提交或更新 PR 前运行 `npm run sync:check`。报告与 `origin/main` 的差距，保护本地工作，不自动合并开发分支。

前端代码放在 `frontend/`，接口与 `contracts/README.md` 同步。前端只配置可公开的接口基础路径，使用合成样例，不直连数据库或打包凭据。界面改动须检查实际呈现，交付按第 7 条列明变动及验证结果。
