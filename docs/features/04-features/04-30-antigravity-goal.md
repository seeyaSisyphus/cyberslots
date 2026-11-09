# 4.30 Antigravity 引擎 goal 模式 —— 仍不支持（2026-11-09 重新接入时 ACP 无 Goal）

> **当前状态：未恢复**。2026-11-09 重新接入走 ACP 主链路，ACP 没有 Goal 创建/暂停/恢复/清除与状态生命周期，`goal` / `goalLiveEdit` / `goalState` 保持 `unsupported`。详见 [04-342-antigravity-acp-boundary.md](04-342-antigravity-acp-boundary.md)。
>
> 下文为 2026-11-03 退役时的历史记录，仅作沿革参考。

## 原功能

`AntigravityAdapter.setGoal` 拼 `agy -p "/goal <objective>"`，由 agy 进程内 goal stop hook 续跑；适配器自记账 tokens/time/rounds，经 `goal.update` 归一为 GoalBar 能力。

## 删除面

- `AntigravityAdapter` 及 `handleResult` / `emitGoalUpdate` / `controlGoal` 全套实现。
- `EngineId` / 能力表 / 子代理卡表 / 字形表 / 权限表 / 计划表 / 模型目录中的 antigravity 条目。
- goal 能力锚点、conformance 用例、矩阵与测试夹具。

## 有意保留

goal 抽象本身（`EngineAdapter.setGoal` / `controlGoal`、能力快照、GoalBar）对 codex / kimi / claude / dsh 等保留引擎不变。用户确认没有 agy 对话，本功能不提供任何恢复或迁移路径。
