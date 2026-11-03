# 4.25 Antigravity 额度不足自动切号 —— 已于 2026-11-03 随引擎退役删除

> **状态：功能已下线（用户决策，Antigravity 引擎整体退役）**。本文件保留为历史索引；不再有阈值预切、耗尽兜底、切号续接或赛马救援。

## 原功能

每个 antigravity 回合正常收尾后查当前账号额度，任一时间窗低于阈值即预切；回合因额度耗尽报错时自动切号并按会话/赛马角色续接。相关实现集中在 `src/shared/agyPolicy.ts`、`agyAccounts.ts`、`chatStore` 自动切号段与设置页阈值配置。

## 删除面

- `agyPolicy` 纯函数（选号门槛、熔断窗口、预切判断）、`agyAccounts` 切号/额度查询、主进程 8 个 agy IPC。
- `chatStore` 的 `autoSwitchAgy` / `maybeProactiveSwitchAgy` / `maybePreCheckAgyAccount` / `drainRaceRescue`、设置页自动切号开关与阈值、i18n 与测试。
- 赛马开局账号预检钩子（`RaceManager.beforeRacePrompts`）与 `beforeRacePrompts` host 可选接口一并删除。

## 有意保留

`google-antigravity` 作为 omp provider 的模型字符串与 OMP 配额通道保留（数据面，不属于 agy 引擎）。用户确认没有 agy 对话，本功能不提供任何恢复或迁移路径。
