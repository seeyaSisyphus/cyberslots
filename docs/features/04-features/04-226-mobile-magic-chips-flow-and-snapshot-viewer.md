# 4.226 移动端文件引用与选区批注魔法贴全链路流转与快照查看（@shared 纯逻辑唯一真源 · 输入框胶囊行 · 气泡文件点击预览 · 选区按需拉取 SelectionViewSheet · 回退与队列编辑原位重建 · 赛马产物魔法贴跨端流转 · 契约 164 / 302 / 597）

## 1. 概述与设计背景

在 CyberSlots 桌面端架构中，文件、目录、代码选区、终端选区及页面批注以结构化彩色胶囊（「魔法贴（Magic Chips）」）的形式深度融入输入框（`ChipInput` / `Composer`）、消息气泡（`MessageItem`）、排队列表（`QueuePanel`）与提问回退（Undo to prompt）全流程中，提供高内聚的行内引用与大窗查看体验。

然而在移动端 PWA 远程控制场景下，该机制长期存在严重的体验断层与功能设计遗漏：
1. **输入框文件引用退化为纯文本**：移动端工作区文件树（`WorkspaceFilesSheet`）与文件代码预览（`FilePreviewView`）中的「添加到对话」此前直接往输入框草稿中追加纯文本 `name(path)` 字符串（注释直白标注「手机端 session.send 只走纯文本通道」）；输入框内部缺乏结构化胶囊呈现与便捷移除机制；
2. **气泡消息与跨端同步断层**：发送后手机端用户气泡仅显示裸露的括号路径文本；桌面端发出的包含文件胶囊的消息投影到移动端时，因 `toRemoteMessages` 剥除附件路径而同样退化为普通文本；
3. **选区与批注在移动端不可见原内容**：桌面端发出的代码选区、终端选区与页面批注在手机端仅作为文本标记或简单标签渲染，缺乏原代码行号对齐、折行切换及批注元数据的大窗查看通路；
4. **编辑与回退状态丢弃**：在手机端执行排队项编辑或提问级回退（Undo）时，带文件引用的消息无法被逆解还原为输入框胶囊，导致文件引用退化或丢失。

本项收口基于跨端共享纯逻辑契约，全面打通移动端文件引用、代码选区、终端选区与页面批注魔法贴的全链路流转体系，实现双端 100% 体验同构，并沉淀为工程架构契约。

---

## 2. 根因剖析与黄金判据

### 2.1 根因剖析

1. **协议层与数据投影残缺**：远程协议 `RemoteMessage`（user 变体）仅维护了 `imageCount` 图片计数，所有非图片文件附件在投影期被简单丢弃，导致移动端根本无法获知用户消息中究竟挂载了哪些文件引用；
2. **移动端输入框状态机未解耦**：手机端输入框基于原生 `<textarea>` 构建，承载了语音转写（STT）、软键盘动态避让、光标追踪与文本自动撑高等大量既有机制。此前由于担心直接改造为 `contentEditable` 会引入不可控的输入与光标异常，索性直接降级为纯文本拼接；
3. **选区正文全量传输与带宽惩罚**：若直接将选区快照（可能长达数万字符）全量内联进远程消息历史中，会导致每次切会话拉取历史时产生巨大的网络带宽与移动端内存消耗；此前缺乏轻量索引锚点与「按需拉取」机制。

### 2.2 黄金判据判定

本项改动属于**跨端交互能力与数据流转的功能设计遗漏补齐与同构收口**：
- 系统设计时已在桌面端规划了完整的魔法贴体系，但在移动端 PWA 远程控制中遗漏了文件引用的结构化胶囊承载与选区快照查看通路；
- 移动端输入框、消息气泡、发送排队与提问回退各环节行为与桌面端设计不一致；
- 按照判据，全面补充为正式功能点收口进文档。

---

## 3. 核心架构与详细实现

### 3.1 跨端共享纯逻辑单一真源（`@shared/fileChips.ts` & `@shared/selectionChips.ts`）

坚决恪守跨端共享纯逻辑单实现契约，所有标记计算、分词切分与序列化纯函数唯一下沉至 `src/shared/`，桌面端与移动端严格复用，严禁端侧各自维护重复逻辑：

1. **文件魔法贴纯逻辑（`src/shared/fileChips.ts`）**：
   - `fileChipName(path)`：提取文件名基名（基于 `@shared/format` 的 `baseName`）；
   - `fileChipMarker(path)`：生成与桌面端同源的标准引用标记 `${name}(${path})`；
   - `splitTextByMarkers<S>(text, markers)`：从桌面端抽离的原生贪心前向扫描分词算法，按位置将正文与文件/选区标记原位切分为文本段与胶囊段，无命中时返回 `null` 保留原样渲染；
   - `extractFileChips(text, paths)`：提问回退与队列编辑回填专用的逆解纯函数，从正文中安全剔除匹配的文件标记，并还原结构化胶囊列表。
   - 桌面端 `src/renderer/src/chipMarkers.ts` 彻底委托复用 `@shared/fileChips` 单实现。

2. **选区与批注纯逻辑（`src/shared/selectionChips.ts`）**：
   - 统一抽象 `isCodeSelection`、`isTerminalSelection`、`isAnnotationSelection` 判别器；
   - 提供 `selectionChipMarker` 标记构建、`selectionChipLabel` 紧凑标签生成以及 `serializeAnnotationSelection` 批注结构化序列化纯函数；
   - 桌面端 `src/renderer/src/selections.ts` 委托复用该共享模块。

### 3.2 远程协议扩展与主进程安全边界守卫（`rpcHandler.ts` & `settingsProjection.ts`）

1. **数据模型扩展（`src/shared/remote.ts` & `mobile/src/rpc/protocol.ts`）**：
   - `RemoteMessage`（user 变体）扩展 `fileAttachments?: string[]` 字段，专门承载非图片文件引用路径；
   - `RemoteQueuedItem` 与 `RemoteQueueConsumedItem` 同步扩展 `fileAttachments?: string[]`；
   - `RemoteMessage`（user 变体）扩展 `selections?: RemoteSelectionRef[]` 轻量结构化标记数组（包含 `id`, `type`, `label`, `file`, `hasTruncation` 等元数据，正文不出主机）。

2. **主进程安全边界守卫（`src/main/remote/rpcHandler.ts`）**：
   - 新增 `ingestFileAttachments(meta, raw)` 校验函数：限制单次消息文件附件最多 20 个、单路径字符串最大 1024 字符；
   - 逐条调用 `resolveSessionFs(meta, path)` 进行绝对路径解析与工作区根目录（`workspaceRoots`）边界校验，杜绝移动端越权挂载或注入系统敏感路径；非法路径直接抛出 `RemoteError(-32602, 'invalid_params: file_attachment')`；
   - 在 `sessionSend`、`sessionGoalSet`、`sessionEnqueue` 与 `sessionSteerQueued` 入口中，将校验后的文件路径与图片路径合并汇入 `announceUser / prompt / setGoal / enqueueRemote / steer`。

3. **桌面投影与队列同步修复（`settingsProjection.ts` & `chatStore.ts`）**：
   - `toRemoteMessages`（user 分支）过滤出非图片扩展名路径赋给 `fileAttachments`，空时置为 `undefined`；
   - 修复桌面渲染层 `flushQueueSync` 与 `remoteQueueConsumed` 此前将全量附件数误计入 `imageCount` 的缺陷，明确拆分为纯图片 `imageCount` 与非图片 `fileAttachments`。

### 3.3 移动端输入框独立胶囊行与草稿生命周期（`remoteStore.ts` & `SessionPage.tsx`）

为了在不触动移动端 textarea 复杂光标与输入法状态机的前提下实现胶囊能力，采用「独立草稿状态 + 专属胶囊行」架构：

1. **Store 状态与持久化（`mobile/src/store/remoteStore.ts`）**：
   - 新增 `DraftFileRef = { name: string; path: string }` 类型；
   - 状态树引入 `draftFiles: Record<string, DraftFileRef[]>` 及 `setDraftFiles(sessionId, updater)` 操作；
   - 持久化配置 `partialize` 按 LRU 规则自动保留最近 10 个会话的文件胶囊草稿，并在退出登录重置时同步清空；
   - 队列快照同步与本地兜底项合并 `applyQueuedSnapshot` 支持 `fileAttachments` 继承。

2. **输入框界面胶囊行渲染（`mobile/src/pages/SessionPage.tsx`）**：
   - 在输入卡片内部、图片附件行与 textarea 之间插入胶囊展示行；
   - 采用横向滚动（`.no-scrollbar`），每个胶囊展示对应语言/格式的官方文件图标（`FileIcon`）、文件名截断与内联微型 X 移除按钮；严格遵循契约 85（内联呼吸槽位，禁止负坐标溢出容器）；
   - textarea 顶部内边距实现动态自适应：当存在图片草稿或文件胶囊时切换为紧凑的 `pt-1.5`，无附加内容时保持 `pt-3` 呼吸感。

3. **文件树一键直达投递（`WorkspaceFilesSheet.tsx` / `FilePreviewView.tsx` / `draftQuote.ts`）**：
   - 工作区文件代码预览工具栏中的「添加到对话」按钮优先调用 `onAddFileRef({ name, path })` 将文件引用注入当前会话的 `draftFiles` 胶囊列表；
   - 允许一条消息中多处引用同一文件路径（遵循契约 138）；支持单会话最多 20 个胶囊软上限 Toast 提示。

4. **发送与入队拼装**：
   - `send()` 判定放宽：当存在文本、图片或文件胶囊中任意一项时均允许触发发送；
   - 投递时通过 `composeWithFileChips(text, chips)` 将文件标记追加在用户正文末尾，并在 RPC 参数中完整携带 `fileAttachments`；成功后原子清空胶囊草稿，失败时无损恢复。

### 3.4 气泡原位切分渲染与一键代码预览（`MessageBubble.tsx` & `WorkspaceFilesSheet.tsx`）

1. **气泡行内胶囊切分渲染**：
   - 当 `RemoteMessage` 包含 `fileAttachments` 或 `selections` 时，`MessageBubble` 自动调用 `splitTextByMarkers` 将正文标记切分；
   - 文件引用渲染为具有轻柔微底衬的 `file-chip` 胶囊（`inline-flex items-center gap-1 rounded-md bg-bg-panel px-1.5 py-px align-baseline text-[0.9em] text-ink-soft`）；
   - 依据 AGENTS.md 行内混排规范，移动端样式挂载 `.file-chip { position: relative; top: 1px; }`，与气泡正文实现亚像素级墨迹光学对齐。

2. **点击直达工作区详情预览（`WorkspaceFilesSheet.tsx`）**：
   - 用户在气泡中点击文件胶囊时，直接触发 `onOpenFileRef(path)`，在移动端贴底 `WorkspaceFilesSheet` 抽屉中以高优先级打开该文件的详情面板与代码高亮预览（支持在线编辑与行级变更差异）；
   - 通过 `nonce` 重定位机制确保在抽屉已打开的状态下连续点击不同胶囊能即时刷新文件内容。

### 3.5 选区快照按需拉取与贴底大抽屉查看（`SelectionViewSheet.tsx` & `rpcHandler.ts`）

1. **按需拉取 RPC 通道（`session.selectionSnapshot`）**：
   - 服务端主进程 `rpcHandler.ts` 新增 `session.selectionSnapshot(sessionId, messageId, selectionId)` 端点；
   - 精准定位历史消息中的 `ChatSelection` 对象，以只读方式提取原始快照并返回 `{ selection, truncated }`；正文不出主机，杜绝消息流无界膨胀。

2. **移动端 `SelectionViewSheet` 查看抽屉（`mobile/src/components/SelectionViewSheet.tsx`）**：
   - 遵循通栏贴底大抽屉规范（`Sheet dock`，高度 82vh，圆角 `rounded-t-[20px]`，去硬线设计）；
   - 挂载 `useBackIntercept` 拦截系统物理返回键，确保返回仅关闭查看抽屉而不退出会话；
   - **代码与终端选区分支**：
     - 展示语言扩展名徽章、文件名、终端行数统计；
     - 采用等宽行号列（`select-none`）与代码正文基线对齐模型；
     - 支持右上角一键切换单行横滑与 Soft Wrap 自动折行（`<WrapText />`）；
     - 支持一键复制全文（带 1.5s 成功触感反馈）；
     - 超过 12,000 字符时展示明亮的黄色截断知情权警告横幅。
   - **页面批注专属分支**：
     - 结构化展示批注指令全文、目标 CSS 选择器、前端组件路径、源码出处、页面 URL 及视口坐标几何（`CSS px`）。

### 3.6 提问回退与队列编辑原位重建闭环

1. **提问回退（Undo to prompt）去标记逆解（`SessionPage.tsx`）**：
   - 用户在历史提问气泡上长按选择「回退到此处」并确认后，服务端 `session.undo` 返回截断消息的正文与附件列表（`res.text` 与 `res.attachments`）；
   - 移动端 `handleConfirmUndo` 调用 `extractFileChips(res.text, filePaths)`：
     - 正文自动剔除拼接在末尾的 `name(path)` 标记，恢复干净的用户输入文字；
     - 被引用的文件列表自动恢复为 `draftFiles` 胶囊，原位呈现在输入框上方；
     - 配合原有的图片附件 Base64 恢复逻辑（详见 §4.175），达成文本、图片、文件胶囊的全维度 100% 现场复原。

2. **队列项编辑与排队流转（`editQueuedItem` & `steerQueuedItem`）**：
   - 点击排队项「编辑」时，同样通过 `extractFileChips` 将排队消息的正文与文件附件逆解，将文件胶囊原样塞回输入框草稿；
   - 排队项出队与同步时完整透传 `fileAttachments`，确保跨设备与本地队列间无缝流转。

### 3.7 吸顶提问胶囊（QuestionPin）测试解耦与端到端回归守护

在全量单测回归过程中，发现 `SessionPage.undo.test.tsx` 存在长按菜单未弹出的确定性报错。排查表明：
- 吸顶提问胶囊（`QuestionPin.tsx`）改版为右对齐并去除了 `↑` 前缀后，其按钮的 `textContent` 与消息流中的用户气泡正文完全一致；
- 测试用例此前在 `document` 全局查找最后一个 `textContent === '后来的提问'` 的节点，导致长按事件落到了只读的浮动胶囊上，破坏了端到端回退测试；
- **收口修复**：将测试用例中的查找范围严格限定在 `[data-msg-id]` 消息流容器内部，从测试体系上彻底解耦只读浮动层与真实消息气泡；全套端到端提问回退单测 100% 绿灯。

### 3.8 赛马环节产物魔法贴跨端流转（2026-11-17 收口，契约 302 / 597）

#### 3.8.1 根因与判据

契约 302 早已要求「赛马各环节产物（最终方案 / 选手方案 / 反驳 / 初审 / 审计）必须以 `race_artifact` 魔法贴选区注入宿主草稿」，桌面端也已完整实现（`RaceStatusPill` / `ArtifactZoom` → `chatStore.addSelection` → 输入框胶囊）。但手机端只完成了「能从抽屉点引用」这半截：引用入口直接把 `formatRaceArtifactSnippet(title, text)` 返回的 Markdown 原文写进 `remoteStore.drafts[sessionId]`，而远程协议侧 `session.send` / `goalSet` / `enqueue` / `steerQueued` 与队列投影（`RemoteQueuedItem` / `RemoteQueueConsumedItem`）都没有 `selections` 字段，`RemoteChatSelection` 也不含 `RaceArtifactSelection`。结果是手机端只能「原文展示」：输入框贴出一大段方案正文、发送后是普通长文本气泡，既没有魔法贴，模型侧也没有结构化引用语义。

判据：**功能设计遗漏**（只规划了桌面魔法贴通道，漏了「同一交互的手机端入口 + 远程协议承载 + 回退 / 队列重建」三件套），按功能点补齐进文档，而非纯代码 bug。

#### 3.8.2 共享纯逻辑唯一真源（`src/shared/selectionChips.ts`）

新增纯函数（桌面 / 主进程 / 手机端共用，禁止端侧各写一份）：

- `selectionChipLabeler(lang)`：选区文案格式化单一真源（`{n} 行` / `页面批注：{text}` 的双语表原先只藏在 `settingsProjection` 内，现下沉共享）；
- `toRemoteSelectionRefs(selections, lang)`：`ChatSelection[]` → 轻量 `RemoteSelectionRef[]`（marker 预计算、不含快照正文）；
- `toSelectionArtifactKind` / `fromSelectionArtifactKind`：本地 `preJudge` ⇄ RPC `preJudgeDetail` 的唯一映射；
- `parseRaceArtifactRefPath(path)`：从 `race:<raceId>:<artifactKind>` 反解赛马产物出处；
- `isSameRaceArtifactSelection(a, b)`：按 `raceId + artifactKind + text` 三元组去重（与桌面 `chatStore.addSelection` 判据同源）；
- `raceArtifactChipLabel(title, roleLabel)`：纯文本胶囊标签（不带 `(race:…)` 机器出处）；
- `composeWithSelections(text, selections, t)`：发送前把胶囊 marker 以空格前置到正文；
- `extractSelections(text, selections, t)`：回填 / 队列编辑时按已知选区摘除 marker，返回干净正文与命中选区；
- `formatSelectionQueuePreview(text, refs)`：队列行与吸顶提问胶囊的预览文本，把机器出处替换为可读 `name+rangeLabel`。

`src/shared/remote.ts` 的 `RemoteQueuedItem` / `RemoteQueueConsumedItem` 同步增加可选 `selections?: RemoteSelectionRef[]`。

#### 3.8.3 主进程信任边界与双轨正文（`rpcShared.ts` / `rpcHandler.ts` / `rpcSessionControlHandlers.ts`）

- `ingestSelections(deps, raw)`：只放行 `kind === 'race_artifact'`，单条消息 ≤ `MAX_FILE_ATTACHMENTS`（20）、`id` / `raceId` / `artifactKind` / `title` / `roleLabel` 逐字段长度校验、正文 ≤ `MAX_SEND_TEXT_CHARS`；非法形状一律 `RemoteError(-32602, 'invalid_params: selections…')`，与文件引用同等的信任边界。
- 正文兜底：`selections[].text` 缺失时由 `readRaceArtifactBody(group, kind)` 从当前赛马权威群组回补（与 `race.artifact` RPC 同一实现，`audit` 空正文归一为空串、`preJudge` 归一 `preJudgeDetail`），供「synced 队列项编辑回填不携带完整快照」时仍能还原引用。
- 四条会话路径：`session.send` / `session.goalSet` / `session.enqueue` / `session.steerQueued` 均接收 `selections`，并放行「纯选区空正文」（`!text.trim() && selections.length > 0`）。
- **双轨正文**：引擎侧拿 `serializeSelections(selections) + text`（赛马产物渲染为 `<race-artifact>` 信封），消息库 / 气泡 / 队列只保留短标记 `displayText` + `selections`；`autoTitleRemote` 先剥离文件与选区标记，纯引用消息回退产物标题 —— 标题不再出现 `最终方案 v1 (裁判)(race:race-1:finalPlan)`。
- `settingsProjection.ts` 改用 `toRemoteSelectionRefs`（用户消息投影）并新增 `pickQueueSelectionFields`（队列项轻量字段闸）；`remoteService.ts` 的队列快照与消费通知、`src/main/index.ts` 的 `onQueueSnapshot` / `onQueueConsumed`、`src/renderer/src/store/outboxBridge.ts` 的 `flushQueueSync` 四处同批投影 `selections`（marker 按界面语言预计算）。

#### 3.8.4 引擎链路透传（`SessionManager` / session coordinators / `messageFold`）

- `SessionManager.steer(..., selections?)`、`setGoal(..., extras?)`、`announceUser(..., { selections })`、`enqueueRemote(..., { selections })` 增加可选透传；`sessionPromptCoordinator` / `sessionQueueCoordinator` / `sessionLifecycleOpsCoordinator` 在 steer、goal、队列派发时把选区信封拼在引擎正文前，并把 `selections` / `displayText` 落库；
- `steerEchoTracker` / `turnOrdering` 的待回显登记与回合边界 steer 携带 `selections`，`user.echo` 回显后胶囊不丢；
- `src/shared/engineEventOwnership.ts` 的 `user.echo` 增加可选 `selections`，`messageFold` 折叠时保留（已有值不被缺字段覆盖），重发 / 重排不丢引用。

#### 3.8.5 手机端草稿、发送与展示同构（`mobile/src`）

- **引用入口**：`RaceStatusPill.handleQuote` / `handleQuoteKind`、`RacePage.handleQuoteArtifact` 改为 `buildMobileRaceArtifactSelection` + `remoteStore.addDraftSelection`（不再 `setDraft` 拼原文）；`RaceArtifactSheet.onQuote` 追加 `kind` 参数，切 Tab 后引用不再错标产物类别；`artifactRoleOf` 上移到 `RaceStatusPill` 供两处共用；去重走 `isSameRaceArtifactSelection`。
- **草稿行**：`remoteStore.draftSelections` + `addDraftSelection` / `setDraftSelections` / `removeDraftSelection`；`AttachmentDraftRow.SelectionChipDraftRow` 渲染「🐎 标题 (角色)」胶囊（横向滚动、`×` 移除），`SessionComposerFooter` 插在图片 / 文件行之后；`SessionPage` 以 `localSelection` 直通 `SelectionViewSheet` 做本地 Markdown 预览（不发 `session.selectionSnapshot`），`hasAttachmentRows` 纳入选区 —— 纯引用空文本也可发送。
- **发送 / 排队 / Steer**：`useSessionSendAndQueue` 发送前 `composeWithSelections` 前置标记、RPC 携带结构化 `selections`；本机队列项同时写 `selections`（远程 marker）与内存态 `localSelections`（完整快照，`remotePersist` 持久化时剥离）；失败回填、队列编辑、本机派发、`session.undo` 均通过 `extractSelections` 剥离标记并回填 `draftSelections`，正文不残留重复标记。
- **展示**：`MessageBubble.SelRefChip` 补 `race_artifact` 马标图标分支；`SelectionViewSheet` 补赛马产物 Markdown 分支（禁折行切换，保留角色副标签）；`SessionQueueRows` / `QuestionPin` 用 `formatSelectionQueuePreview` 隐藏 `(race:<id>:<kind>)`，队列行额外显示马标计数徽标。

#### 3.8.6 验证

定向 `npx vitest run` **18 文件 / 352 例全绿**：新增 `src/main/remote/rpcHandler.raceArtifactSelections.test.ts`（5 例：引擎信封与双轨落库、纯引用空正文放行与标题回退、缺正文从赛马权威群组回补 + `preJudgeDetail` 归一、非法形状 / 超限 / 非法 kind 拦截、四条会话路径透传）；`SessionPage.fileChips.test.tsx` 新增「赛马产物魔法贴全链路」4 例（草稿胶囊 + 本地预览 + 纯引用发送、移除与失败回填、忙碌排队与队列编辑回填、undo 回退回填）；`RacePage` / `RaceStatusPill.render` / `RaceArtifactSheet` / `SelectionViewSheet` / `MessageBubble.fileChip` / `settingsProjection` / `messageFold` / `remoteStore.persist` 同步补例。`npm run typecheck` 四段 + 全链静态门禁通过；`check-reuse --parity` / `--selftest`、`rpc-wire-parity-guard`、`scope:check`（本任务 50 文件全在允许面内）通过。按契约 417 未跑全量；真机 PWA 引用 → 发送 → 跨端气泡与队列展示**待用户实测**。

---

### 3.9 全类型选区远程通道与按需快照增补（2026-11-18）

§3.8 把赛马产物魔法贴打通后，远程魔法贴通道仍只认 `race_artifact`：代码选区、终端选区、页面批注一旦从手机端发出（发送 / 排队 / steer / 回退后的重发）即被写入通道拒收，队列编辑与提问回退也只能还原赛马引用；同时 `toRemoteMessages` 把 `webDebugCard` 整体剥除，桌面内置浏览器外发的调试数据在手机端只能作为原始长文本呈现。判据：**功能设计遗漏补齐** —— 同一「魔法贴」交互只按单类型规划了远程通道，投影与队列回读各缺一条腿。

本轮先把通道与共享判据立住（**移动端 UI 展示尚未接入，见本节末尾边界**）：

1. **四类选区 RPC 准入（`src/main/remote/rpcShared.ts`）**：`ingestSelections(deps, raw, meta?)` 由 `race_artifact` 单类型扩为四类分流 —— `race_artifact` / `annotation` / `TerminalSelection` / `CodeSelection`；总数 ≤ `MAX_FILE_ATTACHMENTS`、正文 ≤ `MAX_SEND_TEXT_CHARS`。代码选区 `path` 必须经 `resolveSessionReadFs(meta, …)` 收敛到会话工作区根内（越界抛 `invalid_params: selection_path`）；批注**显式剥离**客户端传入的 `attachmentPath` / `attachmentPaths`（防借选区读主机任意文件），`box` 要求四值有限数；终端选区校验 `termId` / `cwd`（禁 `\0`）/ `fileName` / `text`；赛马产物缺正文仍从赛马权威群组回补。`session.send` / `session.goalSet` / `session.enqueue` / `session.steerQueued` 四处调用点统一传 `meta`。
2. **共享判据单一真源（`src/shared/selectionChips.ts`）**：新增 `isSelectionTruncated`（代码/终端正文超 `MAX_SELECTION_CHARS`）、`isSameChatSelection`（四类统一去重）、`isChatSelection`（严格类型守卫，供双端回退/恢复共用）；`SelectionChipRef` 补 `truncated` / `instruction` / `selector`（值为空时省键，不污染既有快照）。`src/shared/fileChips.ts` 的 `DraftFileChip` 与 `FileChipSegment` 补 `dir?: boolean`（目录引用）。
3. **队列回带与被删项快照（`src/main/remote/rpcSessionControlHandlers.ts`）**：`session.removeQueued` 在出队前读取 outbox 同名项，返回 `RemoteRemoveQueuedResult{ ok, selections? }`，供手机端编辑已同步队列项时无损拿回全类型选区快照。
4. **按需快照扩展（`src/main/remote/rpcSessionReadHandlers.ts`）**：`session.selectionSnapshot` 的 `messageId` 支持 `queue:<队列项 id>` 锚点（排队项也能看快照）；命中带 `attachmentPath` 的批注时，在 `USER_IMAGE_RETURN_MAX_BYTES` 字节上限内附带 `screenshotDataUrl`，文件缺失 / 超限 / 非图片一律静默省略，绝不报错。
5. **投影与协议透传**：`toRemoteMessages` 的 user 变体透传 `webDebugCard`；`src/shared/remote.ts` 与 `mobile/src/rpc/protocol.ts` 同步导出 `WebDebugCard` / `CodeSelection` / `TerminalSelection` / `AnnotationSelection` 与 `RemoteSelectionSnapshotResult` / `RemoteRemoveQueuedResult`；`autoTitleRemote` 纯引用消息按首个选区回退标题（赛马标题 / 批注指令 / 文件名）。
6. **移动端词条预置**：`mobile/src/i18n/{types,zh,en}.ts` 各预置 36 条（调试卡类别与原始报告、批注详情与定位信息、快照翻页与统计、`@` 补全、文件树快捷引用、变更引用、终端输出引用），**当前无消费方**，待 UI 接线后启用。

**未落地边界（勿误读为已完成）**：手机端 UI 层仍未接入 —— 气泡内 `WebDebugCard` 折叠摘要卡与页面批注大卡、`SelectionViewSheet` 的结构化批注详情（指令 / 定位信息 / 元素截图灯箱）与多选区 `1/N` 翻页统计、输入框 `@` 路径补全、文件树快捷引用与目录胶囊、`FilePreviewView` / `ChangeDiffView` 划选转代码胶囊、`TerminalOverlay` 「引用输出」、以及手机端回退 / 队列编辑对非赛马选区的回填与富剪贴板，均**尚未实现**。本轮不改变手机端任何可见行为。

---

## 4. 改动文件清单

### 共享纯逻辑层
- `src/shared/fileChips.ts`：新增文件魔法贴纯函数基建（名称提取、标记生成、前向分词切分、回退逆解提取）；
- `src/shared/fileChips.test.ts`：文件魔法贴标记与分词全套单元测试；
- `src/shared/selectionChips.ts`：新增选区与批注纯函数基建（类型判别、标签生成、批注序列化）；2026-11-17 追加赛马产物魔法贴纯逻辑（`selectionChipLabeler` / `toRemoteSelectionRefs` / artifact kind 双向映射 / `parseRaceArtifactRefPath` / `isSameRaceArtifactSelection` / `raceArtifactChipLabel` / `composeWithSelections` / `extractSelections` / `formatSelectionQueuePreview`）；2026-11-18 追加 `isSelectionTruncated` / `isSameChatSelection` / `isChatSelection` 与 `SelectionChipRef` 的 `truncated` / `instruction` / `selector`；
- `src/shared/selectionChips.test.ts`：选区纯逻辑单元测试；2026-11-18 追加截断判据、四类去重、类型守卫反例；
- `src/shared/remote.ts`：协议模型扩展 `fileAttachments` 与 `selections` 字段；2026-11-17 追加队列项 / 队列消费项 `selections`；
- `src/shared/engineEventOwnership.ts`、`src/shared/messageFold.ts`：`user.echo` 与消息折叠保留 `selections`。

### 桌面端适配与投影层
- `src/renderer/src/chipMarkers.ts`：委托复用 `@shared/fileChips` 纯实现；
- `src/renderer/src/selections.ts`：委托复用 `@shared/selectionChips` 纯实现；
- `src/renderer/src/store/chatStore.ts`：队列同步与消费推送区分图片与文件附件；
- `src/renderer/src/i18n/domains/misc.ts`：2026-11-17 新增 `removeSelectionRef` 词条（双端胶囊移除文案对齐）；
- `src/main/remote/rpcHandler.ts`：`ingestFileAttachments` 路径工作区边界校验与 `session.selectionSnapshot` RPC 实现；2026-11-17 追加 `ingestSelections` 接入、`session.send` / `goalSet` 双轨正文与纯选区放行；
- `src/main/remote/settingsProjection.ts`：`toRemoteMessages` 投影剥除非图片附件与注入选区轻量锚点；2026-11-17 复用 `toRemoteSelectionRefs` 并新增 `pickQueueSelectionFields`；
- `src/main/remote/settingsProjection.test.ts`：混合附件与选区投影单测扩展；2026-11-17 追加队列 selections 字段闸用例；
- `src/main/remote/rpcShared.ts` / `rpcSessionControlHandlers.ts` / `rpcRaceHandlers.ts` / `remoteService.ts` / `src/main/index.ts` / `src/renderer/src/store/outboxBridge.ts`：2026-11-17 选区信任边界、队列投影与 `race.artifact` 正文读取单一实现（`readRaceArtifactBody`）；
- `src/main/engine/SessionManager.ts` 与 `src/main/engine/session/`（`sessionPromptCoordinator` / `sessionQueueCoordinator` / `sessionLifecycleOpsCoordinator` / `steerEchoTracker` / `turnOrdering`）：2026-11-17 `selections` / `displayText` 透传；
- `src/main/remote/rpcHandler.raceArtifactSelections.test.ts`：2026-11-17 新增赛马产物魔法贴远程链路 5 例契约测试；2026-11-18 追加四类选区准入、代码选区工作区边界、批注附件剥离、`removeQueued` 回带 `selections`、`queue:` 锚点与批注截图下发用例。
- `src/main/remote/rpcShared.ts` / `rpcSessionControlHandlers.ts` / `rpcSessionReadHandlers.ts` / `src/main/remote/settingsProjection.ts`：2026-11-18 四类 `ingestSelections` 准入与 `meta` 边界校验、`session.removeQueued` 回带快照、`session.selectionSnapshot` 支持 `queue:` 锚点与批注截图、`webDebugCard` 投影透传。
- `mobile/src/rpc/protocol.ts` / `mobile/src/i18n/{types,zh,en}.ts`：2026-11-18 同步导出四类选区与调试卡类型、预置 36 条魔法贴 UI 词条（暂无消费方）。

### 移动端 PWA 远程交互层
- `mobile/src/rpc/protocol.ts`：移动端 RPC 协议镜像同步扩展；
- `mobile/src/rpc/client.ts`：RPC 客户端增加 `selectionSnapshot` 方法；
- `mobile/src/store/remoteStore.ts`：新增 `draftFiles` 状态机、LRU 持久化与队列快照同步；
- `mobile/src/components/workspace/draftQuote.ts`：委托复用 `fileChipMarker`；
- `mobile/src/components/workspace/FilePreviewView.tsx`：代码预览工具栏增加 `onAddFileRef` 胶囊添加入口；
- `mobile/src/components/workspace/WorkspaceFilesSheet.tsx`：透传胶囊添加回调与支持 `openFile` 外部下钻定位；
- `mobile/src/components/SelectionViewSheet.tsx`：新建移动端选区与批注快照查看贴底抽屉；
- `mobile/src/components/SelectionViewSheet.test.tsx`：选区快照抽屉渲染、复制、折行切换单测；
- `mobile/src/components/MessageBubble.tsx`：气泡原位切分渲染 `file-chip` 与选区胶囊、绑定文件预览与快照抽屉；
- `mobile/src/components/MessageBubble.fileChip.test.tsx`：气泡胶囊切分、点击交互单测；
- `mobile/src/components/StreamItems.tsx`：流式过程中原位切分选区胶囊；
- `mobile/src/pages/SessionPage.tsx`：输入框胶囊行渲染、发送拼装、队列编辑/回退逆解重建；
- `mobile/src/pages/SessionPage.fileChips.test.tsx`：输入框胶囊添加、发送清空与回退逆解专项测试；
- `mobile/src/pages/SessionPage.undo.test.tsx`：吸顶提问胶囊解耦与全流程端到端回退测试；
- `mobile/src/store/remoteStore.ts` / `mobile/src/store/remotePersist.ts` / `mobile/src/hooks/useDocumentDrafts.ts`：2026-11-17 `draftSelections` 草稿态与队列项 `selections` / `localSelections`（持久化剥离）；
- `mobile/src/components/AttachmentDraftRow.tsx` / `mobile/src/pages/session/SessionComposerFooter.tsx` / `mobile/src/components/RaceStatusPill.tsx` / `mobile/src/pages/RacePage.tsx` / `mobile/src/components/RaceArtifactSheet.tsx`：2026-11-17 赛马产物魔法贴草稿行、引用入口与产物类别透传；
- `mobile/src/pages/session/useSessionSendAndQueue.ts` / `useSessionActions.ts` / `useQueueTransitions.ts` / `SessionQueueRows.tsx` / `mobile/src/components/SelectionViewSheet.tsx` / `mobile/src/components/MessageBubble.tsx` / `mobile/src/components/QuestionPin.tsx`：2026-11-17 发送 / 排队 / Steer / 回退 / 展示全链路同构；
- `mobile/src/rpc/protocol.ts` / `mobile/src/i18n/`：2026-11-17 远程协议补 `RaceArtifactSelection` 与 `RemoteUndoResult`，新增 `removeSelectionRef` 双语文案；
- `mobile/src/pages/SessionPage.fileChips.test.tsx`：2026-11-17 追加「SessionPage 赛马产物魔法贴全链路」4 例；
- `mobile/src/styles/index.css`：`.file-chip` 样式与 1px 光学基线校准；
- `mobile/src/i18n/`（`types.ts` / `zh.ts` / `en.ts`）：中英双语补齐胶囊移除 aria、数量上限提示与选区查看器词条。

---

## 5. 验证与实测

1. **类型检查**：
   - 根目录执行 `npm run typecheck`（Node + Web 双配置、`hooks-guard` 493 个文件、`check-reuse` 855 个文件）零报错通过；
   - 移动端执行 `cd mobile && npx tsc --noEmit -p tsconfig.json` 零报错通过。
2. **自动化单测套件覆盖**：
   - 运行针对性测试：`npx vitest run src/shared/fileChips.test.ts src/shared/selectionChips.test.ts src/main/remote/settingsProjection.test.ts mobile/src/components/MessageBubble.fileChip.test.tsx mobile/src/components/SelectionViewSheet.test.tsx mobile/src/pages/SessionPage.fileChips.test.tsx mobile/src/pages/SessionPage.undo.test.tsx` 全部 100% 绿灯通过；
   - 全量回归测试：`npx vitest run`（覆盖 352 个测试文件、2905 项测试用例）全部通过，无任何失败用例。
3. **交互场景全链路覆盖**：
   - 工作区文件代码预览点击「添加到对话」：输入框上方平滑浮现带官方图标的文件胶囊；
   - 发送带文件胶囊的消息：手机端气泡与桌面端气泡均原位渲染彩色胶囊，末尾不残留裸露路径；
   - 点击气泡内的文件胶囊：自动唤起 `WorkspaceFilesSheet` 抽屉并直接载入该文件代码预览；
   - 点击气泡内的选区胶囊：弹出 `SelectionViewSheet` 贴底抽屉，按需拉取快照，行号对齐、折行切换、一键复制正常运作；
   - 提问长按「回退到此处」：正文文本与文件胶囊 100% 原位恢复，无标记残留与胶囊丢失。
4. **赛马产物魔法贴（2026-11-17 追加）**：
   - 定向 `npx vitest run` **18 文件 / 352 例全绿**（新增 `rpcHandler.raceArtifactSelections.test.ts` 5 例 + `SessionPage.fileChips.test.tsx` 4 例等）；
   - `npm run typecheck` 四段 + 全链静态门禁通过；`check-reuse --parity` / `--selftest`、`rpc-wire-parity-guard`、`scope:check` 通过；按契约 417 未跑全量；
   - 真机 PWA 验收路径：赛马横条 / 赛马页 / 产物抽屉点击「引用到对话」→ 输入框出现「🐎 标题 (角色)」胶囊（非 Markdown 原文）→ 点胶囊本地 Markdown 预览、`×` 只删引用 → 发送 / 排队 / Steer / 回退后气泡与队列行仍是胶囊且不露 `(race:…)`（**待用户实测**）。

5. **全类型选区通道（2026-11-18）**：
   - `npm run typecheck:node` 与 `npm run typecheck:mobile` 均零报错通过；
   - 定向 `npx vitest run src/shared/selectionChips.test.ts src/shared/fileChips.test.ts src/main/remote/settingsProjection.test.ts src/main/remote/rpcHandler.raceArtifactSelections.test.ts` → **4 文件 / 144 例全绿**；`test/i18nParity.test.ts` → **6 例全绿**；按契约 417 **未跑全量**；
   - 本轮仅通道与共享层，**无用户可见变化**：可实测路径要等手机端 UI 接线（气泡调试卡 / 批注详情 / `@` 补全 / 终端引用 / 回退还原）落地后才有，届时再按上述 3.9 边界逐项验收。

---

> [← 返回总览](../index.md)
