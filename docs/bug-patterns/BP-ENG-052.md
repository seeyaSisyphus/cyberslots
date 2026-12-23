# BP-ENG-052：后台账本 TTL 定时器早醒丢表与 keyed 结算漏 key 导致 pending 卡死/假计数

- **症状**：Claude 会话所有后台任务结束后，双端仍长期显示「后台任务 (2) 运行中」（counts-only，无展开箭头）与输入占位「后台任务运行中」；流内出现无标题的「后台任务已完成，结果将在本轮结束后自动接续。」；主进程日志中 `pendingTtlMs=30s` 的 `background continuation never started — pending count reset` 偶发迟到数分钟，甚至再也没打印。
- **根因**：
  1. **K1 定时器早醒丢表**：`reduceBackgroundKernel` 的 `applyTtlSweep` 在「定时器先于墙钟触发」（`CLOCK_MONOTONIC` 与 `CLOCK_REALTIME` 偏差 1ms 即触发）且尚未到期时返回 `nextDeadlineMs: undefined`；调用方 `BackgroundLedger.dispatch` / `EngineSessionPipeline.submitBackground` 把 `undefined` 当作「不动定时器」，旧定时器已被清空且未重排 → `pending` 永久卡住，直到下次 `bg.register` 调 `nextWakeupMs` 才以 `delayMs=0` 补扫。
  2. **keyed 结算漏 key + 下溢补偿**：Claude `onTaskTerminated` 调 `bg.settle({ title, onUnderflow: 'compensate' })` 未传 `key: toolUseId`，已登记的 `state.live` 键永不移除；未登记任务（如 `SendMessage` 续跑子代理）完成时走下溢补偿白加 `pending` 并发出无标题公告。
  3. **伴随不变量缺口**：`settleOnContinuation` 在无 `pending` 可领而强清 `alive` 时只改 `aliveCount` 不清 `live`/不迁 `retired`；`resetBackgroundLedger` 未同步清伴随跟踪映射；`task_id` 跨调用复用（`SendMessage`）时无条件 `taskIdToToolUse.delete(taskId)` 会抹掉新映射；`tool_use` 阶段无条件写 `bgTaskTitles` 会为前台/已结算任务泄漏标题。
- **修复模式**：
  - 定时器回调未到期时**必须重排剩余最近 deadline**（返回 `nextWakeupMs(state)`），严禁返回 `undefined` 静默丢表；到期分支同理返回剩余最早 deadline。
  - keyed 档位终态结算**必须传 `key`** 且不依赖下溢补偿为未登记任务虚增计数/无标题公告；`settleOnContinuation` 清零 `alive` 时把 `live` 键迁入有界 `retired` 墓碑并清空 `live`。
  - 后台任务登记/回执/回滚的伴随映射（`bgSniffedToolUses` / `bgTaskToolUses` / `bgTaskTitles` / `bgToolTurnIds` / `asyncTaskIds` / `taskIdToToolUse`）与账本同生同灭；`is_error` 回滚覆盖自动后台化任务；`taskIdToToolUse.delete` 校验归属；标题统一 `stripAnsi` + `truncateOneLine(..., 60)`，缺 `description` 时从已开卡片标题兜底。
- **错误示例**：
  - `if (expiredKeys.length === 0 && !pendingExpired) return { state, events: [], expiredKeys: [], nextDeadlineMs: undefined };`
  - `this.bg.settle({ title, onUnderflow: 'compensate' });`（漏 `key`）
  - `if (taskId) this.taskIdToToolUse.delete(taskId);`（未校验当前映射归属）
- **正确实现**：
  - `src/main/engine/ir/backgroundKernel.ts`：`applyTtlSweep` 早醒返回 `nextDeadlineMs: nextWakeupMs(state)`；`applyContinuationClaim` 强清 `alive` 时迁 `retired` 并清空 `live`。
  - `src/main/engine/claude/claudeSubagents.ts`：`onTaskTerminated` 改 `this.bg.settle({ key: toolUseId, title, onUnderflow: 'ignore' })`；`resetBackgroundLedger` 同步清伴随映射；`taskIdToToolUse.delete` 校验归属；`ev.toolUseId || ...` 兜底空串。
  - `src/main/engine/claude/claudeSystemRouter.ts` / `claudeMessageRouter.ts`：`task_started(is_backgrounded: true)`、`tool_use(run_in_background)`、`tool_result(structuredAsyncLaunched || explicitAsyncReceipt)` 幂等登记；`is_error` 回滚统一清账；标题清洗与防覆盖。
- **同类现场与计次**：实机日志中 30s TTL 定时器多次未触发（两次分别在 204s / 63s 后靠下一次登记补扫归零，末次两条通知后再无登记导致永久停留），同根因归为一次修复，计 1 次。
- **回归锚点/守卫**：`src/main/engine/backgroundLedger.test.ts`（TTL 早醒重排、`perJobCeilingMs` 早醒重排、`settleOnContinuation` retire 旧 key）、`src/main/engine/ir/backgroundKernel.model.test.ts`、`src/main/engine/claude/claudeSubagents.test.ts`、`src/main/engine/claude/claudeSystemRouter.test.ts`、`src/main/engine/claude/claudeMessageRouter.test.ts`；契约 654 / 419；代码提交 `fe14d759`。
- **相关模式**：BP-ENG-010（后台派发未入共享账本）、BP-ENG-017（取消终态未识别致账本永挂）。
