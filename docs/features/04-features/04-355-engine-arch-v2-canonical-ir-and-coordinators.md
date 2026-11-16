# 4.355 引擎架构第二代（Engine Architecture v2）：Canonical IR 规范内核、无状态 Wire 解码器与 SessionManager 协同器解耦

> 2026-11-15 落地 · CyberSlots 9 引擎（codex / kimi / opencode / omp / claude / dsh / pi / qoder / antigravity）适配与会话管理层全面完成**第二代引擎架构（Engine Architecture v2）升级**：**① Canonical IR 规范内核（`CanonicalLifecycleKernel`）**，统一各适配器事件流与生命周期状态转移，硬性杜绝适配器裸发终态/工具更新的旁路；**② 9 引擎无状态 Wire 解码器（Stateless Decoders）纯函数化解耦**，协议解析与状态机彻底剥离，单测 100% 可测；**③ ACP 通用回合驱动（`AcpTurnDriver`）与步进重试账本（`StepRetryLedger`）**，跨引擎复用通用驱动逻辑；**④ SessionManager 单体解耦与十大协同器架构（Session Coordinators）**，将会话核心拆分为 Prompt、事件路由、切引擎、生命周期、子代理、工作区、用量总账、持久化等 10 个高内聚协同器；**⑤ 引擎注册表（`EngineRegistry`）与差量门禁分流（`run-gates --engine` / `shared-core`）**，加速验证闭环并守住零回归底线；**⑥ 合并回归与错误边界收口**（`sessionPromptCoordinator` 未送达撤库与 `RaceManager` 测试桩对齐，闭环 BP-ENG-014）。

---

## 背景与根因

### 历史架构痛点

1. **适配器状态机各自为政，生命周期旁路频现**：
   - 历史架构中 9 个引擎适配器（Adapter）各自维护私有状态机并直接调用底层 `host.emit()` 派发事件。由于协议差异巨大（如 Claude 的 stream-json、OpenCode 的 SSE、Kimi 的 WebSocket/REST、Codex 的 JSON-RPC、OMP/Qoder 的 ACP），各适配器内部充斥着定制状态转移与边缘清理逻辑，容易发生旧代帧越界、终态漏发、工具卡永久卡在 `in_progress` 等隐蔽缺陷。
2. **协议解码与引擎业务紧耦合**：
   - Wire 报文解析逻辑直接内嵌在适配器代码中，导致适配器文件体量动辄数千行，难以做脱机报文单测或纯输入输出验证。
3. **SessionManager 单体臃肿，并发合并风险高**：
   - `SessionManager.ts` 历史上膨胀至近万行代码，集成了消息落库、时序栅栏、事件折叠、切引擎派生、子代理协调、用量归并、多根工作区映射及进程换代等全部职责，成为跨会话协作修改的超级热点；在多分支合并时极易发生逻辑冲突或漏合错误边界。
4. **门禁与测试缺乏差量分流机制**：
   - 每次修改单一适配器微小逻辑，门禁均需全量重放全部 9 引擎 cassette 与全量测试套件，耗时长且无法精确感知变更半径。

---

## 落地架构与设计细节

### ① Canonical IR 规范内核（`src/main/engine/ir/`）

- **统一规范事件模型（Canonical IR）**：
  - 定义 `CanonicalEvent` / `types.ts` 与 `validator.ts`，为所有引擎事件建立强类型、不可篡改的统一中间表示；
  - 接入 `CanonicalLifecycleKernel`：将各引擎的原始输入严格校验后转换为统一的生命周期推进序列，所有适配器统一经由内核派发生命周期状态，消灭手写裸发。
- **静态守卫阻断（`engine-lifecycle:guard`）**：
  - 配合架构门禁，对 9 引擎源码实施静态 AST 扫描，硬性阻断直接直发生命周期终态或绕开内核的裸发行为。

### ② 9 引擎无状态 Wire 解码器抽离（Stateless Decoders）

- 将 9 个引擎的 wire 报文解析逻辑全部提取为独立的无状态纯函数模块：
  - `src/main/engine/antigravity/antigravityWireDecoder.ts`
  - `src/main/engine/claude/claudeWireDecoder.ts`
  - `src/main/engine/codex/codexWireDecoder.ts`
  - `src/main/engine/dsh/dshWireDecoder.ts`
  - `src/main/engine/kimi/kimiWireDecoder.ts`
  - `src/main/engine/omp/ompWireDecoder.ts`
  - `src/main/engine/opencode/opencodeWireDecoder.ts`
  - `src/main/engine/pi/piWireDecoder.ts`
  - `src/main/engine/qoder/qoderWireDecoder.ts`
- 解码器**只接收原始报文/数据帧并返回结构化 IR 事件**，内部零状态、无网络/进程副作用，每个解码器均配有独立单测套件，实现脱机 100% 验证。

### ③ ACP 回合驱动内核与步进重试账本

- **`AcpTurnDriver`（`src/main/engine/acp/acpTurnDriver.ts`）**：
  - 为遵循 Agent Client Protocol (ACP) 的引擎（Qoder / Antigravity 等）抽象统一的回合驱动内核，将协议协商、会话建立、流式块解析、权限请求转发及看门狗收口等标准流程收拢为单点实现。
- **`StepRetryLedger`**：
  - 为支持多步重试与瞬态故障恢复的引擎（如 Kimi）提供步进重试账本，规范化管理退避与状态回滚。

### ④ SessionManager 协同器解耦架构（Session Coordinators）

将单体 `SessionManager.ts` 彻底拆分为 10 个高内聚、轻量级的协同器模块，位于 `src/main/engine/session/`：

| 协同器模块 | 职责定位 |
|---|---|
| `sessionPromptCoordinator.ts` | 用户消息投递、发送中信号管理、时序栅栏 `waitCancelQuiescence`、`TurnOrdering` 认领绑定、未送达撤库与 `session.dispatchAborted` 错误收口 |
| `sessionEventRouter.ts` | 引擎事件路由、世代检查（`adapterEpoch`）、退役回合门控、折叠上下文构建、用量与后台任务台账转发 |
| `sessionSwitchCoordinator.ts` | 切换引擎、fork 派生会话、busy 状态公告（`appendBusyHandoverNote`）、赛马交接上下文准备 |
| `sessionRuntimeLifecycle.ts` | 适配器实例换代管理、`ensureRuntime`、`bumpAdapterEpoch`、进程挂起（suspend）与资源释放 |
| `sessionSubagentCoordinator.ts` | 子代理任务派发与状态聚合、`subagentApplyPending` 队列管理、CLI 更新时的停服协调 |
| `sessionWorktreeCoordinator.ts` | 派生子会话变更吸纳（`absorbChanges`）、工作区关联绑定、影子 Git 状态维护 |
| `sessionUsageRuntimeCoordinator.ts` | 实时用量与费用多模型归并（宿主与赛马/派生子会话总账汇算） |
| `sessionUsageLedgerCoordinator.ts` | 用量持久化账本扫描与落盘、检查点归集 |
| `sessionLifecycleOpsCoordinator.ts` | 会话关闭（`close`）、彻底删除（`delete`）、归档防误删与在途任务检查 |
| `sessionPersistenceHelpers.ts` | 子代理转录文件多槽位回溯读取、历史会话文件派生与兼容扫描 |

### ⑤ 引擎注册表与差量门禁加速机制

- **`EngineRegistry`（`src/main/engine/engineRegistry.ts`）**：
  - 集中声明 9 大引擎的元数据、能力面（Capabilities）、支持协议类型与驱动模型，淘汰散落字面量。
- **差量门禁分流（`scripts/run-gates.mjs`）**：
  - `engine-upgrade` 门禁支持 `--engine <engine>` 定向跑单引擎（仅录制与回放目标引擎 cassette）；
  - 自动感知核心改动：当改动命中 `src/main/engine/session/` 等共享核心时，自动分流为 `mode=shared-core`，强制触发 9 引擎全量回放验证（`engine-upgrade:replay-all9`）。

### ⑥ 合并回归与错误边界收口（闭环 BP-ENG-014）

在主分支合并与协同器拆分过程中，精准排查并修复了 2 处时序与边界回归：
1. **测试桩对齐**：在 `RaceManager.bgDrain.test.ts` 中补齐 `SteerEchoTracker` mock 的 `clearAll()` 与 `hasPending()` 方法，防止测试执行时出现 `TypeError`。
2. **投递失败撤销与通知收口（`sessionPromptCoordinator.ts`）**：
   - 严格还原既有错误边界设计：在 `prompt()` 捕获到异常时，若消息尚未真正送达引擎（`!dispatched`），**无条件尝试从 `messageStore` 撤下已落库的记录**并向前端广播 `session.dispatchAborted` 事件（使渲染层撤销乐观气泡并回填输入框）；
   - 区分主动取消与意外失败：若 `!ctrl.signal.aborted`，在清理撤库后**继续向上抛出原异常**；仅在主动取消时静默返回 `{ delivered: false, reason: 'aborted' }`，杜绝启动期异常导致消息在库内悬挂变为「发了没人理的幽灵提问」。

---

## 关键文件

- **规范内核与解码器**：`src/main/engine/ir/*`、`src/main/engine/*/wireDecoder.ts`（9 引擎）、`src/main/engine/acp/acpTurnDriver.ts`。
- **协同器层**：`src/main/engine/session/sessionPromptCoordinator.ts`、`src/main/engine/session/sessionEventRouter.ts`、`src/main/engine/session/sessionSwitchCoordinator.ts`、`src/main/engine/session/sessionRuntimeLifecycle.ts`、`src/main/engine/session/sessionSubagentCoordinator.ts`、`src/main/engine/session/sessionWorktreeCoordinator.ts`、`src/main/engine/session/sessionUsageRuntimeCoordinator.ts`、`src/main/engine/session/sessionUsageLedgerCoordinator.ts`、`src/main/engine/session/sessionLifecycleOpsCoordinator.ts`、`src/main/engine/session/sessionPersistenceHelpers.ts`。
- **注册表与门禁调度**：`src/main/engine/engineRegistry.ts`、`scripts/run-gates.mjs`。
- **回归与单元测试**：`src/main/engine/session/sessionCoordinators.unit.test.ts`、`src/main/race/RaceManager.bgDrain.test.ts`、`src/main/engine/SessionManager.messageStore.test.ts`、`test/snapshot/productionComposition.smoke.test.ts`。

---

## 验证与门禁

1. **引擎升级与生命周期门禁（`engine-upgrade`）**：
   - `node scripts/run-gates.mjs engine-upgrade`（`mode=shared-core`）：**16/16 条门禁全部通过**（含 `engine-fixture-privacy:guard`、`engine-fixture:guard`、`engine-lifecycle:guard`、`engine-contract-binding:guard`、`engine-compatibility-guard`、`conformance-provenance`、`engine-coverage-truth`、`engine-scenario-coverage:check`、`engine-parity:guard`、`engine-upgrade:decoders-core`、`engine-upgrade:replay-all9` 9 引擎全量回放及 contracts 全量断言）。
2. **静态代码分析与类型检查**：
   - `npm run lint`：通过（140 违规 ≤ 基线 142）。
   - `npm run typecheck:node`、`npm run typecheck:mobile`、`npm run typecheck:tests`：全部通过（0 错误）。
   - `hooks-guard`、`airspace-guard`、`check-reuse`、`ui-guard`、`arch-budget-guard`、`notes-guard`、`check-deps`、`check-engine-literals`、`contract-verify`、`xagent-boundary-guard`、`test-policy-guard`：全部通过。
3. **平台与行为测试**：
   - `npm run test:platform`：44/44 文件通过（823 passed / 1 skipped）；
   - `npm run check:ci:behavior`：全量 1534 个测试文件中 1526 文件通过、2 文件跳过，本次重构**未引入任何新增失败**（仅保留 6 个在主分支既已存在的独立历史测试失败）。
4. **桌面与移动端生产构建**：
   - `npx electron-vite build` 与 `cd mobile && npx tsc --noEmit && npx vite build` 均编译构建成功。

---

## 行为口诀

**「解析走纯函数解码器，流向走标准规范内核；协同器各司其职，未投递异常必撤库；改单引擎跑单引擎，动共享核全量回放」**

---

## 七、错误隔离第二段：resync 半残事件闸门与线网清零语义（2026-11-16，前者功能设计遗漏补齐（契约 583）、后者纯代码 bug）

架构整改 Phase 0.3 的「单条异常隔离」此前只做到**第一段**：fold 抛错时置 `resync: true` 并省略 `ops`，但仍把原始事件塞进信封继续广播。四路只读审计（IR/插件、队列因果、双端投影、门禁指标）复核后确认还有五处缺口，本轮一次性收口：

- **① 折叠/运行时归约失败只发控制帧（`src/main/engine/session/sessionEventRouter.ts`）** —— `nextRuntimePatch` 补 `try/catch`：运行时归约抛错时清空该会话 `runtimeFolds`（防陈旧状态继续参与后续 patch）、置 `foldFailed`，与消息折叠失败走同一出口；`foldFailed === true` 时信封统一省略 `ops` / `runtimePatch` / `turn.ended` 的 `digest`。`emitExternalEnvelope` 同样补隔离并透传 `resync`。
- **② 桌面收到 resync 只重水合（`src/renderer/src/store/desktopEventProjector.ts`）** —— `processDesktopEnvelope` 在 `resync` 为真时先触发 `triggerFoldResyncIfNeeded`（已水合会话强制重水合）并**立即 return**，不再执行 `ops` 应用、`user.echo` 待发清理与 `switch (event.type)` 的副作用（`session.status` / `turn.ended` / 队列事件等）——否则半残事件会在重水合前把状态改坏。
- **③ 远程侧游标后置推进 + resync 短路（`src/main/remote/remoteService.ts`）** —— `ingestEnvelope` 改为先用 `isSequenceStale` 判旧，**处理成功后才 `advanceEnvelopeCursor`**（此前先推进游标，handler 抛错后该 `seq` 被永久视为已消费）；`env.resync === true` 时投影完 `session.invalidate` / `markUpdated` / `invalidateRuntime` 即返回，不再推 `session.stream` 等半残增量。
- **④ 通知 tap 逐条隔离（`src/main/index.ts`）** —— `markNotifTap` 内通知中心置已读与 `xagent.onParentTurnEnded` 改逐条 `try/catch`，单条异常不再截断后续通知与 `remote.ingestEngineEvents(batch)`。
- **⑤ 手机端 `partial` runtime 清账改 JSON 安全载荷（纯代码 bug）** —— 会话销毁时主进程推 `runtime: { retry: undefined }, partial: true`，而 `undefined` 经 `JSON.stringify` 不上 wire，手机端做浅合并时收到 `{}` **什么都清不掉**，旧 `retry` 残留成幽灵重试条（既有单测直接传内存对象、未做 JSON 往返，故一直假绿）。现 `SessionRuntimeView.retry` 放宽为 `| null`（双端 `shared/remote.ts` 与 `mobile/rpc/protocol.ts` 同构），主进程改发 `retry: null`，`foldMobileRuntimePush` 把 `null` 归一化删除 `retry` 键；补 `JSON.parse(JSON.stringify(...))` 往返用例。

**关键文件**：`src/main/engine/session/sessionEventRouter.ts`、`src/renderer/src/store/desktopEventProjector.ts`、`src/main/remote/remoteService.ts`、`src/main/index.ts`、`src/shared/remote.ts`、`mobile/src/rpc/protocol.ts`、`mobile/src/store/remoteRuntimePush.ts`、`docs/agents/session.md`（契约 583）。

**验证**：`sessionEventRouter.errorIsolation.test.ts`（运行时归约抛错 → `resync` 且省略 `ops`/`runtimePatch`，后续事件不受影响）、`chatStore.opsView.test.ts`（`resync` 阻断半残 `turn.ended` 副作用，仅重水合）、`remoteService.errorIsolation.test.ts`（`resync` 不推 stream；失败事件不预烧 `seq`，同 `seq` 重放可正常投影；`dropSession` 清账帧经 JSON 往返仍是 `retry: null`）、`remoteStore.runtimePartial.test.ts`（JSON 往返后 `retry` 键被删除、`models`/`usage` 保留）全部通过。

**行为口诀**：**「失败只发 resync，半残事件不许穿透；游标处理完再走，清零走 JSON 安全值」**。
