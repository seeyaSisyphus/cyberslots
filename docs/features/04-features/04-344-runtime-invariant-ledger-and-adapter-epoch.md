# 4.344 运行时生命周期不变量、事件世代闸门与销毁信号

> 归属：引擎层（会话生命周期）· 对应总览 [index.md](../index.md) 与 [00-changelog.md](../00-changelog.md) 同日条目
> 状态：已落地；真机关闭/换引擎/工作区切换待用户实测

## 背景与根因（功能设计遗漏）

排查引擎升级问题时发现三类「用户看得见、门禁看不见」的生命周期缺口：

1. **旧适配器迟到帧污染新会话**：close / 换引擎 / 工作区热重启后，旧适配器仍会发 `models.update` / `modes.update` / `turn.ended`；事件入口只按 sessionId 路由，不区分新旧代 → 旧帧被折叠、广播，甚至用旧 `turnId` 撞上新回合号，把新回合提前收尾。
2. **销毁路径丢账**：`close()` 先封存观测器再 `dispose()`，适配器 dispose 携带的在途用量被丢弃；`inFlightTurn` / `turnOpen` / `turnClock` 没有清，关闭后会话永久「有在途工作」，空闲回收与退出闸门都失效。
3. **不变量只在测试期**：生产只有零散日志，重复终态、重试未结清、工具卡悬挂、审批越界、后台计数下溢都不可观测；生产与测试各写一套状态机，语义分叉。

## 落地

### ① 运行时单一不变量台账

- `src/main/engine/turnInvariantLedger.ts`：唯一状态机，19 条规则（重复/倒序回合、重试未结清/晚结清、回合结束仍有前台工具在途、工具结构丢失、审批选项越界、后台计数下溢/重复结算等），`INVARIANT_CODE_DISPOSITION` 逐条标注 `runtime` / `ci-only`（附理由），全部台账有界（LRU / 高水位 / TTL），`observe` 整体 fail-open（畸形帧只损失观测）。
- `src/main/engine/turnInvariantMonitor.ts`：生产薄门面，只把 `runtime` 规则映射为 `log.warn` + `compatAudit`（按 code 去重，id 只进日志数据，避免永久指纹）。
- 接入 `SessionManager.onEngineEvent`；测试侧 `EngineInvariantMonitor` 复合同一 ledger，不再有第二份语义。

### ② 事件世代闸门 `adapterEpoch`

- 9 个适配器的 sink 在构造期捕获 `adapterEpoch`；`onEngineEvent(sessionId, event, epoch)` 在 `withSessionTurnId` / fold / forward / 不变量 / 后台台账 / 本地监听之前丢弃旧代帧，并留可读计数。
- `close` / `delete` / `suspendAdapter` / `stopEngineForCliUpdate` / `disposeAll` / `undo` / `engine-exited` 都推进代次；`rehome`（工作区切换、rebind、worktree migrate）走 `retire → dispose → bump`：会话仍存活，旧回合 `turn.ended(cancelled)` 仍广播**恰好一次**，然后才换代。

### ③ 销毁信号（不违反契约 210）

- close 时只发**本地** `session.status closed`（`emitLocal`，不 fold/不转发），并调 `onSessionClosed`：远程 `dropSession` 清审批/runtime/定时器，cron / race 收到会话销毁信号，不再等到 60 分钟超时。
- 本地 closed 带 `detail:'destroyed'` 与引擎自报 closed（`server-stopped` / `engine-exited`）区分；重试守卫改用 `closedByUser`，引擎自报关闭仍允许懒唤醒与自动重试。

### ④ 关闭冲账

- `close` 在推进代次/dispose 之前取 `snapshotInFlightUsage()` 并按 `checkpointRow` 合并入账；随后清 `inFlightTurn` / `turnOpen` / `liveSnippets` / `turnText` / `turnClock` / `turnError` / `userStopPending`；`delete` 再兜一次并清消息库。
- `suspend` / CLI 升级停引擎 / `disposeAll` 同口径：先 flush 后台用量、复位后台任务台账，再摘引用/dispose。

### ⑤ dispose 事件契约

`EngineAdapter.dispose` 注释按引擎逐条写清实际产出：

- dsh / omp / antigravity / pi：未完成回合补发 `turn.ended`（pi 另先发 `error`）；
- qoder：只发 `session.status closed`；
- kimi / claude / codex / opencode：只做内部清理，不广播业务终态。

这些帧只服务适配器自身状态机；消费方（SessionManager）在换代时推进代次，旧代 sink 的帧在入口丢弃。

## 关键文件

- `src/main/engine/turnInvariantLedger.ts`、`turnInvariantMonitor.ts`、`EngineAdapter.ts`、`SessionManager.ts`
- `src/main/engine/SessionManager.adapterEpoch.test.ts`、`test/conformance/invariantMonitor.test.ts`、`src/main/engine/turnInvariantMonitor.test.ts`
- `src/main/remote/remoteService.ts`、`src/main/cron/CronService.ts`、`src/main/race/RaceManager.ts`（销毁信号接线）

## 验证（绑定终态）

- 九引擎目录 + SessionManager 全目录：**3080 通过 / 8 skip**（唯一红为既有 `SessionManager.messageStore` 用例）。
- `SessionManager.adapterEpoch.test.ts` 覆盖 close / delete / rehome / close→wake / undo / pi close / disposeAll / suspend / stopEngine / engine-exited；`invariantAudits` 改为按 `protocol-mismatch + 合法 code` 过滤，负断言真正可红。
- `turnInvariantMonitor.test.ts`：规则全集分区（`RUNTIME ∪ CI_ONLY = ALL`、交集空）、各台账精确上限、TTL、畸形帧 fail-open。
- 生命周期竞态加固：`EngineTestDriver.dispose({ waitForSettle: true })` 解决「合法终态被判 after-seal」的偶发假红（kimi dispose 用例 8/8 绿）。
- 按契约 417 未跑全量。

## 待用户实测

- 回合进行中关闭会话 → 用量台账有该回合最终行，重载后不残留「执行中」；
- 工作区切换/热重启 mid-turn → 旧回合显示「已停止」一次，新回合不被旧帧提前收尾；
- 关闭带待答审批的会话 → 手机端审批卡消失、场景不再亮「等待审批」；
- 删除运行中的会话 → 无孤儿进程、无未读红点残留。

## 行为口诀

**「换代先换闸，旧帧不进库；销毁不广播，但账要结清；rehome 仍存活，终态只一次」**。
