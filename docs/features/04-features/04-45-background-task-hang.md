# 4.45 引擎后台任务挂起交互（Engine background task hang interaction, 2026-08-18）

> **2026-09-18 补充（表达层收口，契约 199 与 [04-256](04-256-engine-background-task-ux-parity.md)）**：本章建立的是**挂起账本与完成语义**；表达层（标题取值 / 派发态识别 / 双端同构）此后另行收口 ——
> ① 公告是**桌面渲染层合成物**（`chatStore` 合成定型文案落盘，主进程只镜像计数），remote 旁路本轮才补 `background.status` 分支，手机端此前拿不到任何后台态；
> ② 公告标题取**引擎人写 description**，命令原文只作「剥包装 + 首行 + 截 60 字」回退（CC 曾把整条管道排进会话流）；
> ③ 后台命令卡**派发时常态化**：有真终态事件的通道打 `background` 保持 in_progress，无终态事件的通道只打 `receipt`「派发回执」，**严禁给无终态事件的通道打 `background`**（卡永远转圈，见本章 omp 台账挂整夜的实证）；
> ④ 派发失败的回滚必须发 `reset` 而非 `terminated`（后者会在渲染层播报「后台任务已完成」）。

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
- Agent 工具「缺省即后台」隐式派发刻意**不计** started（误计同步执行会永久泄漏）；
- **末个 pending 消费归零补发快照**（`settleBackgroundOnContinuation`）：认领最后一个待接续结果 → `pendingCont===0` 时补发 `background.status{change:'reset'}` —— 渲染层 `bgPending` 与主进程镜像只认该事件，否则「后台运行中」徽章永久滞留、adapter 永不可挂起回收；选 `reset` 而非 `terminated` —— 后者会再触发 chatStore 「后台任务已完成」公告（task_notification 时已公告过，挂起回合内 init 消费时重复弹两条），`reset` 在三处消费者（chatStore / SessionManager 镜像+drain 排除 / RaceManager 忽略）按纯计数自愈、零副作用，延迟完成语义由本次接续回合自己的收尾（路径 A）自然兑现；
- **用户中止收尾清账**（`finishTurn` interrupted 守卫）：`stopReason==='interrupted' && hasBackgroundPending()` → 先调 `resetBackgroundLedger('interrupted')` 再 `turn.ended` —— 被打断回合里的后台任务随回合陪葬、永等不到 `task_notification`；reset 快照先于 `turn.ended` 广播，徽章与镜像同步熄灭、`backgroundPending=false`、竞态下 plan 审批中点中止等场景不再死锁。
- 单测 70 例全绿（账本相关 7 例 + 新增「用户中止归零」「兜底让位提问卡」两例）。

### codex（降级收账，`src/main/engine/codex/CodexAdapter.ts`）

- 实证后台形态 = collab v2 `spawn_agent` 异步子代理（`wait_agent` 工具描述原文："…**a notification message will be received** containing the same completed status…"，`followup_task` 描述明确 "trigger a turn **if it is idle**"）；
- 嗅探路径：spawn 入参 + Activity（双路径去重）；`unified exec` 后台终端明确排除（无完成自起形态）；
- `runTurn` 与引擎自发回合（`backgroundTurnActive`）两个起点收账归零 + 广播 `terminated`。
- **终结减记与死锁根治（2026-09-11 补充，功能设计遗漏收口，详见 §4.147）**：此前 `bgAlive` 账本只增不减、只在「新回合起跑/引擎重启」清零；但在父回合内 `wait_agent` 消费完子代理结果时当前任务直接完结，不会再有接续回合自起，导致 `bgAlive > 0` 无法清零、父回合收尾事件带 `backgroundPending: true`，上游 `RaceManager` 挂起门永久死锁。补齐 `releaseBackgroundAgent(agentThread)`：在观测到子代理终态（`SubAgentActivity` 的 `completed`/`interrupted` 以及子线程 `turn/completed`）时从去重集删除并减一广播 `terminated`（幂等双到无害），彻底根除假阳性挂起。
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
- 完成信号 = 结果注入的自发回合；收账快照从 `terminated` 改 `timeout`（避免渲染层「结果将在本轮结束后自动接续」公告文案对不上）；
- **同回合 hub 轮询终态收账与 ACP 空闲期闭环（2026-09-13 追加，功能设计遗漏收口，详见 §4.187）**：
  - **缺陷根因**：原设计仅在「注入接续回合」与「新 prompt 回合起点」收账；当模型同回合调用 `hub wait`/`jobs`/`cancel` 消费后台结果时，omp 上游 `buildJobResult` 调 `acknowledgeDeliveries` 抑制后续注入，导致接续回合永远不来，若无新消息则账本永久挂起；
  - **在途终态嗅探（`sniffBackgroundSettle`）**：`bgAlive` 改造为 `bgJobs: Map<string, string>` 具名台账，在 `tool_call_update` 实时嗅探 `task` 聚合终态回执与 `hub wait/jobs/cancel` 终态快照，同回合结清减记并广播 `timeout`；`task` 批次与快照隔离防止提前误收；
  - **ACP 空闲期静默决策**：查证 omp ACP 源码在空闲期直接抛弃全部事件。按用户决策不在客户端硬加可能误伤常驻开发服务的虚假超时，随新回合起跑自动对账自愈；
- 单测 47 例全绿（包含 4 例专属在途终态收账单测）。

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
- **15 分钟绝对超时兜底（2026-09-11 补充，详见 §4.147）**：`awaitingBgDrain` 从简单 `Set` 升级为带定时器的 `Map<string, NodeJS.Timeout>`；挂起达 `BG_DRAIN_MAX_WAIT_MS`（15 分钟）而 drain 信号未到时，强制按已有 transcript 与累计用量结算交卷（`cb('end_turn', acc, undefined, settleCost())`），赛马永不挂死；正常 drain 到达或订阅注销清理定时器（`unmarkBgDrain`）；交卷按费率表同口径计算 `costUsd` 并上报。
- 详见 §4.20 「交卷判定 = 静默收敛」段。

### IPC `sessionDelete` 级联清 race（`src/main/ipc.ts`）

- 删除会话时级联清理 race 的 `awaitingBgDrain` 标记 + `pendingRaces` 等既有清理（与 `cron.deleteBySession` 同模式），避免孤儿标记指向已删会话。

### 兜底收回合让位待应答交互态（`ClaudeAdapter.armAgentSettleFallback`，2026-08-25 补）

- 后台 Agent 全部收卡后 15s 静默满窗兜底收回合（`AGENT_SETTLE_FALLBACK_MS`）此前**无条件** force-finish —— 但回合里挂着的 `pendingPermissions`（`can_use_tool` 未应答）/ `questionFlows`（AskUserQuestion 子问题未答完）若被强制收尾会一起被 `turn.ended` 标 `__cancelled__`（渲染层对未应答卡一律收口）。
- 现状：静默满窗判定前插入守卫 —— `pendingPermissions.size>0 || questionFlows.size>0` 时**重排**定时器再 `return`（只 `return` 不重排会让清账后再无触发源、回合永久悬挂）；用户应答/取消清账后下一轮静默期自然恢复兜底判定。
- 落地 = `ClaudeAdapter.armAgentSettleFallback` 单文件；新增单测「兜底让位提问卡：清账后恢复兜底判定正常收尾」（fake timers 两窗连续让位再自然收尾）。

### 兜底收回合的活性判据扩维：在途前台工具 + 在途 LLM 请求（`ClaudeAdapter.armAgentSettleFallback`，2026-09-27 补）

> **用户报障（附实拍截图）**：「这个为何 输入框状态对应着空闲但是实际还在执行」—— 截图里占位符是「输入消息，Enter 发送」、发送键已从停止方块变回 ↑，但正文仍在增长、工具卡仍在新增。

- **判据：功能设计遗漏** —— 上一节（2026-08-25）已把兜底守卫与**交互卡**（`pendingPermissions` / `questionFlows`）协作补上，但活性判据仍只有 `lastActivityAt`（任意 stdout 帧刷新）**一维**：它无法区分「引擎真消停」与「引擎仍在跑但零协议帧」。后者的两种真实形态在事件流上与前者**完全同形**：
  - **前台工具长执行** —— 工具调用已发出、`tool_result` 未回，期间零 stdout 帧；
  - **LLM 请求在途** —— 请求已发出、响应未开始（慢 TTFT / `api_error` 重试退避），同样零帧。
  15s 满窗即 `finishTurn('end_turn')` 强收回合 → `meta.status='idle'` → 渲染层 `Composer` 的 `busy` 判据（`running`/`awaiting`/`sending`）全部为假 → 占位符回落「输入消息，Enter 发送」、发送键变 ↑。**但引擎事件仍在到达、照旧折叠进视图** —— 于是「正文继续长 + 状态条说空闲」。
- **真机分账（4 次有 `engine_kept_going` 的误收尾，逐一核对火灾那一刻的在途 `tool_use`）**：

  | 会话（本地时间） | 在途前台工具 | 火灾前最后帧 | 静默源 |
  |---|---|---|---|
  | 2026-09-26 21:54 | 1（Bash） | `tool_use:Bash` | 前台长工具 22s（**本次报障**） |
  | 2026-09-26 13:40 | 0 | attachment | 模型思考 TTFT 15s |
  | 2026-09-25 18:03 | 0 | tool_result | 模型长思考 32s |
  | 2026-09-26 16:40 | 0 | system | `system/api_error` 重试退避 |

  **后 3 次无在途工具** —— 只修「在途工具」仅覆盖 25%，故必须补第二条正交判据。本次报障会话的 CLI 转录证明：收尾后引擎仍继续 **25 分钟**、127 条消息全挂错 `turnId`、约 4.56M token 未入账（`promptActive=false` + `turnUsage.reset()` 后无新 `turn.started`，帧流不再进账；真 `result` 到达时被 `finishTurn` 的早退守卫挡掉）。
- **落地 ①：在途前台工具账（`toolCallSeen`）** —— 该集合本已存在（`emitToolUse` 入账、`emitToolResult` 出账、`prompt()` 回合起点清空）但**只写不读**，本次接成活性判据：守卫 `toolCallSeen.size > 0` 即让位重排。两条硬约束：
  - `delete` **必须钉在 `emitToolResult` 一切早退分支之前、且无条件** —— 该函数在通用收卡之前有 Task\*/Workflow/子代理转发/异步派发回执/tombstone 五个 `return` 支路，delete 放任何一支之后都会让该 id 永久滞留 → 守卫永久让位 → **回合收尾悬挂**（实测：delete 后移会让 6 个用例变红，含两个既有兜底测试）；
  - 出账**不带** `if (id)` 守卫，与入账点严格配对 —— 入账点对畸形空 id 也会 `add('')`（那里无 `!id` 守卫），加了条件就会漏删 `''` 而永久泄漏。
  - 子代理转发的内部工具在 `emitToolUse` 的 `subagentId` 早退处返回（不到入账点），故本账**只含主线程工具**，无需按 `subagentId` 收窄。
- **落地 ②：在途 LLM 请求（`requestInFlight`）** —— `handleSystem` 里 `subtype === 'status' && ev.status === 'requesting'` 置位；`handleLine` 里 `type ∈ {stream_event, assistant, user, result}` 清零（排在 switch 分发**之前**，被 handler 吞掉的响应帧也先清账）；**`system` 帧一律不清**。
  - **为什么 `system` 帧不清**：`system/api_error` 是非 status 帧，重试循环里每条 `api_error` 若清零标志位，随后退避静默 >15s 照样火灾（1dc760a8 真机实证：火灾发生在最后一条 `api_error` 后 16.8s，说明适配器确实消费了每条 api_error 并刷新 `lastActivityAt` —— 只靠它撑不过退避长静默）。
  - **为什么用 `requesting` 而非 `message_start`**：探针实测（`.dev/probe-subagent-usage/stream.jsonl`，CLI 2.1.274）`status:requesting` → `message_start` 间隔 **3.3–5.1s** —— `message_start` 是 **TTFT 的终点**（Anthropic SSE 响应流的第一个事件），TTFT 静默窗内它恒未到达，故覆盖不到那两例思考静默；`requesting` 才是「请求周期已开始」的单发信号（该帧无配对结束帧，结束靠响应进度帧清零）。
- **代价与契约方向**：最坏情形（某 id / 标志因引擎协议违约永久泄漏）退化为「等 30 分钟看门狗」，而非悬挂 —— `armTurnWatchdog`（`TURN_WATCHDOG_DEFAULT_MIN = 30`）的 interrupt → 宽限 → 杀进程树 → `handleProcessExit` → `finishTurn('error')` 链路仍在，且兜底的 15s 自重排**不会**给看门狗续命（无自激回路）。即把「误收尾（静默数据损毁）」换成「多等（用户可见、可停止）」，同向于 `backgroundLedger` 的「只向少计方向容错，绝不向多计卡死」。
- **跨引擎**：`turnHeld` / `armAgentSettleFallback` **仅 claude 有** —— omp 的 1.5s 后台回合静默窗（`OmpAdapter` `BACKGROUND_QUIET_MS`）带 `!this.promptActive` 前置，不误伤进行中的回合；codex / kimi / dsh / opencode 无等价路径。属 claude 单点缺陷，无需跨引擎对齐。
- **落地**：`ClaudeAdapter.ts` 十处 —— `toolCallSeen` 声明注释改写、新增 `requestInFlight` 字段、`dispose()` 双清、`prompt()` 起点双清、`handleLine` 清零、`handleSystem` 置位、兜底守卫加两条让位、`emitToolResult` 顶部出账。
- **验证**：`npx vitest run src/main/engine/claude/` 11 文件 **229/229** 通过；新增 4 锚点 —— ① 前台工具在途 60s 不火灾（返回后 31s 窗口内正常收尾，31s = 轮询相位 15s + 静默窗 15s 上界）② LLM 请求在途不火灾（响应帧到达后恢复）③ `api_error` 重试退避不清在途标（3×api_error + 60s 长静默不火灾）④ 子代理转发不入在途账（白盒断言 `toolCallSeen.size === 0` + 行为断言双保险）；**契约 203 可失败性双向验证**：revert 守卫 → 前 3 锚点全红、恢复 → 全绿；**注入回归**：`add` 前移到 `subagentId` 早退之前 → 锚点 ④ 红；`delete` 后移到回执分支之后 → 6 用例红。既有「pending 30s 无人认领」夹具补派发回执帧（异步 Agent 的真协议形态：`tool_result` 恒为立即返回的 `Async agent launched successfully`），非放宽断言。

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
- `npx vitest run src/main/engine`：26 个测试文件 362 / 362 通过（含本模块相关覆盖）。
- 新增 / 改动覆盖测试：
  - `KimiKapAdapter.test.ts` 25 例（含 9 例后台账本）
  - `KimiAdapter.test.ts` 7 例（新建，ACP 降级嗅探）
  - `OmpAdapter.test.ts` 21 例（含 prompt 起点收账时序用例）
  - `ClaudeAdapter.test.ts` 70 例（账本相关 7 例含「用户中止归零」「兜底让位提问卡」两例 + 末个 pending 归零广播断言；生命周期相关含 fallback-yield 用例）
  - `CodexAdapter.test.ts` 22 例
  - `OpencodeAdapter.test.ts` 19 例

## 已知边界（降级语义，已写入代码注释）

- **降级通道（kimi ACP / codex / omp / opencode）的 `terminated` 公告体验只有 KAP / claude 精确通道有** —— 协议面无独立完成事件，最坏延迟一个回合（下回合起点收账）。
- **opencode 接续事件序来自包源推断**（实验门默认关，未经 live 探针），双触发设计已兜底。
- **claude 的 Agent 工具「缺省即后台」隐式派发刻意不计 started** —— 仅运行期徽章可能漏显，但完成通知走幽灵补偿，避免 `bgAlive` 永久泄漏。

## 2026-08-25 补充（三处功能设计遗漏收口）

> 上线后审计发现 claude 精确链路仍有三处设计契约在初版 spec 中漏规划、未补全 —— 落点都在 `ClaudeAdapter.ts`，但**契约层**遗漏（不仅是实现层 bug），故补为功能点收口。

### 1. 末个 pending 消费归零广播补全（`settleBackgroundOnContinuation`）

- **契约**：「账本变化 → 广播 `background.status` 快照」是渲染层 `bgPending` 与主进程镜像的**唯一**同步通道 —— 任何清账路径都必须广播，否则下游永远滞留。
- **遗漏**：初版 `settleBackgroundOnContinuation` 末个 `pendingCont===0` 时直接 `return`，无任何事件 —— 注入回合认领完最后一个待接续结果后，渲染层徽章与主进程镜像都以为「后台运行中」依然在跑，adapter 永不可挂起回收（计划审批中点中止的连环表现之一）。
- **落地**：清账路径补 `emitBackgroundStatus('reset')`；选 `reset` 而非 `terminated`（避免与 `task_notification` 时已发的「后台任务已完成」公告重复）；同时 `bgAlive > 0` 的清账本就发 `terminated`（路径独立、不冲突）。
- **验证**：既有 ledger 测试追加「末个 pending 被认领后必须看到归零 `reset` 快照」断言；新测 1 例覆盖。

### 2. 用户中止收尾账本陪葬清账（`finishTurn` interrupted 守卫 + `resetBackgroundLedger(reason)`）

- **契约**：「后台任务随被打断的回合陪葬」是中断语义的自然外延 —— 引擎回合被掐死后，里面的后台任务在引擎进程层就死了、永等不到 `task_notification`，账本若不清就会永背 `backgroundPending=true`、徽章永亮。
- **遗漏**：初版 `resetBackgroundLedger` 只在 (重)`spawn` 入口被调（`spawnProcess` / `start`），用户中止收尾路径直接进 `finishTurn` → `turn.ended` 而未清账；plan 审批中点中止、命令长跑点中止、AskUserQuestion 答一半点中止三处事故的根因都在此。
- **落地**：`finishTurn` 入口加守卫 `stopReason==='interrupted' && hasBackgroundPending() → resetBackgroundLedger('interrupted')`；`resetBackgroundLedger` 加 `reason: 'spawn' | 'interrupted'` 参数（仅日志区分），逻辑不变；reset 快照先于 `turn.ended` 广播 —— 渲染层徽章与镜像在 `turn.ended` 到达前已归零。
- **验证**：新增「用户中止归零」单测 —— 启动后台任务 → 中止收尾 → 断言账本清零 + 看到 `reset` 快照 + `turn.ended` 不背 `backgroundPending`。

### 3. 兜底收回合让位待应答交互态（`armAgentSettleFallback` 守卫）

- **契约**：15s 静默兜底收回合（`AGENT_SETTLE_FALLBACK_MS`）只应对「无新事件到达但确有后台 Agent 已收完卡」的工程失效场景，**不应**掐死正在等待用户应答的交互卡 —— 强制收尾会把挂着的 `permission.request` / AskUserQuestion 子问题标 `__cancelled__`，与「中断必须等用户回答」的交互直觉冲突。
- **遗漏**：初版兜底只判 `turnHeld && promptActive && asyncTaskIds.size===0`，未与 `pendingPermissions` / `questionFlows` 协作 —— 一旦用户拒批权限或 AskUserQuestion 卡挂起未答，15s 后自动 force-finish 整个回合、连同未答卡一起「自动取消」。
- **落地**：静默满窗判定前插入守卫 `pendingPermissions.size>0 || questionFlows.size>0` → 重排定时器 `return`（必须重排、否则清账后没人再触发兜底判定、回合永久悬挂）；活动事件持续到达的既有重排分支保留不变。
- **验证**：新增「兜底让位提问卡」单测 —— fake timers 启动 Agent → 出 AskUserQuestion 卡 → 前进到兜底窗判定 → 守卫触发重排、不收尾 → 用户答完清账 → 下一窗静默期到 → 正常 force-finish 收尾。

### 联动变更

- `ClaudeAdapter.ts:1626`-`1638`、`1794`-`1818`、`1837`-`1846`、`1696`-`1720`、`2747`-`2752` 五处局部改动；
- `ClaudeAdapter.test.ts` 锚点注释同步扩到 ⑨（账本补「末个 pending 归零广播」+「用户中止归零」）；生命周期锚点注释扩 ⑥「兜底让位待应答交互态」；新增 2 用例覆盖。
- 主进程 / 渲染层 / IPC / 共享契约零改动 —— 三处修复都在适配器内收口，对 §4.3 对话流 / §4.4 Composer / §4.18 总控台 / §4.20 赛马的既有消费契约完全向后兼容。

## 2026-10-08 补充（workflow 类长编排活性入账 —— 引擎空闲回收误杀根治）

> **判据为功能设计遗漏**：初版把「谁算后台任务」的判据按「挂起主回合」一件事规划 —— 而 claude 动态工作流（Workflow 工具）与 dsh `tool-workflow` run 刻意**不挂起主回合**（result 立即正常 `turn.ended`），整条生命周期从未登记共享账本；账本（`background.status`）恰是活性守卫（`canSuspendAdapter`）/ 双端徽标 / 完成语义 deferral 的**唯一数据源**。2026-10-08 真机事故（claude 会话 `d94f9b0e` 的 `wf_bb854a92-7ae`）：15 个探查子代理在后台跑、账本为零，主对话回 idle 后被空闲回收 `suspending engine adapter` → `killEngineTree` 树杀，13 份子代理结果丢失；且主回合结束时还播了「任务完成」假喜报（`deferredCompletion` 无挂起可延迟）。

### 1. claude 动态工作流入账（`ClaudeAdapter.ts`）

- **登记**：`task_started(local_workflow)` 在 `view.status='in_progress'` 后 `bg.register(toolUseId, { title })` —— `asyncTaskIds` 通道（回合挂起语义）刻意不动，两条账各司其职；
- **结算**：`task_notification` 终态收卡前 keyed `bg.settle`（未存活即整体空转）；**回滚**：派发被拒（isError 的 `tool_result`）收卡后 `bg.revoke` —— 发 `reset` 不播假喜报（契约 199 不变量）；
- **进程退出收敛**：`handleProcessExit` 在杀子代理卡旁补 `cancelOpenWorkflowCards()` + `resetBackgroundLedger('spawn')`（看门狗 / 意外退出 / resume 降级共用此路径）。

### 2. dsh workflow run 入账（`DshAdapter.ts`）

- 接入共享 `BackgroundLedger`（`pendingChannel: false` —— dsh 无「已完成待接续回合」通道，终态即完结）；
- `tool-workflow/run-start` → `bg.register`（与 `turnWatchdog.holdTool` 同纪律：**无条件且先于一切早退**，未认领 run-start 同样是「run 在飞」）；`run-end` → keyed `bg.settle`；
- 宿主 server 进程退出（`host.onExit`）→ `bg.rollback()` 归零广播；`start()` 首订建立即广播归零（清 SessionManager 镜像里上一代适配器残留）；`dispose()` → `bg.quietReset()`（销毁期不广播，下一代首订归零负责重建）；
- 能力面 `backgroundLedger` 由 unsupported 翻 **native**（旧理由「dsh 无后台任务概念」失实），三处门禁断言同步翻转（emitParity / conformance 覆盖集 / unsupported 负锚点集）。

### 3. kimi KAP 重连归零改换代判据（`KimiKapAdapter.ts`）

- **同族根因**：旧实现每次 WS `open` 无条件 `resetBackgroundLedger()` —— 纯抖动重连（同 epoch 干净续订、断线窗口事件会按游标重放）也把活性计数清零，后台任务在跑时一次抖动即回到「账本为零」的误杀形态；
- **改法**：归零判据收在 `onAckFrame` —— 首次附着（`lastSeq===0`）归零；游标续订仅在**换代**（ack 游标 `epoch ≠` 既有 epoch，或缺 epoch 保守）时归零，同 epoch 干净续订**保留计数**；`resync_required`（durable 断档不可重放）补归零。塔成员台账随账本同判据迁移。

### 验证

- `ClaudeAdapter.test.ts`：全生命周期用例补 `background.status` 序列与 `turn.ended.backgroundPending=true` 断言；新增「派发被拒 reset 回滚」「进程退出卡收 canceled + 归零广播」两例（claude 目录 296 例全绿）；
- `DshAdapter.workflow.test.ts`：新增 5 例（started→terminated / 被吞结果帧不二次结算 / 未认领 run-start 同样入账 / 未登记 run-end 空转 / dispose 静默清账），该文件 19 例全绿；
- `KimiKapAdapter.test.ts`：新增 5 例（同 epoch 保留 / 换代归零 + 塔台账迁移 / 缺游标与缺 epoch 保守 / 首次附着归零 / resync_required）（kimi 目录 92 例全绿）；
- 门禁三件套：`engineCapabilityEmitParity.test.ts` dsh 负断言翻正、`capability.conformance.test.ts` 覆盖集加 dsh + unsupported 集合收敛 `['antigravity']`、`capability.anchors.test.ts` 新增 claude workflow / dsh 两锚点（`test/` 374 例全绿）；`npm run typecheck` 本会话改动面零错误。

### 待用户实测

- claude 会话发一个触发 Workflow 工具的任务，主回合结束后卡仍在跑：应出现「后台运行中」徽标、10 分钟以上无操作**不再出现** `suspending engine adapter` / `killEngineTree`、workflow 完成时才播「后台任务已完成」；dsh 会话同验；kimi 会话后台任务在跑时断网重连（同 server）徽标应不清零。

## 2026-10-27 补充（Kimi Tower spawned 即时入账与 pending 归零收口）

> **判据为功能设计遗漏**：初版后台账本把 `background.task.started` 当作唯一入口，而 KAP `TowerSpawn` 的引擎时序是 `emitAgentRunSpawned` 先于 `registerTask` —— 塔任务卡与 `tower.members` 已显示「1 在跑」，`runtime.bg` 与输入框后台占位却要等后一帧 `background.task.started`。手机端截图正落在两帧之间，后一帧到达即恢复，并非状态随机丢失。同一生命周期上还存在「接续回合把 `pending` 认领到 0 时不广播」的旧缺口，会让镜像与队列继续停在后台态。

### 1. Tower 双通道配对账（`src/main/engine/kimi/towerBackground.ts` 新增）

- `subagent.spawned` 当场按 `tower:<agentId>:<parentToolCallId>` 登记 `BackgroundLedger`；`background.task.started` 按 agentId/taskId 找到同一代并复用 key，正反帧序都不双计。
- 同一 agent 复跑使用含 parentToolCallId/taskId 的新 key；live/retired 重复 spawned 整帧忽略，不改卡、不复活成员、不丢后续终态结算。
- 失败回执无论先于或晚于 spawned 都按 parent 撤销提前入账并发 `reset`（不播完成），收 canceled 卡；失败 parent 标记在代际内有界保留（64 条），`reset()` 清理。
- 成员 Map 与成员计数去重广播收口到叶子模块；`KimiKapAdapter.towerRunningCount()` 门面保持不变。`background.status` 的 alive/pending 仍由共享 `BackgroundLedger` 独占，不另造第二份计数。

### 2. pending 归零广播（`src/main/engine/backgroundLedger.ts`）

- `claimPending()` 的中间档（pending > 1 → pending−1）继续保持静默；从 1 认领到 0 时拆除保鲜定时器并补发 `background.status{change:'reset', alive:0, pending:0}`。
- 选 `reset` 而非 `terminated`：完成公告已由 `terminated` 那拍播过，`reset` 只做计数自愈，双端镜像、侧栏徽标与 `chatStore` 排队放行据此及时收敛。

### 3. 验证与待实测

- `KimiKapAdapter.test.ts` **142/142**、`backgroundLedger.test.ts` **29/29** 通过；覆盖 spawned→started→completed→terminated、started 先到、started/terminated 均先到、同 agent 复跑、失败正逆序、live/retired 重复 spawned 与 pending 2→1→0 帧序，新增用例均先红后绿。
- node/web/mobile 直接 `tsc` 通过；Kimi 架构指标 **774 分支 / 1530 语句 / 171724 字节**，低于原基线（778 / 1543 / 172977）。
- 完整 `npm run typecheck` 仍被其他并发会话在 `settings.ts` / `SettingsView.tsx` 的 5 条架构违规阻断；`scope:check` 的 14 个越界文件均属其他会话，本任务 5 个文件在声明面内；按契约 417 **未跑全量**。
- **待用户实测**：派发塔 worker，在「1 在跑」出现时让主回合收尾，输入框应立即显示「后台任务运行中（可继续输入）」；worker 与接续回合全部结束后恢复普通占位；启动失败的塔 worker 不得留下后台徽标或常驻卡。

## 2026-10-29 补充（后台挂起会话在看板 / 侧栏 / 萌宠 / 手机端统一归入「进行中」）

> **判据为功能设计遗漏收口**：本模块确立了「回合收尾但引擎后台工作未完结 → 会话未消停」的主进程语义（`turn.ended` 带 `backgroundPending` 时不盖 `completedAt`、不发完成通知，等 `alive + pending` 双归零才结案），但**展示层各面此前未消费这一状态**：看板分桶只认 `completedAt`（有历史完成记录的会话掉进「最近完成」、首轮即派发的会话更从看板消失）、侧栏状态筛选把它当「已完成」、桌面萌宠对这类会话完全失明、手机端标题行另挂 spinner 顶开标题列。收口：判据唯一真源落 `@shared/boardSessions.isBackgroundRunning`（仅 `idle`/`closed` 且计数非零），看板 / 侧栏筛选与折叠星轨 / 萌宠任务列表 / 手机端排序与左侧引擎圆片星轨环全部同源消费；「全部停止」只统计并只中止真实回合（严禁对后台挂起会话调 `cancel`，会留下挂账误杀自动接续回合）。详见 [04-339-dual-end-background-running-lane-and-orbit-parity.md](04-339-dual-end-background-running-lane-and-orbit-parity.md) 与 [00-changelog.md](../00-changelog.md) / [index.md](../index.md) 同日条目。

## 2026-11-21 补充（主线程暂停等待后台任务时不提前兑现完成语义 —— 未读金点 / 完成时间 / 完成通知三件套）

> **判据为功能设计遗漏收口（契约 637）**：本模块早已确立「`turn.ended` 带 `backgroundPending` 时不盖 `completedAt`、不报喜」，但**完成语义只被延迟了一半**：① `unread` 在 `deferredCompletion` 登记前后仍被无条件置真；② 宿主级后台任务（XAgent `owner === 'host'`）与待执行的 Auto-Return 回传不进入延迟判据；③ 桌面渲染层 `desktopEventProjector` 自行重算 `unread`/`completedAt`，与主进程的 deferral 上下文分叉（XAgent 子任务先终态、父回合后收尾时桌面会提前亮未读）；④ 归档 / close / delete 未清理延迟状态与兑现定时器，Path B 可在归档后重新标未读；⑤ 移动端停留在会话页时不回写权威已读，「已收口」与「还在等后台」在同一张卡上同时出现星轨与未读金点。用户以手机端截图（左侧星轨在转 + 右侧「Just now」未读点）提问该场景是否应发完成通知，据此收口。

### 延后判据与主进程兑现（`src/shared/backgroundTask.ts`、`src/main/engine/session/*`）

- **单一真源 `shouldDeferTurnCompletion`**（`@shared/backgroundTask`）：
  - 显式停止与错误收尾（`userStopped` / `stopReason === 'error' | 'cancelled' | 'interrupted'`）**优先判「不延后」**——否则后台归零后 Path B 会失去中止上下文，误补「已完成」通知与未读红点；
  - 其余任一生效即延后：引擎显式 `backgroundPending === true`、`backgroundPending !== false` 时仍有阻塞交卷的非 `monitor` 引擎任务、`hostActive > 0`（宿主 XAgent 任务）、`hasActiveDerived`、`hasPendingDerivedContinuation`（Auto-Return 待回传）；
  - `monitor` 类任务不阻塞完成语义（契约 423 语义保持不变）。
- **`applyTurnEndedEvent`**（`sessionEventHandlers.ts`）：延后期间 `unread` 恒 `false`、不写 `completedAt`、不发通知；`commandCausality.deferTurnSettlement` 与判据同源排除 `cancelled` / `interrupted`；返回事件按需盖章 `completionDeferred: true`（`@shared/engineEventOwnership`），成为渲染层唯一权威来源。
- **`sessionNotifier.maybeNotify`**：`event.backgroundPending === true || host.deferredCompletion.has(meta.id)` 一律不发 `taskComplete`。
- **`SessionUsageRuntimeCoordinator`**（Path B）：非 `monitor` 活跃计数独立跟踪（`lastBgNonMonitorActiveCount`）；计数归零且不在回合中时进入 1.5s 静默窗，兑现前多重守卫（`archived` / `hostActive` / `hasActiveDerived` / `turnOpen` / `running`·`awaiting` 直接返回、`starting` / 适配器刚被使用 / 待回传则重置定时器继续等）；兑现时写 `completedAt`、`unread = true`（`error` / 已归档 / `closedByUser` 抑制，引擎自然退出回报 `status='closed'` 仍兑现）、`persistMetas()`、推 `session.meta` 补丁并发一次 `taskComplete`。
- **生命周期成对清理**：`setArchived(true)` 调 `clearDeferredCompletion`（清集合 + `clearDeferredRealizeTimers`）；`resetSessionCloseState` 同样清 `deferredRealizeTimers`，装配层统一暴露 `clearDeferredCompletion`（`sessionCoordinatorAssembly.ts`）。

### 宿主派生待回传通道（`sessionDerivedRegistry.ts` / `ReturnScheduler.ts` / `XAgentService.ts`）

- `SessionDerivedRegistry.registerDerivedContinuationResolver(kind, resolver)` / `hasPendingDerivedContinuation(sessionId)`，经 `SessionManager` 暴露；`src/main/index.ts` 以 `xagent.hasPendingAutoReturn` 注册 `'xagent'` 解析器。
- `ReturnScheduler.hasPendingAutoReturn`：`inAutoDispatch`（正在派发）、`always` 模式下未回传且未超 `MAX_AUTO_RETURN_RETRIES`、父会话未 `closed`（除交接中）、有定时器或有待回传任务即真；`ask` / `off` 模式与「本轮已自动回传」为假——保证常规路径既不永久卡住通知，也不在 1.5s 静默窗抢跑。

### 渲染层与移动端（`desktopEventProjector.ts`、双端 `SessionCard`、`mobile/src/store/interruptedTasks.ts`）

- 桌面 `handleTurnEnded`：显式停止优先 → 否则 `event.completionDeferred === true` 权威优先、缺省回落 `shouldDeferTurnCompletion` 本地快照判据；延后期间不写 `unread`/`completedAt`；`session.meta{unread:true}` 到达且用户正停留该会话时立即 `sessionMarkRead` 并本地保持已读。
- 未读点互斥：桌面 MissionControl 卡片仅在 `!bgRunning && !live`（`live` 含 `awaiting`）时渲染未读点；移动端 `SessionCard.showUnread` 增补 `!busy && !awaitingInput && !bgRunning && !raceAwaiting`。
- 移动端 `useSessionReadLedger`：停留期间监测 `unread` 由假转真（且会话未归档）即 `markLocallyRead` + `visitSessionMarkRead`（`session.markRead({ keepInterrupted: true })`），把「停留在当前会话」的权威已读补齐。WebPush 侧维持「配对设备全量推送」现状：主进程不追踪手机端当前路由（锁屏/后台等通知是常态），该差异已在契约 637 中只约束会话未读与本机已读回写。

### 验证与待实测

- kimi XAgent 只读审核提出 **4 High + 2 Medium**（判据顺序、归档未清理、`closed` 笼统抑制、桌面缺待回传信号、移动端权威已读、移动端 `awaiting` 互斥）全部修复并补回归。
- 定向 **13 文件 / 164 例全绿**；新增 `SessionManager.deferredUnread.test.ts` 9 例（原生挂起两段式、Path B 静默兑现、宿主 XAgent、`userStopped` 叠加 `backgroundPending`、归档清理 + Path B 不复活、`monitor` 不阻塞、`hasPendingAutoReturn` 各分支），`src/shared/backgroundTask.test.ts` 覆盖判据优先级。
- `npm run typecheck` 的 node / web（含 `hooks-guard` / `ui-guard` / `check-reuse` / `arch-budget` / `contract-verify` / 棘轮守卫等）/ mobile 三段通过；tests 段被并行会话在途的 `scripts/engine-evidence.test.ts` 既有 7 条类型错误阻断（与本次改动零交集）。按契约 417 **未跑全量**。
- **待用户实测**：① 后台任务在跑时点「停止」，后台归零后不得补弹「任务完成」也不得点亮未读；② XAgent 子任务先完成、Auto-Return 3s 窗口内父回合暂停时，双端卡片不得提前亮未读，待接续回合真正收尾才亮一次；③ 后台静默窗内归档该会话，归档后不得复活未读；④ 手机端停留该会话时后台收口，首页不得残留未读金点；`awaiting` 卡片只显示等待问号不叠未读点。

## 相关

- §4.3 对话流（完成语义 deferral 与挂起回合处理）
- §4.4 Composer（挂起占位文案）
- §4.12 引擎层（适配器统一抽象）
- §4.14 opencode / §4.17 omp / §4.20 大模型赛马 / §4.26 kimi KAP（各引擎适配器落地 + 赛马挂起门）
- §4.22 品牌 loading 动效体系（运行期徽章 BrandSpinner，遵循会话状态图标统一映射）
- §4.39 自动化输入安全门（自动 prompt 受 `running/awaiting` 拦截；挂起回合的回合状态由引擎适配器上报，**后台任务在跑期间主回合已收尾 → 状态归 `idle`，自动 prompt 不被拦截**，符合「后台运行中可继续输入」设计意图）

> [← 返回总览](../index.md)
