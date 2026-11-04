# 4.30 Antigravity 引擎 goal 模式 —— 已于 2026-11-03 随引擎退役删除

> **状态：功能已下线（用户决策，Antigravity 引擎整体退役）**。本文件保留为历史索引；`agy` 适配器与 `/goal` 通道均已删除，不再有 antigravity goal 回合。

## 原功能

`AntigravityAdapter.setGoal` 拼 `agy -p "/goal <objective>"`，由 agy 进程内 goal stop hook 续跑；适配器自记账 tokens/time/rounds，经 `goal.update` 归一为 GoalBar 能力。

## 删除面

- `AntigravityAdapter` 及 `handleResult` / `emitGoalUpdate` / `controlGoal` 全套实现。
- `EngineId` / 能力表 / 子代理卡表 / 字形表 / 权限表 / 计划表 / 模型目录中的 antigravity 条目。
- goal 能力锚点、conformance 用例、矩阵与测试夹具。

## 有意保留

goal 抽象本身（`EngineAdapter.setGoal` / `controlGoal`、能力快照、GoalBar）对 codex / kimi / claude / dsh 等保留引擎不变。用户确认没有 agy 对话，本功能不提供任何恢复或迁移路径。
