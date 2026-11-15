---
name: xagent-diagnostics
description: 扫描 CyberSlots XAgent（cyberslots-agents 跨引擎子代理）运行日志与任务状态，核验 I1–I10 不变式、子会话释放 SLA 与并发峰值。当用户要排查跨引擎 subagent 派发失败、卡死、权限未回传、Auto-Return 丢失或子会话泄漏时使用。
---

# XAgent 诊断（`xagent-diagnostics`）

只读扫描 `userData/logs/main-*.jsonl` 中 `scope === 'xagent'` 的结构化事件（由 `src/main/xagent/xlog.ts` 落盘，零正文/Prompt/Result 隐私字段），输出任务生命周期统计、并发峰值与 I1–I10 不变式违例报告。

## 快速使用

```bash
# 扫描最近 7 天日志（自动探测 userData/logs）
node .agents/skills/xagent-diagnostics/scan.mjs

# 扫描指定数据目录，输出 JSON 报告
node .agents/skills/xagent-diagnostics/scan.mjs --dir /path/to/userData --days 14 --json

# 运行内置正/反例自检（验证每个不变式检测真实有效）
node .agents/skills/xagent-diagnostics/scan.mjs --selftest
```

## I1–I10 不变式

- **I1**：每次 `task.spawned` 必须携带有效 `taskId`、`parentSessionId`、`engine`、`depth === 0`。
- **I2**：任务进入终态（`completed`/`failed`/`cancelled`/`timed_out`）后不得再出现 `child.prompted` 或 `approval.relayed`。
- **I3**：每个 `child.created` 必须关联已派生的 `taskId`，且 `childSessionId` 不跨任务复用。
- **I4**：严禁 `depth >= 1` 的递归 `task.spawned`。
- **I5**：每个 `approval.relayed` 在终态或等待窗口内应有配对 `approval.resolved`。
- **I6**：每个 `wait.started` 在终态或超时期内应有配对 `wait.settled`。
- **I7**：日志 `data` 严禁包含 `prompt`/`result`/`text`/`content`/`body` 等隐私字段（`_redacted_*` 标记亦视为违例警示）。
- **I8**：子任务进入终态后 **5 分钟内**必须记录 `child.released`（超过 5 分钟未释放且日志跨度已过 5 分钟记为 SLA 违例）。
- **I9**：不得出现未恢复的 `store.corrupt` 或未知 `xagent` 事件名。
- **I10**：每次 `return.scheduled` 必须有后续 `return.dispatched` / `return.deferred` / `return.skipped` 闭环，且统计并发峰值（`peakConcurrency`）。
