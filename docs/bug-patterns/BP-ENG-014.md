# BP-ENG-014：适配器瘦身拆叶子时搬移代码改了语义

- **症状**：适配器瘦身 / 叶子化后行为看似等价，但细节被改写或绕过，出现隐藏回归（ANSI 未剥、后台账本未回滚、子代理卡终态字段丢失、销毁期监控映射残留）。
- **根因**：机械搬移代码时重写了实现而非逐字搬运；新叶子模块直接调用底层 `host.emit` 绕过统一内核；`dispose()` 等清理序在合并 / 重写中丢失。
- **修复模式**：拆分只搬不改 —— 正则 / 转义 / 清理序逐字保留；工具卡发帧与结算统一走 `ToolCardController` / `emitToolOpen` 入口；搬移后与基线逐行 diff，对每个改动点补回归锚点。
- **错误示例**：
  - `stripAnsi` 从 `ClaudeAdapter.ts` 搬到 `claudeWire.ts` 时把 `\u001b` 写丢，正则退化为 `/ \[[0-9;]*m/g`。
  - `OmpAdapter.dispose()` 改调 `background.clearAll()`，绕过 `resetBackgroundLedger()` 的 `bgLedger.rollback()` 与 `bgKeys` / `asyncGen` 复位。
  - `dshSubagentClaimCard()` 直接 `host.emit(frame)`，绕过 `ToolCardController`，`subagent.name` / `bgTracking: 'detached'` 在终态丢失。
  - `ClaudeAdapter.dispose()` 漏掉 `monitorCards` / `monitorTaskIdToToolUse` 的静默清理。
- **正确实现**（`99531958`）：`claudeWire.stripAnsi` 使用 `/\u001b\[[0-9;]*m/g`；`OmpAdapter.dispose()` 调 `resetBackgroundLedger()` + `clearScanLens()`；`dshSubagentClaimCard` 返回 `ToolCardFrame | undefined` 并由 `host.emitToolOpen(frame)` 进账；`claudeWorkflows.clearMonitorsOnSessionEnd()` 在 `dispose()` 中调用。
- **同类遗漏**（`9d523bff`）：codex `serverRequest/resolved` 全清后未恢复看门狗、dsh `waterfallCancelled` / `eventsReset` 未恢复看门狗、dsh 自发回合未清 `toolCards`、opencode 表单清零后未恢复看门狗；拆分后需逐项核对「暂停 / 恢复」「开卡 / 收卡」「登记 / 清账」的配对。
- **同类遗漏**（`84b43233`）：`SessionManager` 拆出 `sessionPromptCoordinator.ts` 时，合并主分支时把 `prompt()` catch 块的 `session.dispatchAborted` 广播误缩限为仅 `ctrl.signal.aborted` 分支，导致启动期引擎异常时未送达消息漏撤库且前端未撤销 pending 气泡；修复为与主分支对齐（`!dispatched` 必撤库并广播 `dispatchAborted`，非 abort 错误继续重抛）；回归锚点 `SessionManager.messageStore.test.ts`。
- **回归锚点/守卫**：`src/main/engine/claude/claudeWire.test.ts`、`src/main/engine/omp/OmpAdapter.subagent.test.ts`、`src/main/engine/dsh/dshSubagentRuntime.test.ts`、`src/main/engine/dsh/DshAdapter.subagent.test.ts`、`src/main/engine/claude/ClaudeAdapter.monitor.test.ts`；`engine-lifecycle-bypass-guard.mjs` 覆盖直接构造生命周期事件的旁路，但 `host.emit(builtFrame)` 型旁路仍需评审关注。
- **相关模式**：BP-ENG-009（半迁移装配错位）。
