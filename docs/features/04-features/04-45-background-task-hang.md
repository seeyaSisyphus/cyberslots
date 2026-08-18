# 4.45 引擎后台任务挂起交互（Engine background task hang interaction, 2026-08-18）

- **功能定位（设计补齐）**：多引擎具备「后台任务」形态 —— Bash / Task 子代理 / `spawn_agent` 异步子代理等 —— 跑在主回合外、跑完后结果注入引擎、引擎接着自起一个接续回合汇报。此前客户端没有这条生命周期的独立通道：`turn.ended` 只承载主回合收尾，后台任务的「完成」要么被吞、要么只能借主回合的 `stopReason='background'` 隐式传递 —— **用户看不到后台任务在跑、看不到何时完成、更看不到完成结果是否已经被引擎接续汇报**，Composer 在主回合收尾后也会停在「空闲」语义上遮蔽挂起态。本模块新增**独立的「后台任务挂起」事件面 + UI 徽章 + 完成语义 deferral + 接续判定**，让后台任务的生命周期在 UI 与编排层**可见、可等、可收账**，跨引擎（除 antigravity 冻结）一致生效。
- **横切关注点**：横跨 §4.3 对话流 / §4.4 Composer / §4.12 引擎层 / §4.14 opencode / §4.17 omp / §4.20 大模型赛马 / §4.26 kimi KAP；本章为主入口，子模块按既有文件回链。

## 共享契约（`src/shared/types.ts`）

- **`turn.ended.backgroundPending: boolean`** —— 新增字段。所有引擎适配器在每个 `turn.ended` 发射点带该快照：`true` = 主回合收尾但仍有后台任务存活或等待接续；`false` = 无后台挂起。成功路径与 error 路径一致。
- **`EngineEventBackgroundStatus`** —— 新增事件类型 `background.status`：
  - `change: 'started' | 'terminated' | 'timeout' | 'reset'`
  - `alive: number`（存活后台任务数）
  - `pending: number`（已完成但接续回合尚未开始的任务数）
  - `toolCallId?: string`（嗅探回执定位）
  - `title?: string`（任务标题快照，给 UI 工具提示用）
- **消费契约**：渲染层按 `alive + pending > 0` 判定「后台运行中」派生态；主进程 `SessionManager` 按 `backgroundPending` 判定是否延迟完成语义。

## 各引擎适配器落地

> 设计原则：**协议面有完整生命周期 → 精确链路（KAP / claude）**；**协议面仅可观测派发 → 降级嗅探 + 新回合起点收账（kimi ACP / codex / omp / opencode）**。

### kimi KAP（精确链路，`src/main/engine/kimi/KimiKapAdapter.ts`）

- 维护 `bgAlive` + `pendingCont` 双账本；
- `background.task.started` → `bgAlive+1` 广播 `started`；
- `background.task.terminated` → `bgAlive>0` 时减 1（下溢补偿护 0），`pendingCont+1` 并（重）arm 30s 待接续超时；
- `background.task.timeout` → 超时清登记 + 广播（防 pending 永久泄漏）；
- 引擎自发回合（goal continuation / compact / review）作为接续回合消费 `pendingCont`（自发回合开启减 1，护 0 近似）；
- 重连 reset 自愈（`start()` 入口归零广播 `reset`）。
- 全部 7 个 `turn.ended` 发射点带 `backgroundPending` 快照。
- 单测 9 例全绿。

### kimi ACP（降级嗅探，`src/main/engine/kimi/KimiAdapter.ts`）

- ACP wire 上无 `background.task.*` 事件 —— 嗅探 `tool_call.rawInput.run_in_background === true`（含 `tool_call_update` lazy-create 升级路径，按 `toolCallId` 去重）；
- **`bgAlive` 只增不减的收账点 = 新回合起点**（`prompt()` 入口前调 `resetBackgroundSniff()` 归零 + 广播 `terminated`）—— 这是 ACP 通道唯一自愈点。
- 配套单测 7 例（新建 `KimiAdapter.test.ts`）。

### claude（精确链路，`src/main/engine/claude/ClaudeAdapter.ts`）

- 嗅探 `Bash` / `Agent` 的 `run_in_background=true` 入参（`emitToolUse` 段处理）；
- `task_notification` 终态（`status=completed/failed/stopped` + summary 全文）= `terminated`，bgAlive 减 1 + pendingCont+1 +（重）arm 30s 超时；
- CLI 自起「注入回合」（`beginInjectedTurn`）= 接续回合；
- **拒绝回滚**：嗅探后被用户拒绝的调用即时回滚 `bgAlive`，防泄漏；
- Agent 工具「缺省即后台」隐式派发刻意**不计** started（误计同步执行会永久泄漏）。
- 单测 45 例全绿。

### codex（降级收账，`src/main/engine/codex/CodexAdapter.ts`）

- 实证后台形态 = collab v2 `spawn_agent` 异步子代理（`wait_agent` 工具描述原文："…**a notification message will be received** containing the same completed status…"，`followup_task` 描述明确 "trigger a turn **if it is idle**"）；
- 嗅探路径：spawn 入参 + Activity（双路径去重）；`unified exec` 后台终端明确排除（无完成自起形态）；
- `runTurn` 与引擎自发回合（`backgroundTurnActive`）两个起点收账归零 + 广播 `terminated`。
- 单测 22 例全绿。

### opencode（降级收账 + 自发回合建模，`src/main/engine/opencode/OpencodeAdapter.ts`）

- `task` 工具 `background?: boolean` 入参可嗅（描述原文 "Run the agent in the background. You will be notified when it completes"）；
- **实验门** = env `OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS`（默认关，无 config 文件路径）；开门后 metadata 落地才可嗅，未开门时工具直接报错无 metadata 标记 —— 机制必须就位（依赖用户全局 env `...process.env` 继承）；
- **关键坑**：注入遇 busy 会被引擎静默丢弃 —— 「新回合起点兜底收账」是必要路径而非保险丝；
- 副产：适配器此前完全没有自发回合建模，现在注入回合/压缩回合都有正规 turn 包络 + `backgroundKind` 字段。
- 单测 19 例全绿。

### omp（降级收账，`src/main/engine/omp/OmpAdapter.ts`）

- 实证无 `run_in_background` 入参（bash 工具 schema = `{command,timeout}`，task 工具 = `{agent,task}` / `{context,tasks[]}`），后台化是引擎侧决策（`bash.autoBackground` 长命令 / `async.enabled` 批量 spawn / `/tan` 斜杠命令）；
- 派发回执 = 工具结果 `details.async = {state:'running', jobId, type:'bash'|'task'}`（SDK `zToolCallUpdate` 声明 `rawOutput: z.unknown().optional()` 透传到客户端）→ 嗅探 state='running' 即后台作业在跑；
- **prompt 回合起点收账**（注入恰折进活跃回合时账本可能永久挂起 —— 与 kimi ACP 同型）；
- 完成信号 = 结果注入的自发回合；收账快照从 `terminated` 改 `timeout`（避免渲染层「结果将在本轮结束后自动接续」公告文案对不上）。
- 单测 21 例全绿。

## 主进程接入

### `SessionManager` 完成语义 deferral（`src/main/engine/SessionManager.ts`）

- 新增 `deferredCompletion: Set<string>`，按 sessionId 登记「完成语义被延迟」的会话；
- `onEngineEvent` 的 `turn.ended` 分支：`backgroundPending===true` → 不盖 `completedAt`、不报喜、记 deferral；其余 `unread`/`bumpChain`/`persistMetas`/`scanTurnEnd`/`releaseOwnerForSession` 照常。
- **drain 双路径**：
  - **路径 A**：挂着标记的会话迎来无挂起 `turn.ended`（典型 = 后台结果接续回合的 `stopReason='background'` 结束）→ 清标记 + 报喜（**集成收口**：补报 `backgroundKind` 有值的接续回合，避免被既有排除吞掉）。
  - **路径 B**：收到 `background.status{change:'terminated/timeout', alive:0, pending:0}` 且无活跃回合 → 同样清标记 + 报喜。
- `delete()` 内清理 `deferredCompletion.delete(sessionId)`。

### `RaceManager` 挂起门（`src/main/race/RaceManager.ts`）

- 新增 `awaitingBgDrain: Set<string>`，镜像主 agent deferral 模式；
- `onTurnEnded` gate：
  - 异常收束（error/cancelled/interrupted）→ 立即 `cb` + 清标记；
  - **挂起门**：`event.backgroundPending===true` → 撤掉待定 settle、记标记、直接 return（**不交卷、不结算、不推进阶段**），但 `fold(event.usage)` 在门之前照常累计；
  - **drain 分支**：挂着标记的会话迎来无挂起 `turn.ended` → 清标记 + 落入原 settle 路径按真正收尾结算；
  - 退订函数顺带清标记。
- **KAP 30s 超时兜底**：超时 → 静默按 drain 交卷，防赛马僵死（背景任务已死，编排器不应等）。
- 详见 §4.20 「交卷判定 = 静默收敛」段。

### IPC `sessionDelete` 级联清 race（`src/main/ipc.ts`）

- 删除会话时级联清理 race 的 `awaitingBgDrain` 标记 + `pendingRaces` 等既有清理（与 `cron.deleteBySession` 同模式），避免孤儿标记指向已删会话。

## 渲染层

### `chatStore`（`src/renderer/src/store/chatStore.ts`）

- 新增 `bgPending?: { alive: number; pending: number }`（按会话 ui 条目挂载，易失运行态，不落盘 —— 引擎重启发 `change:'reset'` 自愈，会话删除随 ui 条目清理）；
- **挂起扣留队列**：挂起期（`bgPending.alive + pending > 0` 且无活跃回合）不触自动压缩；
- **`backgroundKind` 补发加 gate**：挂起回合补发的 backgroundKind 消息，需 `bgPending` 已清零才允许插入主消息流；
- **后台完成 + 活跃回合**：插流内公告「后台任务已完成，结果将在本轮结束后自动接续」。

### UI 徽章

- **Sidebar `RowIndicator`**：会话行 title + `bgPending && alive+pending>0` → `<BrandSpinner size={15} className="text-accent" />` + `title` 提示文案；
- **`SessionCard`**（总控台）：同语义 BrandSpinner + `statusLabel` = `statusBgRunning`（zh「后台运行中」/ en「In background」）；
- **Composer 占位文案**：`bgPending` 时切换为 `inputBgRunning`（zh「后台任务运行中（可继续输入）」/ en「Background task running (keep typing)」），与 `inputBusy` 区分；
- **i18n**：新增 `statusBgRunning` + `inputBgRunning` 词条（zh/en）。
- 徽章一律走 §4.22 品牌 BrandSpinner（运行期语义），与既有状态徽章 SSOT 同表。

## 验证

- `npm run typecheck` 双配置（node + web）全绿。
- `npx vitest run`：695 / 696 通过；唯一失败为既有 `resolveClaude.test.ts` 环境依赖测试（读本机 `~/.claude/settings.json` env 段，别名映射现指向 minimax 而断言停在 deepseek），与本模块无关。
- 新增 / 改动覆盖测试：
  - `KimiKapAdapter.test.ts` 25 例（含 9 例后台账本）
  - `KimiAdapter.test.ts` 7 例（新建，ACP 降级嗅探）
  - `OmpAdapter.test.ts` 21 例（含 prompt 起点收账时序用例）
  - `ClaudeAdapter.test.ts` 45 例
  - `CodexAdapter.test.ts` 22 例
  - `OpencodeAdapter.test.ts` 19 例

## 已知边界（降级语义，已写入代码注释）

- **降级通道（kimi ACP / codex / omp / opencode）的 `terminated` 公告体验只有 KAP / claude 精确通道有** —— 协议面无独立完成事件，最坏延迟一个回合（下回合起点收账）。
- **opencode 接续事件序来自包源推断**（实验门默认关，未经 live 探针），双触发设计已兜底。
- **claude 的 Agent 工具「缺省即后台」隐式派发刻意不计 started** —— 仅运行期徽章可能漏显，但完成通知走幽灵补偿，避免 `bgAlive` 永久泄漏。

## 相关

- §4.3 对话流（完成语义 deferral 与挂起回合处理）
- §4.4 Composer（挂起占位文案）
- §4.12 引擎层（适配器统一抽象）
- §4.14 opencode / §4.17 omp / §4.20 大模型赛马 / §4.26 kimi KAP（各引擎适配器落地 + 赛马挂起门）
- §4.22 品牌 loading 动效体系（运行期徽章 BrandSpinner，遵循会话状态图标统一映射）
- §4.39 自动化输入安全门（自动 prompt 受 `running/awaiting` 拦截；挂起回合的回合状态由引擎适配器上报，**后台任务在跑期间主回合已收尾 → 状态归 `idle`，自动 prompt 不被拦截**，符合「后台运行中可继续输入」设计意图）

> [← 返回总览](../index.md)
