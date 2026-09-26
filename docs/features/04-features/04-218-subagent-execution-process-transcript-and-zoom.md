# 4.218 子代理执行过程转录流采集与双端对话视图渲染（TaskCard 全保真转录 · buildStream/foldFinishedTurns 统一管线复用 · 桌面就地展开加全屏模态 · 移动端贴底大抽屉 · 契约 150）

## 1. 概述与设计背景

在 CyberSlots 桌面与移动端中，主代理模型可通过子代理机制（如 Claude `Task`/`Agent` 工具、Kimi `Agent` 工具、Codex `spawn_agent` 协作多代理、OpenCode `task` 工具、OMP `task` 工具）将复杂工程任务委派给独立的子代理并发或异步执行。

长期以来，子代理在会话界面中仅以极小的任务卡片（`TaskCard`）呈现：
1. **内容严重截断压缩**：卡片内部仅有一行经过 300ms 节流的单行进度（`progress.line`，如 `正在读取 xxx`）、末尾几行简略日志（`tail`），以及截断到 120~300 字符的简易事件点（`events`）；
2. **核心执行信息全量丢失**：子代理内部的模型思考过程（`thinking`）、详细正文叙述、工具调用的完整入参，以及**工具执行的真实输出结果**（如代码查找结果、命令执行回执、文件阅读详情），在各引擎适配层中均被视为“卡内噪音”直接过滤丢弃；
3. **无法获知执行细节**：用户无法像查看主对话那样，了解子代理到底经过了哪些思考步骤、调用了哪些工具、查看了哪些文件，认知体验处于“黑盒等待”状态。

经底层源码审计与实测排查，除 OMP 引擎当前的 ACP 传输协议未暴露子代理流之外，**Kimi、Claude、Codex、OpenCode 四大开源与商业引擎在协议层均已完整下发了子代理的完整执行事件流**，只因既有适配层缺乏对话视图承载机制而主动将其截断。

本项重构全面建立子代理执行过程转录流（Subagent Transcript）数据模型与采集链路，在保持卡片折叠态轻量紧凑的前提下，双端复用既有的对话消息流渲染管线（`buildStream` / `foldFinishedTurns` / `MessageItem` / `TurnParts`），实现子代理展开后**像主对话一样优雅呈现完整思考过程、工具组折叠、命令与文件查看、最终结论**的完整交互体验。

---

## 2. 根因分析与判据结论

### 2.1 根因剖析

1. **适配层主动降级与丢弃**：
   - **Kimi KAP**：服务端通过 WebSocket 将每个 agent 的每个事件（`assistant.delta`、`thinking.delta`、带参数的 `tool.call.started`、带输出的 `tool.result`）打上 `agentId` 完整下发。旧实现 `KimiKapAdapter.onSubagentStream` 将正文截取最后一行，并将 `tool.result` 明确注释为“其余不进卡 — 噪音”整条丢弃；
   - **Claude Code**：在 `--forward-subagent-text` 开启下，CLI 完整转发子代理的 `assistant` 和 `user` 消息（携带 `parent_tool_use_id`）。旧实现 `ClaudeAdapter.pushSubagentLine` 将工具入参粗暴截断为 300 字符，工具结果截断为 120/300 字符，并丢弃思考全文；
   - **Codex**：app-server 在同一 JSON-RPC 连接上按子 `threadId` 持续推送子线程的 `item/agentMessage/delta`、`item/reasoning/*Delta` 与 `item/started`。旧实现将正文截取为 4000 字符滚动缓冲取末行，且 `onSubagentNotification` 在 `default` 分支直接忽略了携带完整命令输出（`aggregatedOutput`）的 `item/completed`；
   - **OpenCode**：`task` 工具创建了带 `parentID` 的子会话（`sessionId` 存在父卡 metadata 中），全量 part 持续在 `/event` SSE 中广播。但因 `OpencodeEventHub.dispatch` 仅按单个主会话 ID 路由监听，子会话事件在 hub 层因“无监听器”被静默丢弃。
2. **缺乏对话视图数据载体与渲染管线**：
   - 既有 `ToolCallContent.progress` 仅设计了 `line`、`tail` 与仅含简单标题的 `events: SubagentProgressEvent[]`，结构上无法承载带有入参、输出与状态配对的完整对话流；
   - 渲染层 `TaskCard` 仅平铺预格式化文本，未复用主对话成熟的思考块折叠、探索/命令分组（`ToolGroup`）、文件行与命令卡片（`ToolLine` / `ShellCard`）渲染机制。

### 2.2 判据结论：功能设计升级与数据链路补齐

本项变更属于**功能设计升级与全保真数据链路补齐**：
- 系统原设计仅将子代理定位为轻量后台作业（单行进度反馈），随着多代理深度协作演进，用户亟需审查子代理的完整决策链条与执行产物；
- 通过补齐四大引擎的采集面、打通全链路转录数据管道，并在双端建立同构渲染与大窗交互，彻底消除子代理黑盒问题。

---

## 3. 关键实现细节

### 3.1 跨端统一转录数据模型与转换器（`src/shared/types.ts` & `src/shared/subagentTranscript.ts`）

1. **增量转录条目契约 `SubagentTranscriptEntry`**：
   在 `src/shared/types.ts` 中定义轻量增量条目，字段与 `UnifiedMessage` 最小渲染子集严格对齐：
   ```ts
   export interface SubagentTranscriptEntry {
     seq: number;
     kind: 'text' | 'think' | 'tool_call' | 'tool_result';
     text?: string;
     input?: string;
     output?: string;
     toolCallId?: string;
     toolKind?: string;
     ok?: boolean;
     ts: number;
   }
   ```
   - `seq`：单调递增序号，作为条目身份键；
   - `ToolCallContent.progress.transcript`：挂载增量转录数组。
2. **纯函数消息流转换器 `buildTranscriptMessages`**：
   在 `src/shared/subagentTranscript.ts` 中实现纯逻辑转换器（零平台/DOM 依赖，符合项目 R2 规范）：
   - **整段单 Turn 契约**：将子代理整段执行视为单个逻辑回合（`turnId: 0`）。进行中不封 `turn_end`（保持实时展开可见）；仅当卡片终态（`opts.closed = true`）时在尾部追加 `turn_end`，使 `@shared/turnFold` 的 `foldFinishedTurns` 能将已结束过程收敛折叠为一行 `Worked for Xs`，彻底杜绝逐 step 折出 N 行冗余折叠条的视觉噪音；
   - **工具条目 `kind` 恒定 `tool_call` 契约**：工具条目（无论引擎是自足式回填 output 还是分离式发送 `tool_result`）在转换后必须恒定保持 `kind: 'tool_call'`，状态由 `ok` 与 `output` 决定（有 output 即 `completed`/`failed`），输出内容存入 `content.text`；严禁改写其 kind 导致下游按 kind 分派时丢失工具名退化为无名卡；
   - **连续文本合并**：相邻且同为 `text` 或 `think` 的增量块自动合并为同一气泡，遇工具卡时截断分段；
   - **头尾截断保护 `truncateMiddle`**：针对超长工具入参（`SUBAGENT_TRANSCRIPT_ARG_MAX = 2000`）与输出结果（`SUBAGENT_TRANSCRIPT_OUTPUT_MAX = 4000`），采用保留 60% 头部与 40% 尾部的截断算法，兼顾工具入参前置选项与命令输出末尾结论。

### 3.2 引擎适配层全保真转录采集

1. **Kimi KAP（`src/main/engine/kimi/KimiKapAdapter.ts`）**：
   - 扩充 `SubagentView`，维护 `transcript: SubagentTranscriptEntry[]`、`seq`、`openIdx`、`openKind`；
   - `assistant.delta` / `thinking.delta`：紧邻同类型续写累加，切类型递增 `seq` 开新条目；
   - `tool.call.started`：递增 `seq` 追加 `tool_call` 条目，复用 `displayView` 提取规范 `toolKind`，入参经 `truncateMiddle` 保护；
   - `tool.result`：打破旧版静默丢弃逻辑，追加 `tool_result` 条目，携带截断输出与 `ok` 标识；
   - 采用单条变化增量下发（`content: { progress: { transcript: [full] } }`），杜绝全量重发的 $O(n^2)$ IPC 开销。
2. **Claude Code（`src/main/engine/claude/ClaudeAdapter.ts`）**：
   - 扩充 `ClaudeSubagentCard`；
   - `handleStreamEvent`：拦截带 `subagentId` 的 `text_delta` 与 `thinking_delta`，按 seq 累加后下发；
   - `handleMessage`：处理 `assistant` 完整 text/thinking 块；
   - `emitToolUse`：拦截子代理内部工具调用，生成 `tool_call` 条目（携带工具名与 JSON 序列化入参）；
   - `emitToolResult`：拦截子代理工具结果，生成 `tool_result` 条目并透传成功状态。
3. **Codex（`src/main/engine/codex/CodexAdapter.ts`）**：
   - 扩充 `SubagentCard`，引入 `toolAt: Map<string, number>` 维护 item ID 与转录条目下标映射；
   - `onSubagentNotification`：
     - `item/agentMessage/delta` 与 `item/reasoning/*Delta` 转换为转录文本与思考条目；
     - `item/started`（`commandExecution`）：追加 `tool_call` 条目（`toolKind: 'execute'`），入参存命令文本，记录 `toolAt`；
     - `item/completed`：提取 `aggregatedOutput` 与退出码，通过 `fillSubagentTool` 就地更新既有条目的 `output` 与 `ok`，保持 `tool_call` 身份。
4. **OpenCode（`src/main/engine/opencode/OpencodeAdapter.ts`）**：
   - 解决 Hub 单会话路由隔离限制：
     - 在 `onPart` 识别到父 `task` 工具的 `state.metadata.sessionId` 时，自动调用 `openChildCard` 开启父卡，并通过 `this.hub.subscribe(this.opts.cwd, childSessionId, ...)` 动态向共享 Hub 挂载子会话监听器；
     - `onChildPart` 处理子会话内部的 `text`、`reasoning`（通过 `ThinkSplitter` 分流）以及 `tool`（记录 `toolAt` 并于终态回填输出）；
     - 当父 `task` 工具达到 `completed` 或 `error` 终态，或适配器 `dispose()` 时，集中解绑子会话订阅并清空台账，杜绝长期驻留泄露。
5. **OMP（`src/main/engine/omp/OmpAdapter.ts`）**：
   - 经实测排查，OMP 的 ACP 传输分支在创建时未挂载 `subagentEventBus`，且 ACP 协议未提供子代理转录桥；按架构决策本轮不引入侵入式磁盘 JSONL tail 机制，保持既有行为。

### 3.3 状态管理与远程投影契约

1. **渲染层合并与幂等替换（`src/renderer/src/store/chatStore.ts`）**：
   - 在 `mergeToolContent` 中新增 `mergeSubagentTranscript(prev, next)`；
   - 放弃易受乱序/丢帧破坏的增量拼接逻辑，采用**按 `seq` 整体替换**语义：适配层每次下发条目当前的最新完整文本，渲染层按 `seq` 检索并直接覆盖，抗丢帧且重发幂等；
   - 施加 `SUBAGENT_TRANSCRIPT_MAX = 400` 环形上限，防止长会话导致持久化 JSON 膨胀。
2. **移动端远程 WebSocket 投影降级（`src/main/remote/settingsProjection.ts`）**：
   - `toRemoteTaskView` 中引入转录截断矩阵：
     - 条目数截取最近 `TRANSCRIPT_REMOTE_MAX = 120` 条；
     - 单条文本截断至 4096 字符，入参截断至 1024 字符，输出截断至 4096 字符；
   - 同步更新 `src/shared/remote.ts` 与 `mobile/src/rpc/protocol.ts` 中的 `RemoteTranscriptEntry` 接口定义。

### 3.4 双端视图重塑与大窗阅读体验

1. **折叠态绝对同构契约**：
   - 未展开状态下，卡片维持完全一致的紧凑结构：左侧 Bot 图标（执行态配合微型星轨公转动效）、标题、模型徽标、**执行态微标**（运行中金色「后台」（词面不含「运行中」，运行态由星轨公转承载）；引擎无逐子任务终态事件时灰色「已派发 · 不再跟踪」，**结束即清标、不留痕**；判据单一实现见 `@shared/taskExecBadge`，契约 212）、Failed/Canceled 标签、右侧展开箭头，以及进行态单行进度条；
   - 过程流与收卡结果摘要**严格封闭在折叠区内部**，未展开时卡外绝对不泄漏任何正文或摘要内容。
   - **子代理任务书捕获与兜底（2026-09-22 追加）**：Codex 异步 `spawn_agent` 的 `collabAgentToolCall` **实测不带 prompt**
（最近 120 个会话里 52 张异步子代理卡 0 张有任务书；同步 `Agent` 调用 63/75 有，因为走普通工具调用入参），
故适配层新增两条兜底：① **子线程 user 消息**（= 派发书原文，取「开工前最后一条」——fork 型派发会重放父会话历史，
开工后到达的 user 消息一律冻结不得覆写）；② `thread/started.preview`（引擎按线程首条输入生成的摘要，**必然不完整**
→ 挂上并如实标「内容已截断」，真任务书到达后覆盖）。未知形态一律不挂（宁缺勿造）。**收卡时仍为空 → 显式中性占位**：终态帧带 `taskPromptMissing`，
卡面展开区渲染「引擎未下发任务书（本次派发未回传任务书原文）」（双端同键同文案），
并把该标记纳入 `hasDetail`（否则「只有占位」的卡展不开、占位不可达）；绝不猜内容、不塞假任务书。

**卡头元数据来源诚实契约（2026-09-22 追加）**：`ToolCallContent.subagent.modelSource` 三态：`engine`（引擎自报权威值：Claude 的 `tool_use_result.resolvedModel`、Codex `collabAgentToolCall.model`）/ `inherited`（引擎未回报：Codex 未指定模型的 fork/新线程**按**语义继承父模型，适配层以当前主模型兜底并标记来源）/ `configured`（引擎未回报但该子代理绑定了角色，且本应用为此角色配过模型 —— Codex 的 `agents.<role>` 角色模型：比「继承主模型」更准，仍非实测）；**推断值一律以 `≈ ` 前缀 + 弱化色 + Tip 提示渲染，严禁与自报值同形** —— 收口的是「Codex 子代理卡模型徽标整片空白」与「空白被误读为没有模型」两个认知缺口。类别徽标只认引擎事实：Claude 取 `agentType`（引擎侧真实 agent 名，如 `Explore`，且引擎内置台账优先于别家同 slug 角色，避免 `Explore` 被显示成 OpenCode 的 `explore`），Codex 取子线程 `thread/started` 的 `agentRole`（无角色即无徽标，绝不编造类别）。**配置值 ↔ 实际值同屏对账**：适配器在本应用确实为该角色钉过模型时随帧带 `configured`（配置值）与 `drift`（实际值被引擎/网关改写）；卡面对漂移值渲染 `⚠ 配置 → 实际`（弱化警示色 + 提示，双端同口径），正常值不加噪声 —— 卡上第一眼就能看到「我配的」与「实际跑的」是否一致，明细另落兼容性审计 `model-drift`。
2. **桌面端双模阅读（`src/renderer/src/components/SubagentTranscript.tsx` & `MessageItem.tsx`）**：
   - **就地内嵌展开 `SubagentTranscript`**：复用既有 `Collapsible`，展开后渲染 `SubagentTranscriptBody`（默认限高 320px，启用静默滚动与贴底跟随）；
   - **全屏只读模态 `SubagentTranscriptModal`**：标题行右侧配置 `⤢` 放大按钮（仅当存在转录时浮现，带 Tip 提示），点击唤起居中大弹窗（复刻 `LaneZoom` 交互：Esc / 遮罩点击 / 右上角叉号关闭，支持无界纵向滚动全屏阅读）；
   - 渲染出口复用：思考块映射为 `ThinkingBlock`，工具分组映射为单行摘要手风琴，命令执行映射为 `ShellCard`，其余工具映射为 `ToolLine`，正文映射为 `ReactMarkdown` + `MdFenceScope`。
3. **移动端双模阅读（`mobile/src/components/SubagentTranscript.tsx` & `TurnParts.tsx`）**：
   - **就地内嵌展开**：在 `TurnParts.tsx` 的 `TaskCard` 中渲染 `SubagentTranscript`（限高 260px）；
   - **贴底大抽屉 `SubagentTranscriptSheet`**：标题行重构为 Flex 布局，右侧挂载 13px `Ic name="maximize"` 放大入口，点击展开 `h-[82vh]` 贴底抽屉（复刻 `RaceLaneSheet` 规范：`dismissable: false`，通过 `useBackIntercept` 绑定物理返回键安全退出）；
   - 渲染出口映射：消息流通过 `buildMobileTranscriptItems` 映射为 `MobileItem[]`，无缝对接 `StreamItems` 与 `TurnParts` 原生叶子组件。
4. **多语言词条补齐**：
   - 桌面 `src/renderer/src/i18n/domains/misc.ts` 与移动端 `mobile/src/i18n/{zh,en,types}.ts` 补齐 `subagentExpand`（放大查看执行过程）双语词条。
   - 工具组摘要行（`Ran N commands` / `Explored N files · M searches`）刻意**不进 i18n**：它是与主对话正文 `ToolGroup`（桌 `MessageList.tsx`、手机 `TurnParts.tsx`）逐字同口径的英文行为标注，两端一律英文、不随界面语言变化，与工具名/code 同类处理。原先仅用于子代理转录的 `subagentExplored`（探索了 {n} 项）、`subagentRan`（运行了 {n} 条命令）两条中文词条已删除 —— 摘要改由上述同口径算法生成（只数工具卡、explore 拆 files/searches、复数随数量走）。

---

## 4. 验证与回归覆盖

1. **转换器与流构建烟测（`scripts/smoke-subagent-transcript.mjs`）**：
   真实打包 `src/shared/subagentTranscript.ts` 与 `src/shared/turnFold.ts` 源码直跑，覆盖 12 项端到端契约断言，全部通过（12/12 PASS）：
   - ① 分离式（Kimi/Claude）tool_call 与 tool_result 配对成单卡、回填输出并落 completed、正文不碎；
   - ② 自足式（Codex/OpenCode）工具条目成卡即终态、输出可见；
   - ③ 相邻同类文本合并为单条气泡；
   - ④ 工具调用精准打断正文续写；
   - ⑤ `closed: false` 保持全展开，`closed: true` 精准折叠出 `Worked for` 摘要行；
   - ⑥ 超长文本头尾双向截断。
2. **移动端组件状态机测试（`mobile/src/components/TurnParts.taskCard.test.tsx`）**：
   在 JSDOM 真实渲染环境中验证 6 项交互断言，全部通过（6/6 PASS）：
   - 折叠态仅有标题与进度行，过程流与摘要绝不泄漏；
   - 终态折叠态收卡摘要不外泄；
   - 放大入口仅在有转录时浮现，旧数据零变化；
   - 展开态过程流正常渲染，旧 events 摘要行让位；
   - 展开态终态展示收卡摘要；
   - 旧数据无转录平滑回落旧 events 渲染（零回归）。
3. **适配层与投影全量单测**：
   运行 `ClaudeAdapter.test.ts`、`KimiKapAdapter.test.ts`、`CodexAdapter.test.ts`、`settingsProjection.test.ts` 共 154 项测试，全数通过（154/154 PASS）；`src/shared` 全量 37 套件 / 608 项测试 100% 通过；移动端全量 128 套件 / 611 项测试 100% 通过。
4. **真实 Chromium 交互与视觉确认**：
   在 Headless Chromium 中加载真实构建产物 CSS 验证：
   - 运行中折叠态仅渲染标题行与进度条（文本长度仅 26 字符，无多余内容）；
   - 终态折叠态仅渲染标题行，无摘要泄漏；
   - 点击展开后完整渲染思考块、正文气泡、探索/命令组摘要行；
   - 点击探索组展开，真实展示工具调用行及 `export class SessionManager` 真实内容；
   - 切换 `closed: true` 即刻折叠为 `Worked for 0s`，最终结论保持可见；
   - ⤢ 按钮点击弹出全屏模态，按 Esc 键平滑退出。
5. **规范与语法守卫**：
   - `node scripts/hooks-guard.mjs` 扫描 505 个文件通过（成功拦截并修复 1 处条件 hook 隐患）；
   - `node scripts/check-reuse.mjs` 扫描 879 个文件通过（R1/R2 共享纯净性完全达标）；
   - `npx tsc --noEmit -p tsconfig.web.json` 与 `mobile/tsconfig.json` 类型检查 100% 干净。

---

## 5. 研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md` 沉淀第 150 条强制契约：
- **子代理执行过程转录流与双端对话视图渲染契约（强制）**：子代理卡片（`TaskCard`）展开查看过程流必须全量复用 `@shared/subagentTranscript` 与主对话流渲染管线（`buildStream`/`foldFinishedTurns`/`StreamItems`）；整段子代理执行严格归属单一逻辑回合（`turnId: 0`），进行中保持展开，终态方可封闭 `turn_end` 折叠为 `Worked for Xs`；条目身份由 `seq` 承载并按最新全文整体替换（幂等抗丢帧）；工具条目 `kind` 必须恒定保持 `tool_call`（结果就地回填 `output` 与 `ok`，严禁改写 kind 导致工具名解绑）；折叠态必须与旧版完全同构（标题行、星轨、进度行不变，转录与收卡摘要严禁泄漏至卡外，折叠区内仅终态且展开时才展示结论）；双端大窗交互统一收敛为桌面卡内限高内滚加 ⤢ 全屏模态（`SubagentTranscriptModal`）、移动端内嵌限高加 ⤢ 贴底大抽屉（`SubagentTranscriptSheet`，`h-[82vh]` 配 `useBackIntercept`）。

---

## 6. 跨引擎采集链路加固与审核收口（2026-09-17）

本节记录上线后一次外部审核的核对结论与修复：确认并收口 2 处实现缺陷（OpenCode 子会话转录恒空、Claude 子代理正文双通道双显风险）与 4 项功能设计遗漏（进度行冲空、转录 O(n²) 放大、子会话订阅无终态释放、双端 UI 与文案错位）。逐条核对均以真实代码 + 引擎二进制内协议 schema 为准，未采信审核结论中不成立的部分（例如「OpenCode 转录事件冲空进度行」——OpenCode 原本根本没有进度行来源，属补齐而非冲空）。

### 6.1 OpenCode 子会话转录恒空根治（实现缺陷）

- **根因**：`OpencodeEventHub.dispatch` 严格按 `properties.sessionID` 分发（随包分发的 opencode 二进制内 zod schema 实证：`message.updated` = `{sessionID, info}`、`message.part.updated` = `{sessionID, part, time}`），子会话事件**只**进子会话 listener；而适配层只在父 listener 登记消息角色 → 角色表恒空 → 子会话 part 被 `role !== 'assistant'` 全量丢弃。父 listener 里那段 `childOf` 分支实为死代码。
- **改法**（`src/main/engine/opencode/OpencodeAdapter.ts`）：子 listener 内登记 `message.updated` 的角色（只记角色，不跑父回合状态机）；part 过滤改为**只丢确知 `user`** 的（未知角色 fail-open —— 早于订阅的 `message.updated` 不会补发，丢空转录是最坏失败模式）；每个子会话独立持有 `ThinkSplitter`（原与主会话共用同一实例，主/子文本交错会串台）；慢订阅时首个工具快照即终态的情况在同一调用内回填输出（原先建卡即 return，输出永久丢失）。

### 6.2 卡面实时进度行跨引擎保真（设计收口）

- 转录事件原带 `content.progress.line = ''`，而渲染层 `mergeToolContent` 是浅合并 → 卡内实时进度行被冲空（转录事件频率远高于进度行 300ms 节流下发）。
- 现按 kimi 既有口径：卡内缓存最近一条真实进度行（≤160 字符），转录事件随行携带；OpenCode 原本没有任何进度行来源，一并补齐（取子会话最新正文段的末个非空行）。

### 6.3 转录下发尾沿节流与正文封顶（设计遗漏补齐）

- `@shared/subagentTranscript` 新增两个共享原语：`SUBAGENT_TRANSCRIPT_TEXT_MAX`（8KB，头 + … + 尾截断，与工具入参/输出同口径）与 `createTailCoalescer(windowMs, onFlush)`（窗口内合并、尾条必发、支持 `flush`/`cancel`）。
- 四引擎统一接入：text/think 条目封顶；正文续写走 `schedule()`，结构事件（新条目 / 工具结果回填 / 终态）走 `flush()`，卡片销毁走 `cancel()`；`onFlush` 必须现场读回条目当前全文（严禁发调度时快照）。
- **关键顺序陷阱**：结构事件必须**先 flush 旧尾条、再 push 新条目、最后 flush 新条目**；顺序反了会让边界前最后一截正文永久停留在过期版本。
- 效果：30KB 正文经约 1500 个 delta 的下发量，从「每次重发全文」降为「窗口内一次 + 单条上限 8KB」。

### 6.4 子会话订阅生命周期收口（设计遗漏补齐）

- 前台 task 终态本就退订；真正残留的是「后台派发回执」路径（父卡即刻以派发回执收尾、子会话仍在跑）。
- 现以引擎真实信号 `session.idle`（语义同 opencode 自身 ACP `runUntilIdle`：该会话无在途回合）作为子会话终态：先冲刷挂起尾段，再经唯一出口 `releaseChild()` 退订 + 摘账 + 停表，幂等且释放后不再下发（陈旧 listener 由台账守卫拦住）。

### 6.5 Claude 子代理正文双通道防双显（实现缺陷防御）

- `text_delta` / `thinking_delta` 与完整 assistant 块两条路径都会推子代理正文，原实现无等价防护。
- 现按卡记录 `sawTextDelta` / `sawThinkDelta`，见过 delta 即跳过完整块；同时保留「CLI 2.1.x 只发完整块」的兜底（未见 delta 时完整块仍驱动卡内进度行与转录）。

### 6.6 双端 UI 收口

- 桌面 `SubagentTranscriptModal` 接入 `useOverlayTransition(open, MOTION_MODAL)`（遮罩 `overlay-fade-*` + 弹窗 `modal-scale-*`，与同目录兄弟实现同构）与 `useEscClose`，替换原「`if (!open) return null` 硬切 + 裸 `window keydown`」。
- 移动端 `subagentResult` 与任务卡状态机契约「结果 / Result」对齐；更正放大按钮的过期注释（头部 flex 行、与整行展开按钮互为兄弟节点）。

### 6.7 验证与回归覆盖

- **适配层回归**：`ClaudeAdapter.subagentTranscript.test.ts`（5 项）、`CodexAdapter.subagentTranscript.test.ts`（4 项）、`KimiKapAdapter.test.ts`（+3 项）、`OpencodeAdapter.test.ts`（+5 项）。
- **真实 hub 端到端**（`src/main/engine/opencode/OpencodeEventHub.test.ts`，3 项）：以真实 `OpencodeEventHub` + 真实 SSE 帧（非桩）验证「分发 → 子会话订阅 → 角色登记 → part 还原 → 父卡转录」，并在 hub 台账层面确认 `session.idle` 后订阅真实释放、父订阅不受影响 —— 补上审核点名的「适配层采集无自动化覆盖」缺口。
- **变异验证**：逐条把修复回退成缺陷形态确认新测试变红（含把 OpenCode 两处改回旧实现 → 端到端 2/3 失败、路由契约那条仍通过），随后按字节校验还原。
- **全量**：桌面 `vitest run` 379 套件 / 3153 项；移动端 131 套件 / 632 项；`typecheck:node` 与 `tsconfig.web.json` 双清；`scripts/smoke-subagent-transcript.mjs` 21 项全通过；`hooks-guard` / `check-reuse` OK。

### 6.8 规范沉淀

- 契约 154（根目录 `AGENTS.md`）：子会话事件分发与有状态解析器按会话隔离、转录下发长度封顶 + 尾沿节流、增量事件携带卡内当前进度行真值。
## 7. 派发任务书（taskPrompt）首条注入与移动端 StreamPane 架构收口（2026-09-17，详见 §4.242 与契约 189）

1. **全引擎真实派发任务书捕获（`taskPrompt`）**：
   - 定义 `TASK_PROMPT_MAX = 8192`，适配层（Claude / OMP / OpenCode / Kimi ACP & KAP）从真实派发入参提取任务书，挂入 `ToolCallContent.taskPrompt`；
2. **移动端转录首条任务注入防终态吞噬**：
   - `SubagentTranscript.tsx` 的 `buildMobileTranscriptItems` 将 `taskPrompt` 作为首条 `user` 消息（`id: 'st-prompt'`）前置注入，任务终态折叠为 `Worked for Xs` 时，顶层任务书依然完整保真置顶展示；
3. **移动端只读消息流通用视口 `StreamPane` 抽取**：
   - 抽取 `mobile/src/components/StreamPane.tsx`，与赛马泳道（`RaceLaneSheet.tsx`）全面共享流式贴底跟随、上划解锁（距底 > 48px）与 `BackToBottom` 悬浮回底能力，净减 200+ 行重复代码。

## 8. 任务卡分隔线去重与卡内三轴对齐收口（2026-09-26）

用户截图裁决两处：「红色横线处的分隔线多余，去掉」+「任务卡和展开后的竖线，还有下面的思考图标应该对齐」。**判据：分隔线去重属实现缺陷（重叠叠线）、左缘对齐属交互设计遗漏（口径未收口）**，二者合并为一次卡内版式收口。

1. **分隔线同位叠线（双端同缺陷）**：卡头按钮挂 `card-sweep`（底缘 1px 金线，进行态扫描线），其正下方紧邻的在途进度行又挂 `border-t border-line` —— 两条 1px 线落在**相邻像素行**上，观感即「扫描线下面多一条多余的分隔线」。像素实证（用户截图 1316×777）：`y=358` 为 `card-sweep` 金线（`(69,56,26)`→`(92,73,27)` 右向渐亮）、`y=359` 紧贴一条 `border-line` 灰线（`(52,49,46)`）。**改法**：进度行去掉 `border-t`，改由底衬色与卡头分段（桌面 `MessageItem.tsx`、移动端 `TurnParts.tsx` 同步）。
2. **段级 chrome 与容器重复**：`SubagentTranscript` 容器自带 `border-t border-line bg-bg-panel px-3 py-2`，其 `before` 段（任务书）此前走非 `bare` 档，段再叠一层 `border-t` + `px-3` —— 即「双分隔线 + 比过程流多缩进 12px」。**改法**：卡内与全屏模态的 `before` / `after` 两段统一走 `bare` 档；流末结果摘要需要的分隔线由段级 wrapper（`border-t border-line pt-2`）承担，容器那层不重复用于流末。
3. **左缘三轴贯通**：段的 markdown 左缘强调条此前为裸 `border-l-2 border-accent/40 pl-2.5`，与上方 14px 行图标插槽中心差 6px、与过程流行文本差 10px。**改法**：统一为手风琴同款 `ml-[6px] border-l-2 pl-3.5`（2px 边框中心 = 插槽中心 x=7px），同卡展开工具组的手风琴补上漏掉的 `ml-[6px]`（AGENTS.md 第 11 条）。
4. **验证**：Electron 离屏探针（真实编译产物 CSS + 逐类名复刻 DOM，dpr=1）实测三轴残差 —— 强调条中心 vs 行插槽中心 **Δ=0px**、段正文 vs 过程流行文本 **Δ=0px**、进度行 `border-top-width: 0px`；把标记回退成修复前形态，探针即报「仍带 border-t」+ 中心差 **−6px** + 文本差 **−10px**（可失败性自检通过）。回归锚点 6 条（`SubagentTranscript.window.test.tsx` 4 条 + `MessageItem.bgWait.test.tsx` 1 条 + `TurnParts.taskCard.test.tsx` 1 条），逐条回退实现均能变红；绑定 7 文件 **117 例** 全绿、`src/renderer/src` 全量 **137 文件 / 916 例** 全绿，`typecheck:web`（含 hooks-guard / check-reuse / ui-guard）零错误。

> [← 返回功能索引](../index.md)
