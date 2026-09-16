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
   - 未展开状态下，卡片维持完全一致的紧凑结构：左侧 Bot 图标（执行态配合微型星轨公转动效）、标题、模型徽标、Failed/Canceled 标签、右侧展开箭头，以及进行态单行进度条；
   - 过程流与收卡结果摘要**严格封闭在折叠区内部**，未展开时卡外绝对不泄漏任何正文或摘要内容。
2. **桌面端双模阅读（`src/renderer/src/components/SubagentTranscript.tsx` & `MessageItem.tsx`）**：
   - **就地内嵌展开 `SubagentTranscript`**：复用既有 `Collapsible`，展开后渲染 `SubagentTranscriptBody`（默认限高 320px，启用静默滚动与贴底跟随）；
   - **全屏只读模态 `SubagentTranscriptModal`**：标题行右侧配置 `⤢` 放大按钮（仅当存在转录时浮现，带 Tip 提示），点击唤起居中大弹窗（复刻 `LaneZoom` 交互：Esc / 遮罩点击 / 右上角叉号关闭，支持无界纵向滚动全屏阅读）；
   - 渲染出口复用：思考块映射为 `ThinkingBlock`，工具分组映射为单行摘要手风琴，命令执行映射为 `ShellCard`，其余工具映射为 `ToolLine`，正文映射为 `ReactMarkdown` + `MdFenceScope`。
3. **移动端双模阅读（`mobile/src/components/SubagentTranscript.tsx` & `TurnParts.tsx`）**：
   - **就地内嵌展开**：在 `TurnParts.tsx` 的 `TaskCard` 中渲染 `SubagentTranscript`（限高 260px）；
   - **贴底大抽屉 `SubagentTranscriptSheet`**：标题行重构为 Flex 布局，右侧挂载 13px `Ic name="maximize"` 放大入口，点击展开 `h-[82vh]` 贴底抽屉（复刻 `RaceLaneSheet` 规范：`dismissable: false`，通过 `useBackIntercept` 绑定物理返回键安全退出）；
   - 渲染出口映射：消息流通过 `buildMobileTranscriptItems` 映射为 `MobileItem[]`，无缝对接 `StreamItems` 与 `TurnParts` 原生叶子组件。
4. **多语言词条补齐**：
   - 桌面 `src/renderer/src/i18n/domains/misc.ts` 与移动端 `mobile/src/i18n/{zh,en,types}.ts` 补齐 `subagentExplored`（探索了 {n} 项）、`subagentRan`（运行了 {n} 条命令）及 `subagentExpand`（放大查看执行过程）双语词条。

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

> [← 返回功能索引](../index.md)
