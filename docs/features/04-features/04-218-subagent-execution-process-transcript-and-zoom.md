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
   - **正文不计大小全文（2026-09-23 去截断，2026-09-27 文档同步）**：工具入参 / 输出与正文条目**一律全文**，数据层不存在任何内容刀口；`truncateMiddle` **保留但仓内已无生产消费方**（刻意不删：显示层将来做折叠/预览时唯一该复用的实现；工具卡标题的 `TITLE_MAX` 是另一处独立的显示层刀口），严禁再用于 IR 正文 / 任务书 / 子代理结果（旧口径的 `SUBAGENT_TRANSCRIPT_ARG_MAX = 2000` / `SUBAGENT_TRANSCRIPT_OUTPUT_MAX = 4000` 已随全部截断常量一并删除，`engineParity` 的 `deny.local-transcript-caps` 负责拦复活）。

### 3.2 引擎适配层全保真转录采集

1. **Kimi KAP（`src/main/engine/kimi/KimiKapAdapter.ts`）**：
   - 扩充 `SubagentView`，维护 `transcript: SubagentTranscriptEntry[]`、`seq`、`openIdx`、`openKind`；
   - `assistant.delta` / `thinking.delta`：紧邻同类型续写累加，切类型递增 `seq` 开新条目；
   - `tool.call.started`：递增 `seq` 追加 `tool_call` 条目，复用 `displayView` 提取规范 `toolKind`，入参**全文**落条目；
   - `tool.result`：打破旧版静默丢弃逻辑，追加 `tool_result` 条目，携带**全文输出**与 `ok` 标识；
   - 采用单条变化增量下发（`content: { progress: { transcript: [full] } }`），杜绝全量重发的 $O(n^2)$ IPC 开销。
2. **Claude Code（`src/main/engine/claude/ClaudeAdapter.ts`）**：
   - 扩充 `ClaudeSubagentCard`；
   - `handleStreamEvent`：拦截带 `subagentId` 的 `text_delta` 与 `thinking_delta`，按 seq 累加后下发；
   - `handleMessage`：处理 `assistant` 完整 text/thinking 块；
   - `emitToolUse`：拦截子代理内部工具调用，生成 `tool_call` 条目（携带工具名与 JSON 序列化入参）；
   - `emitToolResult`：拦截子代理工具结果，生成 `tool_result` 条目并透传成功状态。
3. **Codex（`src/main/engine/codex/CodexAdapter.ts`）**：
   - 扩充 `SubagentCard`（**2026-09-20 公共件抽取后，原 `toolAt` item 下标映射已移除**，改由共享件 `SubagentStream` 按 `toolCallId` 命中）；
   - `onSubagentNotification`：
     - `item/agentMessage/delta` 与 `item/reasoning/*Delta` 转换为转录文本与思考条目；
     - `item/started`（`commandExecution`）：追加 `tool_call` 条目（`toolKind: 'execute'`），入参存命令文本；
     - `item/completed`：提取 `aggregatedOutput` 与退出码，通过 `stream.patchTool` 就地更新既有条目的 `output` 与 `ok`，保持 `tool_call` 身份。
4. **OpenCode（`src/main/engine/opencode/OpencodeAdapter.ts`）**：
   - 解决 Hub 单会话路由隔离限制：
     - 在 `onPart` 识别到父 `task` 工具的 `state.metadata.sessionId` 时，自动调用 `openChildCard` 开启父卡，并经 `subscribeChild(childId, callId)`（内部即 `this.hub.subscribe`）动态向共享 Hub 挂载子会话监听器；
     - `onChildSse` → `onChildPart` 处理子会话内部的 `text`、`reasoning`（通过 `ThinkSplitter` 分流）以及 `tool`（part 级 `partSent` 增量水位，终态回填输出）；
     - 释放（**2026-09-17 收口，见 §6.4**）：子会话终态 = 引擎 `session.idle` → 唯一出口 `releaseChild()`（冲刷尾段 + 退订 + 摘账 + 停表，幂等）；前台 `task` 终态对非后台派发即时释放，**后台派发**保留订阅交由 idle 收摊；适配器 `dispose()` 批量释放，杜绝长期驻留泄露。
5. **OMP（`src/main/engine/omp/OmpAdapter.ts`）**：
   - 经实测排查，OMP 的 ACP 传输分支在创建时未挂载 `subagentEventBus`，且 ACP 协议未提供子代理转录桥；按架构决策本轮不引入侵入式磁盘 JSONL tail 机制，保持既有行为。

### 3.3 状态管理与远程投影契约

1. **渲染层合并与幂等替换（`src/renderer/src/store/chatStore.ts`）**：
   - 新增 `mergeSubagentTranscript(prev, next)`（**2026-09-21 随增量 ops 协议下沉至 `@shared/messageFold`** —— 主进程 `messageStore` 权威折叠，桌面经 `@shared/messageOps` 消费；不再是 chatStore 私有实现）；
   - 放弃易受乱序/丢帧破坏的增量拼接逻辑，采用**按 `seq` 整体替换**语义：适配层每次下发条目当前的最新完整文本，渲染层按 `seq` 检索并直接覆盖，抗丢帧且重发幂等；
   - 环形上限 `SUBAGENT_TRANSCRIPT_MAX`（`src/main/engine/subagentStream.ts`）是**live scrollback 滚动窗口**：整条条目要么在窗口里、要么被整条淘汰，**永不把某条正文切成两半**；2026-09-23 由 400 提到 **2000**（用户原则「能不截断则不截断」），单帧体量增长由中继上限与自适应节流承接。折叠逻辑的唯一实现在 `@shared/messageFold` 的 `mergeSubagentTranscript`（按 `seq` 整体替换 + 该窗口收尾）。
2. **移动端远程 WebSocket 投影：去截断 + 大正文按需下发（`src/main/remote/settingsProjection.ts`，2026-09-23 / 2026-09-26 收口）**：
   - 旧口径的转录截断矩阵（条目数截最近 120、单条文本 4096 / 入参 1024 / 输出 4096）**已整体删除**：按条数与按字数砍内容会让手机端拿不回被砍掉的段（`session.getMessagesTail` 只有尾部窗口，没有向前翻页）。
   - 现口径 = **内容一律全文，只把「传输时机」挪到用户展开时**：终态且超 `REMOTE_BODY_INLINE_MAX = 4096` 的 `detail` / `command` / 过程流三数组（`events` / `tail` / `transcript`）不随帧下发，只带 `detailDeferred` / `commandDeferred` / `eventsDeferred` / `tailDeferred` / `transcriptDeferred` 标记，手机端展开时经 `session.messageBody` 取回（赛马泳道走 `race.messageBody`）。**非终态一律内联**（流式中的卡靠随帧正文直播）；阈值判据**只存在于主进程**，消费端只看 `!!值 || !!标记`，故不存在「两端口径边界」。
   - 条数上限由**上游**的环形窗口（`subagentStream.SUBAGENT_TRANSCRIPT_MAX`）单点承担，投影层不再二次收窄。
   - 同步更新 `src/shared/remote.ts` 与 `mobile/src/rpc/protocol.ts` 中的 `RemoteTranscriptEntry` / `RemoteMessageBody` / `*Deferred` 接口定义。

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

**卡头元数据来源诚实契约（2026-09-22 追加）**：`ToolCallContent.subagent.modelSource` 三态：`engine`（引擎自报权威值：Claude 的 `tool_use_result.resolvedModel`、Codex `collabAgentToolCall.model`、Antigravity 子代理本地 brain 转录的 `PLANNER_RESPONSE.model`）/ `inherited`（引擎未回报：Codex 未指定模型的 fork/新线程**按**语义继承父模型；agy 未指定 `Model` 或传 `inherit` 时按父会话当前模型推算。适配层以当前主模型兜底并标记来源）/ `configured`（引擎未回报但该子代理绑定了角色，且本应用为此角色配过模型 —— Codex 的 `agents.<role>` 角色模型、agy 派发入参显式给出的 `Model`：比「继承主模型」更准，仍非实测）；**推断值一律以 `≈ ` 前缀 + 弱化色 + Tip 提示渲染，严禁与自报值同形**（来源按权威序合并：`engine > configured > inherited`，已有权威值绝不被后续推断帧降级，agy 实例见 §24） —— 收口的是「Codex 子代理卡模型徽标整片空白」与「空白被误读为没有模型」两个认知缺口。类别徽标只认引擎事实：Claude 取 `agentType`（引擎侧真实 agent 名，如 `Explore`，且引擎内置台账优先于别家同 slug 角色，避免 `Explore` 被显示成 OpenCode 的 `explore`），Codex 取子线程 `thread/started` 的 `agentRole`（无角色即无徽标，绝不编造类别）。**配置值 ↔ 实际值同屏对账**：适配器在本应用确实为该角色钉过模型时随帧带 `configured`（配置值）与 `drift`（实际值被引擎/网关改写）；卡面对漂移值渲染 `配置 → 实际`（中性墨色 + 提示，双端同口径；**2026-10-08 收口：此前用弱化警示色 + `⚠`，被用户读成「任务报错」，已去警示色与报警符，见本文件 §20 与契约 378**），正常值不加噪声 —— 卡上第一眼就能看到「我配的」与「实际跑的」是否一致，明细另落兼容性审计 `model-drift`。
**卡面模型徽标显示口径与已知差距（2026-09-28 诊断，未修）**：子代理卡模型徽标直接渲染**引擎上报原文**（`ToolCallContent.subagent.model`；多模型链取 `modelsUsed` 拼接），**不经过** claude 别名展示名映射。而引擎对同一模型存在多种拼写 —— 基础名 / 带 `[1M]`·`[262k]` 等窗口变体标 / 带 provider 前缀（适配器注释实测：同一模型会在 `result.modelUsage` 里以 `k3-256k[1m]` 与 `k3-256k[1M]` 两个键分列）；且实时路径（子代理转发消息 `message.model`，仅空位时写入）与收卡路径（`tool_use_result.resolvedModel`，直接覆盖）取值形状不同，故同一批子代理卡会出现「一张带 `[1M]`、另一张不带」。会话顶栏模型 chip 走另一套口径：槽位 `ANTHROPIC_DEFAULT_<SLOT>_MODEL_NAME` 的展示名（干净名），两处因此不一致。收口方向（待实现；**勿据卡面文案推断模型真实上下文窗口**）：卡面按与统计侧 `normalizeModelName` / `callMatchKey` 同一口径归一（剥 `[...]` 变体标与 provider 前缀；命中别名映射时优先展示名），原文移入悬浮提示。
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
   真实打包 `src/shared/subagentTranscript.ts` 与 `src/shared/turnFold.ts` 源码直跑，覆盖 12 项端到端契约断言，全部通过（12/12 PASS —— **该脚本后经扩项；其中 ⑦ 块仍断言已删除的 8KB 上限，2026-09-23 去截断后实测 19 ok / 3 FAIL，见 §9.6**）：
   - ① 分离式（Kimi/Claude）tool_call 与 tool_result 配对成单卡、回填输出并落 completed、正文不碎；
   - ② 自足式（Codex/OpenCode）工具条目成卡即终态、输出可见；
   - ③ 相邻同类文本合并为单条气泡；
   - ④ 工具调用精准打断正文续写；
   - ⑤ `closed: false` 保持全展开，`closed: true` 精准折叠出 `Worked for` 摘要行；
   - ⑥ 超长文本按**显示层**口径处理（数据层不截断；显示层收缩只由尾部窗口与端内 `max-h-60` 内滚承担 —— 正文不再按字符阈值折叠，见 §9.3 / §28）。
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

### 6.3 转录下发尾沿节流与正文封顶（设计遗漏补齐；**「正文封顶」部分已于 2026-09-23 被 §9 去截断推翻**）

- `@shared/subagentTranscript` 新增 `createTailCoalescer(windowMs, onFlush)`（窗口内合并、尾条必发、支持 `flush`/`cancel`）。**本节当时的正文封顶 `SUBAGENT_TRANSCRIPT_TEXT_MAX`（8KB）已于 2026-09-23 按用户裁定删除**（连同入参 / 输出 / 结果 / 任务书四处上限，见 §9），窗口现为**体积自适应**：每 64KB 涨一档、上限 2s（只调下发频率、绝不丢内容）。
- 四引擎统一接入：正文续写走 `schedule()`，结构事件（新条目 / 工具结果回填 / 终态）走 `flush()`，卡片销毁走 `cancel()`；`onFlush` 必须现场读回条目当前全文（严禁发调度时快照）。
- **关键顺序陷阱**：结构事件必须**先 flush 旧尾条、再 push 新条目、最后 flush 新条目**；顺序反了会让边界前最后一截正文永久停留在过期版本。
- 效果（当时口径）：30KB 正文经约 1500 个 delta 的下发量，从「每次重发全文」降为「窗口内一次」。去截断后进一步改为**条目只存增量 + 单份全文累积**（见 §9 ②），同段流水的条目写入量由 ~353× 正文降到 2× 正文。

### 6.4 子会话订阅生命周期收口（设计遗漏补齐）

- 前台 task 终态本就退订；真正残留的是「后台派发回执」路径（父卡即刻以派发回执收尾、子会话仍在跑）。
- 现以引擎真实信号 `session.idle`（语义同 opencode 自身 ACP `runUntilIdle`：该会话无在途回合）作为子会话终态：先冲刷挂起尾段，再经唯一出口 `releaseChild()` 退订 + 摘账 + 停表，幂等且释放后不再下发（陈旧 listener 由台账守卫拦住）。

### 6.5 Claude 子代理正文双通道防双显（实现缺陷防御）

- `text_delta` / `thinking_delta` 与完整 assistant 块两条路径都会推子代理正文，原实现无等价防护。
- 现按卡记录 `sawTextDelta` / `sawThinkDelta`，见过 delta 即跳过完整块；同时保留「CLI 2.1.x 只发完整块」的兜底（未见 delta 时完整块仍驱动卡内进度行与转录）。

### 6.6 双端 UI 收口

- 桌面 `SubagentTranscriptModal` 接入 `useOverlayTransition(open, MOTION_MODAL)`（遮罩 `overlay-fade-*` + 弹窗 `modal-scale-*`，与同目录兄弟实现同构）与 `useEscClose`，替换原「`if (!open) return null` 硬切 + 裸 `window keydown`」。
- 移动端 `subagentResult` 与任务卡状态机契约对齐（**该词条后定为「结果摘要 / Summary」，桌面 / 移动同源**）；更正放大按钮的过期注释（头部 flex 行、与整行展开按钮互为兄弟节点）。

### 6.7 验证与回归覆盖

- **适配层回归**：`ClaudeAdapter.subagentTranscript.test.ts`（5 项）、`CodexAdapter.subagentTranscript.test.ts`（4 项）、`KimiKapAdapter.test.ts`（+3 项）、`OpencodeAdapter.test.ts`（+5 项）。
- **真实 hub 端到端**（`src/main/engine/opencode/OpencodeEventHub.test.ts`，3 项）：以真实 `OpencodeEventHub` + 真实 SSE 帧（非桩）验证「分发 → 子会话订阅 → 角色登记 → part 还原 → 父卡转录」，并在 hub 台账层面确认 `session.idle` 后订阅真实释放、父订阅不受影响 —— 补上审核点名的「适配层采集无自动化覆盖」缺口。
- **变异验证**：逐条把修复回退成缺陷形态确认新测试变红（含把 OpenCode 两处改回旧实现 → 端到端 2/3 失败、路由契约那条仍通过），随后按字节校验还原。
- **全量**：桌面 `vitest run` 379 套件 / 3153 项；移动端 131 套件 / 632 项；`typecheck:node` 与 `tsconfig.web.json` 双清；`scripts/smoke-subagent-transcript.mjs` 21 项全通过（**该脚本 ⑦ 块未随 2026-09-23 去截断更新，现 19 ok / 3 FAIL，见 §9.6**）；`hooks-guard` / `check-reuse` OK。

### 6.8 规范沉淀

- 契约 154（根目录 `AGENTS.md`）：子会话事件分发与有状态解析器按会话隔离、转录下发**尾沿节流 +（2026-09-23 起）体积自适应窗口**（原「长度封顶」已随去截断删除）、增量事件携带卡内当前进度行真值。
## 7. 派发任务书（taskPrompt）首条注入与移动端 StreamPane 架构收口（2026-09-17，详见 §4.242 与契约 189）

1. **全引擎真实派发任务书捕获（`taskPrompt`）**：
   - 适配层（Claude / OMP / OpenCode / Kimi ACP & KAP）从真实派发入参提取任务书，挂入 `ToolCallContent.taskPrompt`；**上限 `TASK_PROMPT_MAX`（先是 8KB、后放宽到 64KB）已于 2026-09-23 整体删除** —— 任务书现为**全文不计大小**，`taskPromptTruncated` 恒 `false`（`true` 只可能来自引擎侧 preview 兜底）；
2. **移动端转录首条任务注入防终态吞噬**：
   - `SubagentTranscript.tsx` 的 `buildMobileTranscriptItems` 将 `taskPrompt` 作为首条 `user` 消息（`id: 'st-prompt'`）前置注入，任务终态折叠为 `Worked for Xs` 时，顶层任务书依然完整保真置顶展示；
3. **移动端只读消息流通用视口 `StreamPane` 抽取**：
   - 抽取 `mobile/src/components/StreamPane.tsx`，与赛马泳道（`RaceLaneSheet.tsx`）全面共享流式贴底跟随、上划解锁（距底 > 48px）与 `BackToBottom` 悬浮回底能力，净减 200+ 行重复代码。
4. **桌面端同构补齐（2026-09-28 实施，详见 §13）**：
   - 桌面端转录首版只做到「任务书不被终态折叠吞噬」（`before` 插槽 + `SubagentSection` 标签段），形态未跟上契约 189 的字面要求；2026-09-28 已补齐为与移动端同构的**首条 `user` 提问气泡**（`SUBAGENT_PROMPT_ID` 下沉 shared 作双端唯一真源、`UserBubble` 导出 + `readOnly` 档、恒定置顶不占尾部窗口、`useStickToBottom` 初始置顶档），本节下述「移动端」描述同时适用于桌面端。

## 8. 任务卡分隔线去重与卡内三轴对齐收口（2026-09-26）

用户截图裁决两处：「红色横线处的分隔线多余，去掉」+「任务卡和展开后的竖线，还有下面的思考图标应该对齐」。**判据：分隔线去重属实现缺陷（重叠叠线）、左缘对齐属交互设计遗漏（口径未收口）**，二者合并为一次卡内版式收口。

1. **分隔线同位叠线（双端同缺陷）**：卡头按钮挂 `card-sweep`（底缘 1px 金线，进行态扫描线），其正下方紧邻的在途进度行又挂 `border-t border-line` —— 两条 1px 线落在**相邻像素行**上，观感即「扫描线下面多一条多余的分隔线」。像素实证（用户截图 1316×777）：`y=358` 为 `card-sweep` 金线（`(69,56,26)`→`(92,73,27)` 右向渐亮）、`y=359` 紧贴一条 `border-line` 灰线（`(52,49,46)`）。**改法**：进度行去掉 `border-t`，改由底衬色与卡头分段（桌面 `MessageItem.tsx`、移动端 `TurnParts.tsx` 同步）。
2. **段级 chrome 与容器重复**：`SubagentTranscript` 容器自带 `border-t border-line bg-bg-panel px-3 py-2`，其 `before` 段（任务书）此前走非 `bare` 档，段再叠一层 `border-t` + `px-3` —— 即「双分隔线 + 比过程流多缩进 12px」。**改法**：卡内与全屏模态的 `before` / `after` 两段统一走 `bare` 档；流末结果摘要需要的分隔线由段级 wrapper（`border-t border-line pt-2`）承担，容器那层不重复用于流末。
3. **左缘三轴贯通**：段的 markdown 左缘强调条此前为裸 `border-l-2 border-accent/40 pl-2.5`，与上方 14px 行图标插槽中心差 6px、与过程流行文本差 10px。**改法**：统一为手风琴同款 `ml-[6px] border-l-2 pl-3.5`（2px 边框中心 = 插槽中心 x=7px），同卡展开工具组的手风琴补上漏掉的 `ml-[6px]`（AGENTS.md 第 11 条）。
4. **验证**：Electron 离屏探针（真实编译产物 CSS + 逐类名复刻 DOM，dpr=1）实测三轴残差 —— 强调条中心 vs 行插槽中心 **Δ=0px**、段正文 vs 过程流行文本 **Δ=0px**、进度行 `border-top-width: 0px`；把标记回退成修复前形态，探针即报「仍带 border-t」+ 中心差 **−6px** + 文本差 **−10px**（可失败性自检通过）。回归锚点 6 条（`SubagentTranscript.window.test.tsx` 4 条 + `MessageItem.bgWait.test.tsx` 1 条 + `TurnParts.taskCard.test.tsx` 1 条），逐条回退实现均能变红；绑定 7 文件 **117 例** 全绿、`src/renderer/src` 全量 **137 文件 / 916 例** 全绿，`typecheck:web`（含 hooks-guard / check-reuse / ui-guard）零错误。

## 9. 数据层去截断 · 显示层收缩 · 大正文按需下发 · 摘要等价去重（2026-09-23 裁定 / 2026-09-27 收口，契约 225）

用户原话：「你可以把截断机制给去掉。根本就不需要这个截断。」**判据：功能设计遗漏（收口）** —— 系统按「正文可能很大，先砍一刀」规划，未按「数据层与显示层分开、收缩只放在看得见的地方」规划。截断此前散在**四处**（共享件常量 / 适配器调用点 / 引擎侧环形缓冲 / 远端投影），彼此掩盖了两个真问题：**平方级写入**（每个 delta 重存累积全文，被 8KB 上限掩盖）与**手机端读不懂**（投影把过程流截到失去上下文）。

### 9.1 数据层去截断（删除全部截断导出，勿复活）

`@shared/subagentTranscript` 删除 `SUBAGENT_TRANSCRIPT_TEXT_MAX`(8KB) / `SUBAGENT_TRANSCRIPT_ARG_MAX`(2000) / `SUBAGENT_TRANSCRIPT_OUTPUT_MAX`(4000) / `SUBAGENT_RESULT_MAX`(32KB) / `resultTruncationMark` / `truncateResultText` / `TASK_PROMPT_MAX`(64KB)：

- `captureTaskPrompt` **全文产出**，`taskPromptTruncated` 恒 `false`（`true` 现只可能来自引擎侧 preview 兜底 —— 该布尔字段与消费端原样保留，语义从「本应用截断过」收窄为「引擎给的本来就是摘要」）；
- claude / codex / kimi-KAP / opencode 四家删掉全部 `truncateMiddle` 调用点（结果正文、工具入参、工具输出、进度行缓冲一律全文）；
- `truncateMiddle` **保留但仓内已无生产消费方**（刻意不删 —— 它是显示层将来做折叠/预览时唯一该复用的实现，注释明写「新代码只许用在显示层」），严禁再用于 IR 正文 / 任务书 / 子代理结果；
- 三条约束：① 反向锚点改用**字面量**（`32 * 1024` / `65536` / 原文案）继续做「旧刀口复活即红」；② `engineParity` 的 `deny.local-transcript-caps` 保留并**扩到正文上限名**，职责由「去重」改为「禁止复活」；③ 无消费方的常量**删除而非保留**（留在共享件里只会被下一个实现者当默认值捡回去）。

### 9.2 去截断暴露的真问题：平方级写入与体积自适应（`src/main/engine/subagentStream.ts`）

- **条目只存本次增量 + 单份全文累积（`openText`）**：旧实现每个 delta 都把「累积全文」重存进条目并重发（总写入量随增量数平方级放大，且被 8KB 上限掩盖）。现全文只在**收敛点 / 段落收笔**物化一次写回条目；`get transcript` 对进行中的正文条目就地物化当前全文（引用拷贝，不是每 delta 重存）。同段流水的条目写入量由 **~353× 正文降到 2× 正文**。
- **下发帧必须是全文**：消息表与渲染层都按 `seq` **整体替换**（`@shared/messageFold` 的 `mergeSubagentTranscript`），帧里发增量会丢前面已发的内容。
- **体积自适应节流**：窗口 = 基础 300ms × ⌈当前正文长度 / 64KB⌉，上限 2s（`SUBAGENT_TAIL_SIZE_STEP` / `SUBAGENT_TAIL_GAP_MAX_MS`）。**只调节下发频率、绝不丢内容** —— 结构事件与终态仍无条件直发全文；小正文（< 64KB）与旧行为逐字一致。去截断后正文不再有上限，这道自适应从「优化」变成「必要性」（1MB 转录在 300ms 窗口下会以 ~3.3MB/s 持续冲刷 IPC/WS）。
- **环形窗口 400 → 2000**：`SUBAGENT_TRANSCRIPT_MAX` 是 **live scrollback 滚动窗口**，整条条目要么在窗口里、要么被整条淘汰，**永不把某条正文切成两半**；子代理的**最终结果不在这个窗口里**（下游 AI 的依据是任务卡 `content.text`，终态摘要全文、不受窗口影响），窗口只影响用户在卡里能往回滚多少过程行。

### 9.3 显示层收缩（双端同一真源，数字不许写第二遍）

- `SUBAGENT_TRANSCRIPT_WINDOW = 120`（**尾部窗口**）：默认只把最后 120 条挂进 DOM，顶部一行「显示更早的 N 条」逐次往前放回，反复点到底可全部可达（**窗口只决定「此刻挂进 DOM 的是哪些」，数据一条不丢**）；窗口状态存**起点**而不是「已多放的条数」—— 子代理还在跑时新条目不断追加，存条数会让窗口整体右移、刚放出来的历史又被推回去。已结束子代理整段折成一条 `Worked for` 后，**内层同样窗口化**（否则展开那一下仍是一次性挂载上千条过程行）。
- **长正文不再做字符阈值折叠（2026-11-28 双端整体移除，见 §28）**：`SUBAGENT_LONG_BODY_CHARS` / `isLongSubagentBody` 与两端的段级折叠件（桌面 `LongBodyToggle` / `LongBodyText`、手机 `LongBodyMd`、共享 `useLongBodyFold`）已删除 —— 过程流正文与结果摘要一律**直接全文渲染**，高度只由端内 `max-h-60 overflow-auto` 内滚承载；与主对话「长回答不折叠」同口径（进子代理就是来读正文，过程折叠只留 `Worked for`）。
- 接线：桌面 `src/renderer/src/components/SubagentTranscript.tsx`（`TailWindowed`）与手机 `mobile/src/components/TailWindow.tsx`（`useTailWindow` / `ShowEarlierButton`）共用同一份尾部窗口常量；端内只允许留**同值别名**（`X = SUBAGENT_TRANSCRIPT_WINDOW;`）。
- 守卫：`engineParity` 新增 `deny.local-transcript-window`（拦「名字 = 数字字面量」的二次定义，别名合法）+ **G3 接线核对**（这些标识符必须真的从 `@shared/subagentTranscript` import 进来 —— 同值的另一份实现值对得上、口径却会分叉）。

### 9.4 大正文按需下发（`*Deferred` + `messageBody`，2026-09-26）

- 主进程投影（`src/main/remote/settingsProjection.ts`）：终态且超 `REMOTE_BODY_INLINE_MAX = 4096` 的 `detail` / `command` / 过程流三数组（`events` / `tail` / `transcript`）**不随帧下发**，只带 `detailDeferred` / `commandDeferred` / `eventsDeferred` / `tailDeferred` / `transcriptDeferred` 标记；**非终态一律内联**（流式执行中的卡靠随帧正文直播，defer 会让「正在跑」的卡展开时看不到已产出的输出）。
- 阈值判据**只存在于主进程**，线上只传布尔标记，消费端永不感知该常量（只看 `!!值 || !!标记`），故不存在「两端口径边界」。
- 取回通道（`src/main/remote/rpcHandler.ts`）：`session.messageBody` 与 `race.messageBody` **必须各有一条** —— 赛马角色会话带 `raceId`，被会话面守卫按 4004 拒（赛马会话不进 session 面是既有防线），而 `race.messages` 的投影同样带 `*Deferred` 标记；两者共用 `messageBodyOf`（按 id 找 tool_call，**恒回全文、永不截断**，handler 内不做 defer 判断）。
- 手机端：`remoteStore.messageBodies` 按 `sessionId:messageId` 缓存 + 在途去重（`loadMessageBody` / `loadRaceMessageBody`）；`mobile/src/components/sessionScope.ts` 提供 `SessionIdContext` / `MessageBodyFetcherContext`（泳道用 Provider 覆盖成 race 通道）；`TurnParts` 的 `useMessageBody` **不预取**（任何无手势回填都会改变已渲染卡的高度，可能顶动正在阅读的视口），展开与放大走 **fetch-then-open**（未随帧时先取回、到位再开，避免展开区二次长高）。注意判据不能只看「卡里有没有内容」—— task 卡的 summary 恒内联，若把它算作「已就位」，只 defer 了 transcript 的卡会直接展开成空的。
- 收益实测（`src/main/remote/_probeDeferBytes.test.ts`，真实会话数据、未设环境变量时跳过）：`b540fad4`（5900 条 / 80.19MB）源 → 新投影 **6.24MB（−92.2%）**，旧截断口径 9.15MB；`6a59f208`（2986 条 / 28.83MB）源 → **7.78MB（−73.0%）**，旧截断口径 16.53MB。即**与去截断之前的旧截断口径同量级**（首屏回到 2026-09-23 之前的水平），而不是把问题从「内联」搬到「标记」。

### 9.5 摘要等价去重与卡内收口

- `isSummaryRedundantByTranscript(summary, entries, { statsPresent })`（双端唯一真源）：摘要已被上方转录正文覆盖即抑制卡尾摘要段（消除「同一份文本在卡内渲染两遍」—— kimi 卡上下各一个「展开长正文」）。口径：① 跳过 `buildStream` 会整条丢弃的类型（空 / 纯围栏 / 引擎记账文本），否则该文本会从屏幕上消失；② 短摘要（< `SUMMARY_SHORT_CHARS = 40`）走**末气泡精确相等，或逐段（`\n\n`）相等**而非包含（否则「完成」会被「任务完成。其余见上文。」误吞 —— 真机实测 26 条短摘要 0 条冗余）；逐段相等服务「一卡多回合」形态：dsh 的逐回合转录条目在适配器侧以空行分段拼进同一气泡（见 `04-291`）；③ 长摘要先**引擎中立地剥掉结果信封**，再在全部可见气泡的拼接串里查命中，且命中段须 ≥ 80% 落在**末气泡**内（它恒默认可见，中间陈述那条会被折进 `Worked for`，拿它判会把屏幕上看不到的文本当依据）。信封白名单、`statsPresent` 分流与保守边界见 §27.2。
- **派发回执卡不回退本判据**（桌面 `MessageItem` 的 `!c?.receipt`、卡内 `receipt !== true`）：回执文案是派发 ack、不是结论，被抑制会让用户看不到「已派发」。
- 卡内用量行双端一致：新增 `SubagentStats`（桌面 `SubagentTranscript.tsx` 导出、手机 `TurnParts.tsx` 镜像件）+ `subagentUsage` 标签。桌面此前**有转录时根本不渲染本块** —— 那是引入转录流时把整个旧面板（stats/events/tail/summary）原样降级成 `transcript === 0` 回退分支的连带结果，并非有意设计（契约 29 明确「展开首位呈现性能指标」）。
- 过程区**只保留一条入口分隔线**：stats 与转录同属「过程区」，区内不画线（旧实现 stats 与转录各画一条，与结果摘要顶边叠成三根连排横线）。

### 9.6 验证

- 定向 8 套件 **152 例全绿**：`src/shared/subagentTranscript.test.ts` 12（含「不计大小全文产出：>200KB 任务书一字不丢」与「恰为旧上限 / 超一字符」两条**字面量**反向锚点）、`src/main/engine/subagentStream.test.ts` 29、`src/renderer/src/components/SubagentTranscript.window.test.tsx` 18（窗口三态 + 超长正文折叠与「跨过阈值不从眼前收起」—— 该折叠用例 2026-11-28 改为「全文直出、无折叠钮」，见 §28）、`MessageItem.taskSummary.test.tsx` 10、`src/main/remote/rpcHandler.messageBody.test.ts` 7、手机 `SubagentTranscript.test.tsx` 16、`TurnParts.taskCard.test.tsx` 53、`TurnParts.deferredBody.test.tsx` 7。
- `npm run typecheck` 三配置（node / web / mobile，含 hooks-guard / check-reuse / ui-guard）零错误。
- **如实说明**：`scripts/smoke-subagent-transcript.mjs` 的 ⑦ 块仍在断言已删除的 8KB 上限（本轮实测 **19 ok / 3 FAIL**），属脚本未随去截断更新 —— 「旧刀口复活即红」的职责现由 `engineParity` 的 `deny.local-transcript-caps` 与 vitest 的字面量反向锚点承担。**真机长会话滚动与首屏体感未实测**（待用户实测）。

## 10. 双端子代理异步/后台执行态微标与任务书缺失显式中性占位 · 进度行去复读（2026-09-28 收口，契约 189、212、236）

用户就子代理卡提出两项关键体验与设计诉求：①「什么是同步子代理和异步子代理，前端卡样式上有区别吗？样式好好设计下」；②「如果第一行有后台标签了，第二行也不需要再显示一个后台。手机端怎么设计」。**判据：功能设计遗漏与全链路交互视觉体验收口**。

### 10.1 痛点剖析与心智模型

1. **同步 vs 异步子代理认知割裂**：
   - **同步子代理（Inline Child）**：模型直接调用 `Agent` 等工具，子代理在父回合内阻塞运行，父回合必须等待其完成方可总结交卷（用户输入框呈 busy 态）；
   - **异步子代理（Background Agent）**：模型通过 `spawn_agent` / `task` 在独立线程中发起后台任务，父回合在派发后即可直接交卷释放（用户可继续输入并开启后续对话）；子代理真实终态由引擎后续异步通知（如 `turn/completed`、`task_notification`）接续回填；
   - **既有缺陷**：两类卡片在前端 TaskCard 样式完全同构，导致父回合交卷后异步子代理仍在后台跑时，用户因看到主对话结束而误以为「卡片假死/卡死」或「不敢继续输入对话」；完成后历史回溯也无法直观区分哪些是后台长任务。
2. **Codex 异步子代理任务书缺失留白**：
   - 全库最近 120 个会话实测统计显示：Codex 异步子代理（52 张卡）引擎端线网上全部未回传 `item.prompt` 原文，导致 `taskPrompt` 字段恒空；展开区此前因无任务书直接隐藏任务栏，用户在展开卡片时看到一片空白，误以为前端把内容弄丢了。

### 10.2 关键实现细节

1. **任务书多层兜底与显式中性占位（`taskPromptMissing` · 契约 189 扩展）**：
   - **适配器两层兜底（`CodexAdapter.ts`）**：① 从子线程捕获开工前最后一条 `userMessage` 作为派发书原文（开工后到达的一律冻结，防止父会话历史回放污染）；② 捕获 `thread/started.preview` 摘要兜底（标明内容已截断，真任务书到达后即刻覆盖）；
   - **显式中性占位协议**：在 `ToolCallContent` 与远程投影 `RemoteTaskCardView` 中引入 `taskPromptMissing?: boolean`；终态收卡（`turn/completed`）时若最终仍未收到任务书（`!card.taskPromptSent`），适配层如实标记 `taskPromptMissing: true`；
   - **展开区诚实告知**：双端（桌面 `MessageItem.tsx` / 移动端 `TurnParts.tsx`）在展开区首行如实展示中性占位文案：「引擎未下发任务书（本次派发未回传任务书原文）」，中英双语齐备，并将其纳入 `hasDetail` 保证卡片必定可展开。绝不猜测或塞入伪造任务书。
2. **双端执行态微标排版与进度行去复读（契约 212、236）**：
   - **桌面端（宽屏单行）**：在卡头模型徽标旁增加 `[后台]`（en: `background`）微胶囊（`font-mono text-[10px]`），执行态显示 `bg-accent/10 text-accent ring-1 ring-inset ring-accent/25` 柔金微标，悬停 Tip 说明「独立后台线程运行：父回合已释放，可继续对话，完成后自动接续」；终态收敛为 `bg-bg-hover text-ink-soft` 中性浅灰微标，安静沉淀为历史属性；
   - **移动端（双行自适应防截断）**：严格遵循契约 236，第 1 行纯标题独占全宽，`[后台]` 标签归入第 2 行元数据列（与角色/模型徽标并列；若无角色模型则第 2 行自适应仅渲染单个微标，长模型名自动截断保证状态徽标 `shrink-0` 恒完整可见）；
   - **进度行（Progress Line）去复读**：既然卡面第一处已亮明后台身份，卡下方在途动作流（`✦ Reading src/...`）严格保持纯粹真实动作，**绝不在前缀追加 `[后台]` 产生同卡视觉复读**；
   - **排他性与同构**：`bgWait` 沙漏等待类工具调用严格排除；数据投影层 `RemoteTaskCardView.background` 字段双端同构透传。

### 10.3 验证

1. **自动化测试覆盖**：
   - `src/renderer/src/components/MessageItem.subagentBadge.test.tsx`：验证桌面端后台异步子代理执行态柔金微标、终态中性灰微标、同步子代理不渲染、`bgWait` 沙漏等待卡不误显、中性占位在展开区可见；
   - `mobile/src/components/TurnParts.taskCard.test.tsx`：验证移动端第二行后台微标执行态与终态流转、无 background 缺省不渲染、`bgWait` 排除以及中性占位；
   - `src/main/remote/settingsProjection.test.ts`：验证 `background` 字段在后台子代理时正常透传，同步子代理缺省；
   - `src/main/engine/codex/CodexAdapter.taskPrompt.test.ts`：验证 Codex 异步子代理任务书两层兜底（子线程开工前最后一条 `userMessage` 为准 · 开工后冻结防覆写 · `thread/started.preview` 截断兜底与真任务书覆盖），及终态无任务书如实带 `taskPromptMissing`（有任务书则不带该键）；
   - `test/i18nParity.test.ts`：验证 `subagentBackground` / `subagentBackgroundTip` 在双端中英四处字典严格对称。
2. **全量与类型检查**：
   - `npm run typecheck`（Node + Web + Mobile + 583 个 hooks-guard 文件 + 1060 个 check-reuse 文件 + ui-guard 62 处棘轮）全绿零错误；
   - `npx vitest run` 全量 496 测试套件 4442 项用例全绿通过；
   - `npm run scope:check` 12 个本任务改动文件全部在声明允许面内。
> [← 返回功能索引](../index.md)

## 11. 卡内语义收口三件套：结果摘要正名 · 任务栏去重排序 · 类别徽标（2026-09-18，契约 189 扩展）

用户对 codex 子代理卡连问三题 ——「codex 子代理卡展开，下面有个『结果』类别，这是啥」「标题改成结果摘要。样式上怎么设计下呢？」「如果任务内容显示在提问气泡里了，是否就不需要任务卡了？」。三题判据各不相同。

### 11.1 「结果」→「结果摘要」正名与统一样式

该栏目实为子代理的**收卡结论**（`content.text`），叫「结果」易被误读为「任务结果 = 卡本身」。

- **文案** —— `subagentResult` = 「结果摘要 / Summary」，桌面 `src/renderer/src/i18n/domains/misc.ts` 与移动 `mobile/src/i18n/{zh,en}.ts` **四处字典严格对称**（`test/i18nParity.test.ts` 守卫）。
- **样式（双端同源）** —— 统一为 **markdown 渲染 + 左缘强调条 + 限高滚动**（`SubagentResultSummary`）：`max-h-60 overflow-auto border-l-2 border-accent/40 pl-2.5` 内嵌 `<Md>`。此前桌面与手机各一套（桌面纯文本、手机另一套），现同语义同观感。
- **不截断** —— 摘要**不做长度截断**，超出由限高滚动承载（用户自己往下滑），与「数据层去截断」口径一致（见 §9）。
- **标签三分** —— 同一栏位按状态分流：`subagentReceipt`「派发回执」（卡上文本是派发受理凭证而非结果）/ `subagentBrief`「任务」（运行中且文本即任务书）/ `subagentResult`「结果摘要」（终态结论），双端同源。

### 11.2 任务书与卡内「任务」栏的关系（去重 + 排序）

**判据二分**（双端同构 `briefOnly` / `briefInBubble`）：

- **有派发任务书（`taskPrompt`）** → 它已以提问气泡形式呈现在流首，卡内同文本再渲染一遍纯属重复 → **不再渲染「任务」栏**。KAP 的 `agent_call` 就是这种形态（`content.text = display.prompt`，摘要与任务书逐字相同），故必须按「文本相同」判而非按引擎判。
- **没有任务书**（旧卡未捕获，或引擎从未下发） → 运行中的 `text` 就是任务书本身 → 用带标签的「任务」栏承载，且**必须排在最前**。此前它被当成状态摘要排在过程流**之后**，读起来像任务卡跑到了卡的后半段（用户实测指出）。

放大弹窗/抽屉同步补齐**任务书栏 + 结果摘要栏**（此前只有过程流），并把 `sessionId` 提升为必需参数（漏传即编译失败，防跨会话串链）。

### 11.3 卡头子代理类别徽标（`subagentRoleBadge`）

各引擎在派发点都能给出类别，此前**全部丢弃或只拼进标题**，用户在双端都分不清一张子代理卡属于哪类 subagent。

- **捕获点（每引擎一处，紧邻 taskPrompt 捕获）** —— Claude `input.subagent_type` / omp `rawInput.agent`（含 fan-out 逐槽位）/ KAP `display.agent_name`（swarm 父卡写 `'swarm'`）/ opencode `input.subagent_type` / Kimi ACP `rawInput.subagent_type`；**Codex 无派发类别，不捕获，UI 自然不显示**。
- **单一真源** —— `src/shared/subagentPresets.ts` 新增纯函数 `subagentRoleBadge(type, cardTitle?)`：在角色徽标池（内置角色 ⊕ 用户已保存角色）里按 **slug 精确匹配**取 emoji + displayName，未命中回落 `◇` + 原值，空值返回 `null`（调用方不渲染）；**标题已含类别身份时不再重复渲染**（`cardTitle` 入参即为此 —— 整串同名、「完整类别名 + 分隔符」起头、或首词为 ≥3 字符的类别缩写前缀；缩写前缀只认单向，反向不成立，否则 `Taskbar layout fix` 的 `Task`、`代码审查器崩溃排查` 的「代码审查」都会被误吞；`UI Style & Contract Reviewer`、`QA: …` 这类多词 / 首词过短的角色名由整名匹配兜住）。不 hash、不猜颜色，与 modelBadge 同级的克制徽标。
- **数据链** —— `ToolCallContent.subagent.agentType` → `settingsProjection.toRemoteTaskView` 白名单 → 双端 `RemoteTaskCardView.subagent.agentType`（`src/shared/remote.ts` 与 `mobile/src/rpc/protocol.ts` 手动双写同步，项目惯例）。
- **渲染** —— 桌面 `MessageItem.tsx` 与移动 `TurnParts.tsx` 卡头同款徽标；抽屉/Modal 头部**不加**（卡面已可见，保持头部克制）。

### 11.4 任务书容量 8KB → 64KB（后被 2026-09-23 的去截断取代）

用户对手机端 `plan-finalizer 定稿` 卡报「还显示派发任务已截断呢」。全库 31 张带任务书的卡里**只有这一张命中**（存储长度 8193、旗标为真）—— 其任务书由**模型按 race 技能模板**拼装（用户原话 + 两份选手方案整段带上），实测 ~8.2KB。

**判据：上限按「普通派发」规划，未按「任务书由派发方拼装、长度不受本应用控制」规划**（`TASK_PROMPT_MAX` 是防御性兜底，不是内容策略）。落地：8192 → **65536**（≈6.5 倍余量），捕获层与投影层**同源同值**；投影层不再自设更小的 4KB 刀口（否则源未截断的任务书在手机上被再截一刀、打出「已截断」，与桌面读捕获旗标的口径不一致）。

**验证教训**：旧用例全是**相对常量取值**，把常量调回 8192 它们**仍会全绿**、锁不住本批目的 —— 现补**绝对断言**（12KB 任务书不截断 + 常量 ≥ 12KB），实测调回 8192 后该条红、其余 4 条绿。

> **后续演进（以最新代码为准）**：`TASK_PROMPT_MAX` 与同批全部截断常量于 **2026-09-23 按用户裁定整体删除**（数据层不截断 —— 子代理结果是下游 AI 的行动依据，截断即无据可依），`captureTaskPrompt` 全文产出且 `taskPromptTruncated` 恒 `false`；`truncateMiddle` 保留但仓内已无生产消费方（只许用于显示层）。详见 §9。

### 11.5 验证

- `src/shared/subagentPresets.test.ts`（`subagentRoleBadge` 命中 / 未命中 / 空值 / 标题已带类别去重）；各适配器任务书测试文件各加类别捕获断言；`settingsProjection.test.ts` 加 `agentType` 投影透传与缺省；`TurnParts.taskCard.test.tsx` 加卡头徽标渲染与无 `agentType` 不渲染；`src/shared/subagentTranscript.test.ts` 加任务书容量绝对断言。
- 双端 i18n 四处字典对称由 `test/i18nParity.test.ts` 守卫；`npm run typecheck`（node + web + hooks-guard + check-reuse）与移动端 `tsc` 零错误。

---

## 12. 子代理卡过程流正文左侧对齐与呼吸留白优化（2026-10-01，契约 305）

用户附子代理执行卡实拍截图提出排版问题：「正文里文字左侧边缘都是和工具调用左侧对齐的。 subagent卡里， 正文左侧比工具调用更左些呢？就以现在工具调用左侧为基准， 调整正文左侧边缘， 现在也离边缘太近正好留点呼吸空间」。

### 12.1 根因剖析（功能设计遗漏与排版几何对齐收口）

1. **网格基准线分裂**：
   - 在 `SubagentTranscriptBody` 中，工具组摘要行（`it.type === 'tools'`，如 `Ran 3 commands`）、独立工具行（`ToolLine`）、思考行（`ThinkingBlock`）均带有 14px 定宽居中插槽 `<RowIconSlot>` 与 8px 间距（`gap-2`），其文本起始列恒定位于 **$22\text{px}$** 纵轴；
   - 任务书与结果摘要分段块（`SubagentSection bare`）通过 `ml-[6px] border-l-2 border-accent/40 pl-3.5`（$6 + 2 + 14 = 22\text{px}$）排版，文本同样起始于 **$22\text{px}$**；
   - 手风琴展开内部（`ToolGroup` / `ThinkingBlock`）同样挂载 `ml-[6px] border-l-2 pl-3.5`，内容亦从 **$22\text{px}$** 起始；
   - 唯独过程流直接回复正文（`MarkdownBody` / `LongBodyText`）此前直接以 `<div className="md-body max-w-none text-[13px]">` 渲染，无左内边距（起始于 $0\text{px}$），导致正文比卡内所有其他文本列向左突出了整整 $22\text{px}$。
2. **边缘逼仄感**：
   - `SubagentTranscript` 容器自带 `px-3`（$12\text{px}$）内边距，起始于 $0\text{px}$ 的正文距卡片左外边框仅有 $12\text{px}$，在深色卡片衬底上显得极其拥挤逼仄，阅读时产生明显的左、右视觉锯齿来回跳动。

### 12.2 解决方案（`src/renderer/src/components/SubagentTranscript.tsx`）

在 `MarkdownBody` 容器上添加 `pl-[22px]`：
```tsx
function MarkdownBody({ text }: { text: string }): JSX.Element {
  return (
    <div className="md-body max-w-none text-[13px] pl-[22px]">
      <MdFenceScope text={repairStrayFence(text)}>
        <ReactMarkdown remarkPlugins={defaultRemarkPlugins} urlTransform={markdownUrlTransform} rehypePlugins={defaultRehypePlugins} components={{ pre: MdPre }}>
          {repairStrayFence(text)}
        </ReactMarkdown>
      </MdFenceScope>
    </div>
  );
}
```
- **纵向贯通对齐**：普通回复正文首字与工具调用文本（`Ran N commands` / `ToolName`）、思考行文本（`Thought`）及分段块文本左边缘在 $22\text{px}$ 绝对对齐；
- **舒适呼吸空间**：左侧与工具图标槽形成 $22\text{px}$ 视觉留白，叠加外层容器内边距后距卡片左边框达到 $34\text{px}$，彻底根除贴边压迫感；
- **全屏模态同构**：全屏模态窗口（`SubagentTranscriptModal`）同样复用 `SubagentTranscriptBody`，过程流长正文与折叠展开均继承同一纵向对齐基准。

### 12.3 研发与设计规范沉淀

在根目录 `AGENTS.md` 沉淀第 305 条强制契约：
- **桌面端子代理卡过程流正文左侧对齐与留白呼吸契约（强制）**：子代理卡过程流（`SubagentTranscriptBody`）中，工具行（`RowIconSlot` 14px + `gap-2` 8px = 22px）、思考行（`ThinkingBlock`）、分段块（`SubagentSection bare` 的 `ml-[6px] border-l-2 pl-3.5` = 22px）的文本起始列恒定在 22px 纵轴，**缩进只由各自内部图标槽 / 左缘强调条承担**；过程流直接回复正文（`MarkdownBody`）与该行**同轴 0 起排**（2026-10-07 用户截图裁决取代 2026-09-28 的 `pl-[22px]` 口径，见契约 305），正文不再有「展开长正文」折叠钮（2026-11-28 移除，见 §28），严禁把正文或折叠行按钮挂 `pl-[22px]` 一类外边距缩进。

### 12.4 验证

1. **单测覆盖与能红自检（契约 203）**：
   - 新增 `src/renderer/src/components/SubagentTranscript.layout.test.tsx`，覆盖短文本与长文本折叠展开后 `pl-[22px]` 挂载与文本列对齐断言（2/2 PASS）；
   - 变异自检：故意移除 `pl-[22px]` 跑测，2 项断言全部准确变红报错，还原后全绿；
   - 关联套件 `SubagentTranscript.*` 3 文件 22 项测试全绿。
2. **工程门禁与类型检查**：
   - `npm run scope:check` 通过；
   - `npm run typecheck`（Node + Web + Mobile + 四道静态 AST 规则）零错误全通过。
## 13. 桌面端任务书提问气泡化 —— 与移动端同构 · 只读用户气泡壳 · 首屏置顶（2026-09-28 实施 / 2026-10-02 收口文档，契约 189 收口）

用户附桌面端子代理卡展开截图连问：**「为何手机端 subagent 是对话形式渲染，桌面端任务的样式不是用户提问气泡呢，是否应该把桌面 subagent 提问也做成用户提问气泡，两端统一？」「各个位置公用组件吗？」** **判据：功能设计遗漏（契约 189 欠账）** —— 契约从写下那天起就要求「双端子代理转录必须将 `taskPrompt` 作为首条 `user` 角色消息（`id: 'st-prompt'`）前置注入」，但只有移动端落到了字面（`buildMobileTranscriptItems` 注入 `kind: 'user'` → `StreamPane` → `MessageBubble` 天然出气泡）；桌面端转录的渲染分派器 `TranscriptItem` **没有 user 分支**（只认 thinking / tool_call / text），`UserBubble` 又是模块私有且强绑父会话状态（undo 快照 / busy 态 / 赛马角色判定），实现时改用 `before` 插槽 + `SubagentSection` 标签段等价承载 —— 任务书确实没被终态折叠吞噬，**但形态没跟上契约**：同一份数据两端观感割裂，桌面端任务书与结果摘要共用同一分段样式，「结论 ≠ 过程」的视觉分层弱。

### 13.1 共享层底座（`src/shared/subagentTranscript.ts`）

- `SUBAGENT_PROMPT_ID = 'st-prompt'` 下沉为**双端唯一真源**（移动端删除本地字面量改 import；值不变，既有 DOM 断言零影响）；
- `TranscriptMessage.kind` 增加 `'user'`（任务书气泡注入形态）；同时**收窄 `buildTranscriptMessages` 返回类型为 `TranscriptEntryMessage`**（`kind: 'text' | 'thinking' | 'tool_call' | 'turn_end'`）—— 该函数本体永不产出 user，若放任宽类型，移动端 `toRemote` 的 else 分支会把 user 静默构造成工具卡（类型层埋雷）；
- 任务书注入点放在端内渲染层（`buildTranscriptItems(entries, closed, taskPrompt?)`），**不改** `buildTranscriptMessages` 本体 —— 注入的 user 消息必须参与 `buildStream` / `foldFinishedTurns` 才能获得 `@shared/turnFold` 的「user 恒 pinned」语义。

### 13.2 只读提问气泡壳（`src/renderer/src/components/MessageItem.tsx`）

- `UserBubble` 由模块私有改为 **export + `readOnly?: boolean` 档**（不抽第二份壳，符合「能共享就不手写第二遍」）；
- **hooks 全部无条件调用**（`useChatStore` / `useRaceStore` / `useCopyFeedback` 等一个不跳），readOnly 只改行为分支 —— 条件 hook 会触发 React #310，`hooks-guard.mjs` 强制拦截；
- readOnly 语义：回退入口整体隐藏且**绝不调用 `sessionUndoPreview`**（合成 id `st-prompt` 不在会话消息库中，误调会踩空）；复制走纯文本单表示（合成消息无附件/选区，不必构建富文本）；
- 可点性判据收口在导出纯函数 `canUndoMessage(opts)`（**单一真源**，`readOnly` 为第一顺位拒绝理由；`openUndo` 直接消费同一次求值结果，杜绝「判定与守卫各写一遍」的分叉）。

### 13.3 桌面端转录接线（`src/renderer/src/components/SubagentTranscript.tsx`）

- `buildTranscriptItems` 先注入 `st-prompt` user 消息**再判空**（`entries` 为空但有任务书时也要出气泡）；
- `TranscriptItem` 新增 user 分支 → `<UserBubble readOnly sessionId={sessionId} />`（显式构造 `UnifiedMessage` 形状，**禁止 `as any`**）；
- **恒定置顶、不占尾部窗口**：Body 把 `st-prompt` 从渲染项首项摘出（`promptHead` / `rest`），`TailWindowed` 只吃 `rest` —— 流式追加时「显示更早的 N 条」锚点不被任务书顶偏，任务书绝不被窗口推出视野；截断提示（`subagentPromptTruncated`）挂在气泡上方；
- **首屏置顶**：有任务书时 `useStickToBottom(..., { initialPosition: 'top' })`（与移动端 `StreamPane` 同语义：复位到顶部且不进入贴底跟随，直到用户自己滚回底缘复挂）—— 打开卡先读派发内容，而非先看到执行尾部。

### 13.4 置顶档底座（`src/renderer/src/hooks/useStickToBottom.ts`）

新增 `StickToBottomOptions.initialPosition?: 'top' | 'bottom'`（默认 `'bottom'`，其余 6 个调用方零变化）：`'top'` 档在 resetKey 复位分支置 `stickToBottom=false` 并跳过 `writeBottom(force)`，**500ms switchGuard 到期同样不写底**，且 items 变化不自动跟随；刻意**不置 `interrupted`** —— 用户滚回真实底缘即按既有复挂门禁恢复跟随（与移动端同款语义）。

### 13.5 卡壳接线与顺带修复（`MessageItem.tsx` 的 `TaskCard`）

- `hasDetail` 纳入 `c?.taskPrompt`；过程区 / ⤢ 放大钮 / 全屏模态的条件放宽为「**有转录 或 有任务书**」；`taskPromptTruncated` 补齐内联 prop 链；
- **顺带修掉现状缺陷**：此前「有 taskPrompt、summary 与 taskPrompt 同文、transcript 为空」的卡会被 `briefInBubble` 与 `summary && !briefOnly` 双重抑制、且不进转录分支 —— 任务书一个字都不显示；条件放宽后该形态可展开并正常出气泡。stats 双渲染已核（新旧分支互斥，无重复用量）。

### 13.6 两处有意为之的语义变化（审核裁决，代码已留痕）

1. **任务书从 markdown 段变纯文本提问气泡** —— 与移动端一致；行内代码 / 文件胶囊（`.file-chip`）不再产生（移动端任务书气泡本就没有）；
2. **超长任务书从「>4000 字默认不挂 DOM」变「CSS 限高 + 全文在 DOM」** —— 与移动端主气泡同口径（数据层本就不截断，收缩只落在看得见的地方）；若将来要收紧需双端同步决策。

### 13.7 验证

1. **新增锚点 8 条**：`SubagentTranscript.window.test.tsx` 5 条（终态 closed 后气泡仍在且先于 `Worked` 折叠行 · 2000 条 + 任务书时气泡恒定置顶且窗口仍 120 · readOnly 无回退钮只留复制 · 截断小字提示在气泡上方 · entries 为空 + 任务书仍成件）；`useStickToBottom.test.tsx` 3 条（bottom 档对照可失败 · top 档复位到顶部且 500ms guard 不写底 · items 变化不跟随、滚回底缘后恢复跟随）；
2. **既有断言改挂结果摘要段**：分隔线计数 / 左缘强调条（`ml-[6px]` + `pl-3.5`）改为针对结果摘要段断言，并新增「任务书气泡与包裹层无 `border-t`」防叠线检查；Modal 用例改「`st-prompt` 气泡 + 摘要 `.file-chip`」口径；
3. **全量回归**：`typecheck:node` / `typecheck:web`（含 hooks-guard / check-reuse / ui-guard）/ `typecheck:mobile` 全绿；`npx vitest run` **617 文件 / 6031 用例通过**（另 1 文件 / 2 用例为既有 skip）。

> **后续演进（以最新代码为准）**：本项落地于 2026-09-28；此后渲染层渲染壳收敛（`cae0f437` 唯一渲染壳）与 `canUndoMessage` 判据抽取（`22bd3d0d`）先后更新了同一批文件 —— 本节 readOnly 语义与「判据单一真源」描述均按**最新代码**书写；窗口 / 置顶 / 气泡形态未变。

## 14. 大窗跨折叠存活 · header 执行态徽标 · 折叠行分隔线与同列对齐收口（2026-10-03，契约 343）

用户就「子代理执行过程」大窗（⤢ 放大查看执行过程）连提三问，逐条定位后发现是**同一类问题的三个切面**：大窗的**生命周期**与**视觉语言**都只按「卡片还在」这一前提规划过。

### 14.1 根因剖析

1. **大窗宿主长在折叠子树里（功能设计遗漏）** —— 用户报障「我查看时还在执行，subagent 完成后自动把我弹窗关了」。关窗的**不是关闭按钮**：大窗原先挂在卡片内部（`WorkflowCard` / `TaskCard` 各自 `useState`），而卡片是**回合折叠的子树** —— 子代理一进终态，`foldFinishedTurns` 就把整条 `tool_call` 折成 `Worked for` 一行，卡片连同大窗一起被卸载。设计时只规划了「卡片活着时怎么开窗」，漏了「卡片被折掉之后窗该归谁」。
2. **大窗 header 无执行态（功能设计遗漏）** —— 卡头 / agent 行有三态微标（契约 212），但大窗只有标题与关闭钮；用户在全屏阅读时无法判断这个子代理还在跑、已完、还是被取消（转录为空或很短的早期阶段，正文本身给不出信号）。
3. **折叠行缺分隔线且与正文不同列（设计不一致收口）** —— 主对话的 `WorkedFor` 行下方有分隔线，子代理转录的 `Worked for` 行没有；且主对话正文与折叠行同为 0 基，而转录里正文挂了 `pl-[22px]`（契约 305 的呼吸带）、折叠行没有，两者相差恰好 22px。

### 14.2 解决方案

**① 大窗宿主上提到消息流层（`src/renderer/src/store/execTranscriptStore.ts` 新建 · `src/renderer/src/components/ExecTranscriptModalHost.tsx` 新建 · `MessageList.tsx` 接线）**

- 单槽 zustand store（同 `confirmStore` / `webSendGateStore` 范式）：`ExecTranscriptTarget { sessionId, msgId, kind: 'workflow' | 'task', agentId?, label }`，命令式入口 `openExecTranscript(target)`；同时只看一个子代理，新目标顶替旧目标，不排队；
- 宿主由 `MessageList` 渲染 —— **`MessageList` 正是折叠的决策者**，宿主天然位于折叠之上，卡片被折掉不影响它；卡片只负责「点一下 → 置目标」；
- 宿主按 `(sessionId, msgId)` 从 `messages` 里**回查原始消息**拿实时快照：折叠只发生在**渲染投影**（`foldFinishedTurns` 的输出）里，底层 `messages` 数组里那条卡始终在，故既不依赖卡片存活、也不丢进度；
- **两个入口共用同一槽位**：`kind='workflow'`（Workflow 卡某行子代理的 ⤢，按 `agentId` 经 IPC 读盘、**运行中**每 3s 轮询）与 `kind='task'`（TaskCard 卡头 ⤢，转录随消息帧到达，直接取 `content.progress.transcript`）。TaskCard 入口此前有**完全相同的自动关窗缺陷**，一并根治；
- **关窗只走两条路**：①用户点 ✕ / Esc / 遮罩；②宿主真卸载（切会话）。**终态绝不关窗** —— 终态只把转录折成 `Worked for` 一行（`closed`），内容仍在，一点就开；另加 `gone` 守卫（`messages.length > 0 && !msg`，即承载卡被回退 / 删除）关窗；`lastShown` ref 保住离场动画期间的内容；
- 轮询停表判据要读「最新」状态但**不把 agent 放进 effect deps**（每个 workflow 帧都是新对象，会把在飞的请求整片打断重起），渲染期同步进 `stateRef` / `liveRef`；**拉取异常不续排**（永久性失败会让轮询每 3s 必败空转），正常返回（含 `missing` / `unavailable` 标记）照旧按 live 续排。

**② header 执行态徽标（`SubagentTranscript.tsx` 新增 `AgentStateBadge` · `SubagentTranscriptModal` 新增 `status?: WorkflowAgentState`）**

- 复用卡面既有五态词汇与既有 i18n 键（`workflowAgentRunning` / `workflowAgentQueued` / `workflowAgentDone` / `workflowAgentFailed` / `workflowAgentCancelled`），**不新造第二套状态名**；运行 / 排队为脉冲徽标，终态为着色图标；
- TaskCard 没有逐成员快照，新增 `cardState(status)` 把卡级 `ToolCallStatus` 映射进同一套词汇（`in_progress`→`running`、`pending` / `proposed`→`queued`、`completed`→`done`、`failed`→`failed`、`canceled`→`cancelled`），使两个入口的徽标读起来是同一件事；
- workflow 卡以**该子代理自己的**状态为准（卡还开着但这条已跑完 → 该折就折），快照里找不到才退回卡级状态。

**③ 折叠行分隔线与同列对齐（`SubagentTranscript.tsx` 的 `WorkedRow`）**

- 折叠行按钮挂 `pl-[22px]`，与正文首字同列；**缩进只挂按钮、不挂外层容器**（展开区里是各自 0 起的折叠过程块，跟着缩进会与顶层过程行错开一整格）；
- 行下方补**通宽**分隔线（`mt-2 border-t border-line`，作为按钮的**兄弟节点**、不带缩进），与主对话 `WorkedFor` 同款；
- 对齐方向**恒为「行右移就正文」**：那 22px 是与工具行文本列贯通的呼吸带，动它会把整片已对齐的过程流带偏（用户 2026-09-28 截图裁决，见契约 305）。用户本次就此明确选定「整行右移 22px」而非「去掉正文 22px」。

### 14.3 验证

1. **新增锚点 17 条**：`WorkflowCard.execModal.test.tsx` 12 条（挂载**整个 `MessageList`** 跑生命周期：终态折叠**不**关窗（WorkflowCard 与 TaskCard 两个入口各一条）· 五态徽标各一条 · ✕ 关窗 · 徽标在 header）；`SubagentTranscript.workedRow.test.tsx` 5 条（分隔线是折叠按钮的**兄弟**且通宽（`mt-2` / `border-line` / 无 `pl-[22px]`）· 按钮有 `pl-[22px]` · 外层容器没有 · 正文与折叠行共用 22px 列 · 进行中不出 `Worked`）；
2. **可失败性自检**：把宿主从 `MessageList` 摘掉 → 恰好 3 条生命周期用例转红，其余保持绿；
3. **全量回归**：`npm run typecheck`（Node + Web + Mobile，含 hooks-guard / check-reuse / ui-guard）零错误；`npx vitest run src/renderer src/shared` **261 文件 / 2563 用例通过**；
4. **待用户实测**（本项无真机验证）：①子代理**运行中**点 ⤢ 打开大窗并保持打开直到该子代理跑完 → 期望大窗**不关**、header 徽标由「运行中」翻为「完成」；②TaskCard 卡头 ⤢ 同款；③展开转录的 `Worked for` 行 → 期望行下方有**通宽**分隔线、时钟图标与正文首字**左缘对齐**；④点 ✕ / Esc / 遮罩仍能正常关窗；
5. **移动端不动**：移动端 `WorkedForRow` 与转录正文同为 0 基且本就有分隔线、内部自洽 —— 本次未改移动端；桌面 22px 与移动 0 的跨端像素一致性属**待决问题**（不在本次范围）。

---

## 15. dsh workflow 子代理执行过程读取通路补齐（2026-10-05，功能设计遗漏补齐）

用户问「dsh 引擎下发了 workflow 里 subagent 的执行任务和过程吗？现在查看执行过程是空的，提示『本次未获得执行过程记录（引擎未下发转录目录）』」。派 workflow 多路探查核对（源码事实 / 真机落盘 / 对抗证伪）后定位。

### 15.1 根因剖析（读取通路只按 Claude 一个引擎规划）

1. **那句提示是如实的，但读路径只认一个字段** —— `transcriptDir` 是 **Claude Code 专有字段**（对 dsh 侧全仓 grep 零命中，工作流工具的输出 schema 只有 `{kind:'background', jobId, runId}` 与 `{kind:'foreground', runId, agentsStarted, result}` 两支，**无任何路径字段**）。而「查看执行过程」的读路径 `SessionManager.workflowAgentTranscript` → `claude/workflowTranscript.ts` **只认这个字段** —— 取不到目录即 `unavailable`，于是**任何 dsh 会话的 workflow 成员都必然读空**。设计时只规划了「Claude 会告诉我们文件在哪」，漏了「引擎不下发路径时怎么读」。
2. **数据一直都在（真机实测）** —— dsh 把每个 workflow 成员落成**独立的 `origin:'subagent'` 子会话**，`tool-workflow/agent-start` 的 `childId` **就是**子会话 id（也就是渲染层 `content.workflow.phases[].agents[].id`，即大窗拿到的 `agentId`）。子会话日志里是**完整转录**：实测单成员 252 事件 / 28 条 assistant 正文 / 70 次 `tool/call` 与 70 次 `tool/result`。落盘探针：300 份会话（v4 275 / v3 25）、93953 帧、195577 事件、零解析错误；8 个含 `agent-start` 的会话共 88 个 distinct childId → **88/88 命中磁盘**（目录名 == childId == 子会话 `header.id`、`origin:'subagent'`、`parentSession` == 父会话 id、与父会话同 projectKey 目录）。
3. **成员同时也会进父侧 catalog** —— 实测 90/90 个 workflow 成员的 `subagent/catalog` 事件**全部存在**，`mode` 恒为 `one-shot`。即适配器既有的子会话实时流通道对它们**本来就成立**（只是此前被 `pendingSubagents` 队列挡在门外，见 §15.4）。

### 15.2 解决方案（走官方 RPC，不读引擎私有落盘）

**① 新增 `src/main/engine/dsh/dshTranscript.ts`（纯函数：归一化事件 → 转录 IR）**

与 `claude/workflowTranscript.ts` **同构同 IR**（都产出 `SubagentTranscriptEntry[]` + `taskPrompt`），只是输入从「JSONL 行」换成「已归一化的 DSH 事件」——「怎么拿到数据」留在各自调用方，翻译器只负责翻译。要点：

- `userMessage` 只认 `sourceKind` 缺省或 `'user'`（子会话里同样会落 goal 续跑轮次、宿主注入的上下文块与子代理汇报，认了会把任务书顶掉或换成一段系统提示）；首个用户消息 → `taskPrompt` 且**不产条目**（镜像 claude 侧口径，任务书由卡面「任务」段承载）；
- `assistantSettled` 先思考后正文（实测 `reasoning` 恒排在 `text` 之前，10089/10089）；`toolCall`/`toolResult` 按 `callId` 配对；
- **孤儿结果剔除**：窗口里没有对应 `toolCall` 的结果只可能来自「压缩器写的 surface 替换副本（原事件在窗口外）」或「窗口切在调用与结果之间」，两者都没有工具名可显示，落到渲染层就是一张标题为 `tool` 的幽灵卡（实测某成员一次轮询里出现 27 张）—— 宁可少一张无名的卡，也不给用户看错标的工具行；
- `mapDshToolKind` 先按**精确表**判（`todo_write` / `job_output` 这类名字若落到子串兜底会被 `write` 误判成 `edit`，把「写待办清单」画成文件改动），表外名字才走子串族兜底。

**② `DshServerHost.readSubagentSnapshot`（官方 `session/follow` 的 subagent 地址）**

复用 `subscribeSubagent` 的只读用法：打开快照即携最近窗口历史，拿到首个 `followSnapshot` 帧后**立即退订**（调用方只要那批历史、不需要续传，留着订阅就是白养一条常驻 follow 流并让共享 WS 永不收尾）。失败一律以 `null` 表达、**绝不外抛**（这是读路径，调用方本就有降级面；把可预期的读失败变成异常只会把降级变成事故）。**读路径也必须自己 `await ensure()` 拉起 server** —— 冷启动窗口内（源码树形态实测可超 30s）卡面已可从磁盘恢复并渲染，而终态成员的模态**不再轮询**，旧实现会让用户看到一次「读取失败」就永久停在那里。

**③ `SessionManager` 按引擎分流**

有 `transcriptDir` 走 Claude 读盘，否则走 dsh 子会话。dsh 分支三条关键取舍：

- `parentSessionId` 必须传**引擎侧**会话 id（`meta.engineSessionId`）—— 服务端按 `header.parentSession` 校验地址归属，传 cyberslots 的会话 id 必被拒（拒绝以 `streamError` 下发，降级为 `unavailable`）；
- `mode` 传 `'unknown'`（该值让服务端**跳过** mode 比对）—— workflow 成员实测恒为 `one-shot`，但**不据此假定**：引擎改版换 mode 时传死值会整片读不到；
- 尾部条数封顶 400（与 claude 侧 `TAIL_ENTRIES` 同口径、同理由：单帧经 IPC 下发，无上限的窗口会把几 MB 结构每 3s 重发一次），**截断如实标注 `tooLarge`、绝不静默**。

**④ 刻意不读盘（方案取舍）** —— `~/.dsh/sessions/**` 是引擎私有格式（v3/v4 双代共存、物理层是一串独立 zstd 帧），读它要自担格式漂移与版本耦合；官方通道把这些全归引擎。本仓 `dshCodec.ts` 虽已有 `scanDshFrames`/`decodeDshFrame` 可复用，但那只服务**写**侧的回读校验，不构成读生产数据的理由。

### 15.3 任务书被尾部窗口截掉（对抗审核逮出，本项最严重）

服务端 `session/follow` 缺省只给**尾部 50 条消息**（`DEFAULT_MAX_MESSAGES`），而派发任务书在子会话**首条**。审核组按服务端 `paginate()` 语义重放真实日志实测：

| `maxMessages` | 可取回任务书的成员 |
|---|---|
| 50（服务端缺省，即修复前） | **55 / 104** |
| 100 | 91 / 104 |
| 200 | 103 / 104 |
| 500（现取用值） | **104 / 104** |

且服务端只回一个 `hasMore` 布尔、**读侧无从补齐**。故读路径显式抬窗，并把 `hasMore` 从协议层（`normalizeFollowItem` 原本**丢弃**它）一路透传到 `WorkflowAgentTranscript.tooLarge`（渲染层本就有该文案）。**截断如实标注、绝不静默** —— 丢掉它会把「只看到尾部」伪装成「这就是全部」。

### 15.4 认领护栏（对抗审核逮出的既有真缺陷）

`DshAdapter.attachSubagentCatalog` 原判据两级，第二级兜底「label 匹配不上就取**最早未认领**的一张」。真机实测两条事实叠加即出事：

- workflow 成员的 `subagent/catalog` **恒无 label**（90/90）；
- 且**恒早于** `tool-workflow/agent-start`（92/92）到达。

此时 `pendingSubagents` 队列里那张卡是**别人的**，兜底会把该成员的 `childId` 绑到无关卡上 —— **错流**（子会话实时流接上别人的卡）+ **错结算**（该卡被别人的结局收走）。现改为**只按 label 精确匹配**，未命中即记账返回且**不摘队列**（带 label 的 catalog 之后仍可精确认领该卡；前台与 one-shot 作业的结果帧本就经 `settleSubagentByCallId` 就地收卡，不依赖认领）。代价如实登记：若那张卡**自己的** catalog 也无 label，continuable 派发卡会停在 `in_progress`（实测 continuable 恒带 label，此路不可达）。

### 15.5 转录 key 稳定化（共享件，全引擎受益）

转录条目的 React key 原为 `st-${seq}-${i}`，而 dsh 的 `seq` 曾是**窗口内自增**：快照是滑动尾部窗口，窗口一平移 key 整体错位 → 运行中的卡每 3s 轮询就把展开的正文 / 工具组**整片重挂载**（审核组跑真实数据实测：单次窗口推进 **49/104** 个成员重键、**2231/12969** 条条目换 key）。修法两处：

- `dshTranscript` 的 `seq` 改由**事件的持久 seq** 派生（`protocol.normalizeWireEvent` 早已打上该字段），同一事件可产思考 + 正文两条，用 `seq*2` / `seq*2+1` **分槽**（既唯一又单调）；
- `buildTranscriptMessages` 的 key 去掉窗口相对的 `-${i}`（`seq` 本就唯一，`-${i}` 是冗余且会随窗口平移而变）—— 这是共享件，**全引擎受益**。

`seq` 在转录 IR 里只作**条目身份**（`mergeSubagentTranscript` 以它为键整体替换），不参与分组，故非连续无碍。

### 15.6 验证

1. **新增锚点 24 条**：`src/main/engine/dsh/dshTranscript.test.ts` —— taskPrompt 抽取（含 `sourceKind` 六种注入归因一律不认、空正文不占位）· assistantSettled 分槽与先思考后正文 · 工具配对与 `isError` 反相 · **孤儿结果剔除** · seq 由持久 seq 派生且窗口平移不错位 · 工具名精确表优先（`todo_write` 不得被判成 `edit`）· **v3/v4 两代 wire 形态归一后同形**（v4 一等工具消息 vs v3 `ToolResultBlock` 包装）；
2. **认领护栏锚点 1 条**（`DshAdapter.subagent.test.ts`）：**能红自检** —— 把 `const pending = at >= 0 ? this.pendingSubagents[at] : undefined` 改回旧兜底 `this.pendingSubagents[at >= 0 ? at : 0]`，该用例必红（`childListeners.has(CHILD_A)` 转 true = 子流错接；CHILD_A 的结算通知会把这张卡收成 `completed` = 错结算）；
3. **聚焦套件**：`npx vitest run src/main/engine/dsh src/main/engine/claude/workflowTranscript.test.ts src/shared/subagentTranscript.test.ts src/renderer/src/components/SubagentTranscript.*.test.tsx` → **17 文件 / 243 例全绿**；
4. **真机探针**（对 `~/.dsh/sessions` 实读，非推断）：88/88 成员 childId 命中磁盘且身份四项逐条相符；按修复后的管线端到端重放 **104 个成员 → 104/104 出转录、104/104 有任务书、0 重复 seq**（合计 28280 条条目，均 272 条/成员）；
5. **待用户实测**：打开任一 dsh 会话里已跑完的 workflow 卡 → 点某成员行右侧 ⤢「查看执行过程」→ 期望看到**完整过程**（思考 / 正文 / 工具调用与结果）与**任务书**，而非「本次未获得执行过程记录」；运行中的成员应能看到过程**实时增长**且展开的段落**不被收起**（key 稳定化）。

### 15.7 遗留（如实登记）

- **`ts` 恒为 0**：归一化事件不带时间（会话事件的 `time` 在 `normalizeWireEvent` 就已丢弃），而 `ts` 在转录 IR 里不只是排序键 —— 它经 `buildTranscriptMessages` 变成 `createdAt`，进而决定折叠行耗时与思考行「for Ns」。**不伪造**（编出来的耗时是假事实），代价是这些时长显示不出来，属如实降级；要修需在协议层保留事件时间。
- **轮询成本**：模态每 3s 重拉一次全量快照（实测中位约 1.9MB）。更优设计是常驻订阅或游标增量，属架构改进，本次未做。

## 16. omp 子代理存活信号 · 转写文件采集 · 后台账目按真实写入顺延（2026-10-06，功能设计遗漏补齐，契约 354）

### 16.1 用户诉求与根因（功能设计遗漏：omp 派发后整段静默，卡面无从证明它还在跑）

用户报障「omp 对话里 subagent 都卡死没响应？」。实测结论是**子代理没卡死**：事故样本
`AuditCardReview` 从 22:01 起跑，到核查时已跑 38 轮、单轮 max 思考最长 104s，转写文件仍在追加
（22:20:21 与 22:20:25 各有新的工具调用行）。用户之所以读成「卡死」，是产品侧的形态问题：

- omp 经 ACP **只发一次** `Running background task X...` 回执，之后**整段静默**；卡面进度行因此是一行永不变的文字；
- 卡头星轨公转与底缘 `card-sweep` 只表达「卡处于运行态」，与子代理实际有没有推进无关 —— 引擎侧真死了它照转不误；
- 后台账目**从派发时刻**起算 15 分钟硬到点（`BG_LIFETIME_FALLBACK_MS`），事故当天 22:16:28 就被判「已结算」而子代理此后仍在推进 —— 界面的「后台任务运行中」随之错误消失，进一步坐实「它没了」的错觉。

判据：**功能设计遗漏** —— 子代理卡的「在途」语义只规划了「有帧在流」，没规划「无帧时如何证明还活着」；
omp 恰好是唯一「派发后无逐任务进度帧」的引擎（claude/codex/KAP 都有子会话事件流）。

### 16.2 信号源：子代理自己的转写文件（唯一实时来源）

`<父会话 artifacts>/<agentId>.jsonl` 是 omp 子代理唯一的实时落盘（与 `./subagentUsage` 采 token 的是同一份文件）。实证写入形态：

- assistant 消息在**模型响应完整结束后**整条落盘（思考 / 正文 / 工具调用同一条）——「等模型」期间文件不动是**正常**的，不是卡死；
- 每个工具开跑写一行 `custom/tool_execution_start`，结果回来写 `tool_result` 行。

新增 `src/main/engine/omp/subagentTail.ts`（每个子代理一个 `OmpSubagentTail` 实例）：

- **增量读**：按字节 offset 推进，只读新增区间（复用 `./subagentUsage` 的 `readRange`/`statSafe`），
  半行留待下次（offset 只推进到最后一个换行），坏行丢那一行不连累整份采集，文件被截断即回退到 0；
- **活动快照**：只给「最后一次真实写入时刻」（`activity.at`）；**不推断阶段**（2026-10-06 删，见 §19.1 —— omp 工具毫秒级即回、末行恒为 `toolResult`，阶段是常量而非信号）；
- **产出**：进度行（最近工具调用的 `名: 意图`，取入参 `i`/`command`/`path`… 兜底为工具名）、过程流增量条目
  （复用共享件 `../subagentStream` 的 `SubagentStream` —— 契约 150/154 的「按 seq 整体替换 / 不计大小全文 /
  结构事件先冲刷尾条」全部继承，工具入参输出**不截断**）、`activity` 存活快照、`stats`（工具数 / 累计 token / 已用时）；
- **只在有新写入时出帧**：静默期不发帧，「已静默多久」由消费端按 `activity.at` 自行计时，不靠主进程心跳刷屏。

### 16.3 存活判据与双端呈现（契约 354）

判据单一真源 `src/shared/subagentLiveness.ts`（双端共用）：

- `subagentLiveness(idleMs)`：`>= SUBAGENT_QUIET_AFTER_MS`（**5 分钟**）= `quiet`，否则 `active`。阈值取 5 分钟的依据是实测单轮 max 思考上限 104s —— 取小了会把「正在长思考」误报成静默；
- **绝不下「已死」结论**：本应用只知道「多久没写入」，真死由引擎进程退出扫卡（`cancelOpenSubagentCards`）处理；静默态只如实陈述「已静默 N」，中性色、不加警示、**不扩契约 212 的三态微标**；
- 文案：**只有静默一种**（`subagentQuiet`「已静默」，i18n 四处齐备：桌面 `domains/misc.ts` 与手机 `zh.ts`/`en.ts`/`types.ts`）；活跃期**不渲染任何字**（2026-10-06 收口，见 §19.1）。

双端微标 `SubagentLivenessChip.tsx`（桌面 `src/renderer/src/components/`、手机 `mobile/src/components/`）
挂在任务卡在途进度行右侧，**只在静默超阈值时**显示 `已静默 6m 2s`（活跃期不渲染任何字，见 §19.1）；进度行本身改为采集器给出的
工具意图，卡片分行条件由「有进度行」放宽为「有进度行**或**有存活信号」（否则只有存活信号的首帧会把行整条吞掉）。

**钟差口径（契约 44）**：手机端与桌面非 NTP 对齐，投影层（`src/main/remote/settingsProjection.ts`）把 `at`
折算成 `idleMs`（主进程时钟下的「已静默毫秒」）后才下发，手机端按**收帧时刻**起算本地流逝（`remoteIdleMs`），
两端都不裸减对方时钟；`activity` 只在卡**在途**时下发（终态卡的存活判据没有意义）。

### 16.4 后台账目按真实写入顺延（同批修掉「账目先于事实收口」）

`bgJobs` 记录增 `extendable`（= 引擎**未**声明 `timeoutSeconds`）：采集帧带 `grew`（真实新写入）时调
`extendBgLifetime(activity.at)`，把未声明超时的 `task` 作业顺延到「最后一次写入 + 绝对上限 + 宽限」。
**引擎声明了工具超时的作业是硬上界，不得被续命**（到点会被引擎杀）。只顺延不缩短；超过上限仍无写入照旧结算。

配套的**复挂纪律**：`ToolCallContent.subagent` 在折叠层是**整对象覆盖**，任何只带 `{ model }` 的徽标帧都会顶掉
`stats`，故适配器所有发 `subagent` 的出口统一走 `slotSubagent(slot)`；采集器接管后，ACP 回执那句
`Running background task…` 也不得再把进度行顶回去（`!this.subTails.has(...)` 门控）。槽位收终态 / 引擎死亡扫卡 /
适配器销毁三条路径分别走 `finishSubTail`（补采尾巴 + 冲刷过程流尾条 + 摘采集器）与 `stopSubTails`（只停表清账、**不广播**）。

### 16.5 验证

1. **新增 4 个测试文件**：`src/shared/subagentLiveness.test.ts`（阈值边界 / 回拨时钟 / 手机端钟差折算 / 文案键优先级）、
   `src/main/engine/omp/subagentTail.test.ts`（活动快照只给 `at` / 无写入不出帧 / 半行不消费 / 追赶合并一帧 / 坏行隔离 /
   工具配对与全文不截断 / `finish` 补采）、`src/main/engine/omp/OmpAdapter.subagentTail.test.ts`（端到端接线：
   fanout 子卡带 `activity` 与 `stats` / 徽标帧复挂 stats / 回执不顶进度行 / 终态摘采集器 / **账目顺延且声明超时者不续命** /
   agentId 含分隔符不采 / dispose 停表不广播）、`mobile/src/components/SubagentLivenessChip.test.tsx`（读数 = `idleMs` + 本地流逝 / 新帧重置 / 过阈值改写）。
2. **可失败性自检（契约 203）**：逐项把实现改坏 —— `poll` 恒出帧、
   `extendBgLifetime` 调用点短路、徽标帧退回只带 `model`、`remoteIdleMs` 去掉本地流逝 —— 对应用例**逐条转红**，还原即绿。
3. **真实数据探针**：对事故样本 `AuditCardReview.jsonl`（本机 `~/.omp/agent/sessions/**`）实采，
   识别出 84 次工具调用 / 222 条过程流条目 / 累计 4,352,947 token / 已用时 40 分钟 / 空闲 0 秒，`phase = model`，
   与「它仍在推进」的独立观察一致。
4. **回归面**：`npx vitest run src/main/engine src/main/remote src/shared mobile/src/components src/renderer/src/components/MessageItem`
   → **394 文件 / 4699 例通过**（2 例既有 skip）；`npm run typecheck`（node + web + mobile 三端含守卫链）全绿。
5. **待用户实测**：派发一个 omp 后台 `task`（如 `:max` 思考的 reviewer）→ 卡片进度行应显示工具意图、
   右侧微标**活跃期不显示任何字**、静默超过 5 分钟才出现「已静默 N」；展开卡应能看到过程流与用量统计；
   手机端同一张卡应显示同样读数。

### 16.6 遗留（如实登记）

- 阈值 5 分钟是**产品取舍**（实测单轮最长 104s 的安全余量），不是引擎事实；引擎侧真死仍以进程退出扫卡为准。
- 采集按 2s 轮询 + 增量读字节，成本与在跑子代理数线性；未做 inotify 类事件订阅（跨平台收益有限）。


## 17. 执行过程「耗时显示 + 轮询停表」收口（2026-10-06，功能设计遗漏补齐，契约 355）

接续 §15（dsh 读取通路补齐）。本批修两处「只按单引擎规划、漏了 dsh 形态」的功能设计遗漏：**转录耗时恒为 0**、**两端轮询无上界**。

### 17.1 转录耗时恒为 0 —— 时间在归一化就被丢弃（P1）

- **现象与真源**：dsh 成员的执行过程能读出正文，但「Worked for」与思考的「for Ns」**恒为 0**。转录 IR 的 `ts` 不是排序键而是**时长真源**（经 `createdAt` 驱动这两处显示）。`dshTranscript.ts` 原先硬编码 `ts: 0`，模块注释如实写着「事件不带时间」—— 但那不是引擎没给，是本程序**归一化时丢了**。
- **根因**：`normalizeWireEvent` 只从帧上盖 `seq`，同一帧的 `time` 被丢弃（协议注释已写「携 seq/time」，代码只取了 `seq`）。
- **改法**：① `normalizeWireEvent` 里 `time` 与 `seq` **同处盖章**，且**只在 `time !== undefined` 时塞键**（缺 `time` 不写键，与「事件不带 time」等价，不伪造）；② `DshNormalizedEvent` 各成员统一加可选 `time?: number`；③ `dshTranscript` 四处 `ts: 0` 全改 `evt.time ?? 0` —— 同一事件产出的 think / text 两条**共用该事件的 `time`**（同源同事件），缺 `time`（旧服务端 / 构造方未带）回退 0，行为与改动前等价。

### 17.2 无上界轮询：终态判据原先只认成员状态（P2 问题 1）

- **现象**：两端「查看执行过程」都按 3s 续排，判据只看**成员**是否还在跑；而成员状态依赖 `agent-end` 帧，**丢帧时成员永久停在 `running`**，轮询就再无上界。
- **改法（两端同口径）**：桌面 `ExecTranscriptModalHost` 的 `isLive` 改为「**成员自己的状态 ∧ 卡（run）未终态**」；手机 `TurnParts` 同口径。workflow 卡有成员快照时按此判据，快照里找不到（老 run / 引擎未下发该成员）退回卡级状态；task 卡无逐成员快照，仍以卡级状态为准。
- **停表 ≠ 不拉**：终态冷开仍照常**首拉一次**，把已落盘的转录读出来（用例显式钉住「首拉照常发生且数据落地」）。

### 17.3 零推进阶梯退避（P2 补强：兜底终态判据收不住的那条路）

- **为什么还要一条与状态无关的上界**：终态判据覆盖「run 已终态但成员卡 running」，但收不住**「后台 run 期间 server 崩溃」**—— 没有 `turn.ended` / `run-end` 收口，卡恒 `in_progress` + 成员恒 `running` + 拉取恒 `unavailable`，终态判据**永不满足**，轮询依旧无上界。
- **指纹与阶梯**：以「**尾条 `seq` 是否前进**」为推进指纹（`unavailable` / `missing` 的空 `entries`（tail=undefined）与「内容从有到无」都**不算**推进），零推进逐级放慢 **3s → 10s → 30s**，连续 **10 次**零推进（约 250s）后**停表**；重开执行过程即重试（与「拉取异常不续排」同款出口）。
- **双端唯一真源**：阶梯与阈值下沉 `@shared/subagentTranscript`（`TRANSCRIPT_STALL_BACKOFF_MS` / `TRANSCRIPT_STALL_LIMIT` / `transcriptPollDelayMs`），桌面与手机引用同一份，杜绝两端各写一份阶梯漂移。

### 17.4 验证

- 定点 4 文件 **107 例全绿**：`src/main/engine/dsh/dshTranscript.test.ts` + `src/main/engine/dsh/protocol.wire.test.ts` + 桌面 `WorkflowCard.execModal.test.tsx`（含「轮询停表（run 终态兜底收口）」describe 5 例）+ 手机 `TurnParts.workflowCard.test.tsx`（含「执行过程轮询停表（run 终态兜底）」describe 4 例）。
- **能红自检（契约 203）**：把 pull 里的 stall 退避摘掉（退回恒 3s 续排），「子路径 B」用例必红 —— 停表断言数不上号。
- dsh 回放快照 3 场景（`assistant-stream-text` / `snapshot-projections` / `tool-result-v4`）期望随 P1 刷新，diff **仅 `time` 字段**（无其它语义变化）。
- **待用户实测**：打开 dsh workflow 卡成员的 ⤢ 执行过程 → 耗时/思考「for Ns」显示真实值；run 进终态后不再每 3s 拉取。

### 17.5 如实声明（未做）

- **增量传输（交接文档「问题 2」）未做**：其设想在主进程对已取回的全量快照做 `seq` 过滤，但引擎仍每 3s 分页与序列化、主进程仍要解析 MB 级 JSON，只省了出主进程那一段；且把「增量事件」直接喂给无状态 `buildDshTranscript` 会让 `seenCalls` 为空、跨批次的 `tool_result` 被当孤儿丢掉。真要做得先把转录构建器改成有状态、并在主进程常驻一条 follow 流，属另一批。
- **快照刷新器**：`test/snapshot/dsh.refresh-tmp.test.ts` 是一次性刷新器，用毕即删，不入库（refresh 模式无写盘实现）。


## 18. omp 单发 task 的派发回执认领补齐 —— 根除「刚派发即成已完成态」与幻影父卡（2026-10-06，功能设计遗漏补齐，契约 363）

接续 §16（存活信号）。§16 让子代理卡在无帧期也能证明「还活着」，但那份实现只在**槽位成功关联到 agent** 时生效 —— 本批修的就是「关联这一步漏了一种回执形态」导致整条链路失效。

### 18.1 用户诉求与根因（功能设计遗漏：单发回执形态没进认领清单）

用户附手机端截图报障「omp 子代理刚派发就变成结束态的样式，里面也没有过程只有个结果摘要，都没执行完怎么有结果摘要」。截图里那张卡的状态是「已完成」、正文是
`Spawned agent \`ZCode DWF 引擎调研\` (job \`ZCode DWF 引擎调研\`). Results auto-deliver; NEVER poll. …` —— 这是**派发回执**，不是产物。

根因在 `fanoutUpdate` 的 ① 步：认领 agent 的正则只写了一种形态 `- \`X\` (job \`Y\`)`（多 agent 的逐行列表），而**只含一个任务的 `tasks` 数组**走的是另一种排版 —— `Spawned agent \`X\` (job \`Y\`).`，**没有 `- ` 前缀**。漏认之后连锁三步：

1. 槽位始终没有 `agent` 关联；
2. ⑥ 步的规则是「整卡 `completed` 且槽位无 agent ⇒ 按同步 fan-out 收敛」，于是把这条派发回执**当成子代理的结果**结算（卡刚派发即 `completed`，回执文本成为卡面正文 —— 因不匹配 `isJobReceipt` 的整段回执行判据，连 `receipt` 正名都没打上，直接冒充「结果摘要」）；
3. 所有槽位已结算 ⇒ 父台账被删 ⇒ 之后父 id 的 `Running agent …` 帧失去归属，被当成新工具卡发出**幻影父卡**（用户截图里那两张标题为 `call_…` 的卡）。

日志侧的证据链一致：`10:37:30` 两条 `task fanout split into subagent cards … count:1`，紧接着两条 `background job dispatch sniffed`，卡面再无后续。

### 18.2 改法（`src/main/engine/omp/OmpAdapter.ts`）

① 步的匹配改为同时认两种排版：

```
/(?:- |Spawned agent )`([^`]+)` \(job `[^`]+`\)/g
```

关联成功之后，槽位进入正常的后台子卡生命周期：⑥ 步的「无 agent 才收敛」不再命中（保持 `in_progress`）、父台账不删（后续帧继续路由进 `fanoutUpdate`）、§16 的转写采集器按 `armSubTails()` 正常接管（`hasOpenAgentSlot()` 为真 ⇒ 2s 轮询出存活信号与过程流）。

### 18.3 验证

- 新增用例（`src/main/engine/omp/OmpAdapter.test.ts`，「单任务 tasks 数组的 Spawned 回执只关联 agent，不结算子卡也不删父台账」）钉住三件事：回执后子卡仍为 `in_progress`、**从不出现** `completed`、**从不出现**父 id 的卡；随后真正的 `Background task X complete.` 仍能收敛该子卡。
- **契约 203 能红自检**：把正则收回单形态（`- \``）该用例即红（断言 `in_progress` 收到非 `in_progress`），还原即绿。
- 回归面：`src/main/engine/omp/OmpAdapter.test.ts` + `OmpAdapter.subagentTail.test.ts` **2 文件 / 133 例全绿**（含 §16 的存活信号端到端接线）。
- **待用户实测**：重启后并行派两个子代理 → 卡保持运行态、卡尾静默时出现「已静默 N」、点开有过程流、不再出现 `call_…` 多余卡。本次未在真机验证（用户截图来自修复前的旧代码运行的会话，已结算的卡不会自愈）。

## 19. omp 子代理卡去「阶段文案 + 活跃期计时」· bash 命令卡补命令回显（2026-10-06，功能设计遗漏补齐）

接续 §16（存活信号）与 §18（派发回执认领）。§16 把「还活着」的证据做进卡面，但**呈现口径本身有两处设计失误**，本批按用户实测反馈收口。

### 19.1 「等待模型」是常量，不是信号（P1）

用户原话：「等待模型文字可以去掉了因为一直显示，明显取数逻辑不对」。

根因在 §16 定的 `phase` 判据本身。它按「有没有未收结果的工具调用」在 `tool` / `model` 之间切换，而 omp 的工具调用**毫秒级就返回**：转写文件落盘时，`toolCall` 与 `toolResult` 往往同批写入，采集器读到的那一刻 `pending` 已空 ⇒ `phase` 恒为 `model`。也就是说这个字段在真实数据上**几乎永远是同一个值**，用户读到的「等待模型」不是状态，是常量。

同批删掉的还有活跃期计时（`12s` → `17s` 每秒走字）。它 = 「距最后一次写入多久」= **当前步骤耗时**，每次写入归零；用户读到的只是「这一步跑了多久」，既不是存活信号（那个只在**静默超阈值**时才成立），也不是进度。两者叠加的结果是卡面常驻一段无信息量的文字 + 一个每秒跳动的秒表，反而稀释了真正的静默告警。

**改法（阶段字段全链路删除，不做半留）**：

- `@shared/subagentLiveness`：删 `SubagentPhase` 类型、`SubagentActivity.phase` / `.tool` 字段、`SUBAGENT_LIVENESS_KEYS` 与 `subagentLivenessKey()` —— `SubagentActivity` 只剩 `at`（最后写入时刻），`RemoteSubagentActivity` 只剩 `idleMs`；
- `omp/subagentTail`：删 `pending` 台账与 `syncPhase()`；`custom/tool_execution_start` 行仍算「有新写入」（`grew` 语义不变），只是不再解析内容；
- 手机投影（`src/main/remote/settingsProjection.ts`）：`toRemoteSubagentActivity` 只折算 `idleMs`；
- 双端 `SubagentLivenessChip.tsx`：**活跃期 `return null`**，只在 `subagentLiveness(idle) === 'quiet'` 时渲染 `已静默 N`（中性色 `text-ink-soft`）；
- i18n 四处（桌面 `src/renderer/src/i18n/domains/misc.ts` + 手机 `zh.ts` / `en.ts` / `types.ts`）：删 `subagentPhaseStarting` / `subagentPhaseModel` / `subagentPhaseTool` 三个死键，`subagentQuiet` 保留。

**留存的不变量**：静默阈值 5 分钟、钟差折算（契约 44）、「绝不下『已死』结论」三条全部不变 —— 本批只删「活跃期说什么」，不动「静默时说什么」。

### 19.2 bash 命令卡只有 OUTPUT 没有命令（P2）

用户原话：「bash 命令卡怎么只有 output 没有指令内容，如果时间只是该步骤的时间，那么也可以不要了」。

工具卡的标头与展开区 Command 段的数据源都是转录条目的 `text`（`buildTranscriptMessages` → `titleOf(entry)`）。omp 采集器原先 `pushToolCall` 只传 `toolName: 'bash'`，`text` 因此退化成工具名；而配对时 `tool_result` 分支用 `output` 覆盖 `content.text`（`content: { text: text || card.content?.text }`），展开区于是只剩 OUTPUT。

**改法**：execute 类工具（`TOOL_KIND[name] === 'execute'`）且入参带非空 `command` 时，条目的 `text` = **命令原文** —— 与 codex 适配器 `pushToolCall({ text: cmd, input: ... })` 同口径。`read` / `grep` 等非命令类工具仍以工具名作 `text`（它们的入参不宜作标题）。

### 19.3 验证

- 4 文件 **25 例全绿**：`src/shared/subagentLiveness.test.ts`、`src/main/engine/omp/subagentTail.test.ts`、`src/main/engine/omp/OmpAdapter.subagentTail.test.ts`、`mobile/src/components/SubagentLivenessChip.test.tsx`。
- 新增断言：`activity` 对象**只含 `at` 一个键**（`Object.keys(f1.activity)).toEqual(['at'])` —— 阶段字段复活即红）；bash 条目 `text` = 命令原文（`expect(calls[0]).toMatchObject({ text: 'git diff --stat', toolKind: 'execute' })`）；`read` 条目仍为工具名；手机微标活跃期 `textContent === ''`、过阈值才出现 `已静默 5m 1s`。
- `npm run typecheck:node` + `npm run typecheck:mobile` 通过；`typecheck:web` 一处失败位于 `src/renderer/src/components/SettingsView.pricingWorkdays.test.tsx`（其他会话在途文件，非本对话改动）。
- **待用户实测**：重启后重新派发 → 进度行右侧不再有任何文字；静默超 5 分钟才出现「已静默 N」；展开 bash 条目能看到命令。

## 20. 子代理任务卡模型漂移徽标去警示色与去报警符（2026-10-08，功能设计遗漏收口，契约 378）

用户附实拍截图反馈「sonnet -> qwen 也不用红色吧，看着像报错了似的」—— 子代理卡模型徽标的「配置 → 实际」对账（如 `⚠ sonnet → qwen3.8-flash`）带着警示色与感叹号，把正常的网关映射误读成了任务报错。

### 20.1 根因（功能设计遗漏：对账信息只规划了「同屏呈现」，漏了「视觉分级」）

「卡头元数据来源诚实契约」（本文件 §1，契约 218）把「我配的 → 实际跑的」做成卡面同屏对账，方向正确；但对账 ≠ 错误 —— 漂移（`content.subagent.drift === true`）是引擎/网关改写配置的**正常事实**，用报警色（`text-warn`）+ `⚠` 表达属过度警示，与同卡真正失败语义的 `Failed`（`text-err`）在视觉上撞车，用户第一眼会读成「这个子代理出错了」。

### 20.2 改法（双端同口径，只改呈现）

- **桌面（`src/renderer/src/components/MessageItem.tsx` · TaskCard）** —— 漂移徽标 `<span>` 由 `text-warn` 收敛为 `text-ink-soft`，文案由 `⚠ {configured} → {actual}` 改为 `{configured} → {actual}`；`<Tip>` 悬浮诊断（`subagentModelDriftTip`，含「配置被引擎或网关改写」解释与兼容性审计指引）保留不动。
- **手机（`mobile/src/components/TurnParts.tsx` · TaskCard）** —— 同口径：类名三元分支去掉 `text-warn` 一档（只留推断值 `text-ink-faint`），文案去掉 `⚠` 前缀；`title` 悬浮说明保留。
- **不受影响**：推断值 `≈`（`text-ink-faint`）与引擎自报值（中性）的渲染不变；数据层 `drift` / `configured` 字段、兼容性审计 `model-drift` 记录、i18n 三键（`subagentModelDriftTip` 等）全部不动 —— 本改动**只作用于呈现**。

### 20.3 验证

- 双端锚点用例更新为「中性断言」：`MessageItem.subagentBadge.test.tsx` 的漂移用例断言 `not.toContain('⚠')` + 徽标 `className` `not.toContain('text-warn')`（该文件 **21/21** 全绿）；`mobile/src/components/TurnParts.taskCard.test.tsx` 同构断言（该文件 **61/61** 全绿）。
- **契约 203 可失败性自检**：故意把桌面断言翻成 `toContain('text-warn')` → 用例精准转红（`Expected: "text-warn" / Received: "… text-ink-soft"`），还原复绿。
- `npm run typecheck`（Node / Web / Mobile 三配置 + `hooks-guard` / `check-reuse` / `ui-guard` / `agents-md` / `notes-guard` 五道静态守卫）通过。
- **待用户实测**：重启后查看子代理任务卡模型徽标 —— 漂移对账应为中性墨色 `配置 → 实际`（无红色、无 ⚠），悬浮提示仍解释「配置被引擎或网关改写」；推断值仍为 `≈` 弱化色。
- **附：提交窗口内的并发事故（契约 359 重演）** —— 本改动在等待提交期间**两次**被并发会话的「陈旧基线整文件覆盖」静默回退（`TurnParts.tsx` 漂移徽标被整体写回 `⚠` + `text-warn`），已按「`git show HEAD:<file>` + 仅本会话编辑」重建并以隔离暂存提交。

## 21. 后台子代理单独停止（2026-10-18，新增功能，契约 343 修订）

后台子代理（detached）在回合中止后仍继续运行，此前唯一停止路径是撤销会话 / 回合 —— 而撤销会连前台子代理一起杀死。用户需要「只停这一个后台子代理、不动主回合」的通道。

### 21.1 设计裁决

- **入口只放大窗 header**：卡片正文不放停止按钮（卡是折叠子树、终态即收，放卡上会在折叠后失去入口；大窗是既有生命周期宿主）。
- **只对后台运行态出现**：`background === true` + 卡运行中 + 卡上带引擎侧 ids。前台子代理跟回合停（`cancel()` 已覆盖），终态无可取消。
- **单点即停、无确认弹窗**：停止是低风险可重试动作，确认弹窗会拖慢操作；点击后按钮变「停止中…」并禁用，直到引擎 lifecycle 终态帧收卡。
- **不乐观改卡状态**：终态归属唯一真源是引擎帧（契约 210），点击只发请求；12s 无终态则给中性兜底提示（「停止请求已发送」），不伪造结果。
- **批量卡按成员聚合**：一张卡可能对应多个引擎子代理 id（批量派发），一次点击全停；`{cancelled,noop,failed}` 计数如实回传，部分失败给带计数的 warn toast。

### 21.2 端到端链路

- **数据面**：`OmpRpcAdapter.emitSubagentCard` 把**仍在运行**的成员引擎 id 聚合进 `content.subagent.ids`（`runningIds`，仅运行中、不展示给用户）；`ToolCallContent['subagent'].ids?: string[]` 与 `RemoteTaskCardView.subagent.ids` 双端协议同步。
- **适配器**：`OmpRpcAdapter.cancelSubagent(subagentId)` 发 `cancel_subagent` RPC；`{success, data:{cancelled}}`，`cancelled === false` 表示「已结束 / 未知」的 no-op 成功（不计失败）。
- **编排层**：`SessionManager.cancelSubagents(sessionId, ids)` 去重、空串剔除、单 id 失败隔离（一个失败不拖累其余），返回 `{cancelled,noop,failed}`；适配器无此通道时明确拒绝（不静默空转）。
- **跨端**：IPC `session:cancel-subagents` + 手机 RPC `session.cancelSubagents`（参数上界 ≤64 个 / 单 id ≤128；超时 65s 与主进程 60s 对齐）。
- **双端 UI**：桌面 `SubagentTranscriptModal` / 手机 `SubagentTranscriptSheet` 的 header 状态徽标左侧「■ 停止」；busy「停止中…」；toast 分「已请求停止 / 已结束 / 部分失败 N 个 / 失败」；i18n 七键四处齐备（契约 206）。

### 21.3 批量部分终止的卡生命周期（审核揪出的 P1）

适配器原先对**整张卡**发终态帧：批量卡里一个成员先完成，卡即被 `SettledTools.guard` 锁死并 `background:false` → 存活成员的停止入口消失。修法：终态帧先看同卡是否还有运行中成员，有则保持 `in_progress`（detached 保留 `background:true`），**只有最后一个成员终态才收卡**。`OmpRpcAdapter.test.ts` 补断言，契约 203 变异证明（还原旧逻辑 ⇒ 恰好该用例转红）。

### 21.4 验证

- `OmpRpcAdapter.test.ts`（取消 true/false + 批量部分终止）、`SessionManager.cancelSubagents.test.ts`（去重 / no-op / 失败隔离 / 无通道拒绝）、`WorkflowCard.execModal.test.tsx`（桌面按钮显隐 + busy + no-op / 部分 toast）、`mobile/src/components/TurnParts.taskCancel.test.tsx`（手机同构）全绿；定向 21 文件 / 292 例通过；`npm run typecheck` 三配置 + 全部门禁通过。
- **待用户实测**：后台子代理卡点 ⤢ → header「停止」→ 变「停止中…」→ 引擎终态帧到达后卡收 canceled、用量仍入账；前台 / 终态卡无按钮；批量 3 个成员先完成 1 个时卡保持运行中、停止按钮仍在。

## 22. omp 批量 task 派发按成员拆卡（2026-10-22，功能设计遗漏补齐，新增契约 463）

### 22.1 根因（功能设计遗漏：卡的单位选了「派发调用」，而 IR 与 rail 的单位都是「子代理」）

用户报障「这个对话正文只显示一个 subagent，为何后台任务显示两个」。核对真实会话（消息库卡片 `transcriptIds` 两个成员、引擎会话 JSONL 里同一次 `task` 调用 `arguments.tasks` 两个槽位）确认：omp RPC 的批量 `task` 一次派发 N 个子代理，而实时适配器按 `parentToolCallId` 把它们聚合进**一张卡**（`cardId = parentToolCallId`）。卡级 `title` / `progress.line` / `content.text` / `taskPrompt` / `stats` / `model` 全部是 last-writer-wins，于是正文冒认第一个成员、进度显示另一个成员的行、结果只留最后一个成员；第二个成员的执行过程在正文里没有任何入口（`transcriptIds[0]` 之外只能靠 rail）。而 codec 的 IR 明确写着「一次 fanout 多个子代理，IR 里没有『同一次 fanout』这个事实」，claude / codex 等引擎本来就是一子代理一卡 —— 属功能设计遗漏，非数据错乱。

用户裁决：**一次批量派发应显示成多个子代理卡，派发行本身没有展示价值**（隐藏父派发卡）。

### 22.2 改法

- **拆卡判定与卡号**（`src/main/engine/omp/OmpAdapter.ts`）—— `tool_execution_start` 的 `toolName === 'task'` 且 `args.tasks.length > 1` 时进入拆卡路径：每槽位一张卡，卡号取**稳定槽位键** `subagent-card:<parentToolCallId>:<slotIndex>`（引擎侧 id 只作寻址/取消/rail 键，模型自选 name 可重复）。`N === 1` 与前台/无 `tasks` 形态保持原父卡路径。
- **父卡抑制与发卡时序** —— start 只建视图并立即发每成员 receipt 卡（`in_progress` + `receipt`，不写 `ids` / `transcriptIds`），父派发卡整帧抑制；`tool_execution_end` 的 `details.progress[]` 按 `index` 认领成员、adopt 引擎 id、回填角色/模型/统计并升级为运行态；`details.async.state === 'running'` 才置 `detached`。占位 id（`slot:<i>`）不得写进 `transcriptIds`，卡头也不回落合成卡号。
- **逐成员结果回填** —— `<task-result>` 信封支持 `<output>` / `<preview full-output=…>` / `<merge-summary>` 与 `duration`（`5m22s` / `1.5m` / 纯毫秒）；`details.jobs[]` / `details.results[]` 只回填结果与 `resolvedModel`、不结算 rail（契约 419）；空正文的终态信封同样收卡（否则卡停在 `in_progress` 直到会话结算被标 canceled）；回填只许变长并置 `resultSettled`，settle 时保留已回填产物。
- **同名再派发守卫** —— `recentRuns` 记录旧 run 区间：推算起点落在旧 run 区间内，或时长与旧 run 相近且当前 run 已流逝明显不符，判为旧结果并审计。**歧义如实记录**：`wait` 快照只有 `durationMs`、无绝对完成时刻，「旧 run 的迟到结果」与「新 run 的延迟消费结果」信号不可区分；本实现选择拒绝（宁可让新卡如实收「结果未知」，也不把旧结果写进新卡），prompt 投递（elapsed ≈ duration）的合法结果不受影响。
- **重试与 run 代际** —— `rebuildView` 释放终态守卫、重置 run 元数据（结果/模型/统计/任务书/时间戳）、`runEpoch++` 并换新 stream 与 seq 段；`@shared/messageFold` 在 `subagent.runEpoch` 变化时重置旧 run 的转录 / 正文 / 进度 / 用量（即使本帧未带 `progress` 也重置），并保活 `stats` / `model` / `modelSource` 到终态。
- **rail 与正文 1:1** —— rail taskId 用稳定槽位键 `subagent:<parent>:<slot>`（不用可变的引擎 id），`link.toolCallId` 指向成员卡；卡面终态与 rail 结算分离（ack 终态可能被 lifecycle 纠正）。
- **双端呈现** —— 新拆卡每卡只有一个成员，沿用既有 TaskCard 呈现；receipt 卡与占位 id 卡不显示 ⤢（防打开空抽屉）；`resultSource === 'preview'` 的结果段标签为「结果预览」而非「结果摘要」（预览不是全文，全文在成员转录里）。
- **旧批量卡（legacy）** —— `transcriptIds.length > 1` 是唯一 legacy 判据：卡头列成员名、卡身渲染成员名单（点击按成员打开抽屉）、隐藏卡级 last-writer 的任务书/摘要/合并转录；非主成员的完整历史从主成员 `sessionFile` 同目录派生 `<agentId>.jsonl` 读取，且该成员的任务书优先取自己文件里的首条 user（卡级 prompt 只作主成员兜底）。**不做历史消息迁移**。
- **共享派生值收口** —— 手机端新增 `mobile/src/components/taskCardLegacy.ts`（卡头标题 / 抽屉入参 / 完整历史降级说明 / 徽标可见性四个纯函数），宿主不再散落 `legacyBatch ? a : b`。

### 22.3 验证

- `npm run typecheck:node`、`tsc -p tsconfig.web.json`、`npm run typecheck:mobile` 通过；`hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` 通过。
- 定向 16 文件 **549 例全绿**（`OmpAdapter.splitCards.test.ts` 15 例：拆卡/结果不串台/preview+model 回填/同名守卫双向/空信封收卡/rebuild 三态/前台拆卡 settle/无 timestamp 短旧 run/duration 解析边界；另含 `OmpAdapter` 四件套、`messageFold`、`settingsProjection`、`SessionManager.workflowTranscript`、双端 legacy 卡 UI、conformance 两套）。
- **实机 smoke（真 `omp --mode rpc-ui` + 真实模型调用）**：新增 `OmpAdapter.smoke.live.test.ts` 的 R6（`CS_OMP_SMOKE=1` 门控，缺省不跑），让模型一次 `task` 派两个成员，断言出现两张 `subagent-card:<parent>:0/1`、每卡带自己的任务书、父派发卡零出现、rail 槽位与成员卡 1:1；**两次运行均通过**（原始帧落 `.dev/omp-onboard/raw/51-smoke-live.jsonl`：`tasks` 长度 2 / 成员 id `ProbeSplitA` / `ProbeSplitB`）。
- 按契约 417 **未跑全量**；`arch-budget-guard` 仍红（`omp/OmpAdapter.ts` 作为正名后的新路径超新文件上限、`settings.ts` / `RaceOrchestrator.ts` 等属他会话正名批次；`TurnParts.tsx` statements/bytes 为本功能净增），需合并期统一 `--update-baseline` / `--accept-regression`。
- **待用户实测**：真机一次派发两个 scout → 正文两张成员卡、无派发卡、rail 两条、点各自 ⤢ 是自己的转录；点成员 B 停止只停 B；旧批量卡成员名单与按成员抽屉。


## 23. 手机端子代理过程流增量推送与抽屉即时唤醒（2026-11-15，功能设计遗漏补齐，新增契约 565）

### 23.1 根因（功能设计遗漏：过程流只有「整窗同步」一条通道，没有增量通道）

用户实测报障：「现在子代理在手机端查看执行过程，会跳变，26 step 等几秒没变化，然后一下变成 30 step」。

核对实现链路确认这不是渲染抖动，而是**通道设计缺口**：

1. **主进程侧**：手机端过程流只能靠 `session.invalidate` 触发的**整页 refetch** 拿到，而 `session.invalidate` 对执行过程是 **2.5s 节流**（`remoteService.noteActivityInvalidate`：同会话两次 invalidate 最小间隔 2.5s，为的是稳态 < 1 req/s、不撞 per-conn 限速）。故子代理每一步工具调用都要等 ≥2.5s 才反映到手机，**必然**表现为「步数冻结数秒 → 一次跳多步」。
2. **手机端侧**：大抽屉（`⤢`）另走 `session.workflowTranscript` 按需拉取，轮询阶梯是 3s → 10s → 30s 的**零推进退避**（契约 355）。该阶梯是为「后台 run 崩溃导致恒 unavailable」兜底，代价是**正常推进期间**也按 3s 起步；慢定时器在途时过程流完全不刷新。
3. **缺口本身**：整窗同步有节流兜底，但**增量过程流从未规划独立通道** —— 桌面端有 `SubagentStream` 逐帧下发，手机端却没有对应的增量面。

### 23.2 改法

- **① 主进程增量通道（`src/main/remote/taskProgressCoalescer.ts`）** —— 新增 `TaskProgressCoalescer`：对 `toolPresentationOf(msg) === 'task'` 的 task 卡与带 `workflow` 视图的工作流卡，按卡 **300ms 合批**推 `session.taskProgress` 增量；载荷 `RemoteTaskProgressEvent`（`src/shared/remote.ts` 新增，移端 `protocol.ts` 直接再导出）含状态 / 进度行 / 转录条目增量 / `runEpoch` / 换代重置位，**终态立即冲刷**（不等下一个合批窗口）。普通工具行**不受影响**（普通工具行仍走 2.5s invalidate）。原 2.5s `session.invalidate` 整窗同步保留作兜底；其节流状态从祖父基线 `remoteService.ts` 迁出（守体量棘轮）。
- **② 移动端叠加层与单调合并（`mobile/src/store/taskProgressOverlay.ts`）** —— 新增 `taskProgressByKey`（键 = `sessionId\0messageId`，上限 120 条、终态优先淘汰）与 `resolveEffectiveTaskState` / `resolveEffectiveWorkflowState`：按 `runEpoch` → 运行态 → 内容长度**单调取更前者**。这是关键点：`session.invalidate` 触发的整页 refetch 与增量推送**并发**，若不单调合并，旧快照会把更新的增量覆盖回去（表现为步数来回跳）。`session.invalidate { reason: 'undo' }` 清掉该会话叠加层（回退后卡内容已变，旧增量不得留存）。
- **③ 抽屉即时唤醒（`mobile/src/components/useTranscriptSheetPoll.ts`）** —— 新增共享 Hook，替换 `WorkflowCard` / `TaskCard` 两份重复的轮询实现：保留零推进退避停表（阶梯仍在 `@shared/subagentTranscript` 单一真源，契约 355 不动），**同时**新增增量唤醒路径 —— 收到 `session.taskProgress` 推进信号即重置退避、取消慢定时器并立即拉取 `session.workflowTranscript`（带最小间隔与在途排重，防风暴）。
- **④ 投影复用** —— 单条转录投影抽为 `toRemoteTranscriptEntry`（`settingsProjection.ts` 导出），合批器与消息投影共用同一份字段映射，杜绝两处手抄分叉（分叉即静默丢字段，如 `toolName` / `streaming`）。

### 23.3 验证

- 终态复核在**仅含本次改动的暂存树**上执行（并行会话的在途改动不入账）：`tsc` 四配置（node / web / mobile / tests）零错误。
- 定向 `npx vitest run` **15 文件 / 276 例全绿**：新增 `remoteService.taskProgress.test.ts`（4）、`remoteStore.taskProgress.test.ts`（4）、`TurnParts.taskProgress.test.tsx`（3）；另含 `TurnParts.workflowCard`（31）、`TurnParts.taskCard`（69）、`SubagentTranscript`（20）、`RaceLaneSheet`（26）、`WorkflowCard.execModal`（24）、`settingsProjection`（65）、`remoteService.streamDivider` / `subagentsView` / `backgroundTasks`、`remoteStore.streamEnd`、`transcriptCrossEnd.parity`、`packGate.smoke`。
- `src/main/engine/antigravity/` + `capability.subagentCard` + `SessionManager.workflowTranscript` + `engineCapabilities` 定向 **37 文件 / 476 例全绿**。
- 门禁：`hooks-guard` / `check-reuse` / `ui-guard` / `rpc-wire-parity-guard` / `arch-budget-guard`（新增越界 0、基线增长 0）/ `check-deps` / `check-engine-literals` / `contract-verify` / `agents-md check` 全通过；`oxlint` 改动文件 0 error。
- 按契约 417 **未跑全量**。**待用户实测**：手机端打开运行中的子代理任务卡，步数应约每 0.3–1s 平滑递增而非数秒一跳；点 `⤢` 打开过程抽屉，新步骤应在几百毫秒内出现；子代理完结后抽屉自动转终态并停止轮询。

## 24. 子代理卡模型徽标：本地转录权威值接入与来源优先级（2026-11-18，功能设计遗漏补齐）

- **背景与判据** —— 用户问「agy 引擎的子代理不能显示模型名吗」。卡头模型徽标的数据链本就支持 `model` / `modelSource` / `modelsUsed`，缺的是 agy 适配器不写：ACP 父流确实不带逐子代理模型，但子代理本地 brain 转录 `PLANNER_RESPONSE.model` 带（引擎侧细节见 [04-342](04-342-antigravity-acp-boundary.md) §20）。这属「协议没有 ≠ 本端没读」（契约 282），不是渲染层缺入口。
- **来源三态扩展（`modelSource`）** —— `engine` 增加 antigravity 本地转录 `PLANNER_RESPONSE.model`；`configured` 增加 agy `invoke_subagent` 显式 `Model`；`inherited` 增加 agy 未指定 `Model` / 传 `inherit` 时按父会话模型。推断值照旧 `≈` + 弱化色，绝不与实测同形（契约 218 / 378 口径不变）。
- **写入权威序（防回退）** —— `resolveSubagentModelFields()` 固定 `engine > configured > inherited`：已有权威模型的卡不被后续 ACP 帧降级；跨回合 `toolCards.clear()` 后经 kernel `closedMeta` 回读保活。与契约 386「写入按来源权威序、先到先得不可靠」同源。
- **多模型链路** —— 同卡多成员 / 单成员跨步切换模型按出现顺序去重聚合 `modelsUsed`，卡面 `A → B`；单一模型不出 `modelsUsed`，保持原单值渲染。实时进度、结算与中断快照三路都写同一份模型元数据，`progress` 字段保持纯净。
- **能力面与门禁** —— `SUBAGENT_CARD_FIELDS.antigravity.model` 由 `unsupported` 升 `native`；conformance 锚点「模型继承/配置推断与子代理 brain 转录权威升格」覆盖 `inherited` / `configured` / `engine` 三态；回放期望与认证台账 sha256 同步。
- **顺带收口：同名角色徽标去重** —— `titleLeadsWithRole()` 补「整串同名」与「完整角色名 + 分隔符」两条判据后，`UI Style & Contract Reviewer`、`QA: …` 等首词过短 / 多词角色名不再重复渲染徽标并挤占模型名（§11.3 描述已按当前实现改写）。
- **验证** —— 终态定向 **40 文件 / 508 例全绿**，实现期关联回归 **688 文件 / 7,143 例（7,140 通过、3 跳过）**；`typecheck` 四配置与全链静态门禁 exit 0、`oxlint` 0/0；按契约 417 **未跑全量**；真机卡面**待用户实测**（开卡 `≈` → 首步落盘权威值；换模型显示链路；收卡不回退）。

## 25. 手机端子代理过程抽屉顶栏两层排版（2026-11-22，功能设计遗漏收口，契约 647）

### 25.1 用户诉求与判据（顶栏只规划了「左列堆三行 + 右侧按钮列」，漏了长标题折行）

用户附手机端截图问「subagent 标题栏，右侧怎么空了一块」。原 `SubagentTranscriptSheet` 顶栏是 `flex items-start` + 左列 `flex-1`：左列里堆「子代理任务 · 执行过程」/ 标题 / 实例名三行，`停止` 与 `✕` 作为右侧兄弟节点顶对齐 —— 标题一旦折行（移动端用 `break-words` 不截断），右列按钮下方就空出一条与标题等高的空白竖条。判据：**功能设计遗漏** —— 顶栏只规划了「元信息与标题在左、动作在右」这一种形态，既没规划长标题折行，也没与桌面大窗对齐（`SubagentTranscriptModal` 的标题是单行 `truncate`）；与契约 39「提问卡标题行独占全宽、不得与右上角控制按钮同排挤压」同源。

### 25.2 改法（`mobile/src/components/SubagentTranscript.tsx` · `SubagentTranscriptSheet`，仅排版）

- 顶栏外层由 `flex items-start` 改为普通块，拆两层：**第一行** `flex items-center justify-between` 只放元信息（`min-w-0 flex-1 truncate`）与右侧动作簇（`停止` + `✕`，`shrink-0`，`h-7` 命中尺寸不变）；
- **标题与实例名下沉为独立全宽行** —— 标题 `mt-1 text-[14px] font-medium leading-snug break-words [overflow-wrap:anywhere]`（空标题不渲染空行），实例名 `mt-0.5 truncate font-mono text-[10.5px]` 紧随其下；
- **行为零变化**：`canCancel` / `cancelBusy` 门控、`aria-label`、停止 / 关闭的调用链（契约 343）与顶栏下缘 `border-b border-line/50` 全部照旧。

### 25.3 验证

- 新增锚点 `mobile/src/components/SubagentTranscript.test.tsx`「SubagentTranscriptSheet 顶栏两层排版」：断言顶栏第一行含「子代理任务 · 执行过程」+ 停止 + ✕ 且**不含**长标题与实例名，标题元素在顶栏外壳内为独立子节点并带 `break-words`。
- 定向 `npx vitest run mobile/src/components/SubagentTranscript.test.tsx mobile/src/components/TurnParts.taskProgress.test.tsx` → **2 文件 / 24 例全绿**；`npm run typecheck`（node / web / mobile / tests 四段含守卫链）通过。按契约 417 **未跑全量**。
- **待用户实测**：手机端打开标题较长的运行中子代理抽屉 → 顶栏第一行为「子代理任务 · 执行过程」+ 停止 / ✕，标题与实例名整行折行，右侧不再出现空白竖条。

## 26. 子代理过程流双端收口：活动窗只展开流尾组 · 无完整历史通道判 `live-only`（2026-11-25，功能设计遗漏收口，新增契约 669 / 670）

### 26.1 用户诉求与判据（同一份转录两端两种表现 + 一个从未被规划的合法形态）

用户先附手机端 / 桌面端对照截图问「**手机端赛马执行者详情里派发的 subagent 过程弹窗，里面有多个 `Exploring` 好像已经完成了但没折叠，图二是桌面端的样子**」，接着追问弹窗顶部「**完整历史暂不可用，显示最近过程**」是什么、「**这个提示有 bug 吗？这个子代理才跑了 11 分钟，不至于超出 2000 条吧**」。两条判据：

- **ⓐ 双端活动窗判据不一致（功能设计遗漏收口）** —— 桌面 `src/renderer/src/components/stream/TranscriptPane.tsx` 只把**末项**工具组标 `live`，其余历史组一律渲染折叠摘要 `Used N tools`；手机端子代理转录复用对话流的 `mobile/src/components/ActivityGroup.tsx`，展开条件却是「组内存在在途条目 || `holdOpen`」——只要某历史组里残留一条未收口条目，该组就永久停在 `Exploring` 并持续走表。同一交互的多条入口只规划了其中一条（与契约 515 / 560 同源）。
- **ⓑ 「引擎本无完整历史通道」从未被规划（功能设计遗漏补齐）** —— 卡上 `content.subagent.transcriptIds` 非空时，双端一律去拉 `session.workflowTranscript` / `race.workflowTranscript`；而主进程只有「直接读转写文件」（omp / antigravity，见 `src/main/engine/subagentTranscriptFile.ts`）与「适配器 `readSubagentTranscript` 兜底」（同两个引擎）两条通道。`kimi` KAP 的过程流本就随卡内 2000 条 live 窗口直达、没有任何独立通道，于是每次开弹窗都被返回 `unavailable` ⇒ 必弹「完整历史暂不可用」假降级（11 分钟 / 几百条远未到 2000 条上限，内容其实一条未丢），手机端还会被 `session.taskProgress` 每帧唤醒一次必败 RPC。

### 26.2 双端活动窗判据同源（契约 670）

- `mobile/src/components/streamContext.ts` 新增 `StreamRenderContext.activityWindowTailOnly`；
- `mobile/src/components/StreamItems.tsx` 把它透传给 `ActivityGroup`，`ActivityGroup` 的展开条件收为 `windowOpen = tailOnly ? holdOpen : active || holdOpen`；
- `mobile/src/components/SubagentTranscript.tsx` 的 `SubagentTranscriptBody` 注入 `activityWindowTailOnly: true`（`StreamRenderContext` 构造处），历史组一律折为摘要，只有流尾驻留组（`holdOpen`，契约 515）可展开；
- 主对话 / 赛马泳道不注入该开关，行为零变化。

### 26.3 完整历史三态语义与首探停表（契约 669）

- `src/shared/domain/session.ts`：`WorkflowAgentTranscript.source` 由 `'file' | 'rpc-fallback'` 扩为三态，新增 `'live-only' = 该引擎无独立完整历史通道，卡内实时流即权威源`；
- `src/main/engine/session/sessionPersistenceHelpers.ts`：在既有读盘 / RPC 兜底都落空后增加判定 —— 「无 `subagentTranscriptFileLayout` + 卡上无 `sessionFile` + 适配器无 `readSubagentTranscript`」且单成员卡 ⇒ `{ entries: [], source: 'live-only' }`（**不置 `unavailable`**，存量已落盘的 kimi 卡片同样生效）；具备通道却缺文件 / 读取失败、旧批量卡（`transcriptIds.length > 1`）仍如实 `missing` / `unavailable`；
- `src/renderer/src/components/ExecTranscriptModalHost.tsx`：收到 `source === 'live-only'` 时 `stopPolling = true`，`finally` 不再续排退避定时器（异常不续排的旧口径保留）；
- `mobile/src/components/useTranscriptSheetPoll.ts`：同判据把原 `permanentError` 位泛化为 `pollingStopped`（异常与 `live-only` 共用），置位后清掉排队重拉、`wakeSignal` 直接早退 ⇒ 不再被 `session.taskProgress` 唤醒空转 RPC；
- live 内容照旧展示与推进（卡片内 `progress.transcript` 每帧合并），只是不再打「完整历史」这条必败的通道。

### 26.4 同轮纯代码 bug：KAP 重复 `tool_call` 的幽灵 `in_progress`（BP-ENG-032，只记 changelog / bug-patterns）

KAP 对同一 `toolCallId` 先发裸 `tool.call.started`（只有工具名），入参 / display 就绪后再发 enriched 帧。子代理侧原实现两次都 `pushToolCall`，且 `buildTranscriptMessages` 用后一条覆写 `toolAt` ⇒ 前一条永久停在 `in_progress`、步数翻倍、每张 `Edit` 卡成对冒出 `Generating…` 幽灵。修复三处（均不改变正常单帧路径）：`src/main/engine/subagentStream.ts` 的 `patchTool` 支持 `input` / `toolKind` / `toolName` 原地富化且只匹配 `tool_call` 条目；`src/main/engine/kimi/kapSubagentEvents.ts` 优先按 `toolCallId` patch、未命中才 push（迟到裸帧不降级已富化字段）；`src/shared/subagentTranscript.ts` 的 `buildTranscriptMessages` 遇同 `toolCallId` 重复条目原地合并（保留更丰富标题 / 分类 / 正文，不回退终态），历史已落盘数据同样自愈。

### 26.5 验证

- 定向 `npx vitest run` 两批 **8 文件 362 例 + 6 文件 109 例全绿**（手机 `SubagentTranscript.test.tsx` 两轮各跑一次）：第一轮 8 文件 362 例（`src/main/engine/subagentStream.test.ts`、`kimi/kapSubagentEvents.test.ts`、`kimi/KimiKapAdapter.test.ts`、`src/shared/subagentTranscript.test.ts`、`mobile/src/components/SubagentTranscript.test.tsx`、`mobile/src/components/TurnParts.thinkingFold.test.tsx`、`src/renderer/src/components/SubagentTranscript.liveWindow.test.tsx` / `.window.test.tsx`），第二轮 6 文件 109 例（`SessionManager.workflowTranscript.test.ts`、`WorkflowCard.execModal.test.tsx`、`TurnParts.taskProgress.test.tsx`、`TurnParts.taskCancel.test.tsx`、`TurnParts.workflowCard.test.tsx`、`SubagentTranscript.test.tsx`）。
- `npm run typecheck` 四配置（node / web / mobile / tests）0 错误，链上 `hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `agents-md check` / `contract-verify` 等守卫全过；改动文件 `oxlint` 0 warning / 0 error。
- 按契约 417 **未跑全量**。**待用户实测**：重新构建桌面端并部署手机端 PWA 后，打开运行中 / 已完成的 kimi 子代理执行过程 —— ①历史工具组折为摘要、仅末尾活动窗；②顶部不再出现「完整历史暂不可用」，过程流照常实时更新；③不再出现成对的 `Edit Generating…` 与步数翻倍。

## 27. 子代理「结果摘要」全引擎信封去重 + 手机端摘要段左缘对齐（2026-11-25，两处功能设计遗漏收口，契约 11 / 225 收口）

### 27.1 用户诉求与判据（两条都是设计遗漏）

用户附手机端子代理抽屉截图连问两题：「**子代理这个结果摘要不需要缩进那么多吧，跟上面都没对齐**」+「**而且，结果摘要和上面的展开长正文内容是大部分重复的吧？有必要这么做吗**」。

- **ⓐ 两条去重漏网属功能设计遗漏** —— 去重判据自 2026-09-23 起是「末条可渲染正文**字面包含**摘要即抑制」，只按「引擎原样文本」规划：结论一旦被引擎 / 宿主包进自己的结果信封（kimi 体系的结果头尾、跨引擎 hand-back / harness 提示、claude 用量尾注），摘要恒比转录末条多出一截外壳，`last.includes(summary)` 必然 false。真机取证（截图那张 kimi 卡）：摘要 4766 字 / 转录末条 4462 字，多出的 304 字全是 `agent_id: … / actual_subagent_type / status: completed / stop_reason / [summary]` 头 + `resume_hint: …` 尾，**剥壳后逐字相同**（原串公共前缀 / 后缀均为 0，只是被头尾隔断）。属「判据只按原样文本规划、未按各引擎结果信封规划」。
- **ⓑ 手机端摘要段缩进与对齐属功能设计遗漏** —— 桌面 `SubagentSection` 早有 `bare` 档（在已自带 padding 的容器内不再叠 `px-3`），手机端 `SubagentResultSummary` 没有；`SubagentTranscriptBody` 的 `after` 槽又位于 `StreamPane` 的 `px-4` 之内，于是「分隔线 + 标题」被多推 12px、还多套一层灰底盒。同时手机上把**整块** `LongBodyMd`（连折叠按钮）塞进 `ml-[6px] border-l-2 pl-3.5` 强调条，收起态「展开长正文 (N 字)」比上方 `Worked for` 多缩 22px 且与行图标轴错位；桌面同一件事是 `collapsible` 档 —— 标签与折叠钮留在 0px 左缘、强调条只包正文。

### 27.2 全引擎去重（`src/shared/subagentTranscript.ts`，双端唯一真源）

- `stripSubagentEnvelopes` —— **白名单 + 引擎中立**，只认固定文本形态，不按引擎 id 分支：头部 `[Subagent hand-back]…`、`[harness: subagent output matched…]`、kimi `agent_id…[summary]`（**仅 `status: completed`**）；尾部 `resume_hint:…`、`agentId: … (use SendMessage…)`、`<usage>…</usage>`（**仅 `statsPresent` 为真时**）、尾截断 `…` / `...`。头部循环剥（可叠多层）、尾部循环剥（顺序无关）；返回 `null` = 外壳携带不可丢弃语义（非 `completed`、缺 `stats` 时的用量尾注），调用方必须保留摘要段。
- `collectVisibleTextBubbles` —— 与 `buildTranscriptMessages` / `buildStream` 同口径：相邻 `text` 合并、剥旧 omp tool-arg echo、跳过围栏碎片与引擎记账信封，得到**全部**可见气泡（不再只看末条）。
- `normalizeSummaryCompare` —— NFC + 还原 harness 对 `<` 的中和转义（`<\` → `<`）+ 去全部空白 ⇒ 换行 / 缩进 / 流式分片差异不再影响判据。
- `matchesTranscriptBubbles` —— 长串（归一后 ≥ `SUMMARY_SHORT_CHARS = 40`）须在**可见气泡拼接串**里命中，且命中段至少 `SUMMARY_VISIBLE_MIN`（0.8）落在末气泡内；占比不足说明内容主要留在 `Worked for` 折叠区，必须保留摘要。短串仍走既有「末气泡整段 / 空行分段相等」。
- `isSummaryRedundantByTranscript(summary, entries, { statsPresent })` —— 先判原串（原串整体已在屏幕上可见时，即使带 `<usage>` 也直接抑制），再判剥壳结果，最后判去省略号的截断副本（核心 ≥ 40 字才判）。
- `statsPresent` 六处同源接线：`src/shared/taskCardViewModel.ts`（`Boolean(subagent?.stats)`）、桌面 `SubagentTranscript` 卡内与 `SubagentTranscriptModal`、`ExecTranscriptModalHost`、手机 `SubagentTranscriptBody` / `SubagentTranscriptSheet`、`mobile/src/components/TurnParts.tsx`（卡内与旧卡）。
- **保守边界（刻意保留摘要段）**：无转录卡、kimi 非 `completed` 信封（`status` / `stop_reason` 是有效信息）、缺 `stats` 块时的 `<usage>`（可能是唯一用量出处）、错误包装（`Agent terminated early due to an API error: …` 比转录多出 request id / 错误类型）、摘要尾段超出末气泡、内容主要在折叠区。

### 27.3 手机端对齐（`mobile/src/components/LongBodyMd.tsx` · `SubagentTranscript.tsx` · `TurnParts.tsx`）

- `LongBodyMd` 新增 `bodyClassName`：**只包 markdown 正文本体**，不包收起 / 展开按钮 —— 折叠钮回到外层 0px 左缘与同流 `Worked for` / 正文折叠钮同轴，点开后正文才进 `ml-[6px] border-l-2 border-accent/40 pl-3.5` 强调条（`ml-[6px]` 让 2px 边框中心落在左缘 +7px，与上方 14px 行图标槽中心贯通，契约 11）。
- `SubagentResultSummary` 新增 `bare` 档（与桌面 `SubagentSection` 同口径）：缺省即不再自带 `border-t` / `bg-bg-canvas/40` / `px-3`。
- `SubagentTranscriptBody` 的 `after` 槽改为 `mt-2 border-t border-line/60 pt-2.5` 外壳 + `<SubagentResultSummary bare>`：分隔线铺满内容区、标题与正文左缘回到 `StreamPane` 的 `px-4` 轴；`TurnParts` 旧卡无转录分支外层本就有 `px-3 py-2.5` + `border-t`，同样改走 `bare` 消除双层缩进与嵌套底盒；限高滚动区补 `.scroll-quiet`（触屏无 hover，全局滚动条会常驻）。
- `briefOnly` 分支（卡面文本即任务书）同改 `LongBodyMd` + `bodyClassName`，折叠钮与上方 `Worked for` 同轴。
- **桌面端逐处核查，无需改 DOM**：卡内 / 大窗 / `TaskCard` 的 `briefOnly` 与无转录分支都已走 `bare`，`SubagentSection` 走 `collapsible` 档（标签与折叠钮在外层、只有正文进强调条），本就符合契约 11；本轮只补 `statsPresent` 透传。
- **后续演进（2026-11-28，见 §28）**：本节所述的段级折叠件（手机 `LongBodyMd` / 正文折叠钮、桌面 `collapsible` 档）已整体删除 —— 段级只剩「标签 + 正文」两件，正文一律直接全文渲染；`bare` 档、左缘强调条（`ml-[6px] border-l-2 border-accent/40 pl-3.5`）与 `after` 槽分隔线口径不变。

### 27.4 真实数据回测（用生产函数跑本机消息库）

- 921 张「有转录、非派发回执」子代理卡：隐藏 **428 张**（既有判据 163 张）—— kimi 144/184、dsh 106/324、opencode 18/37、omp 30/49、pi 21/101、claude 3/6、codex 8/8、未知引擎 10/12（含 antigravity 退役期遗留的历史卡）。
- 新增命中的 265 张里，摘要落在末气泡的比例最低 0.86、九成 ≥ 0.99（0.8 闸不误挡）；截图那张 kimi 卡 `isSummaryRedundantByTranscript === true`、`shouldRenderSubagentResult === false`。

### 27.5 验证

- 定向 `npx vitest run` **31 文件 / 557 例全绿**（`src/shared/subagentTranscript.test.ts`、`taskCardViewModel.test.ts`、`src/shared-ui/components/SubagentResultSectionView.test.tsx`、桌面 `SubagentTranscript` 六套件 + `MessageItem.taskSummary` / `MessageItem.taskStats` / `MessageItem.workflowCard` / `WorkflowCard.execModal`、手机 `SubagentTranscript` 与 `TurnParts` 十一套件、`src/main/remote/settingsProjection.test.ts` / `remoteService.taskProgress.test.ts`、`test/transcriptCrossEnd.parity.test.tsx`、`test/streamKernel.imports.test.ts`、`test/conformance/capability.subagentCard.test.ts`、`test/engineParity.test.ts`）；改动定稿后再跑 9 文件 217 例复核全绿。
- 新增锚点：`src/shared/subagentTranscript.test.ts` 八条（kimi completed 信封 / 非 completed 保留 / handback+harness 归一 / 尾注顺序互换 / 省略号截断 / 多气泡 + 可见占比闸 / omp echo / 错误包装与尾部新增句）+ `statsPresent` 透传一条；`mobile/src/components/TurnParts.taskCard.test.tsx`（收起钮不在强调条内、旧卡 `bare` 无双层 `px-3` 与 `border-t`、Kimi 卡内去重与 `<usage>` 分流）、`MessageItem.taskSummary.test.tsx`（桌面卡内 + 大窗）、`test/transcriptCrossEnd.parity.test.tsx`（双端同源隐藏 / 非 completed 双端保留）。
- `npm run typecheck` 四配置（node / web / mobile / tests）0 错误，链上 `hooks-guard` / `airspace-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `agents-md check` / `check-deps` / `contract-verify` 等守卫全过；改动文件 `oxlint` 0 error（`mobile/src/components/SubagentTranscript.tsx` 既有的 1 条 unused `Md` warning 未动）。
- 按契约 417 **未跑全量**。**待用户实测**：① 手机端打开截图那张 kimi 子代理抽屉 → 底部不再出现「结果摘要」；有独立摘要的卡 → 分隔线通宽、「结果摘要」标题与 `Worked for` 左缘对齐、收起态折叠钮外侧无竖条、点开后正文才带强调条；② 桌面端同一张卡卡内与 `⤢` 大窗同样不再重复，桌面版式不变。

## 28. 「展开长正文」折叠退场：双端子代理正文一律直接全文渲染（2026-11-28，显示层收缩一致性收口，契约 11 / 225 收口）

### 28.1 用户诉求与判据

用户附手机端子代理抽屉截图（上千字结论被折成一行「展开长正文（N 字）」，收起态下方只剩一片空白）提「**子代理这里，展开长正文可以去掉吧？本来进来就是要看内容，下面也没有其他东西都空白着，不需要展开折叠正文，过程有 worked for 折叠就够了，是吧**」，确认后裁定「**双端改**」。

- **判据：显示层收缩多规划了一层（功能设计一致性收口，非纯代码 bug）** —— `SUBAGENT_LONG_BODY_CHARS = 4000` 的折叠是 §9.1 数据层去截断后补的护栏（防单条超大正文拖慢 markdown 解析）。但**同类正文在主对话从不折叠**：AI 回答恒全文平铺，代码注释与用例都写明「主对话正文是用户要连读的回答，不因为长就加一次点击」。子代理面却折两道：过程折进 `Worked for`、正文再折一个按钮 —— 进卡 / 进抽屉的唯一目的就是读结论，收起态底部只剩空白，多花一次点击；4000 字对常见评审 / 分析报告（一两万字很常见）偏低。更重要的是收缩已有三条腿：`SUBAGENT_TRANSCRIPT_WINDOW` 尾部窗口（DOM 规模）、`Worked for`（过程折叠）、端内 `max-h-60 overflow-auto`（结论段限高内滚）；手机首屏字节另由 `REMOTE_BODY_INLINE_MAX` + `*Deferred` 按需取回解决（§9.4）。故这一层属「同一件事多规划了一道」，且与主对话口径不一致。

### 28.2 改法（双端同源退场）

- **共享层** —— `src/shared/subagentTranscript.ts` 删 `SUBAGENT_LONG_BODY_CHARS` 与 `isLongSubagentBody`（尾部窗口常量、摘要去重与数据层去截断口径一字不动）；`src/shared-ui/components/SubagentResultSectionView.tsx` 删段级 `collapsible` / `labels` / `useLongBodyFold`，外壳收为「标签 + 注入正文」，正文直接全文渲染（高度由端内 `max-h-60 overflow-auto` 承载）；删除无消费方的 `src/shared-ui/hooks/useLongBodyFold.ts`。
- **桌面** —— `src/renderer/src/components/stream/TranscriptItem.tsx` 删 `LongBodyToggle` / `LongBodyText`，正文段直接走 `MarkdownBody`（`md-body max-w-none text-[13px]`，0 起排见契约 305）；`src/renderer/src/components/SubagentTranscript.tsx` 删 `TRANSCRIPT_LONG_BODY_CHARS` 别名，`SubagentSection` 只注入 `MdRender`（`.md-body.max-h-60` + 左缘强调条）。
- **手机** —— 删 `mobile/src/components/LongBodyMd.tsx`；`mobile/src/components/SubagentTranscript.tsx` 过程流去掉 `foldLongBody: true`，`SubagentResultSummary` 用 `Md` 在 `max-h-60 overflow-auto scroll-quiet` + 左缘强调条内全文渲染；`streamContext.ts` / `StreamItems.tsx` / `MessageBubble.tsx` 清掉 `foldLongBody` 透传链；`TurnParts.tsx` 撤 `LongBodyMd` 导入 / 导出，旧卡「任务」段统一复用 `SubagentResultSummary`。
- **i18n** —— 双端删 `subagentLongBody` / `subagentLongBodyCollapse`（`src/renderer/src/i18n/domains/misc.ts`、`mobile/src/i18n/{types,zh,en}.ts`）。
- **保持不变** —— 任务书用户气泡自身的 CSS 限高 + 底部渐隐 + 「展开 / 收起」（约 10 行，`stream/leaves/UserBubble.tsx`）；过程 `Worked for` 折叠；尾部窗口与「显示更早的 N 条」；结果摘要段与过程流之间的单条分隔线、`bare` 档、左缘强调条口径。
- **守卫** —— `test/engineParity.guard.ts` 的 `deny.local-transcript-window` 仍把「端内再写一遍 `*_LONG_BODY_CHARS = 4000`」拦在门外（历史阈值名保留在禁写表），接线核对 `RENDER_WINDOW_CONSUMERS` 收窄为唯一真源 `SUBAGENT_TRANSCRIPT_WINDOW`。

### 28.3 验证

- 开发回合收尾：`npm run typecheck`（node / web / mobile / tests 四段，含全链静态守卫）与 `npm run lint`（违规 123 ≤ 基线 131）通过；定向 `npx vitest run` **19 文件 / 279 例全绿**（`SubagentResultSectionView`、桌面 `SubagentTranscript` window / layout / liveWindow / toolSummary / airspace / workedRow、`MessageItem.taskSummary`、`WorkflowCard.execModal`、手机 `SubagentTranscript` / `TurnParts.taskCard` / `TurnParts.deferredBody` / `TurnParts.taskProgress`、`test/transcriptCrossEnd.parity`、`test/engineParity`、`test/streamKernel.imports`、`i18nParity` / `i18nEnglishPurity` / `packGate.smoke`）。
- 文档回合在当前 HEAD 复跑核心六套件（`SubagentResultSectionView` / 桌面 `SubagentTranscript.window` / `SubagentTranscript.layout` / 手机 `SubagentTranscript` / `transcriptCrossEnd.parity` / `engineParity`）**6 文件 / 97 例全绿**，确认折叠件已彻底退场。
- **新增 / 改写的回归锚点** —— 桌面 `SubagentTranscript.window.test.tsx`：「长正文直接逐字全文进 DOM，不再出现「展开长正文」折叠钮」「流式增长到超长正文时持续保持全文可见」「长任务书 → 用户气泡：纯文本 + CSS 限高，全文在 DOM」「长结果摘要直接全文渲染」；`SubagentTranscript.layout.test.tsx`：「长文本直接渲染时同样不挂 `pl-*`」；手机 `SubagentTranscript.test.tsx`：「过程流长正文直接全文渲染」「长结果摘要直接全文渲染」「主对话气泡长回答照旧全文平铺」；`src/shared-ui/components/SubagentResultSectionView.test.tsx`：「长正文同样直接逐字全文呈现，不折成按钮」；`test/transcriptCrossEnd.parity.test.tsx`：「长正文双端直接全文平铺，不再默认折叠（双端同构）」；`TurnParts.deferredBody.test.tsx`：长正文按需取回后直接渲染，不再需要再点一次展开钮。
- 按契约 417 **未跑全量**。**待用户实测**：双端打开含超 4000 字结论的子代理卡 / `⤢` 大窗 / 手机抽屉 → 正文与结果摘要直接全文显示（内滚），无「展开长正文（N 字）」按钮；任务书气泡限高「展开」与过程 `Worked for` 折叠保持不变。

## 29. 子代理原卡多波次续跑的双端详情收口：转录按波次分段 · 结果摘要只认当前波次 · 手机端按波次/代次取回延迟正文（2026-11-28，跨端功能设计遗漏补齐，契约 150 改写）

### 29.1 用户诉求与判据

用户附手机端子代理详情截图报障：父代理对已完成的原卡再次 `send_message` 复醒后，**卡是进行中，点开详情却对不上** —— 上方仍是 Wave 1 的 tool summary + ack（「已完成……通过 `send_message` 发送给主代理」），下方直接接 Wave 2 的 `Working 85 steps`；**Wave 2 的派发指令整段丢失**，两轮被糊进同一个 `turnId: 0`；卡底还挂着 Wave 1 的「结果摘要」。用户追问「续跑就把之前的刷没了？」，裁定「**就原卡续跑**」，并明确要求「续跑不能把之前 Wave 1 的报告和过程刷没」。

- **判据：跨端功能设计遗漏（非纯代码 bug）** —— 「同一子会话 + 同一张卡多波次续派」是引擎既有语义（同 `childId` 追加写同一份 `transcript_full.jsonl`），但卡内容 / 转录模型 / 远程投影 / 手机叠加层全部只按「单波次」规划：① 结果摘要只有一个 `content.text` 槽位，复醒帧不带 `text` 时 `{ ...prev, ...incoming }` 会把上一波报告原样留下；② 转录恒 `turnId: 0`、流中入站指令被过滤，没有「续跑指令」这类条目；③ 除 `runEpoch` 外没有波次维度，手机端叠加层领先时会把旧 `msg` 的状态 / 摘要 / 延迟正文当当前值。
- **目标口径** —— 同一张卡内按波次分段：顶部初始任务书 → Wave 1（过程折 `Worked for`，报告与汇报正文留在自己的回合）→ 续跑指令用户气泡 → Wave 2 实时过程；进行中不渲染上一波的「结果摘要」，Wave 2 收口后摘要只认最新一轮；旧波正文一律不删。

### 29.2 改法（六处收口）

- **共享契约与折叠（`src/shared/domain/session.ts` / `remote.ts` / `messageFoldHelpers.ts` / `messageFold.ts`）** —— `ToolCallContent.subagent` 新增 `wave`（仅 `> 1` 下发，Wave 1 快照零变化）与 `reopenedAt`；`mergeToolContent` 以 `(runEpoch, wave)` 单调收敛：波次前进且新帧不带 `text` 时删掉上一波结论、剥离 `progress.line` / `activity`（保留 `transcript` / `tail` / `events`），`Math.max` 防波次倒退；`foldMessages` 在跨波次 / 拆卡重试时清 `durationMs` 并从本波开跑时刻重算（`reopenedAt`），终态清掉该标记；`foldTurnEndedEvent` 的兜底耗时同口径取 `reopenedAt ?? createdAt`，出卡时剥离标记。
- **转录模型（`src/shared/subagentTranscript.ts` + 双端渲染）** —— `SubagentTranscriptEntry.kind` 增加 `'user'`；`buildTranscriptMessages` 遇 `kind: 'user'` 先给上一波补合成 `turn_end`、再 `turnId += 1` 并推入只读用户气泡，`closed` 时才封末轮；双端过程流一律 `allowTaskRunFold: false`，各波各自折 `Worked for`、不被外层任务链吞掉；手机 `SubagentTranscript.toRemote()` 补 `'user'` 分支（漏了会掉进 `tool_call`），桌面沿用 `TranscriptItem` 的 `UserBubble readOnly` 与首条任务书置顶（仅 `SUBAGENT_PROMPT_ID` 作 `promptHead`）。
- **卡片生命周期（`toolCardRegistry.ts` / `toolCardController.ts` / `subagentCardKernel.ts`）** —— 波次前进时卸掉终态锁：`ToolCardRegistry` 置 `terminal = false` 并清旧结论，`ToolCardController` 删除 `SettledTools` 终态记录、`lostKeys` 对「刻意清掉的 `text`」免告警（`patch` / `snapshot` 双模式同口径，Antigravity 终态帧走 `snapshot`），`SubagentCardKernel` 的 `waveAdvance` 解除终态短路并清旧 `line`（新波还没有进度行时不回显上一波的行）；`settleAll('failed')` 同步把活跃卡结算进内核，避免宿主态与内核态分裂。
- **Antigravity 采集 / 水合（`antigravitySubagentStepReducer.ts` / `antigravitySubagentTranscript.ts` / `antigravitySubagentHydration.ts` / `AntigravityAdapter.ts` / `SessionManager.ts`）** —— 实时尾随与离线读盘共用同一份步骤归约：Step 0 只学父会话 UUID，后续仅「来自父会话的非 `Reminder:` `SYSTEM_MESSAGE`」产出 `'user'`（排除孙子代理回传与同级私信）；`send_message` 仅在成功送达时把报告升格为正文，并与相邻 `PLANNER_RESPONSE` 双向去重；`created_at` 透传保每波时间戳；`transcript.jsonl → transcript_full.jsonl` 切换走 `cursor` 重建（换文件强制 `fromByte = 0`）；`hydrateSubagents` 从消息库恢复 `wave` / `transcriptIds` / 统计 / `seq` 基线，且只在有效 resume 时执行（`quietResumeFallback` 不水合）。
- **远程投影与手机叠加层（`settingsProjection.ts` / `taskProgressCoalescer.ts` / `taskProgressOverlay.ts` / `useToolBody.ts` / `TurnParts.tsx`）** —— 投影与节流器同步下发 `wave`（仅 `> 1`）与 `'user'` 条目；手机 `resolveEffectiveTaskState` 按 `(runEpoch, wave)` 单调合并、忽略旧波事件，`overlayAhead` 期间不回退旧 `line` / `activity`；`useMessageBody` 用 `expectedWave` / `expectedEpoch` 判缓存新旧，旧波 / 旧代 body 视为未取回，并按 `deferredSig` / `settledOverlaySig` 各只补拉一次（RPC 成功才锁存，断网可重试）；`TurnParts` 在 `overlayAhead` 期间屏蔽旧 `detail` / `events` / `tail` / `durationMs` / `stats`，`deferredMissing` 计入 `staleByOverlay`，延迟正文取回 key 带波次与代次。
- **交接摘要（`subagentHandoverProgress.ts`）** —— 切换引擎时的未完成子代理摘要统计 `'user'` 条目，并把 `engineSessionId` 透传给 Antigravity 读盘（父会话识别不再依赖 Step 0）。

### 29.3 验证

- 开发回合收尾（末笔改动后）：`npm run typecheck` 四段（node / web / mobile / tests，含全链静态守卫）exit 0；白名单文件 `oxlint --type-aware` 0 error；定向 `npx vitest run` **34 文件 / 828 例全绿**（Antigravity 转录 / 生命周期 / 控制器 / 适配器续传、`subagentCardKernel.model`、`toolCardController`、`messageFold`、`subagentTranscript`、远程投影与 `taskProgress`、手机 `TurnParts` 四套 + `SubagentTranscript`、双端定位与 `engineParity` / `capability.subagentCard` 等）。
- 文档回合在当前 HEAD 复跑 `messageFold` / `TurnParts.deferredBody` / 双端定位 5 文件 **121 例全绿**，确认折叠与延迟正文口径未漂移。按契约 417 **未跑全量**。
- **新增 / 改写的回归锚点** —— `messageFold.test.ts`（跨波次清结论 / 清进度行 / 每波耗时 / `Math.max` 防倒退）、`subagentTranscript.test.ts`（`'user'` 切波 + 合成 `turn_end`）、`subagentCardKernel.model.test.ts`（`waveAdvance` 解终态、缺行清旧 `line`）、`toolCardController.test.ts`（`snapshot` / `patch` 波次解锁与 `text` 免告警）、`antigravitySubagentTranscript.test.ts`（父会话 `SYSTEM_MESSAGE` → `user`、`send_message` 升格与去重、切文件 cursor）、`antigravitySubagentController.test.ts`（多成员局部复醒、波次账本结算、`failAll` 收口）、`remoteStore.taskProgress.test.ts` / `TurnParts.deferredBody.test.tsx`（旧波 / 旧代 body 失效与终态补拉）、`transcriptCrossEnd.parity.test.tsx`（双端波次分段同构）。
- **待用户实测**：① 派子代理完成 Wave 1 → 父代理 `send_message` 复醒 → 双端打开原卡：仍是同一张卡，Wave 1 过程与 `send_message` 报告完整保留，续跑指令以用户气泡出现，进行中不再显示 Wave 1「结果摘要」；② Wave 2 收口后摘要刷新为最新一轮、`Worked for` 分波耗时合理；③ 续跑期间在手机端点开过大报告卡（延迟正文）→ Wave 2 结束后重新打开能刷出最新正文；④ 重启应用后再复醒历史子代理，波次与卡片仍能续上。

> [← 返回功能索引](../index.md)

## 30. 子代理过程流的编辑调用复用主对话 `EditCard`：结构化编辑元数据从入参还原 · `eval` 误判与只读 `view` 分流（2026-11-28，功能设计遗漏补齐，新增契约 726）

### 30.1 用户诉求与判据

用户附子代理过程流截图问「**子代理里的编辑文件，不像正文一样是编辑卡吗？就一个 edited？**」，追问「**为何不复用**」后下令「**处理好**」，并要求连派审核子代理走「有问题修复再审核」的 loop（5 轮原生只读审核子代理（含终审）逐轮复审，多轮 Major / Minor 全量闭环；Kimi XAgent 通道因 KAP 侧立即失败未参与结论）。

- **判据：四处功能设计遗漏（非纯代码 bug）**
  - ⓐ **叶子插槽只规划了 `shell` / `line` 两档** —— 主对话 `MessageItem.ToolCallItem` 早已按 `toolPresentationOf` 全量分派 `EditCard`，而子代理转录内核 `EntryLine` 只判 `shell → ShellCard`、其余一律 `ToolLine`，`TRANSCRIPT_LEAVES` 也没给 `EditCard` 留槽位 —— 子代理里改文件只能读成一行 `| Edited xxx`（点开是纯文本），属「同一交互在主对话规划了编辑卡、在子代理过程流没规划」。
  - ⓑ **结构化编辑数据只有「引擎显式上报」一条通道** —— `SubagentTranscriptEntry` 从设计起只承载 `text` / `input` / `output` / `toolKind`，而 Claude / Antigravity / OMP / DSH / Kimi 的历史与部分实时转录只把工具入参 JSON 落在 `input` 里；`diff` / `patch` / `locations` / `changeKind` / 增删统计一律没有，即使接上卡片也只有边框与文件名。
  - ⓒ **远端投影、节流与手机叠加层按「文本三元组」规划** —— `toRemoteMessageBody` 手抄条目字段，`entrySignature` / `transcriptLength` 只算 `text + input + output`，手机 `isEntryMoreAdvanced` 只比这三者长度 —— 编辑字段过不了端，且同 `seq` 增量补全 `diff` 后会被旧 overlay 判成「不更新」。
  - ⓓ **行标签只按真工具名规划** —— ACP 首帧缺 `toolName` 时把 `title`（`Edit scripts/engine-candidate-eval.mjs`）抄进 `toolName`，`TOOL_VERBS` 的 `eval` 正则直接命中文件名 ⇒ `Evaluated engine-candidate-eval.mjs`；同一处还漏了 DSH 只读命令 `str_replace_editor view`（被当成编辑卡）。

### 30.2 共享抽取层（`src/shared/subagentEditExtract.ts`，双端唯一真源）

- **契约字段**：`SubagentTranscriptEntry` / `RemoteTranscriptEntry` 增可选 `locations` / `diff` / `patch` / `changeKind` / `additions` / `deletions`；一律「有值才写键」，缺失不增字段（旧转录、旧快照零变化）。
- **`pickStructuredEditPayload`** —— 显式结构化字段归一：`diff` 仅在至少一侧带 `oldText` / `newText` 时保留（只有路径时降为 `locations`，避免 `EditCard` 被空 `DiffView` 遮住正文），缺 `locations` 时用 `diff.path` 合成一条。
- **`extractSubagentEditMeta`** —— 从入参 JSON 还原（仅编辑类工具参与，只读与 `todo*` 一律跳过）：
  - Claude `Edit` / `Write` / `MultiEdit`（`file_path` + `old_string` / `new_string` / `content` / `edits[]`）；
  - Antigravity `edit_file` / `write_to_file` / `replace_file_content` / `multi_replace_file_content`（`TargetFile` + `TargetContent` / `ReplacementContent` / `CodeContent`）；
  - OMP `edit` / `write`；
  - DSH `edit` / `write` / `str_replace_editor` / `apply_patch`（`*** Begin Patch` 多文件解析出全部 `locations` + patch 原文）；
  - Kimi `StrReplaceFile` / `WriteFile`（`edit.{old,new}` / `content`）。
  - 多块编辑（`edits[]` / `ReplacementChunks`）用 `diffRows` 的 `buildRows` / `foldRows` 合成带 hunk 头的 patch；`changeKind` 只在引擎显式上报时保留（契约 110，严禁伪造 `'M'`）。
- **`stripEditVerbPrefix` / `EDIT_VERB_PREFIX_RE`** —— 双端剥 `Edit ` / `Edited ` / `Wrote ` / `Written ` / `Patched ` / `Modified ` 等前缀；无扩展名的状态词（`Edit failed` / `Write error`）不当作文件路径；虚拟路径（`htmlpreview:` 等）一律不收集。
- **`isStrReplaceViewCommand` / `isEditLikeTool`** —— `str_replace_editor` 且入参 `command: 'view'` 判为只读；编辑判定优先相信非 `other` 的显式 `toolKind`。

### 30.3 转录还原（`src/shared/subagentTranscript.ts`）

- 四条分支（新建条目 / 同 `toolCallId` 增量合并 / `tool_result` 配对 / 孤立 `tool_result`）都合入编辑字段，**`tool_result` 不再用 `{ text }` 覆写掉前序 `diff` / `patch` / `locations`**。
- `mergeToolContent`：text 与结构化载荷各自独立合并（`tool_result` 只回结果时保留入参侧还原出的 diff）；`mergeEditLocations`：`tool_result` 只带单文件 `diff`（含由 `diff.path` 合成的单路径）时不得缩窄前序多文件 `locations`（multi-file `apply_patch` 典型）。
- `normalizeEditTranscriptKind`：`toolKind: 'write'` → `'edit'`；`'other'` 但识别为编辑工具 → `'edit'`；历史误标的 `str_replace_editor view` → `'read'`（重复 `tool_call` 的空串 / 缺省 `input` 也保持 `'read'`，不被后续帧翻回 `'edit'`）。孤立 `tool_result` 用 `toolName ?? text` 参与判定，与 `tool_call` 同口径。
- 产物类型 `TranscriptMessage` 增顶层 `locations` 与 `content` 内的结构化五元组，桌面 `asToolCall` / 手机 `toRemote` 直接透传。

### 30.4 双端呈现

- **共享判据** —— `toolPresentationOf` 把 `patch`（顶层与 `content.patch`）与 `diff` 并列为编辑强信号：`toolKind` 落成 `other`、但带结构化编辑产物的条目照样按编辑卡呈现（存量子代理转录无需重跑即可修）。
- **桌面** —— `stream/TranscriptItem.tsx` 的 `TranscriptLeaves` 新增 `EditCard: (props: { msg: ToolCallMsg; sessionId: string })` 槽位，`sessionId` 由 `TranscriptPane` → `TranscriptItem` → `RowLine` / `EntryLine` 透传；`EntryLine` 按 `toolPresentationOf` 派发 `edit → EditCard` / `shell → ShellCard` / 其余 `ToolLine`。`SubagentTranscript.tsx` 把主对话同款 `stream/leaves/EditCard` 注入 `TRANSCRIPT_LEAVES` —— 卡内过程流、终态 `Worked for` 展开行、`⤢` `SubagentTranscriptModal` 三处同构；`asToolCall` 带上 `locations`（卡片文件名与「跳到变更面板」判据）。
- **手机** —— `mobile/src/components/SubagentTranscript.tsx` 的 `toRemote` 透传 `locations` / `diff` / `patch` / `changeKind` / `additions` / `deletions`；`ToolLeafCards.EditCard` 复用共享 `EDIT_VERB_PREFIX_RE` 剥标题前缀（不再各自手写一份）；`mobile/src/store/taskProgressOverlay.ts` 的 `isEntryMoreAdvanced` 改为先比「有无结构化 `diff` / `patch`」、再比编辑元数据项数，最后才比负载长度 —— 同 `seq` 增量补全 diff 不再被旧 overlay 覆写。

### 30.5 适配与传输链路透传

- **流内核** `src/main/engine/subagentStream.ts`：`pushToolCall` / `pushToolResult` / `patchTool` 接受编辑六元组，`patchTool` 写时复制（不追溯改写已下发帧），补历史条目时立即发帧。
- **远端投影** `src/main/remote/settingsProjection.ts`：`toRemoteTranscriptEntry` 成为唯一投影（`toRemoteMessageBody` 复用之，删掉手抄分支），`transcriptLength` 计入 `patch` 与 `diff` 正文；`taskProgressCoalescer.ts` 的 `entrySignature` / `transcriptCharLength` 同源 —— 增量补全编辑字段会触发一次推送。
- **DSH** `dshTranscript.ts` / `dshSubagentRuntime.ts`：`mapDshToolKind` 认 `apply_patch` / `str_replace_editor`（后者 `command: 'view'` 判 `read`），新增 `dshSubagentToolCallMeta`（`view` 同时带出 `locations`）；`toolResult.meta` 经 `dshPatchCardParts` 取出 `diffs` 补进转录。
- **Kimi** `kapSubagentEvents.ts` / `kapSubagentHistory.ts`：`displayView` / `displayViewCore` 投影出的 `locations` / `diff` 收进 `editPayload`，实时帧与历史补种同口径（含 `display.kind = diff` 与 `file_io` 编辑）。
- **XAgent** 新增 `src/main/xagent/childToolTranscript.ts`（`forwardChildToolUpsert`，`ChildRunner.recordChildToolEvent` 收口调用）：显式 `title` 不被裸 `toolName` / `toolCallId` 覆写（`hasTitle` 状态）、非 `other` 的 `toolKind` 不被后续 `other` 回落、单文件 `diff` 不缩窄前序多文件 `locations`、无变化心跳不补帧、终态才落 `tool_result`；`ports.ts` 的 `XAgentSubagentStream` 同步扩参。

### 30.6 行标签收口（`src/shared/turnFoldLabels.ts`）

- `toolKind: 'edit' | 'write'` 且 `toolName` 实为退化标题（含路径分隔符、空白、文件扩展名，如 `Edit scripts/engine-candidate-eval.mjs` / `eval.ts:10-20`）时：**不**走 `TOOL_VERBS`（`eval` / `test` / `grep` 子串不再把编辑判成 `Evaluated` / `Tested` / `Grepped`），也**不**把该名字当「重复工具名」剥掉对象位（`finalizeToolLabel` / `resolveToolFileTarget` 收到空名兜底）。
- `toolKind: 'read'` 下工具名含 `edit` / `patch` / `write` 子串（`str_replace_editor view`）不再命中编辑动词，落 `Read`。
- `strippedTitle` 支持过去式（`Edited ` / `Wrote ` / `Patched ` / `Modified ` / `Created ` / `Deleted `），历史标题也能剥出纯文件名。

### 30.7 验证

- 末笔改动后 `npm run typecheck`（node / web / mobile / tests 四段，含 `hooks-guard` / `check-reuse` / `ui-guard` / `arch-budget-guard` / `contract-verify` / `xagent-boundary-guard` 全链静态守卫）exit 0；`npm run lint` 通过（违规 121 ≤ 基线 131）。
- 定向 `npx vitest run` **32 文件 / 964 例全绿**：`subagentEditExtract` / `subagentTranscript` / `turnFold` / `toolPresentation`、桌面 `SubagentTranscript.editCard`（新增）与 window / layout / liveWindow / toolSummary / workedRow、`EditCard.align`、手机 `SubagentTranscript` / `TurnParts.edit` / `remoteStore.taskProgress`、`transcriptCrossEnd.parity`、`streamKernel.imports`、`settingsProjection` / `remoteService.taskProgress`、`subagentStream`、`XAgentService`、`dshTranscript` / `dshSubagentRuntime` / `dshWireDecoder` / `DshAdapter.toolResult` / `DshAdapter.changes` / `dshFileEdit`、`kapSubagentEvents` / `KimiKapAdapter`、`OmpAdapter.subagent`、`antigravitySubagentTranscript`、`workflowTranscript`、`engineParity`。
- `node scripts/scope-guard.mjs`：本会话 36 个改动/新增文件全在允许面内（另 11 个 `src/main/engine/kimi/*` 越界属并行会话在途改动，未触碰）。
- 按契约 417 **未跑全量**。**待用户实测**：① 派一个会改文件的子代理（XAgent / Claude / Kimi / DSH / OMP 任一）→ 展开 `TaskCard` 或点右上角 `⤢`：编辑调用应为带文件图标的 `EditCard`（进行中 `Generating`，完成后 `+N −N`、点击就地展开着色 hunk），不再是 `| Edited xxx` / `| Evaluated xxx`；② 历史会话里只落过 `input` JSON 的编辑条目同样出 `+N −N` 与 diff；③ 手机端同一会话的子代理抽屉同样呈现 `EditCard` 并可展开；④ DSH 只跑过 `str_replace_editor view` 的条目落进 `Read` 活动行，不进编辑卡。
- **回归锚点**：`src/renderer/src/components/SubagentTranscript.editCard.test.tsx`（新增：实时 / 历史编辑派发 `EditCard`、`Worked for` 展开与详情弹窗同构、`eval` 文件名不误判、显式 `M` 才显示）、`mobile/src/components/SubagentTranscript.test.tsx`（手机 `EditCard` 与 `+N −N`、可展开、不伪造 `M`）、`test/transcriptCrossEnd.parity.test.tsx`（双端同源渲染与 diff 展开一致性）、`src/shared/subagentEditExtract.test.ts`（五引擎入参还原、只读 `view`、多文件 patch、不伪造 `changeKind`）、`src/shared/subagentTranscript.test.ts`（四条分支合并、多文件 `locations` 保护、`write`/`other`/`view` 归一）、`src/main/xagent/XAgentService.test.ts`（`patch` 帧不覆写标签、kind 不回退、`locations` 不缩窄、心跳去重）与各引擎适配套件。

## 31. 子代理任务卡「终态可辨识」收口：收起态指标行原样常显 · 真完成态浅绿底绿图标 + 右上角「✓ 已完成」· 终态 `taskProgress` 随帧补齐卡级元信息 · 手机端实例名徽标（2026-12-01，两处功能设计遗漏补齐，契约 29 改写）

### 31.1 用户诉求与判据

用户先后两次就同一张卡提诉求：① 附桌面截图「**子代理卡完成后下面那行就没了，我觉得可以再设计设计，完成后的下面第二小行可以显示点什么呢**」，在两版设计里选定**方案 B（纯结构化读数条）**，并追加两条硬口径「**原样显示，不需要加「用量」字**」「**各引擎的行为要核对**」「**漏的补齐**」；② 附手机端截图「**这样不好分辨子代理是不是已经完成了，设计下**」，最终拍板「**方案 A 头像绿色？右上角对号「已完成」可以。双端处理**」。

- **判据一：终态只做减法（功能设计遗漏）** —— 运行期底栏（`✦ progressLine` / `activity`）严格绑在 `active`，收卡即整行消失，卡片高度突然塌一段；而真正值钱的信息（三键用量、结论首句）全沉进折叠体，收起态读不出「这次花了多少、跑出了什么」。
- **判据二：真完成态没有任何正向锚点（功能设计遗漏）** —— 卡片只有 `bgFallbackSettled`（状态未知）/ `failed`（红）/ `canceled`（灰）三档会写字，`completed` 分支渲染 `null`；用户只能靠「星环停了 + 没有『后台』金标 + 多出一行用量」反推完成。叠加两条链路缺陷后更糟：终态 `session.taskProgress` 只带 `status` / `progress`，`stats` / `durationMs` / 权威模型要等 1.5 s 节流后的 `session.invalidate` 拉回，其间卡片是「灰底 + 无底行」的空白窗（多张同名已完成卡并排时尤为明显）；手机端元数据行也没渲染 `subagent.name`，5 张同名卡完全无从区分。

### 31.2 收起态指标行（方案 B：原样读数，无「用量」前缀）

- **共享视图模型**（`src/shared/taskCardViewModel.ts`）—— 导出 `normalizeSubagentStats`（三键只在有限非负时保留，空 `{}` 归一为 `undefined`），`resolveSettledStats` 统一裁决：`active` / `receipt` / `bgFallbackSettled` / `bgTracking === 'detached'` 一律不显示（无可靠终态耗时）；`legacyBatch` 只保留卡级耗时、绝不用 last-writer 成员指标冒充整卡；`stats.totalDurationMs` 缺省时以**正数** `msg.durationMs` 回退（引擎显式上报的 `0` 保留，合成 `0` 不显示）。另派生 `expandedStats` 与 `statsPresent`（仅结构化统计非空时为真），供展开区与 `<usage>` 去重共用判据。
- **双端挂载**（桌面 `src/renderer/src/components/TaskCard.tsx` / 手机 `mobile/src/components/TurnParts.tsx`）—— 仅 `!active && !open && settledStats` 渲染 `<SubagentStats compact />` 底行（`data-subagent-footer="settled"`、`border-t border-line/60`），展开后让位给过程区完整面板，避免同一份用量上下重复两遍。
- **读数件**（`src/shared-ui/components/SubagentStatsView.tsx` + 双端 `SubagentStats.tsx`）—— 新增 `showLabel`：折叠底行传 `false`（只出数值，不带「用量 / Usage」小标），桌面不带图标、手机带 `⚡ / ⏱️ / 🔧` 三枚图标，与运行期 `✦` 进度行同一位置对齐。
- **各引擎数据源** —— `kimi`（`turn.step.completed` / `subagent.completed` 的 step 与终态用量取大不双计 + 工具去重）、`codex`（子线程 `thread/tokenUsage/updated` 累积 + 多波次增量）、`dsh`（`session/projections` 的 `tokenUsage` + `sessionStats.toolCalls`）、`antigravity`（本地 brain `transcript_full.jsonl` 的 `input/output/cache_read_tokens` 与 `tool_calls` 按 `stepIndex` 去重聚合）四家从「全无」补齐为三键可用；`claude` / `omp` / `opencode` / XAgent 沿用既有形状。声明层、证据对账与升级门禁侧见 [04-12-engine-layer.md](04-12-engine-layer.md) 与 `index.md` 2026-11-28「引擎升级能力证据对账」条目。

### 31.3 真完成态双端视觉（左圆片浅绿底绿图标 + 右上角绿色对号）

- **单一真源**（`src/shared/taskCardViewModel.ts`）—— 新增 `TaskCardTerminalBadge = 'done' | 'failed' | 'canceled' | 'unknown' | 'none'` 与 `resolveTerminalBadge`：`bgFallbackSettled → 'unknown'`；`active → 'none'`；`failed` / `canceled` 各归其位；**只有** `!active && status === 'completed' && !receipt && bgTracking !== 'detached'` 才判 `'done'`；其余（含 `proposed`）一律 `'none'`。
- **左侧 24px 圆片** —— 桌面 `AVATAR_SLOT_CLASS` / 手机 `TASK_AVATAR_SLOT_CLASS` 同表：`done` 为 **专用柔绿** `subagent-done-avatar`（`--subagent-done` 8% 微淡圆片底 + 低饱和鼠尾草绿前景，与运行中金底 `ring-accent/35 bg-accent/10` + `AgentOrbitRing`、失败 `bg-err/10 text-err`、取消 / 未知 `bg-bg-hover text-ink-faint` 形成四档对称）。首版曾直接复用全局 `--ok`（高饱和亮绿），2026-12-01 同批收口为柔绿，详见 §31.8；2026-12-13 起原生子代理与等待卡的完成态改走纯净中性 `bg-bg-hover text-ink`，`.subagent-done-avatar` 只留给大窗状态胶囊，详见 §35。
- **右上角状态位（`⤢` 左侧、与 `Failed` / `Canceled` / `状态未知` 互斥）** —— 新增 `[data-badge="subagent-terminal"]`：`done` 渲染 `<CircleCheck />` + `t('workflowDone')`（`已完成` / `Done`，与 `WorkflowCard` 同词同源），`unknown` 沿用 `subagentMemberUnknown`，`failed` / `canceled` 沿用红 / 灰文本；运行期该槽位不占位，标题宽度零损失。
- **诚实性边界（绝不误报绿标）** —— 重启后兜底（`bgFallbackSettled`）、无终态通道（`bgTracking === 'detached'`）、派发回执（`receipt`）、`proposed` 与非终态一律不亮绿勾，只给灰底或「状态未知」。

### 31.4 终态 `taskProgress` 随帧补齐卡级元信息（消除空白窗）

- **事件契约**（`src/shared/remote.ts`）—— `RemoteTaskProgressEvent` 新增 `durationMs` / `receipt` / `bgTracking` / `bgFallbackSettled` / `subagent`（`model` / `name` / `modelSource` / `modelsUsed` / `configured` / `drift` / `stats` / `resultSource`）。
- **白名单投影**（`src/main/remote/settingsProjection.ts`）—— 新增 `toRemoteTaskProgressSubagent()`：只放上述卡级字段，`sessionFile` / `ids` 等内部字段不外抛，`stats` 经 `normalizeSubagentStats` 归一。
- **节流合并**（`src/main/remote/taskProgressCoalescer.ts`）—— 以 `metaSig`（耗时 + 回执 + 跟踪方式 + 兜底标 + subagent 投影的 JSON 签名）只推变化项；终态立即冲刷；`receipt` / `bgFallbackSettled` 置真后仍允许被后续 `false` 擦除（避免旧兜底标粘住）。
- **手机叠加层**（`mobile/src/store/taskProgressOverlay.ts`）—— `applyTaskProgressEvent` 合并新字段并在 `runEpoch` / `wave` 变化时清掉上一波 `stats` 与 `durationMs`；新增 `resolveEffectiveTaskMeta` 做四态仲裁（无 overlay / overlay 领先 / 消息已终态而 overlay 仍在途 / 双方终态 / overlay 终态而消息仍在途），并对齐两条保守规则：引擎权威模型（`modelSource === 'engine'`）不被 overlay 的推断值降级、消息已终态时优先消息侧终态元信息。`TurnParts` 全量改读 `effective.subagent` / `effective.durationMs` / `effective.receipt` / `effective.bgTracking` / `effective.bgFallbackSettled`。
- **效果** —— 子代理结束的同一帧里：星环停转 + 浅绿圆片 + 绿色 `✓ 已完成` + 底行三键指标 + 权威模型名一步到位，不再出现「先变灰变空、1~2 秒后才长出 stats」的空窗。

### 31.5 手机端实例名徽标（同名卡可区分）

- `mobile/src/components/taskCardLegacy.ts` 的 `legacyBadgeVisibility` 新增 `name` 入参（`legacyBatch` 自动屏蔽，`metadataRow` 判定纳入 `name`）。
- `mobile/src/components/TurnParts.tsx` 在元数据行首位渲染 `[data-badge="subagent-name"]`（`max-w-[9.5rem]` 截断 + `title` 全文），数据源与桌面 `SubagentNameBadge` 同为 `subagent.name`（如 `OS & System Integration Auditor`）。单卡只有实例名时也会自然长出第二行，`execBadge` 仍 `shrink-0` 不折行。

### 31.6 契约 29 改写

`docs/agents/engine.md` 契约 29 由「完成态静默收敛…去 Done」改为「真完成态左圆片转浅绿底绿图标（`bg-ok/10 text-ok`）并右显绿色对号 `已完成` / `Done`（`bgFallbackSettled` / `detached` / 回执 / `proposed` 绝不亮绿标，异常显 `Failed` / 灰 `Canceled`）」。编号与标题不变，`node scripts/contract-verify.mjs` 与 `node scripts/agents-md.mjs check` 均通过（强绑定 318 / 契约 691 条）。同日晚间完成态柔绿化后又按最新代码改写一次（`done` = `.subagent-done-avatar` / `.subagent-done-text`，并写入「禁止改回高饱和 `--ok` 亮绿」的反回退条款），编号 / 标题 / 绑定测试均不变，见 §31.8。

### 31.7 验证与待实测

- 末笔改动后定向 `npx vitest run` **11 文件 / 182 例全绿**：`taskCardViewModel`、`MessageItem.subagentBadge`、`MessageItem.taskSummary`、`MessageItem.taskStats`、`MessageItem.bgWait`、`remoteService.taskProgress`、`remoteStore.taskProgress`、`TurnParts.taskCard`（含「真完成态浅绿底 + 绿标」与「兜底 / detached / 回执 / proposed 不亮绿标」两组新锚点）、`TurnParts.taskProgress`、`i18nParity`、`i18nEnglishPurity`。
- `node scripts/run-gates.mjs wfcard-probe`（Electron 离屏像素几何 + 复刻态可失败自检）**ALL PASS**：图标槽与阶段行箭头同列残差 0px、`⤢` 不纵向侵入次行、标题可用宽与「撤掉让位即转红」自检全绿。
- 静态门禁：`npm run typecheck:web`（含 `hooks-guard` / `airspace-guard` / `check-reuse` / `split-i18n` / `ui-guard` / `arch-budget-guard` / `agents-md` / `notes-guard` / `check-deps` / `check-engine-literals` / `contract-verify` / `test-policy` / `xagent-boundary` / `rpc-wire-parity` / `ipc-surface-parity` / `pricing` / `engine-lifecycle` / `arch-hub` / `baseline-ratchet` / `shell-spawn`）、`typecheck:mobile`、`typecheck:tests` 中本任务改动文件 0 错误（`typecheck:node` 的存量报错来自并行会话在途文件，未触碰）；涉改文件 `oxlint` 0 error。
- 按契约 417 **未跑全量**。**待用户实测**：① 同一会话派多个同名子代理 → 进行中左圆片为金底星环、无状态字；② 收卡瞬间左圆片转柔绿底机器人、右上角出现同色 `✓ 已完成`、底行原样显示 `tok / 时长 / tools`（无「用量」字样）且模型名去 `≈`；手机端第 2 行同时出现实例名徽标；③ 点开卡片后底行收起（内部面板接管），关掉恢复；④ 兜底未知 / 无终态通道 / 回执卡保持灰底、无绿标。

### 31.8 完成态柔绿化（2026-12-01 追加 · 视觉收口）

用户实拍桌面暗色截图反馈「**已完成 subagent 那个绿色太绿了，淡一些优雅一些，双端改**」。判据为**视觉收口（非功能新增、非 bug）**：上一版完成态直接复用全局语义绿 `--ok` —— 移动浅色 `#16a34a` 是高饱和 Tailwind green-600，桌面暗色 `#66a06b` 在 `bg-ok/10` 淡底上依然偏艳，一屏多张已完成卡时抢视线；功能行为（真完成态才亮绿标、兜底 / 回执绝不亮标）完全不变，只动色。

- **双端样式入口**（`src/renderer/src/styles/index.css` / `mobile/src/styles/index.css`）—— 新增专用 token `--subagent-done`（桌面浅色 `#65997b` / 暗色 `#638a66`；手机浅色 `#629c7a` / 暗色 `#638a66`，低饱和鼠尾草绿）与两个原子类：`.subagent-done-avatar`（`color-mix(in srgb, var(--subagent-done) 8%, transparent)` 微淡圆片底 + 同色前景）、`.subagent-done-text`（同色前景）。**全局 `--ok` 一字未动**：会话状态点、连通性、diff 增行等既有成功语义照旧。
- **挂载点（四处一处不漏）** —— 桌面 `TaskCard.tsx` 的 `AVATAR_SLOT_CLASS.done` / `TERMINAL_TEXT_CLASS.done`、桌面大窗标题徽标 `stream/AgentStateBadge.tsx` 的 `done` 分支、手机 `TurnParts.tsx` 的 `TASK_AVATAR_SLOT_CLASS.done` / `TASK_TERMINAL_TEXT_CLASS.done`。四档语义与互斥性不变：完成柔绿 / 失败 `bg-err/10 text-err` / 取消与未知灰 / 运行中金底星轨。（2026-12-13 起桌面 `TaskCard` 与手机 `TurnParts` 的完成态圆片已改为纯净中性 `bg-bg-hover text-ink`，柔绿只留在 `AgentStateBadge` 与大窗右端文字，详见 §35。）
- **测试锚点** —— `MessageItem.subagentBadge`（桌面）、`TurnParts.taskCard` / `TurnParts.taskProgress`（手机）的完成态断言由 `bg-ok/10` / `text-ok` 改为 `subagent-done-avatar` / `subagent-done-text`；诚实性边界用例（兜底 / `detached` / 回执 / `proposed` 不亮标）原样保留并同步改判据，防「换色顺手放宽判据」。（2026-12-13 起完成态断言再改为 `classList` 精确判 `bg-bg-hover` + `text-ink` 且 `not text-ink-faint`，见 §35。）
- **验证与待实测** —— 终稿后 `npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0；定向 `npx vitest run` **6 文件 / 125 例全绿**（+`themeTokens` / `truncateAxisDecoupling` / `streamKernel.imports`）；涉改 6 个 TS/TSX `oxlint` 0 warning / 0 error。按契约 417 **未跑全量**。**待用户实测**：双端浅色 / 暗色各打开一屏含多张已完成子代理卡的对话，圆片底、图标与 `✓ 已完成` / `Done` 应为柔和鼠尾草绿、不再扎眼，失败红与取消灰的区分不受影响。

## 32. 过程流缓冲内存治理：全文回退与进度行来源彻底解耦（2026-12-06，纯代码 bug + 功能设计遗漏收口，详见 §4.376 / 契约 778）

子代理过程流的「终态兜底全文」与「进度行来源」自本节起是两条独立缓冲：`fallbackChunks: string[]`（只 push、不切、不扁平化，仅在无引擎 `summary` 时按需 `join('')` 一次并立即清空）+ `progressLineBuf`（有界滚动窗口，`appendBoundedTailWindow` 维护）。`tail` / `events.title` / `events.detail` / `lineText` 一律经 `@shared/text` 的 `cutDetachedText` / `detachDisplayText` 剥离 V8 `SlicedString` / `ConsString` 父串 —— 旧写法 `lastLine(card.textBuf.slice(-8192))` 会让每条只显示几十字节的尾行各自钉住一整份当时体量的扁平化全文（40 条 tail = 40 代父串），实测把 35 MB 输入放大成 1.7 GB 不可回收堆并导致主进程 V8 OOM（`BP-ENG-042`）。

同时 `SubagentStream` 新增 `resetLineState()`（清当前行、节流基准与挂起定时器）与 `flushPendingLine()`（`close()` 与排空停表共用）；旧版 Claude CLI 的 `.output` 轮询重写为有状态机（单飞 / 代际 / `StringDecoder` / 行预算 / JSONL 白名单锁定 / `tailAnchor` 回卷 / 排空停表）。实现与验证详见 [04-376-subagent-stream-memory-governance-and-relay-backpressure.md](04-376-subagent-stream-memory-governance-and-relay-backpressure.md)。

## 33. 终态大转录侧车化后的桌面按需取回（2026-12-07，功能设计遗漏收口，详见 §4.292 · 契约 783）

主进程把终态且 ≥16 KiB 的 `progress.transcript` 外置为内容寻址侧车后，消息里只剩 `transcriptRef` + `transcriptCount`。桌面两张消费面（卡内展开与 `⤢` 全屏大窗）因此必须自己把全文取回来 —— 旧实现只规划了「转录随消息帧到达、直接取用」，属功能设计遗漏收口。

- **新 IPC `session:message-transcript`**（`src/shared/ipc.ts` / `src/preload/index.ts` / `src/main/ipc/session.ipc.ts` → `SessionManager.readMessageTranscript` → `MessageStore.readTranscriptAsync`）：按 `(sessionId, messageId)` 返回完整条目数组或 `null`；内联与外置两态同源，会话不存在返回 `null` 而不建驻留态。
- **`TaskCard.tsx`** —— 折叠态**零拉取**（但保留展开箭头与 `⤢` 入口），展开才发一次 IPC；`deferredIdentity` 由 `(sessionId, msg.id, runEpoch, wave, transcriptCount)` 组成，`'__inline__' → <hash>.json` 的过渡按同一身份承接，**不卸载已展开的转录**；`wave 2` 复醒（内联转录重新到达、ref 被清）立即清掉旧 `deferredState`；`legacyBatch`（`transcriptIds.length > 1`）不拉（它渲染的是多成员合并流）；`[]` 判失败而非成功（避免把卡「合上」）；加载/失败态仍展示已在内存里的 `taskPrompt`，只有失败时才回退展示 `summary`；收起后按 `resolveMotionMs(MOTION_PANE, 200) + 60` 释放引用（与 `Collapsible` 同拍）。
- **`ExecTranscriptModalHost.tsx`** —— `deferredLive` 改显式 `loading / loaded / error` 状态机，失败/空返回给「执行过程暂不可用」提示而非静默空白；卡同时带 `transcriptIds` 时**先等 `sessionWorkflowTranscript` 主通道落定**，只有它没给到 `full` 才回退侧车（避免双拉多 MB 与 `liveEntries → full` 双渲染重置滚动）；`showSummary` 移入 `shown` 的 `useMemo`（闭窗后不再每帧重扫全部条目），关窗动画结束后清空 `lastShown.current`，让多 MB 数组真正可回收。
- **手机端同源** —— `settingsProjection` 只要存在 `transcriptRef` 且无内联转录即标 `transcriptDeferred`；`rpcShared.messageBodyOf` 命中 ref 时经 `readMessageTranscriptSync` 回读全文再投影（`session.messageBody` 与 `race.messageBody` 共用）。
- **验证** —— 新增 `src/renderer/src/components/TaskCard.deferredTranscript.test.tsx`（折叠零拉取 / 失败重试 / 大窗按需全文 / `transcriptIds` 主通道优先 / 双通道失败提示）；`src/main/remote/rpcHandler.messageBody.test.ts` 与 `settingsProjection.test.ts` 补外置卡回读与 `transcriptDeferred` 用例。按契约 417 未跑全量，**待用户实测**。

## 34. ⤢ 大窗顶缘贴对话内容区上缘（2026-12-08，视觉收口，契约 289 延伸）

用户附大窗截图提出「subagent 弹窗，放大输入框，顶部都顶到对话内容区接近顶部不要露出下面内容的位置吧」。判据为**视觉收口（用户裁决）**：会话列浮层遮罩按契约 289 恒为纯透明（`bg-transparent`），大窗此前 `p-4` 给的 16px 顶部呼吸位**等于把下层对话正文露出来**（截图中标题栏与卡片顶边之间确有一条被切掉半行的对话内容）；同批还欠圆角收口 —— 卡片顶缘贴住内容区上缘后，`rounded-2xl` 的两处顶部圆角缺口同样漏底。

- **改法**（`src/renderer/src/components/SubagentTranscript.tsx`）—— `ColumnOverlay` 内边距 `p-4` → `px-4 pb-4 pt-0`（顶缘内缩 0，左右与底部保持 16px 呼吸位）；卡片 `rounded-2xl` → `rounded-b-2xl`（顶部两角切平，底部圆角保留）。卡片仍是 `h-full w-full max-w-4xl`，故上边线直接落在 columnHost 顶 = 标题栏下沿。
- **不动的部分** —— 遮罩透明度（契约 289 零蒙层）、层级（`z-50` / `ColumnOverlay` portal 进会话列，契约 445）、离场动画（`modal-scale-in/out`）与底部 16px 呼吸位全部保持。
- **验证** —— Electron 离屏像素探针（临时脚本，已删）：大窗卡片顶缘相对 columnHost 顶 gap **0px**、顶部圆角计算值 `0px`、底部仍 16px；`--revert` 复刻修复前形态（`paddingTop:16px` + 16px 顶部圆角）后同两条判据转红（gap 16px / radius 16px）。定向 `SubagentTranscript.{airspace,window,layout,editCard,liveWindow}` 与 `WorkflowCard.execModal`、`MessageItem.taskSummary` 全绿；`airspace-guard` / `check-reuse` / `contract-verify` OK。按契约 417 未跑全量，真机**待用户实测**。
- **回归锚点缺口（如实记录）** —— 当前没有单测断言大窗的顶部内缩与顶部圆角（离屏探针是一次性脚本），需代码会话补一条 DOM 断言后再沉淀为编号契约。

## 35. 子代理任务卡完成态左圆片去绿：纯净中性圆片 + 主墨色，完成只说一次（2026-12-13，视觉收口 · 契约 29 / 774 文本改写）

用户附手机端子代理完成卡截图报「子代理完成卡，左侧图标变成绿色，我始终觉得不好看不协调，怎么设计呢」。判据为**功能设计遗漏（收口）**：完成态自 §31.3 / §31.8 起只有「左圆片整片染柔绿 + 右端绿标」这一套口径，而跨引擎子代理卡已于 2026-12-06（[04-353](04-353-cross-engine-subagent-mcp.md) §24）收为纯净中性底 —— 同一「已完成」在三张同族卡（原生子代理 / 等待卡 / 跨引擎卡）上出现两种表达；`24px` 圆片整颗染绿在浅色卡面上显脏，且与右端柔绿 `✓ 已完成` 重复表达同一状态，卡片左右两头抢视线。

- **单一真源一处改动**（`src/shared/xagentCardEngine.ts`）—— `NATIVE_AVATAR_SLOT_CLASS.done` 由 `subagent-done-avatar` 改为 `bg-bg-hover text-ink`。双端卡片（桌面 `src/renderer/src/components/TaskCard.tsx` / 手机 `mobile/src/components/TurnParts.tsx`）都读 `resolveTaskCardAvatarPresentation`，接线零改动；等待卡（`bgWait`）完成态同样落回中性。
- **灰阶与互斥** —— 完成 = 中性浅底 `bg-bg-hover` + 主墨色 `text-ink`；取消 / 兜底（`bgFallbackSettled`）/ `detached` / 回执 / `proposed` 保持 `bg-bg-hover text-ink-faint`（与完成拉开一档灰阶，仍是「未确认」语义）；失败保持 `bg-err/10 text-err`；运行态金环 + `AgentOrbitRing` 一字未动。
- **完成语义唯一出口** —— 右端 `[data-badge="subagent-terminal"]` 的 `.subagent-done-text`（`✓ 已完成` / `Done`，柔绿）不变；`.subagent-done-avatar` 类**保留**，继续服务桌面大窗顶栏状态胶囊 `src/renderer/src/components/stream/AgentStateBadge.tsx` 的 `done` 分支（那里是文字胶囊，绿意承担「已完成」词面，不与卡头圆片重复）；移动端该类自此无消费方，样式与 `--subagent-done` token 仍双端同构保留。
- **测试锚点** —— `src/shared/xagentCardEngine.test.ts` 与 `mobile/src/components/xagentCardEngine.test.ts` 断言原生 `done` 槽为 `bg-bg-hover text-ink`；桌面 `MessageItem.subagentBadge.test.tsx`、手机 `TurnParts.taskCard.test.tsx` / `TurnParts.taskProgress.test.tsx` 的完成态断言改为 `classList` 精确判 `bg-bg-hover` + `text-ink`、且 `not text-ink-faint` / `not subagent-done-avatar` / 无 `ring-`；诚实性边界用例补「兜底 / 取消必须是 `text-ink-faint` 而非 `text-ink`」，防「去绿顺手放宽判据」。
- **验证与待实测** —— 定向 `npx vitest run` **8 文件 / 158 例全绿**；`npm run typecheck` 四段（node / web 含全链静态守卫 / mobile / tests）exit 0；6 个改动文件 `oxlint --type-aware` 0 warning / 0 error；`npx electron-vite build` + `npm run build:mobile` 成功，`out/renderer/assets/*.css` 与 `mobile/dist/assets/*.css` 均含 `.bg-bg-hover`（`var(--bg-hover)`）与 `.text-ink`（`var(--ink)`）；`scope:check` 通过。按契约 417 **未跑全量**。**待用户实测**：双端深浅色各看一张已完成原生子代理卡（与等待卡）→ 左圆片中性灰底 + 主墨色图标、无绿环，右端仍柔绿 `✓ 已完成 / Done`；失败红底 / 取消灰底不变；大窗顶栏状态胶囊仍柔绿。
- **行为口诀** —— **「左圆片只说身份，完成只说一次 —— 同一张卡上不重复染绿」**。

> [← 返回功能索引](../index.md)
