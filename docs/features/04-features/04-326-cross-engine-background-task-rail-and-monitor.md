# 04-326 · 跨引擎后台任务 rail v1 与 Claude Monitor 工具全链路

> 起点是三个问题：「Monitor 工具卡有什么内容？怎么设计优雅的界面与交互？rail 里也有后台任务 rail 吗？」
> 随后落地为两批实施：① Claude `Monitor` 工具全链路 + 从消息流派生的通用 `BackgroundRail`；
> ② 跨引擎后台任务台账（主进程 `BackgroundTaskRegistry`）+ omp RPC 原生任务上报 + 双端 rail
> 「桌面点击隐藏 / 手机左滑隐藏，有结构变化再出现」。两批都经对抗审核（Monitor 批次 Opus 首轮 +
> 复审；跨引擎 rail 批次 workflow 双审核：协议/账本 + 双端 UI/契约），本文记录最终形态。

## 一、问题事实与判据

1. **Monitor 只被「认识」，没被「接住」**：`Monitor` 仅进了 `KNOWN_CLAUDE_TOOLS` 审计白名单（避免被误报为上游新工具）；`mapToolKind` 落到 `other`，标题只有工具名，`description / command / ws / timeout_ms` 全部丢失；后台账本零登记 —— 长驻监控（默认 5 分钟、上限 30 分钟、persistent 型到会话结束）期间主回合结束后会话被判 idle，空闲回收可能直接杀掉引擎进程（契约 199/247 的 `local_workflow` 同型事故）。
2. **Monitor 的 `tool_result` 是派发回执，不是终态（对抗审核 P0）**：2.1.296 的 `MonitorOutput` 是 `{taskId, timeoutMs, persistent?}`，回执文本为 `Monitor started (task …)`；真终态走 `system/task_notification`，事件走排队 user 消息（`monitorEvent` / `<task-notification>`）。按回执收卡会「启动即报喜、事件全丢、卡面假完成」。
3. **`task_started` 不得挂起主回合（P0）**：Monitor 是环境观察型任务，不是「需要等结果才能续跑」的子代理；塞进 `asyncTaskIds` 会让主回合统计行/置闲被压整段监控期，终局若只走 user 消息通道则回合永久挂死、且没有兜底定时器。
4. **旧 rail 只扫消息卡**：`computeBackgroundRailState` 从 `tool_call` 消息派生，覆盖不到无卡任务（omp RPC 的后台 bash/eval job、detached 子代理等），也没有「任务集合/状态真变化才重现」的隐藏语义；各引擎原生 task/job 注册表字段高度相似，但适配器大多只消费了一小部分。
5. **判据结论**：以上均属**功能设计遗漏**（Monitor 只规划了「识别工具名」，未规划生命周期/事件/账本/卡片；后台任务只规划了「消息卡派生」一条通路，未规划原生台账与统一 rail），不是纯代码 bug。

## 二、统一模型与主进程台账（单一真源）

- **共享模型（`src/shared/backgroundTask.ts`）**：`BackgroundTaskView` 跨主进程 / preload / 渲染层 / 手机 RPC 同一套字段 —— `id / engine / kind / status / title / subtitle / startedAt / updatedAt / endedAt / elapsedMs / progressText / eventCount / lastEvent / outputTail / exitCode / error / timedOut / cancellable / tracking / link{toolCallId,messageId,toolName} / parentId / source / detail`。`kind` = shell / subagent / monitor / workflow / agent-team / terminal / service / job / other；`status` = pending / running / waiting / stopping / completed / failed / canceled / timed_out / lost。
- **结构签名 `backgroundTaskSignature`**：只含**活跃**任务的 `id:kind:status`（排序后 join），进度/耗时/输出尾巴一律不入签名；终态任务也不入 —— 终态退场不是「任务变化」，计入会让用户刚隐藏的 rail 无端重现。
- **可见窗口 `visibleBackgroundTasks`**：活跃任务 + 终态保留窗（5s，`endedAt ?? updatedAt`），让用户看到「刚完成/刚失败」再淡出。
- **会话级注册表（`src/main/engine/backgroundTaskRegistry.ts`）**：唯一写入口。`upsert` 合并（首次值优先、占位标题可升级、`eventCount` 取 max、`outputTail` 有界 20 行）、**终态粘滞**（终态后迟到的非终态帧整帧忽略，终态之间也不翻案）、`settle` 幂等；结构变化（新增/状态变化/lost/reset）立即 emit，纯进度 200ms 合并后 emit；终态任务 5s 后惰性剪枝（`snapshot()` 读路径剪枝，台账不随会话时长无界增长）；`generation` 每次 `new` 递增，消费端按 `(generation, revision)` 比较 —— close/undo 重建注册表后权威空快照能落地（否则旧实例的高 revision 会永久拒绝，幽灵任务清不掉）。
- **事件与快照（`src/shared/types.ts`）**：`background.task.upsert` / `background.task.settled` / `background.task.lost`（引擎连接丢失时全量标失联）/ `background.task.reset` / `background.tasks`（权威全量快照）。`revision` 单调递增，`structuralRevision` 只在任务集合/状态变化时递增，消费端据此区分「进度刷新」与「结构变化」。
- **接线**：`SessionManager` 懒建会话级注册表（`bgTasksFor`），`background.task.*` 在消息折叠前分流，`close()` 先 `reset()` 再 `dispose()`，`engine-exited` 分支 `markLost`；IPC `session:background-tasks` + preload `sessionBackgroundTasks` 供切会话/冷启动/重连补拉；远程 `SessionRuntimeView.backgroundTasks` + `RemoteBackgroundTask` 投影。
- **跨端时间口径（契约 347/44）**：主进程在**投影时刻**现算 `elapsedMs`（活跃任务）与 `settledAgoMs`（终态任务），手机端以收帧时刻为锚点本地外推（同一 id 只接受更大的源值），**严禁**本地时钟减远端时间戳。

## 三、omp RPC 端：只接原生事实，不猜终态

- **只上报 `detached === true` 的子代理**：前台/阻塞式子代理照常开卡，但不打 `background`、不进 rail（旧实现无条件 `background:true`，把前台子代理误报成后台任务）。
- **`agent_end{isTerminal}` 只收卡面，不结算 rail**：该事件在 wire 上只有 `type/isTerminal/yielded`，没有成功/失败判据，且真机实测比 `subagent_lifecycle{status}` 早约 4ms —— 抢先按 `completed` 结算会让随后到达的 `failed/aborted` 被终态粘滞吞掉，失败/被取消的子代理在 rail 上永久显示「已完成」。rail 终态统一由 `subagent_lifecycle` 终态 / `subagent_progress.status` 终态 / `async-result` 信封裁决；三者都没来则 `session_settled` 如实标 `lost`。
- **异步作业**：`details.async{state,jobId,type}` 的 `running` → 登记（key 带代际），其他 state → 结算；`details.jobs[]` / `details.cancelled[]`（`wait/jobs/cancel` 工具的带内终态快照）按 id 结算 bash/eval 作业（`task` 型跳过，批终态由聚合回执与子代理帧裁决）；`async-result` 的 `details.jobs[]` **不带 status**（真机实测只有 `jobId/type/label/durationMs`），没有 status 证据时保持 running 交 `session_settled` 标 lost，**绝不默认 completed**。
- **失联收口**：`session_settled` / 引擎意外退出 / 换审批档重启 / dispose —— 仍活跃的 detached 子代理与异步作业逐任务 `lost`，子代理卡同口径收 `canceled`（正文注明「会话已结算 / 引擎已退出，任务结果未知」），账本归零并广播 `background.status{change:'reset'}`；绝不伪造 `completed`，也不让卡永久停在 in_progress + background。
- **任务 id 带派发代际**：子代理 `subagent:<parentToolCallId>:<id>`、异步作业 `async:<spawnGen>:<jobId>`。探针证实子代理 id 是模型自选 name（可重复）、作业 id 重启后从 1 重来；不带代际会被注册表的终态粘滞吞掉，同名复用后新任务在 rail 上完全不可见。
- **标题**：模型自选 name（帧 `id`）→ 任务书首行；**不得用 `agent`**（它是子代理类型，真机实测恒为 `'task'`，批量派发会在 rail 上出现 N 行同名「task」）。
- **进度字段**：`lastIntent` / `recentTools` / `recentOutput` / `toolCount` / `tokens` / `cost` / `durationMs` / `resolvedModel` 折进 `progressText / lastEvent / outputTail / eventCount / elapsedMs / detail`；`eventCount` 对 omp 子代理取的是 `toolCount`（工具调用数），文案仍是「N 事件」（已知语义未拆，见「明确不做与已知限制」）。

## 四、Claude Monitor 全链路

- **工具卡（`MonitorTaskView` + `ToolCallContent.monitor`）**：`kind: 'command' | 'ws'`、`target`（命令原文 / WS URL）、`timeoutMs`、`startedAt/elapsedMs`、`eventCount`、`lastEvent`、`events[]`（有界尾部）、`exitCode`、`timedOut`。桌面 `MessageItem.MonitorCard`、移动端 `TurnParts.MonitorCard` 同构：折叠态一行（雷达图标 + `description` + 状态 + 耗时 + 事件数），展开看目标（可复制）、最近事件、退出码/超时；事件不灌进主对话。
- **生命周期**：`tool_use` 建卡 + `bg.register` → `tool_result` 若带结构化 `taskId` 或文本 `Monitor started (task …)`，判为**派发回执**：登记 `task_id ↔ tool_use_id`、保持 `in_progress`、**不 settle**、不把回执文本切进事件；`system/task_started` 识别 Monitor（已建卡 / `task_type` 含 monitor / `shell_kind==='monitor'`）后只登记映射，**不进 `asyncTaskIds`**；真终态 `system/task_notification` 收卡 + keyed settle（`stopped→canceled` / `failed→failed` / 其他→completed）。
- **事件通道**：拦截 user 消息里的 `monitorEvent` / `mode:'task-notification'` / `<task-notification>` 文本，按 watchId 追加有界事件尾部（`outputTail` 上限 20 行）；user 角色的 text 块本就不进主时间线，吞掉不丢正文。映射不到唯一在跑的 Monitor 时记 `compatAudit('monitorEvent:unmapped')`，不造卡、不误挂。
- **收口**：`finishTurn('interrupted')`、进程退出、回合边界重启、`conversation_reset`、`dispose` 全部收 canceled 卡并清 `monitorTaskIdToToolUse`；dispose 不广播，账本随后 `quietReset`。
- **跨端**：`settingsProjection` 投影 `monitor` 到 `RemoteMessage`（桌面 / 手机协议同步），手机端同构卡。

## 五、双端 rail 与隐藏交互

- **桌面（`src/renderer/src/components/BackgroundRail.tsx`）**：TopRails 顺序 `WorkflowRail → BackgroundRail → TowerRail`。默认折叠一行：活跃数 + 当前任务标题 + 耗时 + 事件数；**展开后主行只留 `后台任务 (N)` 与行内动作（`回传结果 (N)`）**，单任务标题与单条事件数 / 耗时只在下方列表呈现（§十七，契约 718）；展开列出全部任务，有 `link.messageId` 的点击经唯一 `searchHighlight` 通道定位正文：折叠着的 `Worked for` / 工具组 / 快照组自动逐层展开、精确到条目本体居中并闪烁 `search-flash`、同时打断自动贴底（§十九，契约 725）；无锚点的就地展开详情（`progressText / lastEvent / exitCode`）。右侧 `EyeOff` 点击隐藏：隐藏记忆按结构签名比对，**进度更新不重现，新任务/状态跃迁才重现**；终态任务退场不改变签名。
- **原生优先 + 派生兜底**：`snapshot` 存在且 `structuralRevision > 0` → 原生台账是权威，可见列表为空就是「没有任务」，**绝不回落消息派生**（否则已 lost/已终态任务会被正文里 `content.background:true` 的卡重新派生为 running，rail 永远转圈）；未上报过台账的引擎（claude/codex/opencode）才用 `deriveBackgroundTasks` 从消息派生（Monitor、后台 Bash、异步子代理；Workflow / Tower 与 `bgWait` 等待卡排除）。kimi / dsh 已在 §十五 接入任务级台账（与 omp 同源），台账存在时一律以台账为准。
- **移动端（`mobile/src/components/BackgroundRailPill.tsx`）**：位于 `WorkflowRailPill` 之后。沿用 `SwipeRail` 左滑隐藏 + 带「撤销」Toast（210ms 离场动画；撤销会清掉离场定时器，避免「撤销后仍隐藏」）；点按在输入框上方原地手风琴折叠展开（`.collapsible`，契约 49/80），消灭全屏模态遮罩与底部抽屉对输入框和正文的视口破坏；任务行第一行微胶囊化类别并展示标题与耗时，第二行外露 `progressText` 实时进度 —— **唯独 `kind === 'subagent'` 的行不渲染第二行**（子代理的思考态 / 正在调用的工具属实时执行过程，正文子代理任务卡与过程流已完整承载，行条复读只会重复信息并让输入框上方持续跳字；数据层 `progressText` 照旧上行，桌面 `BackgroundRail` 详情继续消费），点击有正文锚点的任务平滑定位并收起折叠面板；目标若被收进 `Worked for` / 工具摘要 / 快照组，折叠行会按目标自动展开、超尾部窗口的条目先前放，再精确高亮落位（§十九，契约 725）。`tasks === undefined` = 无台账引擎 → 回落消息派生；`[]` = 权威「没有任务」，不回落。滚动区挂 `max-h-48 overflow-y-auto overscroll-contain no-scrollbar`：按契约 49 归零滚动条槽位，任务数超过限高触发内滚时不再以 4px 槽位把展开项「N 事件 / 耗时」整体左推（与主行指标右缘同一条垂线）；限高内滚与 `overscroll-contain` 防穿透不变。
- **重现语义**：桌面与手机同口径 —— 签名只计活跃任务的 `key:kind:status`；进度/耗时变化不重现，任务新增/状态跃迁重现；终态退场不算变化。

## 六、验证与对抗审核

- **审核**：Monitor 批次 Opus 首轮发现 2 个 P0（`tool_result` 当终态、`task_started` 挂起主回合）与事件捕获/停止收卡/投影限界等 P1/P2，修复后复审确认无阻断；跨引擎 rail 批次 workflow 双审核首轮均为 NOT READY —— 阻断：`agent_end` 抢跑结算、引擎退出/重启/销毁后台账与计数无生产者、`hydrateSession` 新增 IPC 未在测试替身中提供（3 个既有测试文件 9 例红）；主要：桌面原生→派生回落复活 lost/终态任务、隐藏签名随终态退场变化、`session_settled` 只标 rail 不收卡、注册表无界增长、任务 id 无代际、移动端裸减双端时钟、`bgKeys` 漏记 bash/eval key、缺 `details.jobs[]/cancelled[]` 通道、async-result 默认 completed、rail 标题退化为 `"task"`。全部修复后复审确认无阻断；另补 5 个次要项（事件快照 revision 守卫、活跃任务耗时兜底、桌面活跃计数/图标、移动端撤销竞态、Sheet 滚动容器选边）。
- **测试**：`npx vitest run` 定向 9 文件 **94 例全绿**（`backgroundTask` 10、`backgroundTaskRegistry` 17、`OmpRpcAdapter.backgroundTask` 20、`remoteService.backgroundTasks` 8、`backgroundRailState` 11、`BackgroundRailPill` 17、3 个 chatStore 水合回归 11）；另定向 5 文件 **63 例全绿**；`ClaudeAdapter.monitor.test.ts` 15 例、`ClaudeAdapter.existingFeatures.test.ts` 15 例。
- **类型检查**：`npm run typecheck:node` / `typecheck:web`（含 hooks-guard、check-reuse R3 协议 parity、ui-guard、agents-md、notes、test-policy）/ `typecheck:mobile` 全绿。
- **未跑全量**（契约 417，仅定向 + 三端 typecheck）。

## 七、明确不做与已知限制

- **只有 omp RPC 接原生台账**；claude/codex/kimi/opencode/dsh 仍走消息派生兜底（后续按引擎逐步接 `backgroundTasks` 能力面）。
- **Monitor 事件 wire 形态来自 2.1.296 二进制/schema 证据**，尚未跑真实 Monitor 探针；解析是防御式的（三种入口 + 八种 watchId 键名），建议后续补真机探针固定帧序。
- **rail 不带逐任务取消按钮**：omp RPC 的 `cancel_subagent` 已有独立入口（后台子代理大窗），未接进 rail；Monitor 卡也未提供停止按钮（停止走模型/引擎侧）。2026-11-23 起宿主 xagent 任务同口径收口 —— 展开行不再渲染中止钮（见 §十六，契约 649）。
- **omp 任务只有 `link.toolCallId`，没有 `link.messageId`**：桌面/手机对无卡任务只能就地展开详情，不能定位正文。
- **`eventCount` 语义未拆**：omp 子代理取 `toolCount`（工具调用数），文案仍是「N 事件」；跨引擎语义不完全一致。
- **桌面 rail 的隐藏/重现 hook 无组件级回归测试**（移动端 pill 有 17 例；定位链路已有 `ChatView.workedLocate.test.tsx` 与 `BackgroundRail.test.tsx` 覆盖）。
- **移动端派生 rail 只扫描已加载的消息窗口**：任务卡被划出尾部窗口后 rail 会消失（与 WorkflowRail 同源限制）；omp RPC 有原生台账不受影响。
- **终态任务 5s 后从台账剔除**：这是有意的内存上界；需要更长的「刚完成」回看时，正文卡仍是权威记录。

## 八、行为口诀

- **「派发回执 ≠ 终态」**：Monitor 的 `tool_result`、omp 的 `agent_end`、`details.async.running` 都只证明「引擎收下了」。
- **「没有终态证据就标 lost，绝不伪造 completed」**。
- **「任务 id 带代际，终态粘滞才不会吞掉下一次同名派发」**。
- **「原生台账上报过（structuralRevision > 0）就不再回落消息派生」**。
- **「隐藏记忆只认活跃任务的结构签名：进度不重现，新任务/状态跃迁才重现」**。

## 九、二轮审核收口（2026-10-18，契约 423）

- **活性与完成语义分离（`src/main/engine/backgroundLedger.ts` / `ClaudeAdapter.ts`）** —— Monitor 是长驻观察任务，进共享账本只应为「保住引擎进程不被空闲回收」；若按普通后台任务挂起回合完成，`turn.ended.backgroundPending=true` 会持续整段监控期（最长 30 分钟），压住完成通知、统计行与队列派发。`BackgroundLedger.settle()` 新增 `expectContinuation?: boolean`（缺省 true）：Monitor 终态传 `false`，只减 `alive`、不进 `pending`（不再空等 30s TTL）；`hasBackgroundPending()` 改为「`pending > 0` 或有非 Monitor 存活任务」，Monitor-only 存活不算回合未消停；取消路径 `bg.revoke()` 减记（不发「已完成」公告）。
- **事件与回执（`ClaudeAdapter.ts`）** —— 监控事件 upsert **不带 `status:'in_progress'`**（重复 in_progress 会被 SessionManager 当成新工具开始、清空回合正文累计），并带 `background:true` 让 outputDuration 不把事件帧当 LLM 调用边界；终态/取消卡显式 `background:false` 翻回。终态可能早于派发回执：登记 `bgReceiptTombstones`，迟到回执不把 canceled/failed 翻成 completed。「唯一在跑」兜底**仅当 wire 完全不带 id** 时生效（带 id 但映射已删时不得把 A 的事件挂到 B）。
- **跨端投影（`settingsProjection.ts` / `shared/remote.ts` / `mobile/.../TurnParts.tsx`）** —— 远端 `RemoteMonitorView` 只下发主进程算好的 `elapsedMs`（运行中按主进程时钟外推，终态由适配器定格），**`startedAt` 从类型与投影移除**（契约 347，禁止手机时钟减主进程时间戳）；事件尾部原样下发适配器已有界的 50 条，不再裁成 20 条/2k 字符（数据层不截断）；手机端 Monitor 复制按钮补齐 `h-7 w-7` 触控目标。
- **验证** —— `ClaudeAdapter.monitor.test.ts` 21 例、`ClaudeAdapter.toolProgress.test.ts` 17 例、`backgroundLedger.test.ts` 全绿；`settingsProjection.test.ts` 新增「startedAt 不下发 / 终态定格 / 事件原样」3 例；`npm run typecheck` 三配置通过。**已知限制**：Monitor 若始终没有 `task_notification`，账本 `alive` 会保留到进程重建（回合完成/队列已不受影响，但空闲回收不会回收该引擎）；未加本地过期定时器，因为 `persistent` 型监控可能合法地跑过 `timeout_ms`，误杀风险更高。

## 十、桌面端 UI 对齐与悬浮隐藏规范收口（2026-10-20，契约 441）

针对真机实测发现的后台任务横条（`BackgroundRail`）三处视觉排版与交互遗漏进行收口：

1. **左侧图标同轴居中对齐**：总行 Loading 图标槽为 `w-4 h-4`（16px 居中），在 `pl-3`（12px）下图标中心 X 轴为 20px；展开行子任务图标原为 `w-3`（12px）且缺居中容器，图标中心在 18px，不仅左偏 2px 且 13px SVG 发生溢出。收口后展开行子任务图标外层统一升级为 `flex h-4 w-4 shrink-0 items-center justify-center`，两层图标中心严格垂直同轴重合在 20px 轴线上。
2. **隐藏按钮悬浮显现与 Tip 提示**：原隐藏按钮（`EyeOff`）直接常驻文档流末尾。按 TopRails 全仓统一范式（契约 441）重构：外层容器增加 `group`，主行右侧预留 `pr-8`（32px）绝对定位槽，按钮改为 `absolute right-1 top-1/2 -translate-y-1/2 grid h-6 w-6 place-items-center opacity-0 group-hover:opacity-100 focus-visible:opacity-100`；接入 `<Tip content={t('bgRailDismissHint')}>`，i18n 新增 `bgRailDismissHint`（桌面与手机四处齐备，契约 206），向用户明确说明「隐藏这条后台任务栏（任务有变化后自动恢复）」。
3. **展开行右侧对齐守卫与视觉留白设计**：
   - 展开行右侧同样预留 `pr-8`（32px）对齐守卫，展开项下钻箭头（`ChevronRight`）与总行折叠箭头（`ChevronDown`）在右侧第 32px 网格线上垂直同列贯通，彻底消灭右边缘参差不齐。
   - 展开行内容避开右上角 32px 区域，鼠标悬停整个 Rail 浮显 `EyeOff` 按钮时不会发生遮挡冲突。
   - 数据排布次序归一：修正原先总行（耗时在事件数前）与展开行（事件数在耗时前）的顺序颠倒，两行统一为 `[标题 / flex-1]` → `[事件数]` → `[耗时时间]` → `[Chevron 箭头]`。
4. **验证**：新增 `BackgroundRail.test.tsx` 4 个用例全绿；`npm run typecheck:mobile` 通过，web 端相关改动无类型错误。

## 十一、移动端后台任务行条改底部抽屉为原地折叠展开（2026-10-20，契约 49/80 收口）

用户附手机端截图反馈「后台任务rail展开从屏幕下方弹出不合适吧，怎么设计优化交互与界面」——原实现点击后台任务行条（`BackgroundRailPill`）时弹出半屏底部抽屉（`<Sheet>`）并伴随全屏黑色模糊蒙层，导致操作触碰点（输入框上方）与反馈点（屏幕底部）空间割裂，遮蔽了主消息流正文并阻断了输入框打字。属功能设计遗漏收口。

1. **彻底下架模态抽屉（`<Sheet>`）**：
   - 移除原先弹出的底部抽屉与全屏遮罩；改用移动端既有的 `.collapsible`（`grid-template-rows` 物理动画过渡），在输入框上方原地向下平滑展开/收起，保持主消息阅读与打字输入的连续性，杜绝视口破坏。
2. **状态指示与折叠箭头对齐**：
   - 右侧折叠指示符采用 `ChevronDown` 箭头，展开时平滑旋转 180°（`rotate-180`），与桌面端 `BackgroundRail` 保持完全一致的交互心智；保持 `aria-expanded` 与 `aria-label` 状态同步。
3. **任务列表信息层级优化**：
   - **图标严格同轴（契约 441 & 49）**：展开列表项图标槽与主行严格对齐（`px-3` 外边距 + `h-5 w-5` 定宽插槽，垂直残差 0px）；
   - **信息清晰分层**：首行紧凑展示 `[类别微胶囊: 监控/子代理/命令/任务]` + `[任务标题]` + `[事件数]` + `[耗时]`；第二行直出 `progressText` 实时进度（如 `compiling...`），无需逐项点击即可感知各任务正在推进的具体动作。**子代理行例外**（2026-11-19 用户裁决「后台任务 rail，subagent 行里不需要显示实时执行过程」）：`thinking` / `tool:xxx` 这类实时过程只在正文子代理卡内呈现，行条第二行对 `kind === 'subagent'` 整行不渲染，回归锚点 `mobile/src/components/BackgroundRailPill.test.tsx`。
4. **交互闭环与定位**：
   - 有正文锚点（`messageId`）的任务项右侧显示 `ChevronRight`，点击触发轻触反馈并平滑滚动定位到对应消息卡且自动收起折叠区；无锚点任务点击触发轻触反馈；外层保留 `SwipeRail` 左滑隐藏手势与任务变化自动重现逻辑。
5. **验证**：定向单测 `mobile/src/components/BackgroundRailPill.test.tsx` 18 例全绿（覆盖折叠展开切换、统一字段展示、锚点跳转收起、左滑隐藏与撤销等）；桌面 `BackgroundRail.test.tsx` 4 例、`SwipeRail.test.tsx` 6 例全绿；`npm run typecheck:mobile` 通过，零类型错误。

## 十二、Tower / Workflow 专属 rail 与通用后台任务 rail 去重（2026-10-27，功能设计遗漏收口）

用户附手机端截图反馈「tower，workflow这种本身自己就有rail的，没必要再显示到后台任务rail里了吧，重复了」。定位为通用后台任务 rail 的归属规则只覆盖了 Workflow 的消息派生路径：Workflow 原生台账未过滤；Tower 成员在 KAP spawned 卡上未持久化 `tower-worker` 结构化角色，派生侧只能看到一张普通后台子代理卡。属**功能设计遗漏收口**：专属 rail 与通用 rail 的职责边界只规划了 A 入口、漏了 B 入口。

1. **结构化身份与单一判据**：`KimiKapAdapter` 在 Tower worker/reviewer 的 spawned 卡写入 `content.subagent.agentType = 'tower-worker'`；`TOWER_WORKER_PROFILE` 收敛到 `@shared/towerRail`；`@shared/backgroundTask` 的 `isGenericBackgroundTask` 统一判定「`kind === 'workflow'` / `agentType === 'tower-worker'`」不属于通用 rail；`@shared/backgroundRailState` 的派生路径按同一结构身份排除 Tower，禁止按标题文案猜。
2. **三条消费路径同源**：桌面 `BackgroundRail`、移动端 `BackgroundRailPill` 与主进程 `remoteService.projectRemoteBackgroundTasks` 统一过滤。专属 rail 只剩 Tower / Workflow 时，通用「后台任务」整行消失；普通子代理、后台 Bash、Monitor 仍正常展示。只影响展示归属，不改台账、活性计数、正文卡和任务生命周期。
3. **验证**：定向 7 文件 **214 例全绿**（`backgroundTask` / `backgroundRailState` / `towerRail` / 双端 rail / `remoteService.backgroundTasks` / `KimiKapAdapter`）；新增用例先在旧实现上失败，覆盖桌面原生、手机原生、远程投影与 Tower 卡结构标记。`npm run lint`、`typecheck:mobile`、`typecheck:tests` 与 node/web tsc 段通过，`git diff --check` 通过；按契约 417 **未跑全量**。完整 `npm run typecheck` 仍被其他会话 `mobile/src/pages/RacePage.tsx` 的 line-clamp 告警阻断，`arch-budget` 仍有其他文件基线增长；`scope:check` 的 17 个越界文件均为其他会话在途改动，本任务 13 个文件均在允许面内。
4. **待用户实测**：启动 Tower 或 Workflow 时，输入框上方只保留专属 rail；再运行普通后台 Bash / 子代理，通用「后台任务」rail 只显示普通任务，不重复展示 Tower / Workflow。

## 十三、后台任务「有提示无 rail」根治：计数兜底行条（2026-10-31，功能设计遗漏收口，契约 502）

用户附手机端真实截图反馈「这个对话，输入框提示后台任务运行中，但又没有后台任务的 rail」。截图会话为 kimi（`kimi/k3.1-pro`），主回合已收尾、后台仍在跑全量测试（正文连续出现「后台任务已完成：Run … 」公告），输入框 placeholder 显示「后台任务运行中（可继续输入）」，而输入框上方没有任何后台任务行条。

**根因（同一语义两处投影不同源）**：

- 输入框 placeholder / 会话徽标读的是 `bgPending`（桌面 `Composer.tsx` 的 `ui[sid].bgPending`、手机 `SessionPage.tsx` 的 `runtime.bg`），源头是 `background.status` 的 `alive + pending` 计数 —— **所有引擎都会发**。
- 后台任务 rail 读的是「任务级明细」：桌面 `BackgroundRail.tsx` 的 `backgroundTasks` 快照或消息派生，手机 `BackgroundRailPill.tsx` 的 `runtime.backgroundTasks` 或消息派生。而 `background.task.*` 台账**只有 omp 一条链路会喂**（`OmpAdapter` 是唯一 upsert 源）；claude / codex / opencode / kimi / dsh 只发计数。kimi 的后台命令（KAP `background.task.*`）既不进注册表，也**不产出 `content.background:true` 的工具卡**（kimi 只在「已归并的后台子代理回执」上打该标记），于是消息派生同样扫不到 —— 计数说在跑、rail 却整条消失。
- 上一版兜底只在 `snapshot.structuralRevision > 0` 时生效（只覆盖「台账上报过任务但当前无可见任务」的 omp 窄场景），且只改了桌面；kimi 的台账 `structuralRevision` 恒为 0，手机端也完全未覆盖，故截图现象未修好。属**功能设计遗漏收口**：「后台任务在途」只按「有任务级明细」规划了 rail，漏了「只有计数、没有明细」的引擎形态。

**落地**：

1. **桌面（`src/renderer/src/components/BackgroundRail.tsx`）** —— `BackgroundRailData` 的 `source` 增 `'counts'` 并带 `counts: { alive, pending }`；`useBackgroundRailData` 在原生可见任务为空、且消息派生为空（或台账权威为空）时，只要 `alive + pending > 0` 就返回 counts 数据（**不再受 `structuralRevision` 门槛限制**）。组件按 `data.counts` 渲染 counts-only 行条：类别图标 + 「后台任务」+ 在途数（>1 时显示 `(n)`）+ 「运行中」（`bgRailRunning`）+ 进行态星芒；**不渲染展开 chevron、不提供点击展开**（没有明细可展开）。隐藏签名取 `bgPending:<alive>:<pending>` —— 手动隐藏后任务数再变即重现，与任务级签名同语义。
2. **手机（`mobile/src/components/BackgroundRailPill.tsx` + `mobile/src/pages/SessionPage.tsx`）** —— `BackgroundRailPillProps` 增 `bg?: { alive; pending }`；无可见任务项但计数 > 0 时用 `RailRow`（非可点行，零伪交互）渲染同一形态的 counts-only 行条，左滑隐藏照常。可见性判据下沉为导出函数 `hasVisibleBackgroundRail({ tasks, messages, bg, dismissed, now, clock })`，`SessionPage` 的 `railSlots.active` 与行条本体共用它（防两处判据漂移），顺带把页面内联判据收进叶子模块（`arch-budget` 的 `SessionPage.tsx` 体量回落）。
3. **i18n（契约 206 四处齐备）** —— 桌面 `src/renderer/src/i18n/domains/misc.ts` 与手机 `mobile/src/i18n/{types,zh,en}.ts` 新增 `bgRailRunning`（运行中 / Running）。
4. **规范沉淀** —— `docs/agents/engine.md` 新增契约 502：placeholder / 徽标按计数判定「后台任务运行中」时，rail 必须以同一计数源兜底出 counts-only 行条，严禁「有提示、无 rail」；任务级明细存在时仍优先明细。

**验证**：

- 定向单测 `npx vitest run src/renderer/src/components/BackgroundRail.test.tsx mobile/src/components/BackgroundRailPill.test.tsx` → **2 文件 30 例全绿**；新增用例先在旧实现上失败（桌面：counts 数据源 + 「运行中」渲染 + 无展开入口；手机：counts-only 渲染 + 计数归零消失 + `hasVisibleBackgroundRail` 的签名复现判据）。
- `npm run typecheck:web`（tsc + 门禁链）通过；`npm run typecheck:mobile`、`npm run typecheck:tests` 零错误；改动文件 `oxlint` 无违规。
- `arch-budget-guard`：`mobile/src/pages/SessionPage.tsx` 由 1471 branches / 3483 statements 回落到 1470 / 3479（可收紧）；仍报 `src/renderer/src/components/SettingsView.tsx` bytes 越界，属**其他会话未提交改动**，本任务未触碰。
- `npm run typecheck:node` 仍被其他会话在途的 `src/main/app/commandServiceContainer.ts`（`Expected 1 arguments, but got 0`）阻断，与本改动无关。按契约 417 **未跑全量**。

**待用户实测**：

1. 手机端打开 kimi 会话，让 Agent 在后台跑一条长命令（如全量测试）→ 主回合收尾后，输入框提示「后台任务运行中」的同时，上方应出现「后台任务 · 运行中」行条（>1 个任务时带 `(n)`），左滑可隐藏。
2. 后台任务全部结算（`alive + pending` 归零）→ 行条自动消失，不残留幽灵行条。
3. 桌面端同场景：输入框上方同样出现 counts-only 行条；有任务级明细（omp 台账 / Monitor / 后台子代理卡）时仍展示明细，不被占位条顶掉。

> 2026-11-05 收窄：本节「只要计数 > 0 就出 counts-only」已被 §十五 收窄为「**仅引擎没有任务级台账时**兜底」；kimi / dsh 已接入明细台账，不再走该兜底。

## 十四、后台任务 rail 与计数再收口：omp `agent_end{isTerminal}` 不得清掉存活作业（2026-11-02，功能设计遗漏收口，契约 506）

用户附手机端截图报「现在还有问题，比如这个对话」——现象与第十三节相反：输入框上方 rail 明确显示「后台任务 · 运行项目完整类型检查 27.3s」，输入框 placeholder 却是普通的「输入消息…」，不再提示「后台任务运行中」。

**实证（omp 会话落盘 + 消息库 + wire 定义）**：

- 截图会话为 omp（`google-antigravity/gemini-3.8-flash`）。omp 会话文件的对应条目是 `bash` 工具的 `details.async = { state: 'running', jobId: 'bg_1', type: 'bash' }`，命令 `npm run typecheck`、标题「运行项目完整类型检查」—— 正是 rail 上那条。
- 该会话消息库的 `turn_end` 是 `stopReason: 'end_turn'` 且**没有 `backgroundPending`**；主回合内模型调用过 `wait` 等这个后台作业，omp 随后以 `agent_end{isTerminal: true}` 收尾。
- omp wire 对 `AgentEndEvent.isTerminal` 的定义是 *"False when a continuation or async delivery remains"* —— 它只表示「没有续跑 / 异步投递」，**不表示后台作业已经结束**。

**根因（两本账对同一任务生命周期判断不同源）**：`OmpAdapter.onAgentEnd` 在 `isTerminal` 时调用 `settleBackgroundJobs()`，把 `backgroundLedger` 的账**整批出清**（`asyncGen` 也推进一代）；但 rail 台账 `background.task.*` 只按 `details.async.state` / `details.jobs[]` / `session_settled` 结算，任务仍在 `bgAsyncTaskIds` 里跑。于是 `background.status` 计数归零、`turn.ended` 不带 `backgroundPending`，而 rail 继续 running —— 输入框、看板分桶、侧栏筛选、手机排序全部按计数显示「已空闲」，与 rail 的「后台任务在跑」直接矛盾。这是 4.339（`isBackgroundRunning` 计数单一真源）与契约 502（计数兜底）留下的另一面：**明细与计数必须同生同灭**。

**落地**：

1. **`src/main/engine/omp/OmpAdapter.ts`** —— `settleBackgroundJobs()` 增加 `keepLiveAsyncJobs` 选项：`agent_end{isTerminal}` 路径调用时，**仍挂在 rail 上存活的异步作业 key（`bgAsyncTaskIds`，与 `bgKeys` 同形）保留其账**，只出清合成 key 与已无 rail 证据的 key；`session_settled` / 引擎退出 / 绝对上界兜底仍走原「整批出清 + rail 标 lost」。
2. **完成语义同源** —— `turn.ended.backgroundPending` 本就取 `extra.backgroundPending || bgLedger.hasPending()`；保留存活账后，主进程的延迟完成（不盖 `completedAt`、不发完成通知、扣留队列）与 rail/placeholder/看板一致。后台作业终态帧到达时 `background.status` 归零 → 主进程 drain 结案；`session_settled` 仍是最终兜底。
3. **规范沉淀** —— `docs/agents/engine.md` 新增契约 506：引擎自报的「终态 / 静默」信号必须按其 wire 语义使用，`isTerminal` 一类「没有后续投递」的信号不得当作「后台作业已结束」去清账；台账与计数只按作业自身终态或会话结算同生同灭。

**验证**：

- 新增回归用例（`OmpAdapter.backgroundTask.test.ts`）：`details.async{state:'running'}` → `agent_end{isTerminal:true}` 后 `background.status` 的 `alive` 必须仍为 1、rail 不得结算；作业真终态（`state:'completed'`）才归零 + `background.task.settled`。**已验证「能红」**：临时退回旧实现该用例如期失败（`alive: 0` vs 期望 `1`）。
- `npx vitest run src/main/engine/omp/` → **18 文件 260 例全绿**；`npm run typecheck:node` 零错误；改动文件 `oxlint` 无违规。
- `scope:check`：本任务 2 个文件在允许面内；列出的其余越界项为其他会话在途改动，未触碰。按契约 417 **未跑全量**。

**待用户实测**：

1. omp 会话让 Agent 后台跑长命令（如 `npm run typecheck`）并让主回合先收尾 → 输入框应显示「后台任务运行中（可继续输入）」，与上方 rail 同时存在，看板该会话留在「执行中」。
2. 后台作业真正结束 → 计数归零，rail 消失，输入框恢复普通占位，看板按 `completedAt` 归位；不得出现「rail 还在跑、提示已空闲」或反向的任一组合。

## 十五、后台任务明细台账逐引擎接入 + counts-only 只填空台账（2026-11-05，功能设计遗漏收口，契约 502/506）

用户连续附手机端截图报同一类现象：① kimi 会话（`kimi/k3.1-pro`）输入框上方「后台任务 · 运行中」点不开；② dsh 会话（`DeepSeek-V4.1-Flash`）在跑 `/workflow` 时，workflow 专属行条之上又出现一行同样的「后台任务 · 运行中」，同样点不开。

**根因（两条）**：

- **明细台账只接了 omp**：`background.task.*` 此前只有 `OmpAdapter` 上报。KAP 的后台 shell / 子代理有**精确生命周期帧**（`background.task.started/terminated`，带 `taskId/kind/description`），但适配器只把它们折成 `background.status` 计数；DSH 的 workflow run / 后台子代理 / 一次性作业同样只登记计数。注册表因此始终为空，双端 rail 只能走契约 502 的 counts-only 行条 —— 而 counts-only 按设计**不可展开**（没有明细），所以「点了没反应」不是点击失效。
- **counts-only 判据分不清「没有台账」与「台账里全是专属 rail 任务」**：dsh 在跑的 workflow 已由 `WorkflowRailPill` 承载（契约 199 专属 rail 去重），但它同时被登记进共享账本做活性守卫，于是 `alive = 1`；旧判据只要「无通用明细 + 计数 > 0」就出 counts-only，结果是与专属 rail 重复且永远点不开的死行。

**落地**：

1. **kimi（`src/main/engine/kimi/kapBackgroundTaskDetail.ts` / `KimiKapAdapter.ts`）** —— `background.task.started/terminated` 与计数**同点**镜像成 `background.task.upsert/settled`：id `kimi:<taskId>`（跨重连稳定）、`kind`（`agent→subagent`、`process/shell→shell`、其余 `job`）、标题取引擎人写 `description`（缺失回落 taskId，绝不塞命令原文）、`startedAt` 取本端首帧观测时刻（契约 347 钟差纪律）；塔任务 / 匿名任务 / tombstone 一律不入，只结算自己造过的明细；换代 `resetBackgroundLedger` 同批清空（契约 506 同生同灭）。
2. **dsh（`src/main/engine/dsh/dshRailTasks.ts` / `DshAdapter.ts` / `DshSubagentBackground.ts`）** —— workflow run 登记 / 结算镜像为 `kind: 'workflow'`（专属 rail 去重，但让台账成为「权威存在」），后台子代理 / 一次性作业镜像为 `kind: 'subagent'`（标题取卡面 label）；register / settle / rollback / dispose 与 `BackgroundLedger` 逐帧同批（rollback 两侧一起 reset、dispose 静默清空）。
3. **counts-only 判据收窄（`mobile/src/components/BackgroundRailPill.tsx` / `src/renderer/src/components/BackgroundRail.tsx`）** —— 只在引擎**没有任务级台账**时兜底（手机 `tasks === undefined`、桌面 `structuralRevision === 0`）；台账一旦存在，计数就由台账解释，通用条目为空即「没有通用后台任务」（可能全被 workflow / 塔专属 rail 去重），不得再出不可展开的死行条。claude / codex / opencode 这类只发计数的引擎仍按原样兜底。
4. **规范沉淀** —— 契约 502 正文改写：counts-only 仅在无任务级台账时成立；有精确生命周期帧的引擎必须把登记 / 结算镜像成 `background.task.*` 明细，与计数同源同灭（契约 506）。

**验证**：

- 定向测试 `npx vitest run src/main/engine/dsh src/main/engine/kimi src/renderer/src/components/BackgroundRail.test.tsx mobile/src/components/BackgroundRailPill.test.tsx` → **47 文件 / 833 例全绿**；新增锚点覆盖 workflow 双向镜像、未认领 run、未知终态不补明细、塔任务不入通用明细、reset / clear 语义、子代理与计数逐帧对齐、「台账存在但条目为空 → 不渲染死行条」。
- `tsc` node / web / mobile / tests 四套通过；改动文件 `oxlint` 0 warning / 0 error；`check-engine-literals` 通过；`scope:check` 通过（13 个改动均在声明面内）。按契约 417 **未跑全量**。
- `arch-budget-guard` 的 `accept` 因**其他会话** `mobile/src/pages/SessionPage.tsx` 超基线而被全有或全无拒绝（零写入），基线未改动；待其收口后按实测补 `--accept-regression`。

**待用户实测**：

1. kimi 会话让 Agent 在后台跑长命令 → 行条显示真实任务标题 + 耗时，右侧出现 chevron，点按原地展开明细列表。
2. dsh 会话只跑 `/workflow` → 通用「后台任务」行条**整行消失**，只保留 workflow 专属行条；再起一个后台子代理 → 通用行条出现该子代理标题并可展开。
3. claude / codex / opencode 会话仍按计数兜底出 counts-only 行条（不可展开，属预期）。

## 十六、rail 行条不放逐任务中止按钮（2026-11-23，交互收口，契约 649）

用户指出「后台任务 rail 里，subagent 那行不要放暂停按钮」。

**判据：功能设计收口**（不是纯代码 bug）—— rail 的既定心智是「只看不跳、零视口破坏」的态势条（本文 §五 与 `BackgroundRail.tsx` 文件头注释同一口径），而 XAgent 双端界面触发批次又把「单条中止」塞进了展开行尾部：同一取消动作在正文内联任务卡 / 子代理过程抽屉之外多出第二个入口，移动端还为按钮把展开行切成「主行按钮 + 20px 中止钮」双栏，与 §十 定下的行壳几何（`h-5 w-5` 尾槽、右侧 32px 隐藏槽）争位。收口方式：rail 只报态势，取消回到有正文锚点的那一处。

**落地**：

1. **桌面（`src/renderer/src/components/BackgroundRail.tsx`）** —— 删掉展开行的 `RailTrailingAction`（`Square` 图标 + `useXAgentStore.cancelTask(task.id.slice('xagent:'.length), sessionId)` 调用）与 `isHostCancellableXAgentTask` 导入；展开行回到「主行可点定位 / 就地展开详情」单一形态。
2. **手机（`mobile/src/components/BackgroundRailPill.tsx`）** —— `hostCancelId` 分支整套移除（不再「主行按钮 + 右侧中止钮」双栏），展开行统一为单按钮，尾部 `RailChevron` / `RailTrailSpacer` 槽位不变；`onCancelHostTask` prop 删除，`Square` 导入移除。
3. **桥接（`mobile/src/hooks/useMobileXAgentComposerPresence.ts`）** —— `useMobileXAgentBridge` 不再返回 `cancelHostTask`。
4. **能力保留** —— `registerSubagentCancelHandler('xagent:', …)` 宿主取消通道、正文内联 `TaskCard` 停止按钮、子代理过程抽屉全部不动；`src/shared/backgroundRailView.ts` 的 `isHostCancellableXAgentTask` / `hostCancelId` 仍产出，本轮只是没有 rail 消费方。

**验证**：定向 4 文件 / **56 例全绿**（`BackgroundRail.xagent.test.tsx` 5、`BackgroundRailPill.test.tsx` 31、`BackgroundRail.test.tsx` 10、`xagentRemoteActions.test.tsx` 10）；新断言「subagent 展开行不渲染中止钮（`[data-xagent-cancel]` 为 `null`）且失败任务的 error 摘要仍可就地展开」已先在旧实现上确认会红；`npm run typecheck` 四段通过。按契约 417 **未跑全量**。

**待用户实测**：桌面与手机各派一个子代理，展开后台任务 rail 的 subagent 行 → 行内只有任务信息与正文定位，没有停止按钮；需要中止时点正文内联任务卡的停止按钮或进过程抽屉。

**行为口诀**：**「行条报态势，正文做动作；一个动作只留一个入口」**。

## 十七、后台任务 rail 展开态主行不复读单条明细（2026-11-28，功能设计遗漏收口，契约 718）

用户附桌面截图问「后台任务 rail 展开时标题栏就不显示标题了吧？」，随后拍板「耗时也隐藏，双端处理」。

**判据：功能设计遗漏收口**（不是纯代码 bug）—— 行条展开态只规划了「下方原地列出全部任务」，从未规划「主行与展开列表的信息去重」。桌面 `BackgroundRail` 与手机 `BackgroundRailPill` 展开后主行仍无条件输出当前主任务标题（`summary`）与其单条 `事件数 / 耗时`（`metrics` / `trailing`），与展开区同一行文字重复；同为 TopRails 的等待发送队列早已是「展开后主行只留 `等待发送 N`」（`QueuePanel` 的 `summary={!open && …}`、`QueueRailPill` 的 `summary={!queueExpanded && …}`），同一交互两处口径不一致。另一隐患：主行耗时的来源是 `selectPrimaryBackgroundItem` 选中的**单条**任务（截图三条任务分别 9m38s / 9m36s / 9m34s，主行显示 9m34s），脱离列表后极易被误读成总耗时、或与首条「对不上」。

**落地**：

1. **桌面（`src/renderer/src/components/BackgroundRail.tsx`）** —— 新增 `showHeaderPreview = !(expandable && open)`：展开态 `RailHeaderRow` 的 `summary` 与 `metrics` 传 `undefined`，`badge`（活跃数 `(N)`）、`actions`（`回传结果 (N)`）、`trail`（折叠箭头）保持不变；收起即恢复当前任务标题与事件数 / 耗时。
2. **手机（`mobile/src/components/BackgroundRailPill.tsx`）** —— 同口径 `showHeaderPreview`：`summary={primaryTitle}` 置空、`trailing`（`N 事件` / 耗时）置空，`badge` / `actions` / `chevron` 与 `aria-expanded` 语义不变。
3. **不改的部分** —— `countsOnly`（无任务明细的计数兜底行）与「仅有待回传、无任务明细」的不可展开态仍照旧报「后台任务运行中」/「回传结果就绪」；`RailHeaderRow` 具名插槽几何（契约 542）零改动，指标列消失后 `R-56` / `R-32` 两条右缘线与折叠箭头位置不位移。

**验证**：定向 `npx vitest run src/renderer/src/components/BackgroundRail.test.tsx src/renderer/src/components/BackgroundRail.xagent.test.tsx src/renderer/src/components/RailAlignment.test.tsx mobile/src/components/BackgroundRailPill.test.tsx test/conformance/rails.conformance.test.ts` → **5 文件 90 例全绿**（`BackgroundRail.test.tsx` 13 / `BackgroundRailPill.test.tsx` 33 / `RailAlignment` 13 / `rails.conformance` 23 / `BackgroundRail.xagent` 8；新增断言：收起态主行含当前任务标题与 `[data-rail-metrics]`、展开态主行标题与指标列双双缺席而 `后台任务 (2)` 在位、再次收起恢复；有待回传按钮时展开仍保留 `回传结果 (N)` 入口并隐藏单任务标题）；`npm run typecheck` 四段 exit 0；改动 4 文件 `oxlint` 0/0。按契约 417 **未跑全量**。

**待用户实测**：双端各跑 2 个以上后台任务 —— 收起态主行显示 `后台任务 (N)` + 当前任务标题 + `N 事件 / 耗时`；展开后主行只剩 `后台任务 (N)`（有待回传时保留 `回传结果 (N)`）与折叠箭头，标题与耗时只在下方列表；再次收起恢复。

**行为口诀**：**「列表已经说了的，标题栏不再重复；展开只报态势与数量，收起才报当前任务」**。

## 十八、后台任务「有提示无 rail」二次根治：宿主台账与引擎台账分源（2026-11-28，功能设计遗漏收口，契约 502 补写）

用户先后附两张对照截图：`子代理完成后中断原因` 会话里，agy 原生子代理卡（`Adversarial Code Reviewer`，`background: true`）在输入框上方正常显示「后台任务 · Adversarial Code Reviewer」且可展开；`Agy引擎子代理过程丢失` 会话里输入框同样提示「后台任务运行中（可继续输入）」，输入框上方却**整条 rail 消失**。

**现场取证（两张截图的差异点）**：正常显示的会话 XAgent 派发 **0 次**，事故会话派发 **3 次**（`xa_3e4671ec4be6` / `xa_820a3559bea7` / `xa_150cae142aeb`）；两个会话都有处于 `in_progress` + `content.background: true` 的原生子代理卡（事故会话那张距消息尾部更近）。同一条子代理在正文卡上可见、在 rail 上不可见，差别只在「这个会话跑没跑过 XAgent」。

**判据：两处功能设计遗漏收口**（不是纯代码 bug）：

1. **台账「权威」只有「有 / 无」两档，未区分写入者** —— §十五 把 counts-only 兜底收窄为「仅在引擎没有任务级台账时成立」，判据落在 `structuralRevision > 0`。但 XAgent 以 `owner: 'host'` 往**同一个**会话注册表写任务（`src/main/xagent/projections.ts`），把 `structuralRevision` 永久推高；宿主任务结算后 5 s 被惰性剪枝，快照变成 `tasks: []`，投影端仍按「有台账」下发 `backgroundTasks: []`（权威空数组）—— 双端 rail 于是既跳过消息派生、又关掉 counts-only 兜底，违反契约 502。属「宿主与引擎是两类写入者」这一维在设计时漏了，连带影响所有只发计数的引擎（claude / codex / opencode）：只要会话跑过一次 XAgent，counts-only 兜底就被终生屏蔽。
2. **普通 `invoke_subagent` 没有镜像进台账** —— 契约 419/502/506 要求有精确生命周期帧的引擎把登记 / 结算镜像成 `background.task.*`；agy 当时只给 Swarm worker 镜像（`detail.agentType = swarm-worker`），普通原生子代理全靠 rail 的消息派生兜着。台账一旦被宿主「激活」，这条唯一可视通路就被切断，而正文卡上的 `content.background: true` 仍在 ⇒ 「有提示、无 rail」。

**落地（五层）**：

1. **注册表（`src/main/engine/backgroundTaskRegistry.ts` / `src/shared/backgroundTask.ts`）** —— 快照新增 `engineStructuralRevision`：只在 `owner !== 'host'` 的任务发生**结构变化**（新增 / 状态翻转 / 结算 / `markLost` / 真正移除引擎任务）时递增，`reset({ keepHost: true })` 仅在确实删掉引擎任务时递增；新增 `hasEngineBackgroundTaskLedger(snapshot)` 单一判据，兼容缺字段的旧快照与单测夹具（非空且全部 `owner: 'host'` 视为无引擎台账）。
2. **跨端投影（`src/shared/sessionRuntimeSelect.ts` / `src/shared/remote.ts` / `mobile/src/rpc/protocol.ts`）** —— 引擎台账存在 ⇒ `backgroundTasks` 原样（空数组 = 权威「没有任务」）；仅宿主任务在跑 ⇒ 下发宿主任务并显式带 `hasEngineBackgroundLedger: false`；宿主任务已剪枝且引擎从未写过 ⇒ 退回 `backgroundTasks: undefined`，恢复无台账引擎的消息派生与计数兜底（契约 502）。
3. **双端 rail（`src/renderer/src/components/BackgroundRail.tsx` / `mobile/src/components/BackgroundRailPill.tsx` / `mobile/src/pages/SessionPage.tsx`）** —— 判据统一走 `hasEngineLedger`：为真时以原生台账为准（可见列表为空即「没有通用后台任务」，不出不可展开的死行条）；为假或无台账时把宿主原生活动项与消息派生引擎项**合并**展示，两者皆空才按计数出 counts-only 兜底。手机端 `hasVisibleBackgroundRail` / `useBackgroundRailVisible` 与行条本体同源，`SessionPage` 的 `railSlots.active` 直传 `runtime.hasEngineBackgroundLedger`。`src/shared/backgroundRailState.ts` 的消息派生**排除 `toolName === 'xagent'`**，避免同一宿主任务既走原生投影又走派生双份展示。
4. **平行镜像（`src/main/engine/antigravity/antigravitySubagentController.ts` / `antigravitySubagentLifecycle.ts`）** —— 普通 `invoke_subagent` 与 Swarm 成员一样实时镜像进台账：`subagentDetailKey(callId, wave)` 产出稳定主键 `subagent:<callId>`（第 2+ 波带 `#wave:<N>`，避开终态粘滞），`kind: 'subagent'` / `source: 'engine'` / `detail.agentType` 取真实类型（普通子代理回落 `subagent`，与 `swarm-worker` 严格区分，不被 `countRunningSwarmTasks` 误计入 Swarm 成员），`link.toolCallId` 指回派发卡；空回执占位 → 迟到绑定 → 完成 / 失败 / 取消逐点 `background.task.upsert` / `settled`，同一主键不重复、取消不留 5 s 幽灵终态。
5. **点击定位（双端）** —— 台账只带 `link.toolCallId` 时，行条从会话消息反查 `kind === 'tool_call' && toolCallId` 的消息 id 再滚动定位（桌面 `resolveLocateMessageId`、手机 `buildToolCallMessageIdMap`），不再出现「子代理行点不开」。

**验证**：

- 本对话收尾（末笔改动后）定向 `npx vitest run` **16 文件 / 366 例全绿**（`backgroundTaskRegistry`、`remoteService.backgroundTasks`、`backgroundRailState`、`backgroundRailView`、`BackgroundRail`、`BackgroundRailPill`、Antigravity 转录 / 续传 / 子代理 / Swarm、`antigravity.replay` 快照回放等）；收尾复核在当前 HEAD 复跑 `backgroundTaskRegistry` + `remoteService.backgroundTasks` + `backgroundRailState` + 双端 rail 5 文件 **90 例**与 Antigravity 三套件 **140 例**全绿（首次并发满载跑时 1 例时序用例抖动，复跑通过）。
- `npm run typecheck` 四段 exit 0（含全链静态守卫）；本对话 23 个改动文件 `oxlint` 0 error（warning 只出现在 `src/shared/remote.ts` 的既有导入行，非本对话新增）；`engine-compatibility-guard` 本对话文件零新增违规；`arch-budget-guard` 零新增（`antigravityTranscriptWatch.ts` 拆出 `antigravityTurnWindowBoundary.ts` 后回到 400 分支预算内）。按契约 417 **未跑全量**。
- `test/snapshots/antigravity/subagent/expected.json` 按新行为刷新并逐条核对：普通子代理用例新增 `background.task.upsert` 与 `background.task.reset` 两类帧，其余事件序与消息折叠零变化。

**同轮纯代码缺陷（未硬写为功能点）**：回合同一轮内多波次「空工具 `PLANNER_RESPONSE` → 子代理 `SYSTEM_MESSAGE` → 后续 `PLANNER_RESPONSE`」时，窗口扫描按「终结 `PLANNER` 后一律截断」误判同回合中段通知；回合刚结束、下一轮 prompt 在 350 ms 尾随轮询前抢跑时，`prompt()` 直接跳游标把未消费的完成通知永久跳过（`bg.alive` 与卡片 `in_progress` 双双悬挂）。修法：窗口边界改由 ACP 本回合实际交付证据（`turnTextNonWsLen` / `textTail` / `toolCallCount`）判定已确认边界（`resolveAcpConfirmedEndIndex` / `shouldBreakTurnWindowScan`），并在发新 prompt 跳游标前同步 `flushPendingTranscriptNotificationsBeforePrompt()`（`drainUnreadTailSteps` + `flushUnreadBackgroundSteps`，一律 `expectContinuation: false`，契约 654）。按黄金判据属纯代码缺陷，已合并登记 `BP-ENG-033`。

**待用户实测**：

1. 同一 agy 会话先跑几次 XAgent（等宿主任务结算、rail 收起）→ 再派一个普通原生子代理：双端 rail 应显示该子代理标题，输入框提示与 rail 同时出现，展开行可展开、点击可定位到正文卡。
2. 子代理完成并收卡后，输入框占位恢复普通文案、`bg.alive` 归零，rail 在 5 s 终态保留窗后退场，不残留「后台任务运行中」。
3. 仅宿主 XAgent 在跑的 claude / codex / opencode 会话：rail 同时显示宿主任务与消息派生的引擎后台卡且不出现 xagent 双份行；XAgent 完全退场后若仍有 `bgPending` 计数，counts-only 行条照旧出现（不再被宿主台账锁死）。

**行为口诀**：**「宿主写的账不算引擎的账 —— 计数要有人解释；引擎有台账才能信空表，子代理派发就得自己入库」**。

## 十九、点击后台任务 rail 定位折叠组内条目：先展开再落位 · 精确高亮 · 打断贴底（2026-11-28，双端功能设计遗漏补齐，新增契约 725）

**背景**：用户问「续跑时，后台任务 rail 里点击该 subagent 卡，能滑动定位到该 subagent 的位置吗？如果之前完成后 subagent 被收进 `Worked for xx s` 的情况呢？」，确认后下令「实施」。旧实现只能滚到「最先命中的元素」：`data-message-ids` 只挂在折叠容器上，折叠着的 `Worked for` / `ToolSummary` / `SnapshotRun` 内部子节点根本不在 DOM 里，于是落点停在包装行；桌面 rail 还自己写了一套 `scrollIntoView`，绕过 `searchHighlight` 通道 —— 不展开、不闪烁、不打断自动贴底（推流会把视口拽回底部）；手机 `WorkedForRow` 只有本地 `open`，没有按目标自动展开，工具摘要与快照组更没接目标信号；目标若落在尾部窗口（`SUBAGENT_TRANSCRIPT_WINDOW` / 工具行窗口 120 条）之外还会被裁掉。

**判据：功能设计遗漏补齐** —— 「定位」有多条入口（全局搜索 / 后台任务 rail / 提问胶囊 / 回合目录），但既有设计只规划了「滚到命中的元素」一条，漏了「目标在折叠组里时先展开、目标在尾部窗口外时先前放、落定后要给本体高亮并接管贴底」。缺了这两步，定位永远只能落在包装层，且高亮随折叠组卸载被吞掉。

**落地**：

- **共享 id 展开（`src/shared/streamItems.ts`）** —— 新增 `streamItemIds` / `renderItemIds` / `findWorkedTargetIndex`，把「一个渲染项包含哪些消息 id」「目标在 `Worked for` 的哪一项里」沉成双端同一份判据；手机 `mobile/src/pages/messageWindow.ts` 的 `renderItemMessageIds` 直接委托 `renderItemIds`。
- **桌面（`BackgroundRail.tsx` / `MessageList.tsx` / `ChatView.tsx` / `stream/ActivityWindow.tsx`）** —— rail 的 `locate(messageId)` 只写 `chatStore.searchHighlight`（`bgLocateNonce` 自增驱动重复点击），仅当本会话 `[data-chat-scroll]` 未挂载（组件单测 / 独立挂载）时才同步 DOM 兜底；`MessageList` 给 `WorkedFor` / `ToolGroup` 容器挂 `data-worked-group` / `data-tool-group`，组内行与嵌套工具组补 `data-msg-id` / `data-message-ids`，`WorkedFor` / `ToolGroup` / `SnapshotRun` 命中 `highlightId` 自动展开（`highlightNonce` 变化可重新展开）；`ChatView` 在本会话滚动容器内消费一次性信号：精确匹配排除组容器（`:not([data-worked-group])…`）、折叠组最多等 8 拍自动展开、240ms 后几何变化再对齐一次、每个节点独立 2s `search-flash` 定时器、落位后 `stick.interrupt()` 打断自动贴底、消费即清、跨会话信号丢弃；`ActivityWindow` 的 `×N` 合并行补 `data-message-ids`，让进行中的合并快照也能命中。
- **手机（`jumpLockSignal.ts` / `useJumpLock.ts` / `TurnStats.tsx` / `ActivityGroup.tsx` / `TailWindow.tsx`）** —— 新增轻量外部订阅 `JumpTarget { messageId, nonce }`（无定位时 `null`，零重渲染，不进入 `RenderItemNode` 的 memo 依赖）；`useJumpLock` 建立 / 取消定位时同步目标，`findJumpNode` 优先取最内层精确命中（`headId` 与合并行同 id 时落内层），`flashJumpNode` 在外层容器升级到内层子卡时平滑移交高亮与定时器；`WorkedForRow` 订阅目标自动展开，目标落在尾部窗口外时用 `TailWindow.revealIndex` 前放到 DOM；`ToolSummary` / `SnapshotRun` 订阅目标自动展开并对组内行挂 `data-msg-id`；`WorkedForRow` 为展开项补 `data-message-ids`（任务链子项、工具组）。
- **过渡期（双端）** —— 命中组内条目时立即置 `summaryOpen` / 取消 220ms `collapsing` 收拢遮罩（否则 `DampedCollapse` 副本会抢占「最后一个匹配」，高亮 20ms 后随卸载消失）；`ActivityGroup` / `ToolGroup` 根结构统一为「摘要 + 可选收拢层」，收拢结束时不再把根从 `Fragment` 换成裸摘要导致整树重挂、闪烁丢失。

**验证**：收尾 `npm run typecheck` 四段 exit 0（含全链静态守卫）、白名单 `oxlint --type-aware` 0 error；定向 34 文件 / 828 例全绿（`ChatView.workedLocate`、`BackgroundRail`、`SessionPage.searchHighlight`、`MessageList.thinkingFold` / `toolProgress`、`BackgroundRailPill`、`TurnParts.*`、`transcriptCrossEnd.parity` 等）；文档回合复跑 `ChatView.workedLocate` 7 例 + `BackgroundRail` 13 例 + 手机 `SessionPage.searchHighlight` 5 例（含 220ms 过渡期、越窗口、`ToolSummary` 内快照、`ActivityWindow` 首项同 id）+ 延迟正文 18 例 + `messageFold` 78 例，**5 文件 / 121 例全绿**。按契约 417 **未跑全量**。

**待用户实测**：① 子代理完成后被收进单层 / 多层 `Worked for`（或落在工具组、`SnapshotRun ×N`、进行中的活动窗里）→ 双端从后台任务 rail 点该条：折叠组逐层展开、视口居中到卡片本体并闪烁 2s，主会话仍在推流也不会被拽回底部；② 手机端即使卡片在更早历史分页或超出组内 120 条窗口也能加载并展开落位；③ 搜索命中折叠组内第 2 条以后同样展开落位（同一条通道）。

**行为口诀**：**「折叠里的节点要先见天日再落位 —— 滚到包装行只算半程，闪到本体、且别让推流把视口拽回底部」**。
