# 4.319 Claude Code 动态工作流卡（Workflow）双端接线与字段补齐（桌面分派误删复活 · `WorkflowAgentView` 补 7 字段 · 移动端 WorkflowCard 与跨端投影 · card-sweep 门禁对齐 · 契约 76 / 300）

## 1. 背景与诉求

用户提问：「cyberslots 怎么对接 claude code 的动态 workflow 呢？」「workflow 过程能查看吗？」「怎么设计页面能完整展现 workflow 的执行过程，同时样式优雅呢？」

排查中发现：CyberSlots 的桌面 `WorkflowCard` **已是死代码** —— `ToolCallItem` 的分派行 `if (isWorkflowTool(msg)) return <WorkflowCard msg={msg} />;` 在提交 `b12af9d7`（2026-09-20，同批加 `CompactionCard`）中被误删，导致 `toolKind='workflow'` 落到 `ToolLine`（一行通用明细，且因 workflow 卡只带 `content.workflow`、无 `content.text` 而**不可展开**）。移动端则从未接线，且**数据层也缺**（主进程 `toRemoteMessages` 不投影 `workflow` 字段）。属功能设计遗漏（接线丢失）+ 跨端能力缺口。

---

## 2. 数据边界（Claude Code CLI 2.1.287 二进制实证）

- **触发条件**：`CLAUDE_CODE_WORKFLOWS=true` 强制开；否则看 feature flag + 套餐默认（`defaultOn: 套餐!=='pro'`，**Pro 默认关**、非 Pro 默认开）；**模型自行决定**是否调 `Workflow` 工具（prompt 带 "ultracode" 关键词或判断任务需要编排）。**会员/订阅不是开关**。
- **执行模型**：`Workflow` 工具执行一段**确定性 JS 编排脚本**（`phase()` / `agent()` / `parallel()` / `pipeline()` / `log()`，禁 `Date.now()` / `Math.random()` 以支持 resume），脚本的对外副作用经 `$.agent.spawn` 派发**子代理** —— 即「JS 编排 → 批量派生独立子代理 → 每个子代理在自己会话里独立用工具」，非「单模型逐个调工具」。
- **`workflow_agent` 事件字段**：顶层事件（不带 `parent_tool_use_id`），带 20+ 字段，**camelCase**（`agentType` / `isolation` / `startedAt` / `lastProgressAt` / `cached` / `error` / `blocked` 等；二进制 4 个构造点逐字确认）。
- **转录级数据源（实测）**：子代理完整转录落盘 `~/.claude/projects/<hash>/<sessionId>/subagents/workflows/<runId>/`，含 `journal.jsonl`（逐行 JSON：`launched` / `started` / `result`）与 `agent-<id>.jsonl`（完整逐字转录）。此前挂账为「待实测」，本次经真实 workflow 运行坐实路径与格式。

---

## 3. 落地细节

### 3.1 桌面端接线复活与字段补齐
- **`src/renderer/src/components/MessageItem.tsx`** —— `ToolCallItem` 分派链**最前**恢复 `if (isWorkflowTool(msg)) return <WorkflowCard msg={msg} />;`（置于 `compact` 判断之前），`WorkflowCard` 与 `isWorkflowTool` 不再是死代码。
- **`src/shared/types.ts`** —— `WorkflowAgentView` 新增 7 个可选字段：`agentType?` / `isolation?: 'worktree' | 'remote'` / `startedAt?` / `lastProgressAt?` / `cached?` / `error?` / `blocked?`。
- **`src/main/engine/claude/ClaudeAdapter.ts`** —— `handleWorkflowAgent` 的 `patch` 补这 7 个字段的映射：`isolation` 按白名单两值过滤（其它值归一 `undefined`）、`cached`/`blocked` 严格 `=== true`、时间戳走既有 `num()`（缺字段返回 `undefined` 而非 NaN）。
- **`WorkflowCard` agent 行**消费新字段：`agentType` 微标、`isolation`（worktree/remote）分支微标、`cached` 缓存命中微标、`error` 行尾红字、`startedAt`+`lastProgressAt` 实时计时；全部可选防御写法（缺字段不渲染、不抛错，旧数据兼容）。

### 3.2 card-sweep 门禁对齐（契约 300）
- `WorkflowCard` 底缘扫描线由无条件 `active ? 'card-sweep' : ''` 改为 `showSweep = active && hasBottomContent`（`hasBottomContent = open || (用量行有值)`），与同族 `TaskCard` 的 `showSweep` **同范式**。**关键点**：门禁必须带 `active` —— 漏掉会让**终态卡也挂持续游走的金线**，被误读成「仍在运行」（对抗审核逮出的真缺陷，已修）。

### 3.3 移动端双缺口补齐（契约 76 范式）
- **投影层 `src/main/remote/settingsProjection.ts`** —— 新增 `toRemoteWorkflowView`（判据同桌面 `isWorkflowTool`），接入 `toRemoteMessages` 的 tool_call 分支；视图直接复用 `@shared/types` 的 `WorkflowRunView`（不另立精简类型）。**契约 76**：投影**不得剥离** `workflow` 字段，否则手机端把工作流降级成一行普通工具明细。
- **共享类型 `src/shared/remote.ts`** —— `RemoteMessage` 的 tool_call 联合成员新增 `workflow?: WorkflowRunView`。
- **移动端协议 `mobile/src/rpc/protocol.ts`** —— 手写拷贝补 3 个 `RemoteWorkflow*` 类型（`RemoteWorkflowAgentView` / `RemoteWorkflowPhaseView` / `RemoteWorkflowRunView`）+ 联合字段。
- **移动端卡片 `mobile/src/components/TurnParts.tsx`** —— 新增 `WorkflowCard`（桌面同构：卡头 + 用量行 + 按 phase 分组的 agent 列表 + 展开 prompt/result 预览）+ `isWorkflowTool` + `ToolStandalone` 分派（置于 `compact` 之前）。
- **i18n 四处齐备（契约 206）** —— `mobile/src/i18n/{zh,en,types}.ts` 补 13 个 workflow 键（与桌面 `misc.ts` 占位符集合一致）。

---

## 4. 关键文件

| 文件 | 改动 |
|---|---|
| `src/renderer/src/components/MessageItem.tsx` | 分派复活 + card-sweep 门禁 + agent 行字段渲染 |
| `src/shared/types.ts` | `WorkflowAgentView` +7 字段 |
| `src/shared/remote.ts` | `RemoteMessage` 联合 +`workflow?` |
| `src/main/remote/settingsProjection.ts` | `toRemoteWorkflowView` + 接线 |
| `src/main/engine/claude/ClaudeAdapter.ts` | `handleWorkflowAgent` 映射 7 字段 |
| `mobile/src/components/TurnParts.tsx` | 移动端 `WorkflowCard` + 分派 |
| `mobile/src/rpc/protocol.ts` | `RemoteWorkflow*` 类型 |
| `mobile/src/i18n/{zh,en,types}.ts` | 13 个 workflow 键 |

---

## 5. 验证

- **新增 3 个回归锚点**（均通过契约 203 可失败性自检 —— 各自删接线后精确转红）：
  - `src/renderer/src/components/MessageItem.workflowCard.test.tsx` —— 桌面分派（phase/agent 标记可见）。
  - `mobile/src/components/TurnParts.workflowCard.test.tsx` —— 移动端分派。
  - `src/main/remote/settingsProjection.test.ts` —— 投影下发 `workflow` 视图且非 workflow 调用不误带。
- `npm run typecheck`（Node + Web + Mobile + 四道 AST 守卫）零错误；协议 parity 字段级比对 364 → 370（自动纳入新字段）。
- 相关区域测试 **487 例全绿**（`MessageItem.*` / `TurnParts.*` / `src/main/remote/`）。
- 两路 sonnet 对抗审核：桌面审核逮出 card-sweep 漏 `active` 的真缺陷（已修）；移动端锚点核实完成。

---

## 6. 待用户实测

桌面与移动端真机渲染未跑（本项目单测不算验收）。最小复现：对 claude 会话发带 "ultracode" 的 prompt 触发 workflow → 桌面与手机均应显示聚合卡（卡头 + phase 分组 + 子代理行 + 新字段微标），且**终态卡不显示金色扫描线**。

---

# 4.319.1 Agent Team 花名册卡（`ListAgents` 纯文本花名册 → `TeamRosterCard` · 双端同构 · 契约 24 / 225 / 351）

## 1. 背景与诉求

用户问「agent team workflow 在样式上有什么区别？」，随后要求「出一个完整的方案并派 sonnet 子代理审核后实施，再派 sonnet 审核」。侦察结论：**Workflow 有专属聚合卡（`WorkflowCard`，见上文 4.319），Agent Team 没有** —— 它的三件套（`Task` / `SendMessage` / `ListAgents`）在界面上散成若干张 `TaskCard` + 若干条单行 `ToolLine`，无聚合、无态势、无身份。属**功能设计遗漏**（Agent Team 从未规划专属呈现）。

**关键实测（本机 666 个会话落盘扫描）**：`Task` 811 次 / `SendMessage` 286 次 / `ListAgents` 131 次，而 **`TeamCreate` 0 次**（agent teams 是 `CLAUDE_CODE_AGENT_TEAMS` 门控实验特性，真实跑的是 ListAgents + SendMessage + Task）。且 `Task` 卡的 `content.subagent` **不含引擎侧 agent id**（实测字段集 `model/agentType/stats/configured/modelSource/drift`）⇒ **无法做合并式 Team 聚合卡**（会错误归属），故 Agent Team 的界面应是「只读花名册/控制台视图」。

**最刺眼的缺陷**：`ListAgents` 的结果是**纯文本花名册**（非 JSON），而 `@shared/turnFold` 的 `agentMessageView` 走 `parseResultJson`（要求以 `{`/`[` 开头）⇒ 必然解析失败 ⇒ 成员名、角色、状态、年龄**整块丢失**，用户只看到一行「Listed agents」。

## 2. 落地细节

### 2.1 解析器（`src/shared/turnFold.ts`，双端唯一实现 · 契约 24）

新增 `parseAgentRoster(text)` → `AgentRoster`（`sessionName` / `sessionRef` / `subagents` / `peers` / `extras` / `rawLines`）+ `RosterMember`（`kind` / `name` / `ref?` / `mode?` / `state?` / `age?`）。零启发式逐行解析：header 行 → 小节头（`Subagents (N):` / `Peer sessions (N):`，其它 `^[A-Z][\w ]*\(N\):` 归 `extras`）→ 成员行按 `/\s+·\s+/`（U+00B7）切 4 段；任何解析不出的行进 `rawLines`/`extras`（**绝不丢内容**）；文本空或无小节头 → `undefined`（调用方回退 `ToolLine`）。**字段不译不猜**：`state` 是引擎原文状态词，`age` 是原文年龄串（刻意不转数字）。

同时修正 `agentMessageView` 的 ListAgents 分支：计数改走 `parseAgentRoster`（`object` = `agents (N) · peers (M)`）；`agentMessageDetail` 的 ListAgents 分支改为**解析成功才返回原文**（非花名册如 JSON 数组仍 `undefined`，保住既有「不猜格式」语义）。并给 `SendMessage` 补 `Queued` 动词（实测 90 次 `Message queued for delivery…`，与唤醒 `Resumed` 区分）。

### 2.2 双端卡片（`src/renderer/src/components/MessageItem.tsx` / `mobile/src/components/TurnParts.tsx`）

新增 `TeamRosterCard`（+ 桌面 `RosterRow` / `rosterStateColor` / `isTeamRosterTool`；移动端同款 + `Ic 'users'`），分派置于 `isWorkflowTool` 之后、compact/task 之前。复用 `WorkflowCard` 的设计语言：24px 圆片 + 胶囊（`{N} 子代理 · {M} 对等会话`）+ 刚性列（主名 `flex-1 truncate` / ref 列 `w-[150px]` / 状态列 / 年龄列 `w-[58px]` 右对齐 `tabular-nums`，空列 `—` 占位不塌缩）。**刻意差异：不挂星轨**（星轨 `engine-orbit-ring` 是「有代理正在跑」的运行态语义，契约 29/300；花名册是快照）。窄屏 `<360px` 隐藏 ref 列（契约 111）。

**移动端 defer 取回（契约 225）**：手机端正文压进 `detail`，终态 + 超 `REMOTE_BODY_INLINE_MAX` 时整条不下发（只带 `detailDeferred`），`ListAgents` **不在 task 卡的恒内联例外内**。`TeamRosterCard` 接 `useMessageBody` + `hasBody`：正文未到 → 占位「花名册未随帧，点按加载」+ 点按卡头 `ensure()` 取回后渲染，**绝不渲染成空花名册**。

### 2.3 i18n（契约 206）

`teamRoster` / `teamSubagents` / `teamPeers` / `teamSectionSubagents` / `teamSectionPeers` / `teamEmpty` / `teamLoading` / `teamRosterDeferred` / `teamAgeAgo` 九键，五处齐备（桌面 `misc.ts` zh/en + 移动 `types/zh/en`），占位符 `{n}` 双向一致。

## 3. 关键文件

| 文件 | 改动 |
|---|---|
| `src/shared/turnFold.ts` | `parseAgentRoster` + `RosterMember`/`AgentRoster`；ListAgents 计数/detail 语义修正；`Queued` 动词 |
| `src/shared/turnFold.test.ts` | 更新既有断言（`Messaged`→`Queued`；ListAgents detail 用例 + 真实花名册正向锚点） |
| `src/shared/turnFold.agentRoster.test.ts` | 新增（解析器 7 用例） |
| `src/renderer/src/components/MessageItem.tsx` | `TeamRosterCard` + `isTeamRosterTool` + 分派 |
| `mobile/src/components/TurnParts.tsx` | 同款 + `useMessageBody` defer 取回 + `Ic 'users'` |
| `src/renderer/src/i18n/domains/misc.ts`、`mobile/src/i18n/{types,zh,en}.ts` | 9 个 team 键 |

## 4. 验证

- 解析器对真实语料离线坐实：**335 条真实 `ListAgents` 帧**跑过，`rawLines 0` / `extras 0` / 误判 0（`/ · /` 切分与真实 `  ·  ` 精确吻合）；`SendMessage` 90 queued / 194 resumed / 2 other 分流正确。
- 相关测试 **8 文件 / 117 例全绿**（`turnFold*` / 双端 `teamRoster` / 双端 `workflowCard` / `deferredBody` / `i18nParity`）。
- **契约 203 可失败性自检（均已实测转红后还原）**：① 删桌面/移动分派行 → 花名册字段消失转红；② 删移动 `onHead` 的 `ensure()` 分支 → defer 用例转红（其余 3 例仍绿，判别力精准）。
- `npm run typecheck`（Node + Web + Mobile + `hooks-guard` / `check-reuse` / `ui-guard`）EXIT=0；`scope:check` 本任务改动面零越界。
- 两轮 sonnet 对抗审核：方案评审（1 阻断 + 3 主要，全吸收）；实施评审（0 阻断 / 2 主要 —— 移动 defer 锚点曾**假绿**（直接注入 store 而非真实点击，已重写为真点击 + `loadMessageBody` spy）、年龄列曾**硬编码中文「前」**致 `teamAgeAgo` 成死键（已改 i18n），均修复）。

## 5. 待用户实测

双端真机渲染未跑（单测不算验收）。最小复现：跑一个产生 `ListAgents` 的 claude 会话（或 mock `toolName:'ListAgents'` + 真实花名册文本）→ 桌面与手机均应显示 `TeamRosterCard`（卡头「协作网络 · <会话名>」+ 胶囊「N 子代理 · M 对等会话」+ 两段成员列表，列右对齐、状态与年龄可见），不再是单行「Listed agents」；`SendMessage` 排队形态显示 `Queued`。

---

# 4.319.2 Workflow 卡视觉收口五件套（入口收口 · 卡头 ∞ · 阶段可折叠 · 静默滚动 · 运行态去文字）

## 1. 背景与诉求

用户就 Workflow 卡连提三问：「workflow 的『查看执行过程』能不要到处出现吗？像 subagent 一样放到卡片里呢？」「卡头图标换个更贴合『编排』语义的」（从 8 个候选里选 `Infinity`）「阶段分类点了没反应」。逐条定位后发现是**同一类问题的五个切面**：卡片的视觉语言只按「桌面鼠标 + 单一入口」这一前提规划过。

## 2. 判据结论（均为功能设计遗漏，非纯 bug）

1. **入口收口遗漏** —— 同一交互规划了**两条入口**：agent 行下平铺的橙色文字按钮「查看执行过程」+ 展开卡片内的同名按钮。移动端窄屏下前者与标题、模型徽标挤在一行，视觉刺眼。而 `TaskCard` 早已收口为「行尾幽灵 `⤢` 图标 + 展开卡内一个按钮」—— 同族卡片两套口径。
2. **图标语义** —— 卡头原用 `Braces {}`（表达「代码」而非「编排」）。
3. **折叠外观无交互** —— 阶段分类行画了 `<ChevronRight>`（**恒指向右**），但它是纯 `<div>`，无 onClick、无 `aria-expanded`。用户点它没反应，且箭头指向与「默认展开」的实际状态自相矛盾。
4. **滚动条策略只按桌面规划** —— 契约 9 的全局规则给所有滚动容器一个 12%~14% 墨色滑块 + `:hover` 淡显；**触屏没有 hover**，移动端这枚滑块**常驻显形**。Workflow 卡四处内嵌滚动容器（内容区 + 任务预览 + 结果预览 + 转录）全都漏挂 `.scroll-quiet`。
5. **同义三重表达** —— 运行态卡头已有三重信号（金色引力星轨 + 卡框金描边 + 底缘 `card-sweep` 扫描线，契约 29/300），右侧仍挂「运行中」文字，在窄屏挤占标题。

## 3. 落地细节

- **入口收口（`mobile/src/components/TurnParts.tsx`）** —— 移除 agent 行下平铺的橙色文字按钮；agent 行尾改**幽灵 `⤢` 图标**（`Ic name="maximize"`，默认 `text-ink-faint`、`active:text-accent`），与行按钮**平级非嵌套**（杜绝嵌套交互元素），热区 `alignSelf: stretch` 纵向撑满（≥36px，满足触屏最小热区），点击 `e.stopPropagation()` 后开全屏贴底大抽屉。展开卡片内的按钮保留 —— 那里是「看完全文再决定细看」的自然出口。
- **卡头图标（双端）** —— `Braces` → `Infinity`（桌面 `MessageItem.tsx` 用 `Infinity as InfinityIcon` 别名，避开全局 `Infinity` 常量遮蔽；移动端 `TurnParts.tsx` 直接 `Infinity`）。星轨/星芒/描边/扫描线全部保持原样。
- **阶段分类可折叠（双端同构）** —— `<div>` → `<button aria-expanded={isPhaseOpen}>`，`onClick` 翻转 `phaseCollapsed[phase.title]`，箭头 `rotate-90` 随开合旋转；移动端补 `haptics.impact('light')`（契约 176）。**默认展开**（`!phaseCollapsed[title]`，缺席即展开），与「有内容先给看」一致。阶段行同时补「已完成数/总数」计数胶囊。
- **静默滚动（双端）** —— 四处容器挂 `.scroll-quiet`：卡内容区、任务预览块、结果预览块、转录容器。桌面 6 处、移动端 4 处（移动端无 Tip 包裹层）。**根因口诀**：`.scroll-quiet` 不是「更细的滚动条」，而是**触屏可用的滚动条**——它默认全透明，只在 `:hover` 淡显；触屏无 hover ⇒ 漏挂 = 滑块常驻。
- **运行态去文字（双端同构）** —— `statusText` 仅在 `!active` 时求值渲染（`{!active && <span>{statusText}</span>}`）；终态无星轨，文字是**唯一**状态出口，必须保留。顺带删除 `workflowRunning` i18n 死键（双端四处）与 `statusText` 的 `active` 死分支。

## 4. 关键文件

| 文件 | 改动 |
|---|---|
| `src/renderer/src/components/MessageItem.tsx` | `WorkflowCard`：`InfinityIcon` + `phaseCollapsed` + 4× `.scroll-quiet` + `!active` 门控状态文字 |
| `mobile/src/components/TurnParts.tsx` | 同款 + 幽灵 `⤢` 入口替换平铺文字按钮 + `haptics` |
| `src/renderer/src/i18n/domains/misc.ts`、`mobile/src/i18n/{types,zh,en}.ts` | 删 `workflowRunning` 死键（四处） |
| `src/renderer/src/components/MessageItem.workflowCard.test.tsx` | 新增运行态去文字 / 阶段折叠 / 刚性列对齐 / `.scroll-quiet` 断言 |
| `mobile/src/components/TurnParts.workflowCard.test.tsx` | 同款断言（窄屏口径） |

## 5. 验证

- 双端 workflow 卡测试 **2 文件 / 12 例全绿**。
- 断言口径刻意用「状态词**一律**不得出现」而非只查「运行中」—— 后者在词条删除后**恒真**（假绿）。同时钉住 `.engine-orbit-ring` 必须存在：文字去掉后信号不可再少。
- `.scroll-quiet` 用「元素存在 + className 含该 token」钉配方（jsdom 无布局，不做像素测量）。

## 6. 待用户实测

双端真机渲染未跑（单测不算验收）。最小复现：打开一个 claude workflow 会话 → ① 移动端 agent 行右侧应为**淡灰 `⤢` 图标**（非橙色文字），点开为全屏大抽屉；② 卡头为 `∞` 而非 `{}`；③ 点阶段分类行应**展开/折叠**且箭头旋转；④ 移动端内容区滚动条**平时不可见**，仅滚动时淡显；⑤ 运行态右侧**无**「运行中」文字（星轨即信号），终态仍显示「已完成 / 失败 / 已取消」。

# 4.319.3 Workflow 卡头计数口径（运行态出进度 · 终态出结局分解 · `@shared/workflowOutcome` 单一真源 · 契约 206）

## 1. 背景与诉求

用户提问「workflow 里如果有 subagent 失败了，顶部不应该 41/41 吧，分子只显示成功的？对吧」。

排查后确认：**分子不是「成功数」而是「已落地数」**（`done | failed | cancelled` 三者都算，见 `src/main/engine/workflowView.ts` 的 `workflowViewRecount`）。所以 `41/41` 字面含义是「41 个都落地了」，不宣称都成功。**但该改** —— 歧义出在**同屏两句话打架**：run 的 `stopReason` 为 `completed` 时（脚本里 `filter(Boolean)` 吞掉失败成员是合法写法），卡头同时出现 `41/41` 与右侧「已完成」，两句话叠起来读就是「41 个全成功」；失败信号只剩成员行里的小红图标，且**藏在阶段折叠之下**。

## 2. 判据结论（功能设计遗漏，非纯 bug）

**「卡头计数」只按「运行中进度」一种语义规划过**，漏了「终态时这个计数该说什么」。同一份 `{已落地}/{总数}` 在运行态是有意义的进度、在终态是**恒等式**（分子恒等于分母，除非丢帧），且与「已完成」并置产生上述误读。属**功能设计遗漏补齐**。

## 3. 落地细节

- **口径按卡生命周期分流（双端同源）** —— **运行态** → 进度 `{done}/{total}`（分子就是已落地数，进度语义成立；分母随扇出增长）；**终态** → 结局分解 `成功 39 · 失败 2`（只出非零段）；**终态零成员** → 中性计数 `0 个子代理`（脚本校验失败等无成员可分，胶囊不得空）。
- **为什么不把分子简单换成「只数成功」** —— 失败时进度永远到不了满分、整体取消时显示 `0/41`，比原样更糟。故运行态**保留**已落地口径，只在终态换语义。
- **`未完成 N` 是必需段而非凑数** —— 卡终态与成员终态是**两条独立通道**：前台回合崩溃把卡收敛 `canceled` 时成员可仍停在 `running`（且 Claude 侧的 `task_notification` 收尾**不做**成员 sweep，只有 DSH 的 run-end 会按 run 终态收口丢帧成员）。缺这一段会让分解之和小于总数而看不出原因。
- **`done` 是「引擎未报告失败」口径而非强成功证据** —— 丢帧成员会被 run-end 的收尾修复按 run 终态收成 `done`（`DshAdapter` 注释与用例都写明「帧丢失时成员几乎必然已完成，标红叉会误导」）。这与成员行已有的绿色对勾同源，不新增任何超出数据的宣称。
- **单一真源（`src/shared/workflowOutcome.ts` 新建）** —— 导出 `workflowSummaryRender`（唯一判据：卡是否 `active`）、`workflowOutcomeCounts` / `workflowOutcomeSegments`（分桶与段序）、`WORKFLOW_OUTCOME_KEYS`（四桶 → 各端字典同名键，`satisfies Record<WorkflowOutcome, string>` 编译期穷举）。两端只做「计划 → 字典键 → 拼接」，**端内严禁再写一份 `active ? a : b`**（那就是双端口径分叉的起点）。未知成员状态一律归 `pending`，保证分解之和恒等于总数。
- **阶段行同口径** —— 终态阶段行原先也是恒等的 `N/N`（同样把失败算成完成）；卡头既已如实分解，阶段行不得留旧口径。
- **单源守门** —— `scripts/check-reuse.mjs` 的 R1 `REPEAT_DENYLIST` 收录 `workflowSummaryRender` / `workflowOutcomeCounts` / `workflowOutcomeSegments`，端内再抄一份即编译链拦截。

## 4. 关键文件

| 文件 | 改动 |
|---|---|
| `src/shared/workflowOutcome.ts` | 新建：计数口径唯一真源（渲染计划 + 分桶 + 段序 + 键名表） |
| `src/shared/workflowOutcome.test.ts` | 新建：13 例（四态入桶 / 词表漂移归 pending / 段序 / 三条分流 / 判据取卡 active） |
| `src/renderer/src/components/MessageItem.tsx` | `WorkflowCard` 卡头与阶段行改用 `workflowSummaryRender` |
| `mobile/src/components/TurnParts.tsx` | 同款（窄屏胶囊只留计数与「N 个子代理」） |
| `src/renderer/src/i18n/domains/misc.ts`、`mobile/src/i18n/{types,zh,en}.ts` | 四键 × 四处齐备（`workflowOutcomeDone/Failed/Cancelled/Pending`） |
| `src/renderer/src/components/MessageItem.workflowCard.test.tsx`、`mobile/src/components/TurnParts.workflowCard.test.tsx` | 各新增 2 例（卡头分流 + 阶段行同口径） |
| `scripts/check-reuse.mjs` | R1 收录三个符号，防端内回抄 |

## 5. 验证

- `src/shared/workflowOutcome.test.ts` **13 例全绿**；双端 workflow 卡测试与 i18n parity 共 **39 例全绿**。
- **契约 203 可失败性自检（双向）**：① 桌面卡头换回裸 `${agentsDone}/${agentsTotal}` → 2 例精准转红，且报错原文正是修复前症状（`expected 'audit2/2 · 2 个子代理…' not to contain '2/2'`）；② 共享件强制恒走 `progress` 分支 → 4 例转红；两处还原即绿。
- **单源守门能红自检**：合成一份端内 `workflowSummaryRender` 定义 → `check-reuse` 命中「R1 重复定义」并 exit 1。
- `npm run typecheck` 三配置零新增错误（node 全绿；web / mobile 的既有报错在**未改动的他会话在途文件**里，与本次改动无关）。

## 6. 待用户实测

双端真机渲染未跑（单测不算验收）。最小复现：发一个**会失败成员**的 workflow → ① 运行中卡头为 `n/m · N 个子代理 …`；② run 结束后卡头应显示 `成功 N · 失败 M`（**不再出现恒等的 `41/41`**），阶段行同样出分解；③ 全部成功时只出 `成功 N` 一段；④ 卡终态但成员仍 `running` 时应出现 `未完成 N`。

# 4.319.4 手机端 Workflow 卡子代理行左缘零缩进与去行尾展开箭头（窄屏空间收口 · 契约 375）

## 1. 背景与诉求

用户附手机端截图反馈「workflow 卡片，手机端左侧很空，右侧又放不下」，并直接给出两条改法：「可以把子代理 loading 图标左侧和 step 标题左侧对齐腾点空间」「手机端子代理卡不需要那个展开折叠按钮显示出来」。

## 2. 判据结论（功能设计遗漏，非纯 bug）

**子代理行的缩进只按「层级可见」一种前提规划过**。左缘此前叠了**两层**缩进：列表容器导轨 `ml-[6px]` + `border-l-2` + `pl-3`（20px），行按钮再 `px-2`（8px），合计 **28px**。这笔开销在桌面宽屏换来清晰的层级导轨，在手机 358px 正文列上却吃掉约 8% 宽度 —— 于是同一张卡「左侧很空（缩进留白），右侧又放不下（标题与元数据被挤）」。同族卡片 `TaskCard` 的双行自适应（契约 236）早已按窄屏收口，唯独 Workflow 卡的子代理行留着桌面口径。属**功能设计遗漏补齐**。

行尾展开箭头同属该口径遗漏：同族 `TaskCard` 卡头已按契约 236 收口为「整卡点击即展开，移除冗余 chevron」，Workflow 卡的子代理行却仍挂着 `chevR` / `chevD`（10px + `ml-1`）—— 既冗余又占宽。

## 3. 落地细节

- **左缘收敛为零缩进（`mobile/src/components/TurnParts.tsx`）** —— 移除导轨三件套（`ml-[6px]` / `border-l-2` / `pl-3`）与行按钮左内边距（`px-2` → `pr-2`，只保留右侧）。子代理行首的 14px 状态图标槽（loading / 完成 / 失败 / 待跑）左缘与**阶段行箭头槽**同列起排。
- **层级不靠缩进，靠阶段行** —— 阶段行本就加粗（`font-semibold`）且带 `N/M` 计数胶囊，父子关系由「阶段行 → 其下成员行」的相邻与字重承担；缩进撤掉后不再需要导轨线。
- **去行尾展开箭头** —— 移除 `{expandable ? <Ic name={isAgentOpen(...) ? 'chevD' : 'chevR'} .../> : null}`。整行点击仍展开/收起，`aria-expanded={expandable ? isAgentOpen(agent.id) : undefined}` **照旧保留**（**去箭头 ≠ 去语义**，屏幕阅读器仍可感知开合态）。
- **阶段行箭头必须保留** —— 它是层级开合的唯一可见出口，**不得被「顺手一起删」**；断言里专门钉住这一条。
- **不动的部分** —— 卡头（`deep-research` 标题行）的展开 chevron 保留（那是卡级开合，与子代理行是两回事）；`pl-[22px]` 的次行元数据对齐保留（那是「对齐于文字首列」，与行左缘缩进无关）。

## 4. 关键文件

| 文件 | 改动 |
|---|---|
| `mobile/src/components/TurnParts.tsx` | `WorkflowCard` 子代理列表容器去导轨缩进；行按钮 `px-2` → `pr-2`；删行尾 `chevR` / `chevD` |
| `mobile/src/components/TurnParts.workflowCard.test.tsx` | 新增 1 例（左缘零缩进 + 行尾无箭头 + 阶段行箭头保留 + 图标槽仍为首行首元素） |
| `scripts/_wfcard-row-probe.cjs`（+ `-entry.tsx` / `.html`） | 新建：Electron 离屏像素探针（左缘残差 / 标题可用宽 / 行内箭头数 / 可失败性自检） |

## 5. 验证

- `mobile/src/components/TurnParts.workflowCard.test.tsx` **12 例全绿**（含本次新增 1 例）。
- **契约 203 可失败性自检（双向）**：① 导轨三件套加回 → 「左缘零缩进」断言转红；② 行尾箭头加回 → 「行尾不得再挂 chevR / chevD」断言转红；两处还原即绿。
- **像素实测**（`scripts/_wfcard-row-probe.cjs`，Electron 离屏 + 真实构建 CSS，358px 正文列复刻，dpr=1）：
  - 图标槽左缘 **x=29.00**，阶段行箭头左缘 **x=29.00** ⇒ 残差 **0.0px**（并与内容区左缘同列）；
  - 标题可用宽 **225px → 275px**（省 50px），元数据行溢出 0px，首行右缘余量 35px；
  - 子代理行内箭头数 **0**。
  - 自检模式在**活 DOM** 上复刻修复前标记（内联样式复刻导轨 + `px-2` + 插回 chevR，不依赖 Tailwind 是否仍生成该工具类）：左缘残差回到 **28px**、行内箭头数回到 **2**、标题可用宽回落到 **225px** ⇒ 判据确实抓得到该缺陷，非恒绿。
- `npm run typecheck`（node + web + mobile）全绿。

## 6. 待用户实测

真机渲染未跑（Electron 离屏像素实测 + 单测均不算真机验收）。最小复现：手机端打开一张 workflow 卡 → ① 子代理行的 loading 图标应与上方阶段行箭头**左对齐**（不再多出 28px 缩进）；② 子代理行尾**不再有小箭头**，点整行仍能展开任务/结果预览；③ 阶段行右侧的箭头照旧可开合；④ 标题比改动前显示更多字（长标题截断更靠右）。

# 4.319.5 工作流子代理未执行微标语义收口（「缓存命中」→「复用结果」· 桌面悬停解释 Tip · 隔离 Token 用量缓存口径 · 契约 382）

## 1. 背景与诉求

用户对照工作流聚合卡实拍截图提问：「workflow的缓存命中啥意思」「文案怎么调整下呢」。

排查与根因分析确认：
1. **同词异义引发严重认知断层**：卡内子代理行的 `cached` 字段（来自 Claude Code 引擎 `workflow_agent` 快照事件）原写作「缓存命中」。但在 CyberSlots 中，「缓存命中」早已被用量看板、回合统计行（如 `↑ 8.27M (99.3%)`）等 Token 计费体系深度占用，专门代指 provider 的 Prompt / KV 前缀缓存（**真实发出了请求且已产生计费，仅前缀按折扣计价**）；而工作流子代理行上的 `cached: true` 是 Claude Code 运行时 journal 级断点续跑/重放机制（**该子代理本次根本未重新执行、直接复用先前保存的结果，耗时与 token 双双为 `—`**）。两处使用同一个中文词，导致用户自然将其误读为「这个子代理也跑了、只是 token 便宜」，与事实完全相悖。
2. **答非所问未解用户困惑**：用户看到该行 token 与耗时均为 `—` 时核心疑问是「为什么没跑 / 数据去哪了」，「缓存命中」未能回答这一结果语义。
3. **设计收口判据**：属**功能设计遗漏 / 跨模块术语歧义收口**（卡片状态设计时未按「避免与系统级用量计费口径冲突」规划）。

## 2. 落地细节

- **词面改用结果语义（双端同构 · 契约 382）**：微标文案由「缓存命中」/ `cached` 统一收敛为「复用结果」/ en `reused`（用户裁定采纳）。既保持 4 汉字以内的紧凑排版（不挤占子代理标题与元数据宽度），又直接向用户揭示「本次未重新运行，直接复用先前结果」的结局语义。
- **桌面端悬停解释 Tip**：桌面端 `MessageItem.tsx` 为该微标接入 `<Tip>`（`workflowCachedTip`：`本次未重新执行，直接复用已保存的结果（不消耗 token）` / `Not re-run this time; reusing a saved result (no tokens spent)`），在鼠标悬停时提供进一步说明。
- **移动端保持极简自解释**：移动端 `TurnParts.tsx` 触屏无 hover 机制，严格遵循移动端组件与视觉规范，不挂桌面专属的 Tip 浮层组件，直接呈现「复用结果」精练短词面。
- **i18n 四处齐备（契约 206）**：
  - 桌面 `src/renderer/src/i18n/domains/misc.ts` 替换 `workflowCached` 并新增 `workflowCachedTip`（中英两处）；
  - 手机端 `mobile/src/i18n/zh.ts` 与 `en.ts` 同步更新 `workflowCached`；`types.ts` 接口定义同步对齐；
  - 桌面专属 Tip 文案遵循仓库既有惯例（如 `pricingCalendarTip`），不冗余镜像至手机端词典。
- **研发规范沉淀**：`docs/agents/ui.md` 沉淀第 382 条契约「卡片跳跑重放状态与用量缓存命中语义隔离契约（强制）」。

## 3. 关键文件

| 文件 | 改动 |
|---|---|
| `src/renderer/src/components/MessageItem.tsx` | 桌面端 `WorkflowCard` 成员微标改调新文案并包裹 `<Tip>` |
| `mobile/src/components/TurnParts.tsx` | 手机端 `WorkflowCard` 成员微标改调新文案，保持无 hover 极简呈现 |
| `src/renderer/src/i18n/domains/misc.ts` | 桌面字典 `workflowCached` 改为「复用结果」/ `reused`，新增 `workflowCachedTip` |
| `mobile/src/i18n/{zh,en,types}.ts` | 手机字典更新 `workflowCached`，接口定义同步 |
| `src/renderer/src/components/MessageItem.workflowCard.test.tsx` | 新增桌面端微标词面、非 cached 成员隔离与 Tip 接线断言 |
| `mobile/src/components/TurnParts.workflowCard.test.tsx` | 新增手机端微标词面与非 cached 成员隔离断言 |
| `docs/agents/ui.md`、`AGENTS.md` | 沉淀第 382 条契约并同步规则索引 |

## 4. 验证

- **单元测试与回归锚点**：
  - `MessageItem.workflowCard.test.tsx` 专属用例 PASS（断言「复用结果」出现、未命中成员不带微标、悬停 portal 出解释 Tip）；
  - `TurnParts.workflowCard.test.tsx` 专属用例 PASS（断言手机端呈现「复用结果」、未命中成员不带微标）；
  - `test/i18nParity.test.ts` 6 项全绿，双端与端内占位符零 drift。
- **契约 203 可失败性变异自检（四项全部精准转红后还原）**：
  - 桌面去掉 `<Tip>` 包裹 → Tip 解释断言转红；
  - 桌面词面篡改回「缓存命中」 → 词面断言转红；
  - 手机端删掉微标渲染 → 成员微标断言转红；
  - 手机端词面篡改回「缓存命中」 → 词面断言转红。
- **工程门禁与类型检查**：`npm run typecheck`（Node + Web + Mobile + 5 道静态 AST 守卫）零错误全通过；`node scripts/agents-md.mjs check` 通过。

## 5. 待用户实测

单测与类型检查均不代表真机验收。最小复现：
1. 在包含已重放/恢复成员的 Claude 工作流会话中打开 Workflow 卡；
2. 观察命中缓存重放的子代理成员行：应清晰显示金色「复用结果」微标（不再出现「缓存命中」）；
3. 桌面端将鼠标悬停在「复用结果」微标上方约 400ms：应弹出提示「本次未重新执行，直接复用已保存的结果（不消耗 token）」；
4. 手机端对应位置呈现自解释的「复用结果」文本，且不触发多余浮层；
5. 同卡中实际执行了的普通成员行不得带该微标。

# 4.319.6 手机端卡片放大按钮上提标题行（`⤢` 只占标题行 · 次行右移 · 契约 381）

## 1. 背景与诉求

用户附手机端 Workflow 卡实拍截图（一张 155 个子代理的长卡）反馈：「桌面和手机端都是，放大按钮提到标题那行水平对齐，不占用第二行空间。这样第二行的时间等可以往右放，给左侧的执行过程预览和模型名留出空间」。

截图实证：成员行第二行的 `wb/g:deepseek-fl…` 与运行中成员的 `grep -n "platform"…` **都被截断**，而同一行右侧还空着一大截 —— 因为 `⤢` 纵向贯穿两行，恒定占住第二行右端约 27px。

经确认**桌面端保持现状**（用户裁定）：桌面成员行本就是**单行**（图标 / 标题 / 执行预览 / 模型 130px / tokens 64px / 耗时 58px 同排，`⤢` 已在标题行最右），不存在「第二行」可让，故本次只改手机端。

## 2. 判据结论（功能设计遗漏补齐，非纯 bug）

放大入口 `⤢` 此前只按「行尾一个动作按钮」规划过，**未按「它占的是哪一行的宽度」规划**：在双行卡（Workflow 成员行 = 标题行 + 元数据行；`TaskCard` 卡头 = 标题行 + 徽标行）上，它是行容器里 `alignSelf: stretch` 的弹性子项、**纵向贯穿两行**，于是首行与次行**同时**被它吃掉一个列宽。同族 `TaskCard` 的双行自适应（契约 236）与 Workflow 成员行零缩进（契约 375）都已按窄屏收过空间，唯独这个按钮仍留着「贯穿」口径 —— 属**功能设计遗漏补齐**。

## 3. 落地细节

- **`⤢` 上提首行（`mobile/src/components/TurnParts.tsx`）** —— 行容器声明 `relative` 作定位上下文；`⤢` 由弹性子项改为 `absolute right-0`，**只占首行**；与行按钮**平级非嵌套**（不破坏既有「查看过程按钮不得嵌套在行 button 内」断言与 a11y）。
- **首行钉成 `min-h-5`（20px 最小高）** —— 让「图标中心与标题行中心同轴」可被像素判据锁定，不依赖字体行高推算；**刻意用最小高而非定高**：字号/文本缩放把行盒顶高时行跟着长高，不再向 `mt-1` 的 4px 间隙外溢（`TaskCard` 标题行盒 19.5px vs 20px 只余 0.5px，定高在缩放 >2.6% 时就会外溢）。
- **命中盒在「不越次行顶缘」约束内取满** —— `top-0` 起、内容盒用 `pt` 压回标题行带：Workflow 成员行 `h-[30px]` + `pt-0.5` ⇒ **28×30**，`TaskCard` 卡头 `h-8` + `pt-1` ⇒ **28×32**；图标中心与标题行中心**同轴（实测残差 0.0px）**，命中盒下缘正好落在次行顶缘（Workflow 30px / `TaskCard` 32px）⇒ **不侵入次行（实测 0px）**，也不把卡片撑高。修复前那 ~54/58px 高度正是「纵向贯穿次行」换来的，收回次行宽度必然要放弃它 —— 但约束内能补回的必须补满（28×28 → 28×30 / 28×32）。
- **`TaskCard` 的 `⤢` 用原生 `<button>`** —— 不是 `span[role=button]`：原生按钮自带 Enter/Space 激活与 Space 的 `preventDefault`，根除「按空格既开抽屉又滚动消息列表」。手机端它与卡头按钮是**平级兄弟**，不存在桌面那种「只能嵌在行 button 内、故须降级成 span」的约束（桌面形态见契约 381 注，属桌面既有 a11y 欠账）。
- **首行让位、次行不让位** —— 首行右内边距 + 按钮自身内边距 = 热区宽 28px（Workflow `pr-5` 20px + `pr-2` 8px；`TaskCard` `pr-4` 16px + `px-3` 12px），使**标题内容右缘与热区左缘严格齐平（实测 0px，标题绝不钻到图标底下）**；次行**不加任何右让位**，贯穿到按钮内容右缘 —— 省下的那截（实测 Workflow **20px** / `TaskCard` **16px**）正是次行多出来的宽度。
- **`hasZoom` 单一判据（`TaskCard`）** —— 过程流入口的显隐与首行右让位**同源**：无入口时不留任何空隙，不白吃标题宽度。
- **标题块必须顶对齐（`self-start`）** —— 卡头是 `items-center`，**无徽标行**时 20px 标题块比左侧 24px 图标圈矮、会被居中到 10px 起 ⇒ 标题行中心落到 20px 而 `⤢` 中心仍是 18px（**偏 −2px，破「同轴 ≤1px」**）。改为 `self-start` 后标题块恒从内容盒顶（`py-2` = 8px）起排，有无第二行都同轴；**有徽标行时本块本就最高（42.25px > 24px）**，顶对齐与居中等价 ⇒ 常见形态零变化。此偏差由对抗审核逮出（探针 fixture 原先恒带徽标行、结构性看不见），已补「无徽标行」fixture 钉住。
- **桌面端不动** —— 用户裁定保持现状（桌面成员行单行，本就满足「`⤢` 在标题行、不占第二行」）。

## 4. 关键文件

| 文件 | 改动 |
|---|---|
| `mobile/src/components/TurnParts.tsx` | `WorkflowCard` 成员行与 `TaskCard` 卡头：`⤢` 改绝对定位于首行右端（命中盒 `h-[30px]`/`h-8` + `pt` 在约束内取满）；首行 `min-h-5` + 右让位（`pr-5` / `pr-4`）；`TaskCard` 标题块补 `self-start`（无徽标行同轴）、`⤢` 改**原生 `<button>`**；新增 `hasZoom` 单一判据 |
| `mobile/src/components/TurnParts.{workflowCard,taskCard}.test.tsx` | 新增 3 条类名级几何锚点（⤢ `absolute`/`right-0`/命中盒高 · 行容器 `relative` · 首行 `min-h-5`+让位 · 次行零右让位 · 无入口不留空隙 · ⤢ 必须是原生 `button`），并把三处 `[role="button"]` 选择器随原生按钮迁移为 `button[aria-label]` |
| `scripts/run-gates.mjs` | 新增门禁 **`wfcard:probe`**（跑探针 `--revert`，两态一并覆盖）并接进 `ci-static`；灰度期 `allowFailure: true`（离屏实测较重，稳定后再转硬门禁）；另立单跑聚合 `wfcard-probe` |
| `scripts/_wfcard-row-probe.cjs`（+ `-entry.tsx` / `.html`） | 探针扩展：三张 fixture（Workflow 成员行 / **有**徽标行 TaskCard / **无**徽标行 TaskCard）与契约 381 全量几何判据（同轴 / 不侵入次行 / 次行贯穿「相对量 + 绝对基线」双口径 / 标题与热区严格齐平 / 命中盒在约束内取满），交付态 **26 项**、`--revert` 自检 **12 项**；判据一律 fail-closed（`≤ 容差` 前先判 `!== null`） |
| `docs/agents/mobile.md`、`AGENTS.md` | 沉淀契约 381（含「通用式 + 双卡两档」与已知代价）并同步规则索引 |

## 5. 验证

- **像素实测**（`scripts/_wfcard-row-probe.cjs`，Electron 离屏 + 真实构建 CSS，358px 正文列复刻，dpr=1）：交付态 **26 项判据 ALL PASS**。关键读数：
  - Workflow 成员行：`⤢` 图标中心与标题行中心残差 **0.0px**；命中盒 **28×30**（「不越次行顶缘」约束内取满）；侵入次行 **0px**；首行内容右缘 **333** / 次行内容右缘 **353**（次行净省 **20px**）；标题右缘 − 命中盒左缘 **0px**；绝对基线判据 `361 − 353 − 8 = 0px`。
  - `TaskCard` 卡头（有徽标行）：同轴残差 **0.0px**；命中盒 **28×32**；侵入徽标行 **0px**；标题行内容右缘 **345** / 徽标行内容右缘 **361**（净省 **16px**）；绝对基线 `373 − 361 − 12 = 0px`。
  - `TaskCard` 卡头（**无**徽标行）：同轴残差 **0.0px**（修复前为 **−2px**，见下）；命中盒 28×32；标题行右让位 **16px**。
- **契约 203 可失败性自检（`--revert`，在活 DOM 上复刻修复前标记，**12 项**）**：
  - `⤢` 改回 `alignSelf: stretch` 的弹性子项后：「不侵入次行」转红（Workflow **24.25px** / `TaskCard` **26.25px**）；**次行可用右缘绝对值**显著左移（**353→326 缩水 27px** / **361→328 缩水 33px**）；「标题与热区严格齐平」转红（复刻态实测 **−30px** —— 证明该判据必须是 `abs` 口径，写成单边 `≤` 会在复刻态照样绿、零鉴别力）；「次行右缘 = 内容盒右缘 − 按钮右内边距」的**绝对基线**判据转红（复刻态 **+27px**）。
  - 撤掉 `self-start` 后：「无徽标行同轴」转红（复刻态 **−2px** —— 与对抗审核的预测逐位吻合）。
  - 同批复刻的契约 375 标记（导轨缩进 + `px-2` + 行尾 `chevR`）：左缘残差回到 **28px**、行内箭头数回到 **2**、标题可用宽回落 **282 → 225px**。
- **口径纠错（对抗审核连带）**：本探针此前把 `TaskCard` 的「修复前右缘 / 缩水」按统一的 `px-2` 复刻算成 **332 / 29px**，与真实修复前的 `px-2.5`（33px 宽）不符 —— 已改为**逐卡 padX**（Workflow 8px / `TaskCard` 10px）并把注释与读数校正为 **328 / 33px**；`revertZoom` 的逐卡内边距与 `git show 1757ad29^` 的真值逐字吻合。
- **回归**：手机端两套卡片单测 **79 例全绿**（含本次新增 3 条类名级几何锚点）；`npm run lint`（oxlint 解析 `scripts/**`，可拦住探针「模板字符串里误写反引号」这类语法错）与 `npm run typecheck:mobile` 交付时通过。
- **门禁化（契约 205：写了规则就必须有可执行门禁）** —— 探针已挂进 `scripts/run-gates.mjs`：门禁 `wfcard:probe`（跑 `--revert`，一次覆盖交付态 + 复刻态）接进 **`ci-static`**，灰度期 `allowFailure: true`（离屏实测比纯静态门禁重，稳定后再摘开关转硬门禁）；另立单跑聚合 **`wfcard-probe`**。实测 `node scripts/run-gates.mjs wfcard-probe` → **`✓ wfcard:probe（5.3s，exit 0）`**，`run-gates --selftest` 通过（15 条门禁声明完整）。jsdom 能测的结构面由两套卡片单测的类名级断言兜底（`absolute`/`right-0`/命中盒高/首行 `min-h-5`+让位/次行零右让位/无入口不留空隙/原生 `button`）。

## 6. 待用户实测

真机渲染未跑（Electron 离屏像素实测与单测均不算真机验收）。最小复现：手机端打开一张 Workflow 卡或子代理任务卡 → ① `⤢` 放大图标应与**标题同一行**、垂直居中于标题；② 第二行（元数据 / 徽标行）右侧不再短一截，`grep -n "platform"…` 与模型名比改动前显示更多字，tokens / 耗时贴到行右缘；③ 点 `⤢` 仍能打开执行过程大抽屉，点行其余位置仍展开 / 收起；④ `⤢` 命中盒为 **28×30 / 28×32**（「不越次行顶缘」约束内取满，不小于 28px 触控下限）。

# 4.319.7 Workflow 卡折叠/展开交互收口（共享展开态真源接线 · 折叠态点阶段「一次点击一个意图」· 契约 202 / 385）

## 1. 背景与诉求

用户附手机端 Workflow 卡实拍截图（**折叠态**：卡头箭头朝右，而 `Implement / Review / Fix` 三行阶段摘要照常在屏上）报障：「如果 workflow 卡处于折叠态，点击展开一个 step 要点两下，第一次是 workflow 卡变展开态，step 仍是折叠态，再点 step 才展开」。

## 2. 判据结论（功能设计遗漏补齐，非纯 bug）

两处功能设计遗漏叠在同一张卡上：

- **① 展开态被规划成「组件内 state」，共享真源建了却从未接线** —— `@shared/workflowCardState`（跨组件生命周期快照，含 `open` / `phaseCollapsed` / `agentOpen` 三份状态、按会话 + 消息 id 隔离、LRU 上限 500）早在 2026-10-08 就随提交建立，模块头注释写明「卡级折叠只收起 step 列表，阶段标题与 N/M 永远可见」，但**两端从未接线**（全仓仅它自己与单测引用它），是死代码 —— 桌面端那条断言该行为的规格测试（「卡级折叠仍保留阶段摘要；阶段开合跨折叠与重挂载保持；新增 phase 默认展开」）因此长期为红。属**半迁移**（契约 202）。
- **② 卡级折叠与阶段折叠各自独立、没规划交汇点** —— 旧实现的阶段行点击是 `open ? 翻转 : 开卡`：卡折叠时只开卡、**不碰该阶段自己的偏好**，于是「此前收起过的阶段」第一击之后仍是收起的（可见性 = `open && isPhaseOpen`），必须再点一下；且卡折叠时所有阶段一律画 `>`（判据只看阶段自身偏好），下一击会发生什么**不可预判**。

## 3. 落地细节

- **接线（双端同构）** —— 桌面 `MessageItem.WorkflowCard` 与手机 `TurnParts.WorkflowCard` 的三份组件内 `useState` 换成 `useSyncExternalStore` 订阅共享快照（键 = `workflowCardKey(sessionId, msg.id)`）。卡片是**回合折叠的子树**：子代理终态后 `foldFinishedTurns` 把整条 `tool_call` 折进 `Worked for` 并**卸载**本卡，组件内 state 随卸载清零、展开偏好一折一展就没了 —— 提到组件之外才谈得上「跨折叠保留」。
- **卡级折叠只收 step 列表** —— 内容区不再是整块 `Collapsible`：用量行、阶段摘要行（标题 + 计数）与底部结论摘要恒在，只有**阶段名下的 step 列表**受卡级折叠约束。这同时是「一次点击一个意图」的前提 —— 折叠态下阶段行可点，否则「点阶段要点两下」根本无从发生。

> ⚠️ **2026-12-23 更正（以最新代码为准）**：底部结论摘要 `[data-workflow-summary]` 实际随卡级 `open` 收起（`open && failure.summaryText`），折叠态下恒在的是统计行（有读数时）、说明揭示条（点 ⓘ 展开时）、失败原因块与阶段标题行；2026-12-23 起统计行移至失败原因块上方，详见 §4.319.21。
- **折叠态点阶段 = 开卡 + 展开该阶段** —— 交互语义下沉为共享唯一实现 `toggleWorkflowPhase`（卡已展开时保持纯翻转、绝不反向收起）；新增 `isWorkflowPhaseVisible` 供箭头与 `aria-expanded` 反映**此刻是否真的看得见**（卡级折叠 ∧ 阶段折叠），而不是只看阶段自身偏好。
- **底缘扫描线门禁同步（契约 300）** —— `hasBottomContent` 补 `hasPhases`：卡级折叠不再卸载内容区，故「卡头下方有没有分行」不再等价于 `open`；旧式 `open || 用量` 在折叠且无用量时会漏挂一条本该有的金线。

## 4. 关键文件

| 文件 | 改动 |
|---|---|
| `src/shared/workflowCardState.ts` | 新增 `isWorkflowPhaseVisible`（生效可见性）与 `toggleWorkflowPhase`（阶段行点击唯一状态迁移） |
| `src/renderer/src/components/MessageItem.tsx` | `WorkflowCard` 接入共享快照；内容区去整块折叠、阶段行恒在；阶段行/成员行改走共享谓词与 setter |
| `mobile/src/components/TurnParts.tsx` | 同上（手机端同构） |
| `src/shared/workflowCardState.test.ts` | 新增「可见性与点击语义」describe 5 例 |
| `src/renderer/src/components/MessageItem.workflowCard.test.tsx` | 新增一次点击用例 + 折叠态扫描线用例 |
| `mobile/src/components/TurnParts.workflowCard.test.tsx` | 新增一次点击用例；`afterEach` 补 `clearWorkflowCardState()`（展开态已移出组件，用例间必须清账） |
| `docs/agents/ui.md`、`AGENTS.md` | 沉淀契约 385 并同步规则索引 |

## 5. 验证

- 新增锚点 **8 条**：共享 `workflowCardState.test.ts` 5 条（生效可见性与阶段偏好两谓词分离 / 折叠态一击开卡且展开 / 本就展开的阶段只开卡不反收 / 卡已展开时纯翻转且不扰同卡他阶段 / 只通知本卡且未变更不空通知）、桌面 2 条（一次点击用例 + 折叠态扫描线不漏挂）、手机 1 条（一次点击用例）。
- **契约 203 可失败性自检**：把 `toggleWorkflowPhase` 换回 `open ? 翻转 : 开卡` → 共享 / 桌面 / 手机三条「一次点击」用例**全部转红**，报错原文即用户现象 `第一击后该阶段必须已展开: expected 'false' to be 'true'`；把箭头判据退回「只看阶段自身偏好」→ 「卡折叠时不可见阶段一律报折叠」转红（`expected 'true' to be 'false'`）。
- **回归**：`npm run typecheck` 三配置（node / web / mobile，含 `hooks-guard` / `check-reuse` / `ui-guard` / `agents-md` / `notes-guard`）零错误；定点三文件 **31 例全绿**（共享 8 / 桌面 11 / 手机 12）。

## 6. 待用户实测

真机渲染未跑。最小复现：手机端打开一张**有阶段**的 Workflow 卡 → ① 先点某个阶段把它收起（箭头朝右）；② 再点卡头把整卡折叠 —— 此时阶段摘要行**仍在**屏上、step 行收起；③ 点该阶段 —— 期望**一下即展开**（旧行为要两下：第一下只开卡）；④ 卡折叠态下各阶段箭头一律朝右（反映「此刻不可见」），点任意一个都应展开它而不是反向收起。

# 4.319.8 Workflow 卡信息呈现两处收口（claude 标题真名覆盖占位 · 卡说明按需揭示 ⓘ · 契约 386 / 387）

## 1. 背景与诉求

两处均由真实使用暴露：① 用户问「claude code 和 dsh 的 workflow 有具体的名字/标题吗」—— 核对发现本机消息库 **58 张 claude workflow 卡 100% 显示占位名 "Workflow"**（dsh 侧 15/15 真名），标题从未显示过真名；② 用户看到卡上落库的 description（95%+ 的卡都有、8~186 字符的「一句话任务意图」）后裁定「description 不适合显示，最好做成点击后弹窗或者 tip 出现的形式」。

## 2. 判据结论

- ① 属**功能设计遗漏（数据通路收口）**：真名一直在 wire 上（`task_started.workflow_name`），只是被本地写入判据挡住；dsh 侧同语义字段（`run-start.name`）无条件覆盖故一直正确 —— 双引擎行为不一致，收口对齐。
- ② 属**用户裁定的交互设计**：说明性元数据不常驻卡面，由显式触发器按需揭示。

## 3. 落地细节

### 3.1 claude 卡头标题真名覆盖占位（`src/main/engine/claude/ClaudeAdapter.ts`）

- 真名在脚本首行 `meta.name`，引擎经 `system/task_started.workflow_name` 下发（CLI 2.1.292 schema 自证：`meta.name from the workflow script`）；真实 `Workflow` 调用**入参不带 `name`**（本机 34 次真实调用零命中：20 次 `script`、14 次 `scriptPath`），`tool_use` 阶段只能播占位名。
- 旧 `ensureWorkflowView` 判据「只在无名时写入」（`if (name && !view.name)`）⇒ 占位名永久占位、真名被丢 —— 58/58 张卡显示 "Workflow" 的真因。
- 修法：`handleWorkflowTaskStarted` 取 `str(ev.workflow_name)`，在场即标记 `{ authoritative: true }`；`ensureWorkflowView` 增权威语义 —— `name && (opts?.authoritative || !view.name)` 才写入：**引擎下发值覆盖占位名**，非权威源（入参 `input.name` / 兜底串）仍只补位、绝不反向冲掉真名。后台账本/徽标登记标题（`bg.register`）在覆盖之后执行，与卡标题同源。
- **历史卡不追溯**：旧卡占位名已随 `tool.upsert` 落库，仅**新跑**的 run 显示真名。

### 3.2 卡说明按需揭示（双端，`MessageItem.tsx` / `TurnParts.tsx`）

- 说明（`wf.description`）**不常驻卡面**：统计行右端 ⓘ 触发器（`aria-label` 走 `workflowDescLabel`），点按在行下方就地展开说明条、再点收起；揭示条渲染在限高滚动内容区**之外**（`max-h-[440px]` / `max-h-[380px]` 滚动区内会被裁掉）。
- 揭示态是「看一眼就关」的瞬态 UI ⇒ 组件本地 `useState`（不进跨卸载持久化的展开偏好 store，契约 306 精神）；触发器带 `aria-expanded` / `aria-controls`（指向揭示条 `wf-desc-<msgId>`）。
- 统计行**兼任触发器宿主**：`hasMetaRow = hasUsageStats || !!descText`，任一在场即渲染该行、皆无时不空占一行；底缘扫描线门禁（契约 300）的 `hasBottomContent` 与之同源（`open || hasPhases || hasMetaRow`）。

> ⚠️ **2026-12-23 更正（以最新代码为准）**：ⓘ 触发器已上提至卡头（折叠箭头左侧，与卡头折叠按钮互为兄弟节点，见 §4.319.10 与契约 387），不再挂在统计行内；统计行显隐改由 `hasWorkflowMetaRow`（纯真实读数：tokens / toolUses / durationMs / liveElapsedMs 任一 > 0）决定，零读数整行不渲染。2026-12-23 起统计行去掉 `bg-bg-canvas/30` 暗底夹层并上移至失败原因块上方，详见 §4.319.21。
- 边界：空白串按缺席处理（`wf?.description?.trim() || undefined` —— 判空与显示共用同一 trim 结果）；无说明时触发器整块不渲染（不空占位）。手机端热区 28px（`h-7`，契约 296/346）并触发轻触感（契约 176）。
- i18n `workflowDescLabel` 四处齐备（桌面 `misc.ts` 中英 + 手机 `zh` / `en` / `types`，契约 206）。

## 4. 关键文件

| 文件 | 改动 |
|---|---|
| `src/main/engine/claude/ClaudeAdapter.ts` | `handleWorkflowTaskStarted` 标记权威源；`ensureWorkflowView` 增 `authoritative` 覆盖语义 |
| `src/main/engine/claude/ClaudeAdapter.test.ts` | 3 条回归锚点（真实形态覆盖 / 不吃掉入参真名 / 缺名保留既有名） |
| `src/renderer/src/components/MessageItem.tsx` | 桌面 ⓘ 触发器 + 揭示条 + `hasMetaRow` 门禁拆分 |
| `mobile/src/components/TurnParts.tsx` | 手机端同构（28px 热区 + 轻触感） |
| `src/renderer/src/components/MessageItem.workflowCard.test.tsx`、`mobile/src/components/TurnParts.workflowCard.test.tsx` | 双端各 3 条锚点（揭示 / 无说明不渲染 / 纯空白缺席） |
| `src/renderer/src/i18n/domains/misc.ts`、`mobile/src/i18n/{zh,en,types}.ts` | `workflowDescLabel` 四处齐备 |
| `docs/agents/engine.md`、`docs/agents/ui.md` | 契约 386 / 387 |

## 5. 验证

- 标题侧：`ClaudeAdapter.test.ts` **459 例全绿**；3 条锚点逐条变异自检「能红」（还原旧实现即报 `Received: "Workflow"`，与报障现象逐字一致）；对抗审核子代理复核 **阻断 0 / 主要 0**（核实 `ensureWorkflowView` 全部调用点、空串边界、并发 workflow 按 `tool_use_id` 隔离、账本登记时序、双端投影链路）。
- 说明侧：双端各 3 条锚点全部变异自检能红（摘掉触发器 → 触发器缺失断言红；说明改回常驻 → 「不得常驻」断言红；去掉 `trim` → 纯空白断言红）；聚焦用例 **60 例全绿**（双端 workflow 卡 + 执行过程模态 + 共享展开态 + `test/i18nParity.test.ts` 零 drift）。
- `npm run typecheck` 本改动面零错误；`hooks-guard` / `agents-md` / `ui-guard` 通过。

## 6. 待用户实测

真机渲染未跑。最小复现：

1. 打开任一 claude / dsh 会话里的 workflow 卡（**历史卡说明即时生效** —— description 本就在库中）。
2. 期望：统计行右端出现 ⓘ；点按 → 说明条在统计行下方就地展开；再点 → 收起；**展开前卡面看不到说明正文**。
3. 反向确认：无 description 的卡（约 5%）ⓘ 完全不出现、不空占位。
4. 标题真名：重启应用后**新跑**一次动态工作流，卡头应显示脚本 `meta.name` 真名（如 `upstream-borrow-scan`）而非 "Workflow"；左侧后台徽标同源。


# 4.319.9 输入框上方动态工作流横条（WorkflowRail）与视口快速定位（多工作流选举 · 暂停/恢复态识别 · 点击平滑回贴定位与 search-flash 高亮 · 双端 TopRails 同构集成 · 契约 80）

## 1. 背景与诉求

用户提问：「workflow有必要在输入框上面做个rail吗？有时候workflow下面还有正文输出，有时候多个workflow，不好找位置。显示workflow基本运行状态总览，右侧加个按钮点击则跳转到该workflow滚动位置，但要考虑workflow暂停恢复的场景，可以看linux cyberslots这个对话日志，有多个workflow还有暂停和恢复。怎么设计交互和样式呢」。

排查真实会话日志（`linux cyberslots`，会话 id `d94f9b0e-093b-488e-830f-cccf71d8388b`，共 688 条消息）实证以下典型痛点：
1. **长周期与万字输出挤占视口**：单次主调研 Workflow 包含 166 个子代理、耗时长达 6.2 小时；完成后紧随几十次 Bash 执行与万字架构报告输出，Workflow 卡片被顶至视口数十屏甚至上百屏之外，输入框上方完全丧失运行态与完成态感知；
2. **多回合存在多个 Workflow**：单会话累计出现 7 场 Workflow（Turn 1 8 agents 报 canceled、Turn 2 24 agents 报 canceled、Turn 3 160 agents 因用户提问断开、Turn 5 继续断点续跑终成 166 agents completed、Turn 14~16 另启实施 P0 与并行工作流），消息流中难以快速寻回与辨识各场次；
3. **暂停、中断与断点续跑现场回溯**：工作流常因用户提问打断、关机重启或错误中断挂起；处于中断或暂停态时，用户迫切需要一键跳回现场卡片定位卡在哪个 Phase、哪个 Agent。

## 2. 判据结论

属**新增功能与交互体验升级**（长周期多子代理工作流状态全局感知与视口定位闭环收口）。

## 3. 落地细节

### 3.1 跨端纯状态模型与自动选举（`src/shared/workflowRailState.ts`）
- 提取纯状态计算函数 `computeWorkflowRailState(messages)`，过滤 `toolKind === 'workflow' || toolName.toLowerCase() === 'workflow'` 工具调用并提取元数据（`messageId` / `name` / `status` / `agentsTotal` / `agentsDone` / `phaseCount` / `elapsedTimeMs`）。
- **多工作流优先级选举**：`in_progress`（0，运行态优先）> `pending`（1，排队中）> `canceled`（2，暂停/中断态）> `completed`（3，完成态）> 其他（4）；同优先级按最近活动时间倒序排序，自动将最活跃的 Workflow 选为当前聚焦点，杜绝多 Workflow 并存时 TopRails 堆叠撑破。
- **发布订阅模式**：提供 `subscribeWorkflowRailState(sessionId, listener)` 与 `clearWorkflowRailState()`，解耦组件生命周期与外部数据更新。

### 3.2 桌面端 TopRails 集成（`WorkflowRail.tsx` / `Composer.tsx` · 契约 80）
- **层级顺序列位**：在 `Composer.tsx` 的 `TopRails` 体系中挂载，严格依序排列在 `RaceStatusPill`（赛马状态）之后、`TowerRail`（塔编排状态）之前（契约 80 规范）。
- **空壳守卫**：会话内无任何 Workflow 时 `useWorkflowRailState` 严格返回 `null`，整卡不渲染，不留 1px 边框残边。外层继承 `mx-6`（720px 同宽对齐），底边 `-mb-px` 与主输入框顶边无缝咬合。
- **单行微排版与状态指示**：
  - 运行态：强调色文本 + 旋转 `BrandSpinner`（品牌星芒脉冲）；
  - 暂停/中断态：警告色文本 + 琥珀色 `PauseCircle`（定格警告）；
  - 完成态：翠绿色文本 + 成功对勾微标。
- **多工作流切换器**：会话存在多场 Workflow 时，标题旁显示微型 `[N/M ▾]` 切换胶囊，点击弹出轻量浮层菜单列出所有工作流（阶段数、完成率、状态标签），支持自由切换当前 Rail 聚焦点或直接点击定位。
- **一键定位现场**：右侧定位按钮（`⤢` / ArrowUpRight），点击提取对应 `messageId` 的 DOM 节点（`[data-message-id="..."]`），执行 `el.scrollIntoView({ block: 'center', behavior: 'smooth' })`；关键细节：调用 `stick.interrupt()`（契约 221）打断贴底跟随，防止流式输出将视口拉回底部；给卡片挂载 `search-flash` 类提供 1.5s 柔和高光脉冲。

### 3.3 移动端同构横条（`WorkflowRailPill.tsx` / `SessionPage.tsx`）
- 移动端 `SessionPage.tsx` 的 `railsVis` 容器接入 `WorkflowRailPill`，列位在 `MobileRaceStatusPill` 之后。
- 采用移动端单行紧凑布局（`py-2 px-3`），触屏点按标题切换胶囊时呼起应用内统一 `ConfirmDialog` 弹层（契约 127，彻底消除系统原生 `prompt`），列表展示全部工作流供选择与跳转。
- 定位操作同样调用平滑居中滚动与高光闪烁，双端交互体验与状态机 100% 同构。

## 4. 关键文件

| 文件 | 改动 |
|---|---|
| `src/shared/workflowRailState.ts` | 共享工作流 Rail 状态提取、优先级自动选举与变更订阅 |
| `src/renderer/src/components/WorkflowRail.tsx` | 桌面端 TopRails 工作流横条组件（状态指示、多工作流下拉切换、定位跳转） |
| `src/renderer/src/components/Composer.tsx` | TopRails 挂载 `WorkflowRail`，空壳守卫与契约 80 层级顺序集成 |
| `mobile/src/components/WorkflowRailPill.tsx` | 移动端紧凑横条组件（ConfirmDialog 多工作流切换、定位跳转） |
| `mobile/src/pages/SessionPage.tsx` | 移动端 rails 容器挂载 `WorkflowRailPill` 与可见性门控 |
| `docs/agents/race.md` | 契约 80 更新：补充 TopRails 中 `动态工作流（Workflow）状态` 垂直层级位置 |

## 5. 验证

- `npm run typecheck` 三配置（node / web / mobile，含 hooks-guard / check-reuse / ui-guard / agents-md / notes-guard）零错误全通过；
- `ui-guard` 守卫验证：彻底根除原生 `window.prompt()`（U3 原生弹层违规 0 处）；
- `agents-md` 契约校验：契约 80 更新后 `node scripts/agents-md.mjs sync && node scripts/agents-md.mjs check` 387 条契约校验通过；
- `npm run scope:check` 通过。

## 6. 待用户实测

桌面与移动端开发服务器启动：
```bash
npm run dev
# 移动端
cd mobile && npm run dev
```

1. 打开一个包含 Claude Code / DSH 动态工作流（如 `linux cyberslots`）的会话。
2. 期望：输入框上方正确浮现 Workflow 状态横条：
   - 运行中显示 BrandSpinner 脉冲与实时进度 `N/M` 及耗时；
   - 中断/暂停显示琥珀色 Pause 警告标；
   - 完成显示绿色对勾与总完成数。
3. 多个工作流时点击标题旁 `[N/M ▾]` 展开切换菜单，点击可切换当前聚焦项；
4. 点击右侧定位按钮（`⤢`），页面平滑滚动并将对应 Workflow 卡片居中高亮闪烁，且不被在途消息打断拉回底部；
5. 无 Workflow 的普通会话输入框上方不渲染任何空卡与残余边框。

---

# 4.319.10 动态工作流卡阶段与子代理视觉层级收敛与元数据对齐（符号形意分离 · 1px 树形微导轨 · 滚动条槽位恒定防抖 · 次行元数据两段分流 · 模型全称动态放宽 · 卡头控制流收口 · 契约 96 / 375 / 381）

## 1. 背景与诉求

用户在真机深度实测动态工作流卡片（包含 20+ 阶段与子代理的长时间调研编排任务）时，连续反馈一系列关键排版与交互体验痛点：
1. **阶段（Step）与子代理（Subagent）混淆**：「展开态不好区分 step 行，和 subagent 行太接近了；折叠态看不出哪个 step 在运行」；
2. **次行耗时水平跳动与模型名错位**：「运行完成的，时间就跑到居左了，运作中是在右边，怎么设计对齐一下呢」「模型不对齐吗」；
3. **右侧空间利用率**：「时间可以再往右推，和放大按钮右侧对齐？给左侧腾些空间出来？」；
4. **卡头控制流割裂**：「标题卡，info 按钮不应该在折叠按钮右侧吧」；
5. **视觉过度设计纠偏与层级倒挂**：「现在的样式太夸张了，step 比 subagent 还靠右；不需要整个 step 行标记颜色吧，有右侧 loading 就够了，边框也可以去掉？步骤文字 tag 可以用图标替换还是去掉？怎么适度设计」；
6. **已完赛模型名被无谓截断**：「结束的 subagent，模型名的空间就可以充足一些，比如编号 10 的」；
7. **动态滚动条挤占导致内容横向抖动**：「展开 workflow 出现滚动条导致 0/4 那个会左移」。

## 2. 判据结论

属**功能设计遗漏补齐与视觉排版层级收口**（原实现仅规划了基础数据映射与平铺呈现，未规划窄屏下复杂状态与长命令流的动态空间分流、滚动条恒定槽位、卡头操作规范与形意分离设计）。

## 3. 落地细节

### 3.1 适度设计（方案 B）：符号形意分离 + 1px 树形微导轨
- **符号形意彻底分离**：阶段行（Step）作为折叠容器，左侧 14px 插槽**独占 Chevron 折叠箭头（`>` / `v`）**，确立其容器属性；在途态随动高亮为品牌金色（`text-accent`），右侧计数胶囊呈现错峰公转的 `BrandSpinner`（`🌀 N/M`）；子代理行左侧 14px 插槽**独占任务进程状态圆圈（`BrandSpinner` / `CircleCheck` / `CircleAlert` / `Circle`）**。杜绝将同一枚 BrandSpinner 同时放在阶段与子项行首造成的“双胞胎任务”认知混淆。
- **1px 树形微导轨线（Micro Guideline）**：展开的子代理列表挂载 `ml-[6px] border-l border-line/40 pl-2`。导轨中轴精准落在 $x = 7.0\text{px}$，正好与上方 14px 箭头插槽的物理中心笔直同轴垂下；以极其轻量的 8px 微内缩清晰确立父子从属关系（不再使用早期吃掉 28px 宽度的多层粗导轨），彻底消除“Step 反向缩进比子项还靠右”的层级倒挂。
- **去嵌套框与多余 Tag 噪音（契约 2）**：移除阶段行的外边框与整行大黄底，移除机械重复的 `[步骤 N]` 文本药丸，为阶段名腾出 50px 空间；阶段顶部赋予 `pt-2` 自然呼吸留白。

### 3.2 子代理次行元数据两段分流（`justify-between`）与模型名放宽
- **两段式弹性分流**：次行采用 `justify-between`，左侧承载执行上下文（`min-w-0 flex-1 truncate`），右侧承载数字度量指标（`shrink-0 flex items-center gap-1.5 tabular-nums`）；耗时声明 `text-right min-w-[32px]`，恒定锚定在行最右缘（与首行放大按钮 `⤢` 垂直同轴，距离右边距仅 8px）。彻底根除此前因在途命令存在与否导致的时间在中间与右侧水平跳动。
- **模型名首列固定基准**：模型名标签固定为次行第 1 列，随后才是动态在途工具命令（`lastToolSummary`），消除模型名在已完成态与运行态间前后错位。
- **完赛模型名动态放宽**：无在途命令挤占时，模型名最大宽度由 `max-w-[110px]` 动态放宽至 `max-w-[190px]`，完整展示全称（如 `wb/g:deepseek-flash`）不再产生截断省略号；在途有命令时自动收缩至 `max-w-[110px]` 保障命令展示。

### 3.3 卡头控制流顺序修正
- 调整卡头 DOM 顺序为：`左侧主体点击区（flex-1，标题+胶囊+状态）` → `[ⓘ] 说明触发器（辅助区）` → `[v] 折叠手柄（最右端锚点）`。
- 确保折叠手柄恒居行末（Terminal Action），消除“折叠箭头被夹在中间”的交互割裂与误触风险；折叠手柄挂载 `aria-hidden="true" tabIndex={-1}`，避免无障碍重复报读与焦点冗余。

### 3.4 滚动条槽位恒定防抖（契约 96）
- 内容区滚动容器（`max-h-[380px]` / `max-h-[440px]`）挂载 `.scrollbar-stable` 与 `style={{ scrollbarGutter: 'stable' }}`，改用 `overflow-y-auto`；
- 常驻预留右侧滚动条槽位，搭配 `pl-3 pr-2` 对称呼吸留白补偿；从物理上彻底根除展开大量子代理生成垂直滚动条时引发的右侧计数胶囊、耗时等指标横向左移跳跃。

## 4. 关键文件与改动

| 文件 | 改动 |
|---|---|
| `mobile/src/components/TurnParts.tsx` | 阶段行符号形意分离、微导轨线、次行两段分流、模型名动态放宽、卡头手柄归位、滚动条恒定防抖 |
| `src/renderer/src/components/MessageItem.tsx` | 桌面端双端同构对齐（形意分离、卡头手柄归位、次行对齐、滚动条防抖） |
| `mobile/src/i18n/{types,zh,en}.ts` | 补充 `workflowStep` 多语言键（契约 206） |
| `src/renderer/src/i18n/domains/misc.ts` | 桌面端同步补充 `workflowStep` |
| `mobile/src/components/TurnParts.workflowCard.test.tsx` | 追加方案 B 导轨对齐、运行态指示、次行分流、模型名宽裕度、卡头顺序与滚动条防抖断言 |
| `src/renderer/src/components/MessageItem.workflowCard.test.tsx` | 桌面端对偶测试套件更新 |
| `docs/agents/mobile.md` | 契约 375 更新（固化方案 B 微导轨、符号形意分离、去嵌套框与防抖规范） |

## 5. 验证

- **单元测试全绿**：`vitest run mobile/src/components/TurnParts.workflowCard.test.tsx src/renderer/src/components/MessageItem.workflowCard.test.tsx src/renderer/src/components/WorkflowCard.execModal.test.tsx test/i18nParity.test.ts`（**4 套件 62 测试 100% PASS**）；
- **全端类型检查**：`npm run typecheck`（Node + Web + Mobile + 全部 AST 守卫 0 错误）；
- **契约同步**：`node scripts/agents-md.mjs sync && node scripts/agents-md.mjs check` 411 条契约校验通过。

## 6. 待用户实测

1. **观察阶段与子项层级**：打开多阶段工作流，展开后阶段左侧为金色/中性折叠箭头，子代理呈进程圆圈，并沿 1px 半透明微导轨整齐垂挂，无大框无大色块；
2. **观察次行与时间对齐**：已完赛子代理模型全称完整显示（不截断），耗时数字与首行放大按钮右缘严格垂直对齐；
3. **观察卡头手柄**：卡头最右端为折叠手柄，`ⓘ` 位于其左侧；
4. **观察展开防抖**：展开/折叠包含大量子代理的阶段时，右侧计数胶囊不发生任何横向位移。

---

# 4.319.11 失败卡原因可达与状态语义单一真源（P0/P1 + 三项遗留收口 · 契约 432–434）

## 1. 背景与诉求

用户先问「总看到空的 workflow 卡，是识别错误吗」，再要求「从用户交互与界面角度详说失败 workflow 卡」。核对本机消息库（51 张 workflow 卡 / 5 张失败）确认三类缺口：

1. **失败原因不可达** —— 适配层把 `<tool_use_error>` 原文与内部兜底串写进 `WorkflowRunView.error`，主进程投影原样保留，但双端渲染层 `grep wf?.error` **0 处**；0 成员失败卡的卡体仍是「等待子代理…」；`workflowNoAgentsFailed` 双端 4 个字典齐备却零引用。
2. **状态语义四处分叉** —— 桌面 `getRailTone` 无 `failed` 分支（落 default → 转圈 + 金色计数）；移动抽屉 `failed` 落 `workflowDone`（绿色「已完成」）；桌面大窗与清单落「已中断」；`proposed` 落「已完成」。
3. **消息状态与聚合视图分叉** —— `turn.ended(aborted)` 只把 `msg.status` 收成 canceled，`content.workflow.status` 仍停在 `in_progress`；Rail 读视图状态，而 `in_progress` 在选举里优先级最高 → 旧卡永久抢占 Rail（真实会话的 `ctxmenu-review-v2` 停在 09:03，之后 20/20、11/11 两场完成都看不见）。

判据：属**功能设计遗漏**（只规划了运行态卡面与单点状态判断，未规划失败态信息架构、状态语义单一真源与中止回合的视图收口）。

## 2. 落地细节

### 2.1 共享件（新增，纯 TS）

| 文件 | 职责 |
|---|---|
| `src/shared/workflowStatus.ts` | `ToolCallStatus` → tone / 徽标键 / 空态键 / 在途判据；`satisfies Record<ToolCallStatus,…>` 六值编译期穷举；运行期对未知词（含原型链键）保守兜底 |
| `src/shared/workflowFailure.ts` | 失败视图模型：清洗（`<tool_use_error>` 包裹与半截标签、CRLF、行尾空白、空行收敛，不截断）、内部兜底串归一、error→summary 回落、同文去重、卡头意图 `reason/card/none` |
| `src/shared/workflowMembers.ts` | 成员总数与「实际渲染阶段数」归一：`agentsTotal` 与阶段和取大；0 成员时预建空阶段不计入阶段数 |
| `src/shared/workflowCardState.ts`（扩展） | `reasonOpen` + `toggleWorkflowCardHeader` / `isWorkflowHeaderExpanded`：卡头点击的唯一迁移 |

依赖方向：共享件只依赖 `src/shared/types.ts`；端内只做 tone→className 样式表、`t(共享键)` 与 JSX，不再写状态三元或清洗正则。

### 2.2 双端卡面（P0）

- 失败原因块位于卡头与内容区之间、在内容滚动容器之外，0 成员与有成员共用；默认 `line-clamp-2`，可展开全文（限高滚动）、可复制清洗后全文（桌面 `useCopyFeedback`、移动同源 + 触觉）。

> ⚠️ **2026-12-23 更正（以最新代码为准）**：失败原因块已下移至「统计行、说明揭示条」之后（仍在限高内容滚动容器之外、不随卡级 `open` 消失），并按 `failure.text` 分级：有真实正文时为内缩纯左细红线 `border-l-2 border-err/50`（无红底，保留微标/展开/复制与默认 `line-clamp-2`）；无正文（`failure.text === ''`）时改为单行小红 `CircleAlert` + 兜底句（无大写标题、无左细线、无按钮），下方紧邻中性空态句。另 `headerIntent` 精确分流为 `memberCount > 0 || summaryText !== ''` → `'card'`（翻 step 列表与底部摘要）、仅 0 成员且无独立摘要但有原因 → `'reason'`（翻原因全文）、皆无 → `'none'`（卡头禁用、无箭头）。详见 §4.319.21。
- 空态按生命周期分流：运行态「等待子代理…」；失败 `workflowNoAgentsFailed`；取消/完成中性句「本次未产生任何子代理。」。
- 0 成员且无任何原因文本时卡头禁用、不渲染折叠箭头；有原因时卡头翻原因全文。箭头方向跟随「生效展开态」（契约 385）。

### 2.3 Rail / 大窗 / 抽屉（P1）

- 删除桌面本地 `getRailTone`；桌面行条 / 大窗顶栏 / 全部工作流清单与移动行条 / 抽屉 / 清单统一走 `workflowStatusTone` + `workflowStatusLabelKey`。
- 失败态：红色 ∞、红色计数、徽标「失败」；不再转圈、不再「已完成」/「已中断」。
- `proposed` 统一显示「排队中」；取消保持既有琥珀口径。

### 2.4 三项遗留收口

1. 失败空态句改中性「工作流未启动任何子代理。」，消除缺原因时「查看上方原因」与「引擎未提供失败原因」并存的自相矛盾。
2. 摘要对**所有状态**统一清洗：纯空白摘要不再渲染「只有结果标题」的空块；非失败 0 成员且无摘要时卡头同样禁用。
3. `messageFold.settleWorkflowViewOnAbort`：中止回合时同步把 `content.workflow.status` 与在途成员收口为 canceled，并重算 `agentsDone`；Rail 读侧兜底历史数据（消息已终态而视图仍 `in_progress` 时以消息状态为准），后台 run 不受影响（run 期间消息状态恒为在途）。

## 3. 关键文件

| 文件 | 改动 |
|---|---|
| `src/shared/workflowStatus.ts` / `.test.ts` | 新建：状态语义单一真源 |
| `src/shared/workflowFailure.ts` / `.test.ts` | 新建：失败视图模型 |
| `src/shared/workflowMembers.ts` / `.test.ts` | 新建：成员与阶段读数归一 |
| `src/shared/workflowCardState.ts` / `.test.ts` | 卡头唯一迁移 + `reasonOpen` |
| `src/shared/workflowRailState.ts` / `.test.ts` | 终态选举取最新 + 读侧兜底 |
| `src/shared/messageFold.ts` / `.test.ts` | 中止回合视图同步收口 |
| `src/renderer/src/components/MessageItem.tsx` | 失败原因块 / 空态分流 / 卡头意图 / tone 样式表 |
| `mobile/src/components/TurnParts.tsx` | 同上（移动口径 + 触觉） |
| `src/renderer/src/components/WorkflowRail.tsx` | 删除 `getRailTone`，tone / 徽标共享 |
| `mobile/src/components/WorkflowRailPill.tsx` | 同上 |
| 双端 i18n | 新增 4 键 + 失败空态句中性化 |

## 4. 验证

- 定向 11 文件 / **173 例全绿**（shared 6 个测试文件 + 双端卡片 + 双端 rail + `i18nParity`）；
- `npm run typecheck`（node / web / mobile + hooks-guard / check-reuse / ui-guard / agents-md / notes / test-policy）**exit 0 / 0 error**；
- 变异自检：把 tone/徽标/空态映射还原、摘要不清洗、折叠只改 `msg.status`、去掉 Rail 读侧兜底 → **6 条锚点必红**；
- 未跑全量（契约 417）。

## 5. 待用户实测

1. 打开含失败工作流的会话：0 成员失败卡应显示「失败原因」块（含清洗后原文），不再出现「等待子代理…」；无原因时显示「引擎未提供失败原因」；
2. 输入框上方 Rail：失败工作流为红色 ∞ + 红色计数 +「失败」，不转圈；历史分叉卡不再抢占选举；
3. 移动端抽屉：失败徽标为「失败」红色，不再是「已完成」；
4. 完成态卡：纯空白摘要不再出现空块；0 成员终态卡卡头不可点、无折叠箭头。

---

# 4.319.12 Workflow 卡说明展开贴底同帧补偿（ⓘ 揭示不再产生「job_output 下坠 → 整页上移」双跳 · 双端同构）

> ⚠️ **2026-10-22 更正（以最新代码为准）**：本节描述的 `rememberDescScrollPin` + `scrollTop = scrollHeight` 补偿**已不在代码中** —— 桌面端 2026-10-21 因「绝对写底部在贴底误判时会强制跳底」整体删除（回归纯 CSS 原地下推），手机端从未落地。现行实现是 §4.319.16 的**距底量钉底**（同帧 + 过渡窗口逐帧、贴底才钉、离底零写入），本节仅作历史决策记录保留。

## 1. 背景与诉求

用户附手机端 Workflow 卡截图报障：「workflow 卡的 info 按钮，点击后会展开 info 段。但是展开的过程，会先把最底下的 job_output 顶到视窗下，然后页面再上移，job_output 回到原位。观感就是页面往下又往上，体验不好」。

## 2. 判据结论

属**功能设计遗漏补齐（交互体验收口）**：契约 387 只规划了说明按需揭示的内容显隐与渲染位置，未规划揭示条插入滚动内容后与「贴底跟随」的帧内协作。父级 `ResizeObserver` 在提交后补 `scrollTop`，部分 WebView / 帧时序下中间态会先被绘制，形成可见双跳。

## 3. 落地细节

### 3.1 点击瞬间采样贴底态
- 双端 `WorkflowCard` 的 ⓘ 点击处理先调用 `rememberDescScrollPin(e.currentTarget)`，再翻转 `descOpen`。
- 优先经 `[data-chat-scroll]` / `[data-session-scroll]` 定位消息滚动容器；大窗、抽屉等非主消息流场景回退向上查找 `overflow-y: auto | scroll` 的祖先。
- 仅当 `scrollHeight - scrollTop - clientHeight <= 80` 时保存补偿目标，与两端贴底跟随的 near-bottom 口径一致；离底阅读时展开 / 收起说明均不写滚动位置。

### 3.2 layout effect 在绘制前补到新底部
- 新增 `useLayoutEffect([descOpen])`：消费点击时保存的滚动容器，在说明条 DOM 提交后、浏览器绘制前执行 `scrollTop = scrollHeight`。
- 该补偿与父级 `ResizeObserver` 的后续贴底解耦，因此即使 RO 晚到下一帧，中间态也不会被绘制；下方 `job_output` 在说明条出现时保持原位。
- 补偿一次性消费，不在流式更新或用户滚动时重复触发。

### 3.3 双端容器标记
- 桌面消息滚动容器既有 `data-chat-scroll` 直接复用。
- 手机 `mobile/src/pages/SessionPage.tsx` 的消息滚动容器补 `data-session-scroll`，供卡片不依赖易漂移的样式类定位。
- 滚动容器已断开时 `isConnected` 守卫跳过，避免切会话 / 卸载后写旧节点。

## 4. 关键文件与改动

| 文件 | 改动 |
|---|---|
| `src/renderer/src/components/MessageItem.tsx` | 桌面 `WorkflowCard`：ⓘ 点击采样贴底滚动容器 + `useLayoutEffect` 同帧补底 |
| `mobile/src/components/TurnParts.tsx` | 手机 `WorkflowCard`：同构实现（含 overflow 祖先回退） |
| `mobile/src/pages/SessionPage.tsx` | 消息滚动容器补 `data-session-scroll` 稳定标记 |
| `src/renderer/src/components/MessageItem.workflowCard.test.tsx` | 新增贴底同帧补偿与离底不干预回归用例 |
| `mobile/src/components/TurnParts.workflowCard.test.tsx` | 手机端对偶回归用例 |

## 5. 验证

- `npx vitest run src/renderer/src/components/MessageItem.workflowCard.test.tsx mobile/src/components/TurnParts.workflowCard.test.tsx`：**2 套件 / 41 例全绿**。
- `npm run typecheck:web`、`npm run typecheck:mobile` 通过。
- 回归用例同时覆盖「贴底时展开后 `scrollTop` 同步到新底部」与「离底时点击不抢视线」。
- 未跑全量测试（契约 417）。

## 6. 待用户实测

1. 手机端保持消息列表贴底，点击 Workflow 卡 ⓘ：说明条出现时下方 job_output 不应先被顶出视口再弹回。
2. 上滑离开底部后点击 ⓘ：说明条只就地展开 / 收起，视口不被强制拽回底部。
3. 桌面端与手机端行为一致；大窗内点击 ⓘ 不产生滚动跳动。

---

# 4.319.13 ListAgents 归位为工具行 · 连续活动分组 · 快照重复压缩（一次性查询不再成卡 · 分组按连续活动 · 同签名 ×N · 契约 351 / 431）

## 1. 背景与诉求

用户连续两次附手机端截图追问：

1. 「总看到有这种空的 workflow 卡，是识别错误吗」——截图里是一张 `协作网络 · 0 子代理 · 0 对等会话 / 暂无成员` 的空卡，下方是 `∞ open-source-agent-borrow-sweep (10) 4/5` 的工作流行条。
2. 「这不就是工具调用命令的执行结果吗，为什么要单独输出到正文」——同一张卡在执行流里夹在 `Ran 3 commands` 与 `Ran 18 commands` 之间。

核对本机消息库（会话 `289b61f2…`「shadow git优化」）：

- 09:10:07 的一次 `ListAgents` 返回 `No reachable agents — no other Claude session is running on this machine right now`；卡片据此渲染 0/0 与「暂无成员」，**引擎给出的原因被丢弃**。
- 两端 `ToolCallItem` / `ToolStandalone` 对 `ListAgents` early-return `TeamRosterCard`，**工具行整个消失**，卡片成为正文兄弟节点；空查询也占一张完整卡。
- `buildStream` 按 `toolKind` 切 shell / explore，`other` 永不入组；卡片把连续命令切成 `Ran 3 commands` / 卡片 / `Ran 18 commands` 三段。
- 频率实测：本会话 `ListAgents` 13 次，其中 10 次挤在 3 分钟内；全库 12 个会话共 41 次。卡片形态会连续刷屏。

判据结论：**功能设计遗漏**——把「一次性查询」抬成了「有生命周期的产物卡」，且工具结果脱离了自己的工具行独立成块。与既定的「卡 = 产物 / 行 = 动作」分层相冲。

## 2. 目标与分层

| 层 | 判据 | 形态 | 例子 |
|---|---|---|---|
| 卡 | 有生命周期、可下钻、用户会回来 | 卡头 + 分阶段内容 | Workflow、Task、Review、Edit、Monitor、Compaction、SkillProposal |
| 行 | 一次性动作/查询，结果是载荷 | 单行 + 原地展开 | Bash、grep、ListAgents、SendMessage、MCP |
| 面板 | 会话级持续状态，跨回合存在 | TopRails 行条 + 抽屉 | Goal、Race、Workflow Rail、后台任务 |

一句话：**能被「完成」的东西才配卡；只是「发生过」的东西只配行。**

## 3. 落地

### 3.1 单一真源 `src/shared/toolPresentation.ts`（新增）

- `toolPresentationOf(msg)`：固定顺序 `monitor → workflow → review → skillProposal → compact → task → edit → shell → line`，双载体（桌面 `content.*` / 手机顶层投影）全认；两端 dispatch 只剩 `switch` 映射。
- `joinsActivityGroup(msg)`：只有 `shell | line` 入组；后台跨回合工具（顶层 `background` / `content.background`）与带图工具（`content.images`）额外否决——前者会让整组永久 active、后者会把缩略图吞进组摘要。
- `activityCategoryOf` / `summarizeActivity` / `formatActivitySummary` / `activityLeadKind`：类别（command / read / search / fetch / agent / other）、计数与英文摘要（单复数、混合、agent-only）统一在这里；thinking 行不计入类别。
- `assertNever(value: never)`：两端 switch 显式 `case 'line'` 后调用；新增 presentation 而某端漏接线 → **typecheck 直接报错**，不再静默降级成工具行。

### 3.2 ListAgents 归位工具行

- 删除两端 `TeamRosterCard` / `RosterRow` / `rosterStateColor` / `isTeamRosterTool` 与 9 个 roster 专用 i18n 键。
- 行标签：`Listed N agents · M peers`（`agentMessageView` 产出；空花名册也出 0/0 计数）。
- 展开：引擎原文花名册（`agentMessageDetail` 回退原文），不再有「暂无成员」空态。
- 空查询：header 命中即返回 roster（`parseAgentRoster` 允许 0 小节，原因落 `rawLines`），行出 `0 agents · 0 peers`、展开出原因；无 header 的裸文本保持 `Listed` + 原文回退，不揣造计数。
- 手机端 `detailDeferred`：展开前经 `useMessageBody` 取回；取回失败显示 `toolBodyUnavailable` 占位并可再次点按重试。

### 3.3 连续活动分组

- `buildStream` 不再按 `toolKind` 分 shell / explore：连续的「非产物工具」共用一个活动组（含 ListAgents / SendMessage / MCP），紧邻思考回拉组头。
- 产物卡、后台工具、带图工具**打断**分组，保持顶层可见。
- 完成态摘要按类别计数：`Ran 18 commands · 3 files · 1 search · 1 agent query`；只有 agent 时 `1 agent query`，只有 other 时 `2 tools`。
- 单条 line 工具（agent / other）不套 `1 agent query` 摘要，直接出带计数的行；纯快照单行组直接出 `Listed … ×N`。

### 3.4 同签名快照压缩

- `snapshotSignature(msg)`：仅终态（completed / failed / canceled）的 `ListAgents`；按解析后的稳定结构签名（`sessionRef` + 成员 `name/ref/mode/state` + `rawLines` + `extras` + status），**忽略 age**；解析失败回退规范化原文；正文缺失 / 非终态返回 `undefined`。
- `collapseSnapshotRuns(entries)`：只压**相邻**同签名行；思考或其它工具会打断；每行携带全部被折叠条目与 `repeat`。
- 渲染：行尾 `×N`，展开逐条 `ToolLine`（每条可独立展开原文）；`repeat === 1` 不引入额外层级。

### 3.5 门禁与契约

- 12 个共享符号登记进 `scripts/check-reuse.mjs` 的 `REPEAT_DENYLIST`，并补 3 条 selftest 反例（函数声明 / 箭头常量 / 泛型函数）；端内再抄一份会被拦。
- 契约 351 改写为「活动组内的工具行 + 原地展开花名册；不得单独成卡」；新增契约 431「工具结果归属分层（卡 / 行 / 面板；工具结果不得作为正文兄弟块）」；`node scripts/agents-md.mjs sync` 重生索引。

## 4. 关键文件

| 文件 | 改动 |
|---|---|
| `src/shared/toolPresentation.ts`（新增） | 呈现分类 / 入组资格 / 类别计数 / 摘要 / lead kind / 穷尽性守卫 |
| `src/shared/turnFold.ts` | `buildStream` 连续活动分组；`parseAgentRoster` header-only；`snapshotSignature` / `collapseSnapshotRuns`；删除 `gkind` |
| `src/renderer/src/components/MessageItem.tsx` | 删除花名册卡与早退；`ToolCallItem` switch；`ToolLine` 支持 `repeat`；`SnapshotRun` |
| `src/renderer/src/components/MessageList.tsx` | `ToolGroup` 类别摘要、按 rows 开窗、逐条分派、`CollapsedRows` |
| `src/renderer/src/components/SubagentTranscript.tsx` | 删除本地摘要，统一共享摘要与 presentation 分派 |
| `mobile/src/components/TurnParts.tsx` | 手机同构：删除花名册卡、`ToolStandalone` switch、`ActivityGroup` / `ActivityWindow` / `ToolRow` / `SnapshotRun` |
| `mobile/src/components/StreamItems.tsx` | memo 比较去掉 `gkind`，保留 id + entries 长度 + 逐条身份 |
| `mobile/src/components/MessageBubble.tsx` | 兜底分支注释：不可达、非呈现真源、禁止扩展分类 |
| `src/renderer/src/i18n/domains/misc.ts`、`mobile/src/i18n/{zh,en,types}.ts` | 删除 9 个 roster 键；手机新增 `toolBodyUnavailable` |
| `scripts/check-reuse.mjs` | 12 个共享符号登记 + selftest 反例 |
| `docs/agents/engine.md`、`docs/agents/ui.md`、`AGENTS.md` | 契约 351 改写、431 新增、索引 sync |

## 5. 验证

- `npm run typecheck`（node / web / mobile + hooks-guard / check-reuse / ui-guard / agents-md / notes / test-policy）通过。
- 定向 **15 文件 / 273 例全绿**：`toolPresentation` 35、`turnFold` 107、`turnFold.agentRoster` 8、`MessageItem.listAgents` 4、`MessageList.thinkingFold` 14、`SubagentTranscript.toolSummary` 3、`SubagentTranscript.window` 23、`TurnParts.listAgents` 9、`TurnParts.thinkingFold` 3、`TurnParts.edit` 10、`SubagentTranscript`（手机）20、`StreamItems.memo` 6、`turnFold.streamEcho` 22、`i18nParity` 6，以及并发会话的 `turnFold.skillProposal` 3。
- 变异自检：删 shell 分支 / 删 background 否决 / 还原卡片分派（background ListAgents）/ 加 presentation 成员 → 均实测转红；`assertNever` 变异得到 `TS2345`。
- 未跑全量（契约 417）。

## 6. 已知边界

- **`gkind` 兼容字段**：`test/turnFold.skillProposal.test.ts` 是并发会话的未跟踪文件且在其 scope 内（契约 359），仍以 `{ type:'tools', gkind:'explore' }` 断言分组；为不打红共享树，`ToolGroupItemOf` 保留 `gkind?` 作为**显式豁免**的 deprecated 派生字段（只写不读）。对方迁到 `type + entries` 后即可删除。
- **deferred 快照不折叠**：手机 `detailDeferred` 的正文取回后落在 `messageBodies`，不触发组 rows 重算；属「少折、不误折」，已在测试注释写明。
- **活动窗进行中紧凑行不可展**：定高 3 行视窗不被内联展开打穿；花名册入口在组终态后的摘要展开，或该 line 工具单独成行时。

## 7. 待用户实测

1. 桌面与手机端各打开一个调用过 `ListAgents` 的会话：回合结束后组摘要 → 展开 → `Listed …` 行 → 展开看引擎原文；空查询显示 `0 agents · 0 peers` + 原因，不再出现「暂无成员」空卡。
2. 连续两次相同快照：只出现一行 `×N`，展开后逐条可看；被思考或其它工具隔开时不合并。
3. 回归：Workflow / Task / Review / Edit 仍各自成卡并打断活动组；命令组摘要仍正确。
4. 手机端需重新构建 / 部署 PWA 后验证（旧 bundle 仍会显示旧卡）。

---

# 4.319.14 工作流 run 终态成员落定收口（取消后成员行永久转圈 · `@shared/workflowSettle` 单一真源 · 四个终态出口 + 中止折叠 + 加载期收敛 · 契约 434 更新 / 451）

## 1. 背景与诉求

用户附手机端「动态工作流」抽屉截图报障：卡头已显示「成功 21 · 未完成 1 / 已取消」，但 Audit 阶段的成员 `audit:core-failure` 仍在转圈（loading）。排查真实落盘数据确认不是渲染问题，而是**主进程消息库里的聚合视图本身分叉**：`msg.status='canceled'`、`content.workflow.status='canceled'`、`agentsDone=21/22`，而该成员 `state='running'`（最后一次进度帧比 run 取消早约 2 分钟）。卡头读 `msg.status`、成员行读 `content.workflow.phases[].agents[].state`（双端同构），于是「已取消」与「一直转圈」同屏。

## 2. 判据结论（功能设计遗漏 / 收口，非纯 bug）

「run 终态 → 在途成员落定」的语义此前只实现了两个出口：DSH 的 `tool-workflow/run-end` 有成员 sweep，本应用的 `turn.ended(aborted)` 折叠也会收口（契约 434）。但 **Claude 侧只规划了 run 状态、漏了成员**：`handleWorkflowTaskNotification` 只写 `view.status` 就 emit；`cancelOpenWorkflowCards`（进程退出 / `dispose` / `/clear`）同形；`messageFold` 的 abort helper 一看到视图已终态就早退，且把消息侧判据硬编码为 `canceled`；加载期收敛只把「进行中工具卡」的 status 收成 canceled，不碰聚合视图。属「同一终态语义只规划了部分出口」的**功能设计遗漏收口**——`@shared/workflowOutcome` 的 `pending` 段注释甚至把「卡已取消、成员仍 running」当作生产可达组合登记了下来，正说明当时把缺口当成了常态。

## 3. 落地细节

### 3.1 共享件 `src/shared/workflowSettle.ts`（新增，结局与计数的唯一真源）

- `settleWorkflowView(view, status)`：把 run 收口到终态并落定在途成员 —— `completed→done`、`failed→failed`、`canceled→cancelled`；只落定 `running|queued`，引擎已给出的 `done/failed/cancelled` 原样保留（run 终态不得抹平显式失败）；`agentsTotal` 取「投影总计 vs 阶段和」较大者、`agentsDone` 按 `done|failed|cancelled` 重算；返回新对象不改入参；`phases` 缺键/畸形按空处理（加载期不能因一条坏卡让整格收敛被 catch 跳过）。
- `workflowMemberCounts`：已落地口径（`done|failed|cancelled`）的唯一实现，主进程 `workflowViewRecount` 与 settle 共用。
- `workflowSettleTarget(messageStatus, view)`：该收口到哪个终态 —— 视图终态优先（引擎 run-end / 通知的结局更具体），视图在途而消息终态时以消息状态为准（与 `workflowRailState` 读侧兜底同口径），两者都在途返回 `null`（后台 run 不误伤）；**跨终态（消息与视图都终态但不同）只落定成员、不改写任一方状态**（两者由适配器每次 emit 写成同值，跨终态只可能来自历史分叉，改写任一方都是猜测）。
- `healWorkflowCardMessage(m)`：消息级收口入口，需要时返回新消息（供加载期收敛标脏）。
- `isTerminalToolStatus`：终态判据从 `messageFold` 收进共享件，折叠与收口共用（契约 202）。

### 3.2 三个 Claude 终态出口接上同一收口

- `handleWorkflowTaskNotification`：`Object.assign(view, settleWorkflowView(view, terminal))` —— 通知只给 run 级结局，取消/中止时在途成员不会再有 `workflow_agent` 终态帧，必须同帧落定。
- Workflow `tool_result` 的 `is_error`（派发被拒）：同样走 settle（0 成员时为无操作）。
- `cancelOpenWorkflowCards`：进程退出 / `dispose` / `/clear` 时收 canceled 并落定成员 —— 这条路径之后通常没有 `turn.ended` 兜底，旧实现只能等下次加载期收敛，重开前一直转圈。

### 3.3 DSH 与折叠、加载期收敛收口

- `DshAdapter.onWorkflowRunEnd`：原有内联 sweep 改为复用 `settleWorkflowView`（行为等价，结局映射只留一份）；`workflowViewRecount` 复用 `workflowMemberCounts`。
- `messageFold`：删除 `settleWorkflowViewOnAbort`（第二份 spread 与硬编码），中止回合改用 `healWorkflowCardMessage`（读实际 `m.status`，completed/failed 的卡只落定残留成员、不翻案消息终态）；`turn.ended` 对「消息已终态 + 工作流视图仍有在途成员 + 本回合确为中断终止」的卡也执行收口（同回合最后的收口机会）。
- `SessionManager.reconcilePersistedMessages`：进行中的工具卡收敛为 canceled 时**同批** settle 其聚合视图；消息已终态但视图仍停在途 / 成员仍 running 的存量卡走 `healWorkflowCardMessage`（幂等，已干净的卡原样返回）。读路径不回写磁盘，收敛随下次快照落地。
- `@shared/workflowOutcome` 的注释同步更新（旧「Claude 收尾不做成员 sweep」已过期）。

## 4. 关键文件

| 文件 | 改动 |
|---|---|
| `src/shared/workflowSettle.ts`（新增） | 结局映射 / 成员计数 / 收口目标判据 / 消息级 heal / 终态判据 |
| `src/shared/messageFold.ts` | abort 收口改用 `healWorkflowCardMessage`；turn.ended 终态工作流卡补收口；删除第二份实现与本地终态判据 |
| `src/main/engine/claude/ClaudeAdapter.ts` | 通知 / 拒绝 / 进程退出三个终态出口接入 settle |
| `src/main/engine/dsh/DshAdapter.ts` | run-end 复用共享 settle |
| `src/main/engine/workflowView.ts` | `workflowViewRecount` 复用共享计数；run 终态返回类型收窄 |
| `src/main/engine/SessionManager.ts` | 加载期收敛：进行中卡同批 settle + 终态卡成员补收口 |
| `src/shared/workflowOutcome.ts` | 注释同步（历史缺口已补齐） |
| `src/shared/workflowSettle.test.ts`、`src/main/engine/SessionManager.workflowSettle.test.ts`（新增）、`src/shared/messageFold.test.ts`、`src/main/engine/claude/ClaudeAdapter.test.ts` | 回归锚点 |

## 5. 验证

- 对抗复核（子代理，独立读码 + 全库 279 文件 / 121 张 workflow 卡扫描）：报 **2 阻断**（`cancelOpenWorkflowCards` 漏收口、中止折叠硬编码 `canceled`）均已修并补用例；其余 3 条建议按裁决落地（跨终态只落定成员并用例钉住、`phases` 防御、计数注释如实化）。
- 契约 203 变异自检（3 处均实测转红）：`cancelOpenWorkflowCards` 退回只写 run 状态 → 进程退出用例红；中止折叠退回硬编码 `'canceled'` → completed 消息用例红；删掉加载期 heal → 事故存量 + 幂等两例红。
- 定向 **7 文件 / 281 例全绿**（`workflowSettle` 19、`messageFold` 47、`ClaudeAdapter` 170、`DshAdapter.workflow` 20、`SessionManager.workflowSettle` 3、`workflowView` 9、`workflowOutcome` 13）；`src/shared` + `claude` + `dsh` 共 **144 文件 / 2462 例全绿**。
- 真实事故卡回放（临时用例，跑完即删，不提交依赖 `~/.config` 的测试）：事故卡 `canceled`、22/22 落定、running 0；同会话已完成的第二张卡保持 `completed`、4/4 未被误伤。
- `typecheck:node` / web tsc / `typecheck:mobile` 全部通过；hooks / airspace / reuse / ui / agents-md / notes / test-policy 门禁通过。`SessionManager.*` 全量另有 3 例红为并发会话的 Windows 路径用例（`workspacePathKey` 在 Linux 上按 win32 语义断言），与本改动无关；`arch-budget-guard` 为并发会话未提交 WIP，不作为本批结论。按契约 417 **未跑全量**。

## 6. 待用户实测

主进程改动需重启应用（客户端 bundle 无需变更）。1）重启后打开该会话：卡头应显示「成功 21 · 已取消 1」，`audit:core-failure` 行变灰色空心圈、不再转圈；2）再起一个 workflow 并中途停止：成员行应立刻停转；3）进程退出 / `/clear` 场景：重新打开会话不应出现「已取消但成员转圈」的卡。

---

# 4.319.15 工作流桌面端子代理展开过程图标同构（对齐正文 TaskCard 与移动端使用 Maximize2 展开放大双向箭头 · 契约 466）

## 1. 背景与诉求

用户提出：「workflow桌面端子代理展开执行过程的图标，不应该是和正文subagent和手机端一样的一个展开放大的双向箭头图标吗？怎么做成一个文件图标了」。
排查代码发现：桌面端 `WorkflowCard` 成员行渲染时，快捷查看执行过程按钮误用了 `<FileSearch size={11} />`（带放大镜的文件图标）；展开卡片底部的次级入口使用了 `<FileSearch size={12} className="text-accent" />` 且在右侧附加了 `<span className="text-[10px] opacity-60">⤢</span>`；而正文 `TaskCard`（契约 228）与移动端 `TurnParts`（契约 236）均统一使用 `Maximize2`（对角双向展开箭头 `⤢`）。属**功能设计遗漏与 UI 跨端同构收口**。

## 2. 落地细节

- **`src/renderer/src/components/MessageItem.tsx`**：
  - 移除无用导入 `FileSearch`。
  - 行级快捷查看执行过程按钮：`<FileSearch size={11} />` 替换为 `<Maximize2 size={11} />`，位置保持绝对定位在行尾展开箭头左侧，hover 该行时平滑浮现。
  - 展开卡片底部查看过程按钮：`<FileSearch size={12} className="text-accent" />` 替换为 `<Maximize2 size={11} className="text-accent" />`，同时删除右侧冗余的纯文本 `<span className="text-[10px] opacity-60">⤢</span>`（契约 356「图形信号充足即去同义文字」），与移动端 `TurnParts` 的 `<Ic name="maximize" size={10} /> {t('workflowViewProcess')}` 保持完全同构。
- **`docs/agents/ui.md` & `AGENTS.md`**：
  - 沉淀契约 466「子代理执行过程放大入口图标同构契约」：全应用所有子代理与工作流放大查看执行过程入口统一使用 `Maximize2`，严禁混用文件图标，次级入口去除文字符号。
- **防回归测试（`src/renderer/src/components/MessageItem.workflowCard.test.tsx`）**：
  - 补充图标断言：验证快捷按钮与详情底部按钮均渲染 `svg.lucide-maximize2`，且 `svg.lucide-file-search` 为 null。

## 3. 关键文件

| 文件 | 改动 |
|---|---|
| `src/renderer/src/components/MessageItem.tsx` | 移除 `FileSearch`，快捷入口与卡底入口统一替换为 `Maximize2`，去多余纯文本 `⤢` |
| `src/renderer/src/components/MessageItem.workflowCard.test.tsx` | 补充 `Maximize2` 存在性与 `FileSearch` 排除断言 |
| `docs/agents/ui.md` | 新增契约 466 |
| `AGENTS.md` | 索引区同步 |

## 4. 验证

- 定向测试：`npx vitest run src/renderer/src/components/MessageItem.workflowCard.test.tsx src/renderer/src/components/WorkflowCard.execModal.test.tsx`（4 文件 / 102 例全绿）。
- 门禁：`node scripts/agents-md.mjs check` 通过；`npm run typecheck:mobile` 通过；`scope-guard` 校验通过。
- 按契约 417 未跑全量。

## 5. 待用户实测

1. 桌面端打开包含工作流（Workflow）的会话，悬停某个子代理成员行，展开箭头左侧浮现的图标为双向展开放大箭头（`Maximize2`），而非文件图标。
2. 点击子代理成员行展开卡片，卡片底部「查看执行过程」按钮左侧图标为双向展开放大箭头（`Maximize2`），右侧文案纯净、不再挂多余文字 `⤢`。
3. 点击两处图标均能正常打开全屏执行过程转录大窗。
---

# 4.319.16 手机端 Workflow 卡就地展开 / 收起的贴底钉距底量（六处入口 · 同帧 + 过渡窗口逐帧 · 收缩幂等 · 契约 467）

## 1. 背景与诉求

用户附手机端截图报障：「workflow 已折叠卡，对话正在输出时，点击展开 workflow 或者点击 workflow 的 info 图标，会把内容往下顶，最底下最新输出的 `job_output` 往下顶到视野下面，然后好像被自动贴底又拉回来了，`job_output` 又上滑回到底部，导致整个画面又上滑。观感就是快速往下又往上，体验不好」。

## 2. 判据结论

属**功能设计遗漏补齐（交互体验收口）**：§4.319.12 只规划了说明按需揭示的显隐，未规划「卡内就地展开」与贴底跟随的帧内协作。核对最新代码后确认两件事：

- **手机端从未落地过补偿** —— `mobile/src/components/TurnParts.tsx` 的 `WorkflowCard` 六处就地展开（卡头折叠、ⓘ 说明、卡头箭头、失败原因、阶段行、子代理行）都只翻转状态、不写滚动位置。
- **桌面端那版补偿已被整体删除（2026-10-21）** —— 它写的是绝对底部 `scrollTop = scrollHeight`，在贴底判据误命中（初始内容差本就 ≤ 80px 的容器）时会把离底阅读强行拽到底，因此本次**不回收旧写法**。

失效链：点击 → 卡内插入内容 → `scrollHeight` 变大 → 下方 `job_output` 被顶出视口（这一帧被绘制）→ 贴底 `ResizeObserver`（或离底兜底的 `holdViewAnchor`，走 rAF）下一拍补底 → 视口上移。两帧合起来就是用户看到的「快速往下又往上」。

## 3. 落地细节

### 3.1 点击瞬间采样（`rememberScrollPin`）
- 容器定位：优先 `[data-session-scroll]`（`SessionPage` 消息流稳定标记）；大窗 / 抽屉等非主消息流场景回退**向上找计算样式** `overflow-y: auto | scroll` 的祖先。
- 贴底判据：`scrollHeight - scrollTop - clientHeight <= 80`（与贴底跟随同口径）。只有贴底才保留补偿目标，并记下**当时的距底量**（`bottomGap`）。

### 3.2 同帧钉 + 过渡窗口逐帧钉
- `useLayoutEffect([descOpen, cardState])` 先同帧写 `scrollTop = 新 scrollHeight − clientHeight − bottomGap`。
- **再在 260ms 窗口内逐帧钉回同一距底量**：`Collapsible` 的 `grid-template-rows` 过渡 220ms，期间 scrollHeight 逐帧涨，只靠同帧钉一次只补首帧高度、动画剩余帧仍靠 `ResizeObserver` 逐拍补底，任一拍被合并就会闪（用户复报的「展开还有问题」即此形态）。
- **窗口内用户上手立即撤钩**：260ms 内 `touchstart` / `wheel` 任一到达即 `cancelAnimationFrame`，绝不顶回正在进行的用户滚动（比双跳更糟）。
- **增长（展开）**：等价于「仍在底部」，下方内容零位移，`ResizeObserver` 随后读到已贴底、不再二次移动。
- **收缩（收起）**：浏览器在布局阶段已把 `scrollTop` 钳到新 `maxScroll`，本式算出的目标与之相同 ⇒ **幂等同值写入**，视口原地不动；逐帧钉与收缩钳位正交，不会叠加。
- **严禁改回「按高度差累加」**：`scrollTop += (新 − 旧)` 在收缩时会被钳位与差值叠成双份扣减，多滚一屏，表现为「先往下顶一下、再被贴底拉回」（2026-10-22 用户复报即此形态）。
- **也不做绝对底部写**（`scrollTop = scrollHeight`）：贴底判据误命中时会把离底阅读强行拽到底（桌面 2026-10-21 删除旧版补偿的原因）。
- 补偿一次性消费（`scrollPinRef.current = null`）+ `isConnected` 守卫，流式更新与切会话不重复触发。
- 依赖 `cardState` 而非单一布尔：阶段 / 子代理 / 失败原因三者的开合都在同一份共享展开态里，一处改漏就会出现「某些入口仍双跳」的分叉。

### 3.3 离底零写入
- 非贴底时 `rememberScrollPin` 直接置空：既不被拽回底部，也不与 `SessionPage` 的视口锚点兜底叠成双补偿（锚点走视口坐标、天然幂等，见契约 201）。

## 4. 关键文件与改动

| 文件 | 改动 |
|---|---|
| `mobile/src/components/TurnParts.tsx` | 新增模块级 `findScrollContainer`；`WorkflowCard` 内新增 `scrollPinRef` / `rememberScrollPin` 与 `useLayoutEffect` 同帧补偿；六处展开入口接入采样 |
| `mobile/src/components/TurnParts.workflowCard.test.tsx` | 原「不强行跳底」用例按新契约重写为两例（贴底补底 / 离底零写入） |

## 5. 验证

- `npx vitest run mobile/src/components/TurnParts.workflowCard.test.tsx`：**32 例全绿**。新增/重写两例：
  - 贴底（`scrollTop 800 + clientHeight 600 = scrollHeight 1400`）：展开说明后 `scrollTop` 同帧跟到 **900**（内容增高 100）；收起后停在新底部 **800**（幂等，不得二次上滚）。
  - 离底（距底 400px）：展开与收起后 `scrollTop` 恒为 **400**，绝不写滚动位置。
- **能红自检两路**：① 用例的 `scrollTop` 读侧同样按 `maxScroll` 钳制（模拟真实浏览器收缩钳位），把实现换回「高度差累加」后收起断言精准转红（`expected 700 to be 800`）；② 撤销同帧钉（只留逐帧钉）后展开断言精准转红（`expected 800 to be 900`）。两路均恢复即全绿。
- `npm run typecheck:mobile` 通过。
- 按契约 417 未跑全量。

## 6. 待用户实测

1. 手机端流式输出、消息列表贴底时，点 workflow 卡的展开箭头 / ⓘ / 阶段行：最底下 `job_output` 不位移，无「先下坠再上移」。
2. 贴底态**收起**：视口原地不动，无「先往下顶一下再复位」。
3. 上滑离开底部后同样点击：说明与阶段只就地展开 / 收起，视口不被拽回底部。
3. 桌面端行为不变（沿用 2026-10-21「纯 CSS 原地下推」裁定，本次未改）。

---

# 4.319.17 工作流子代理行去背景色（移动端触屏 tap 去 hover/active 粘滞高亮 · 双端同构保持中性透明 · 契约 357 / 375）

## 1. 背景与诉求

用户附手机端截图报障：「workflow里点击的subagent不要有背景色」。
排查截图与代码确认：
1. 移动端 `WorkflowCard` 渲染子代理行（Subagent Row）时，外层容器声明了 `hover:bg-bg-hover/60`，行内按钮声明了 `active:bg-bg-hover`。
2. 在移动端触屏设备上，手势 tap 会触发浏览器的 `:hover` 伪类；由于触屏无鼠标移出（`mouseout`）事件，该 `:hover` 状态在松手后会**长期粘滞**在被点击的子代理行上，导致该行整块呈现浅灰/浅蓝高亮背景框，破坏了工作流卡片透明纯净的排版节奏（契约 2 去嵌套框、契约 357「触屏没有 hover」）。
3. 桌面端 `MessageItem.tsx` 的子代理行容器同样声明了 `hover:bg-bg-hover/60`，点击后鼠标停留在行内亦出现同款浅色底衬。

## 2. 判据结论

属**功能设计收口与交互体验补齐**：契约 357 早已裁定「触屏没有 hover」，契约 375 规定「阶段行去嵌套框与整行背景色」；子代理成员行本应与阶段行保持统一的纯净中性无底衬风格，此前误引入的 hover/active 样式造成了触屏点击后的粘滞残留。

## 3. 落地细节

### 3.1 移动端子代理行去背景色（`mobile/src/components/TurnParts.tsx`）
- 子代理成员行包装容器：移除 `transition-colors hover:bg-bg-hover/60`，保持 `relative flex items-stretch rounded-lg`。
- 子代理行主按钮：移除 `active:bg-bg-hover`，在可展开态仅挂载 `cursor-pointer`，非可展开态挂载 `cursor-default`。
- 放大图标与次级元数据区域不受影响，触觉反馈 `haptics.impact('light')` 维持原样。

### 3.2 桌面端子代理行同构对齐（`src/renderer/src/components/MessageItem.tsx`）
- 桌面端子代理成员行外层容器：同步移除 `transition-colors hover:bg-bg-hover/60`，保持 `relative flex items-center rounded-lg`。
- 保持双端视觉同构：子代理行在未点击、点击中、点击后与展开态均保持纯净透明无背景色。

## 4. 关键文件与改动

| 文件 | 改动 |
|---|---|
| `mobile/src/components/TurnParts.tsx` | 移除子代理行容器 `hover:bg-bg-hover/60` 及按钮 `active:bg-bg-hover` |
| `src/renderer/src/components/MessageItem.tsx` | 移除桌面端子代理行容器 `hover:bg-bg-hover/60`，双端同构 |
| `mobile/src/components/TurnParts.workflowCard.test.tsx` | 新增子代理行与按钮无 hover/active 背景色断言（含点击展开后无背景残留） |
| `src/renderer/src/components/MessageItem.workflowCard.test.tsx` | 新增桌面端子代理行容器不带 hover:bg-* 断言 |
| `docs/agents/mobile.md` | 契约 375 补充子代理成员行去 hover/active 背景色约束 |
| `AGENTS.md` | 索引区同步 |

## 5. 验证

- 定向测试：`npx vitest run mobile/src/components/TurnParts.workflowCard.test.tsx src/renderer/src/components/MessageItem.workflowCard.test.tsx`（2 文件 / 60 例全绿）。
- **能红自检（可失败性）**：
  - 临时向移动端行容器注入 `hover:bg-bg-hover/60`：`AssertionError: 行容器不得带 hover:bg-* 背景色` 精准转红（退出码 1）。
  - 临时向桌面端行容器注入 `hover:bg-bg-hover/60`：`AssertionError: 桌面端 agent 行容器不得带 hover:bg-* 背景色` 精准转红（退出码 1）。
  - 恢复无背景类名后重新执行全绿。
- 改动面门禁：`node scripts/scope-guard.mjs --scope .dev/scope-session-workflow-subagent-bg.json` 通过。
- 按契约 417 未跑全量。

## 6. 待用户实测

1. 在移动端打开包含工作流（Workflow）的会话，展开任一阶段（Phase）。
2. 点按某个子代理成员行或其右端的放大图标 `⤢`。
3. 观察被点击的子代理行：点击瞬间及松手后，整行无浅灰/浅蓝高亮背景色块残留，背景与同组未被点击的成员行完全一致。
4. 在桌面端悬停与点击工作流子代理成员行，整行同样保持中性透明底色。

---

# 4.319.18 工作流阶段行已取消状态收口（双端阶段完成判据剔除已取消成员 · 杜绝已取消阶段误出绿色 CircleCheck 对号 · 契约 374）

## 1. 背景与诉求

用户附手机端截图报障：「已取消的怎么还是绿色对号」——在动态工作流（Workflow）卡片中，W3 Synthesize 阶段包含 1 个已取消的子代理（`synth:authoritative-spec`，状态为 `cancelled`），卡头已正确显示「已取消 1 / 已取消」，阶段右侧胶囊文本也已如实显示「已取消 1」，但左侧却赫然渲染着一个成功态的绿色圆圈对号（`CircleCheck`）。

## 2. 判据结论

属**功能设计遗漏与状态机口径失范（收口）**：卡头计数虽然此前已在契约 374 中按生命周期重规划（终态出结局分解），但阶段行（Phase Row）内部的状态机判定中，`isPhaseDone` 却把 `cancelledAgents` 粗暴加进了完成判定：
```ts
const isPhaseDone = totalAgents > 0 && (doneAgents + cancelledAgents === totalAgents) && failedAgents === 0;
```
将「已落定（settled）」错误等同于「全部完成（done）」——当阶段内的子代理全部被取消（例如 `cancelled: 1, done: 0, failed: 0`）或部分取消时，`isPhaseDone` 恒被误判为 `true`。移动端右侧胶囊与桌面端左侧图标插槽直接按 `isPhaseDone` 挂载了绿色的 `<CircleCheck size={10} className="text-ok/80" />`，导致「绿对号」与「已取消」同框出现严重认知混乱。

## 3. 落地细节

### 3.1 阶段完成状态机判据收敛（双端同构：`TurnParts.tsx` / `WorkflowCard.tsx`）
- **严格收口 `isPhaseDone` 语义**：只有阶段内所有子代理**真正成功完成**时才判定为 `isPhaseDone`：
  ```ts
  const isPhaseDone = totalAgents > 0 && doneAgents === totalAgents;
  ```
- **剔除冗余变量**：移除未使用的 `cancelledAgents` 声明，杜绝触发 `no-unused-vars` 门禁。
- **全态收敛**：凡阶段包含已取消（`cancelled`）成员或未完成成员时，`isPhaseDone` 均为 `false`；移动端右侧计数胶囊不挂载任何图标，仅以中性弱墨色呈现结局文本（如 `已取消 1`、`成功 2 · 已取消 1`）；桌面端左侧插槽走兜底分支呈现中性灰色空心小圆圈（`<Circle size={9} className="text-ink-faint/60" />`），与子代理成员行取消态视觉层级完全同构。

### 3.2 契约 374 强化
- 在 `docs/agents/ui.md` 契约 374 中补充阶段行状态机同源约束：阶段行只有全成功才出绿色对勾，包含取消时必须中性分解呈现。

## 4. 关键文件与改动

| 文件 | 改动 |
|---|---|
| `mobile/src/components/TurnParts.tsx` | 阶段完成判据 `isPhaseDone` 剔除已取消成员，全成功才出绿对号 |
| `src/renderer/src/components/WorkflowCard.tsx` | 桌面端阶段完成判据同步收口，双端同构 |
| `mobile/src/components/TurnParts.workflowCard.test.tsx` | 新增已取消阶段绝不得出现绿色 CircleCheck 勾选断言 |
| `src/renderer/src/components/MessageItem.workflowCard.test.tsx` | 桌面端同步新增已取消阶段断言 |
| `docs/agents/ui.md` | 契约 374 补充阶段行状态机同源约束 |

## 5. 验证

- 定向测试：`npx vitest run mobile/src/components/TurnParts.workflowCard.test.tsx src/renderer/src/components/MessageItem.workflowCard.test.tsx`（2 文件 / 60 例全绿）。
- **能红自检（可失败性，契约 203）**：
  - 临时向移动端 `TurnParts.tsx` 还原旧逻辑（将 cancelled 计入 isPhaseDone）：`AssertionError: 已取消阶段绝不得出现绿色 CircleCheck 对号: expected SVGSVGElement to be null` 精准转红（退出码 1）。
  - 恢复正确代码后重新执行全部绿灯通过。
- 类型检查：`npm run typecheck:mobile` 0 错误；`npm run lint` 0 新增违规。
- 按契约 417 未跑全量。

## 6. 待用户实测

1. 在移动端或桌面端打开包含取消任务的工作流卡片。
2. 展开工作流，观察存在已取消（cancelled）子代理的阶段分类行（如 `W3 Synthesize`）。
3. 验证阶段标题右侧胶囊：仅显示中性灰色文本（如「已取消 1」），**绝不再带有绿色的 `CircleCheck` 对号图标**；全成功的阶段（如「成功 4」）保持绿对号。

---

# 4.319.19 双端 WorkflowRail 展开定高消除留白与卡头运行态子代理数量去重（移动端抽屉贴合消除 240px 底部空洞 · 桌面端大窗切换列表高度恒定 · 运行态卡头分母去重 · 契约 374）

## 1. 背景与诉求

用户附手机端实拍截图提请四点：
1. 「手机 workflow rail 展开，固定高度没问题，但下面空白那么大没必要吧？」
2. 「桌面端也要移动端相同逻辑，wk 列表展开时弹窗高度不变」
3. 「桌面端应该弹窗还是原地展开呢？」
4. 「卡 header 里 4/5 · 5 个子代理，前面有子代理数量后面也有，重复了，怎么设计」

## 2. 判据结论与设计决策

- **移动端抽屉底部大空白**：属**功能设计遗漏与样式收口**。抽屉此前以 `cardClassName="h-[82vh]"` 定高（长屏手机高约 720–780px），而 2026-10-23 将工作流卡改为复用主对话可折叠模式后，其内容滚动区带有 `max-h-[380px]` 限高，整卡满高仅约 452px，加抽屉顶栏 48px 与边距 20px 仅约 520px。抽屉高度未随之重新校准，导致满高滚动时底部仍悬空 200–260px。
- **桌面端工作流列表展开高度坍塌**：属**双端交互口径不一致（收口）**。桌面端大窗此前仅声明 `max-h-[85vh]`，从单卡详情（约 600px）切到多工作流概览清单（`1/N ▾`）时，若仅 2 条工作流会瞬间坍缩至 200px 矮条，破坏视觉稳定性。
- **桌面端形态决策（弹窗 vs 原地展开）**：`WorkflowCard` 为四层嵌套纵深结构（清单 ↔ 卡头/用量 → 阶段 → 子代理 → 执行预览），同行包含多列数据指标，内容区限高 440px。若在输入框上方 TopRails 原地展开会严重挤压对话主视口并造成嵌套滚动条，违反 `WorkflowRail`「只看不跳、零视口破坏」的设计心智；故严格保留居中大弹窗（`OverlaySurface mode="window"`）。
- **卡头 `4/5 · 5 个子代理` 重复设计收口**：运行态（`summary.kind === 'progress'`）下 `countText(summary)` 输出完成度分数 `done/total`（分母即已分配的子代理总数），旧实现额外拼接 `· ${t('workflowAgents', { n: total })}` 导致同一数字在相邻位置重复出现两次。收口为运行态直接显示进度分数，不重复追加子代理词条；契约 374 补充分母已含总数约束。

## 3. 落地细节

### 3.1 移动端抽屉定高贴合（`mobile/src/components/WorkflowRailPill.tsx`）
- `<Sheet>` 的 `cardClassName` 从 `"h-[82vh]"` 改为 `"h-[520px]"`：配合 `Sheet` 组件内置的 `max-h-[82vh]`，实际高度为 $\min(520\text{px}, 82\text{vh})$。既彻底消除了卡片下方的 240px 留白，又维持了定高特性——点击 `1/N ▾` 展开工作流清单时抽屉不发生高度跳变。

### 3.2 桌面端大窗切换定高（`src/renderer/src/components/WorkflowRail.tsx`）
- 弹窗根容器从 `max-h-[85vh]` 补充固定高度变为 `h-[600px] max-h-[85vh]`，贴合桌面端 HUD 顶栏 + 内边距 + WorkflowCard（`max-h-[440px]`）的完整高度。
- 清单视图与单卡详情视图两个 `flex-1 overflow-y-auto` 容器均补充 `min-h-0`，确保 flex 子项不溢出撑破定高容器。

### 3.3 双端卡头子代理数量去重（`WorkflowCard.tsx` / `TurnParts.tsx` / 契约 374）
- **桌面端 `WorkflowCard.tsx`**：
  ```ts
  const phaseText = phaseCount > 0 ? ` · ${t('workflowPhases', { n: phaseCount })}` : '';
  const headerCount = `${countText(summary)}${phaseText}`;
  ```
  运行态从 `4/5 · 5 个子代理 · 2 个阶段` 精简为 `4/5 · 2 个阶段`；终态继续为 `成功 4 · 失败 1 · 2 个阶段`；0 成员终态兜底仍为 `0 个子代理`。
- **移动端 `TurnParts.tsx`**：
  ```ts
  const headerCount = countText(summary);
  ```
  运行态从 `4/5 · 5 个子代理` 精简为 `4/5`，与阶段行 `2/3` 及行条右侧完成度口径统一。
- **契约 374**：补充「分母已含子代理总数，胶囊内严禁再追加『N 个子代理』导致同数字重复拼接」。

## 4. 关键文件与改动

| 文件 | 改动 |
|---|---|
| `mobile/src/components/WorkflowRailPill.tsx` | 抽屉定高由 `h-[82vh]` 调整为 `h-[520px]`，贴合内容区消除留白 |
| `src/renderer/src/components/WorkflowRail.tsx` | 弹窗容器定高 `h-[600px] max-h-[85vh]`，补齐 `min-h-0` 防坍缩 |
| `src/renderer/src/components/WorkflowCard.tsx` | 运行态卡头去重 `· N 个子代理`，保留 `done/total` + 阶段数 |
| `mobile/src/components/TurnParts.tsx` | 移动端运行态卡头去重 `· N 个子代理`，直出 `done/total` |
| `mobile/src/components/WorkflowRailPill.test.tsx` | 新增抽屉定高类名断言（`h-[520px]` + `max-h-[82vh]` 且不含裸 `h-[82vh]`） |
| `src/renderer/src/components/WorkflowRail.test.tsx` | 新增切换清单时弹窗高度恒定 `h-[600px]` 断言 |
| `src/renderer/src/components/MessageItem.workflowCard.test.tsx` | 新增运行态卡头不得出现重复「个子代理」断言 |
| `mobile/src/components/TurnParts.workflowCard.test.tsx` | 移动端同步断言运行态卡头不含「个子代理」 |
| `docs/agents/ui.md` | 契约 374 补充分母去重约束 |

## 5. 验证

- 定向测试：`npx vitest run mobile/src/components/WorkflowRailPill.test.tsx src/renderer/src/components/WorkflowRail.test.tsx src/renderer/src/components/MessageItem.workflowCard.test.tsx mobile/src/components/TurnParts.workflowCard.test.tsx src/shared/workflowOutcome.test.ts`（5 文件 / 85 例全绿）。
- **能红自检（契约 203）**：
  - 抽屉断言 `h-[82vh]` 为 false：还原为 `h-[82vh]` 时即刻报错转红。
  - 运行态断言 `not.toContain('个子代理')`：还原旧拼接串时即刻报错转红。
- 静态检查：`npm run typecheck:web`、`npm run typecheck:mobile` 通过；`oxlint` 8 个涉事文件 0 违规；`node scripts/agents-md.mjs check` 通过（455 条契约）。
- 按契约 417 未跑全量。

## 6. 待用户实测

1. **移动端**：打开包含工作流的会话，点击输入框上方 Workflow rail 展开全景抽屉。确认抽屉底部紧贴工作流卡片内容，不再有大片灰色空白；点击顶栏 `1/N ▾` 展开多工作流总览清单，确认抽屉高度保持恒定不跳变。
2. **桌面端**：点击输入框上方 Workflow rail 打开大窗，点击顶栏 `1/N ▾` 切换全量清单与卡片详情，确认弹窗高度保持 600px，绝不因列表项较少而坍缩成矮条。
3. **双端卡头**：观察运行中的工作流卡片顶部胶囊，确认移动端显示 `4/5`、桌面端显示 `4/5 · N 个阶段`，数字不再重复。

# 4.319.20 Workflow Rail 双端隐藏（桌面悬停 EyeOff · 移动端左滑 · 进行中不可隐藏 · 态势签名自愈 · 契约 49 / 441 / 492）

## 1. 用户诉求与判据结论

用户提出「workflow rail 也要支持滑动/点击隐藏」，并补充「如果没有进行中的 workflow，则可以隐藏」。

核对确认：待办 / 变更 / 后台任务 / 塔 / 超窗等输入框上方行条早已有「隐藏 + 签名自愈」能力，唯独 Workflow 专属行条没有隐藏入口；行条隐藏能力只按通用状态条规划，遗漏了 Workflow 专属行条与「进行中实时态势不可关」的准入规则。判据结论：**功能设计遗漏收口**，不是纯代码 bug。

## 2. 设计决策

- **Snooze 语义沿用行条契约**：隐藏时记住当前工作流态势签名，任一真进展改变签名 → 行条自动重现；签名一致则保持隐藏。
- **签名只认态势**：身份 / 状态 / 成员完成度 / 阶段数；**刻意不含耗时**（每秒重算会让隐藏后下一拍立刻复活）。
- **进行中不可隐藏**：`in_progress` 工作流是输入框上方唯一实时态势信号，桌面不渲染 EyeOff，移动端禁用左滑；终态与 `pending` 可隐藏，`pending` 起跑后签名变化自动重现。
- **双端同源**：签名、可见性、准入三个判据全部在 `src/shared/workflowRailState.ts`，端内只做样式与手势分流。
- **交互形态**：桌面沿用契约 441 的右侧 32px 操作槽 + 悬停 EyeOff；移动端沿用契约 49 的 `SwipeRail` 左滑 + 撤销 Toast。

## 3. 落地细节

### 3.1 共享签名与准入（`src/shared/workflowRailState.ts`）

- `WorkflowRailState` 新增 `signature` 字段，由 `computeWorkflowRailState` 统一生成。
- `workflowRailSignature(state)` 组成：最新工作流身份、选中项身份与态势、全部在途项的 `messageId:status:agentsDone/agentsTotal:phaseCount`；不含 `elapsedTimeMs`。
- `resolveVisibleWorkflowRail(state, dismissed)`：`state === null` 或 `state.signature === dismissed` → `null`，双端可见性与行条栈槽位共用。
- `canDismissWorkflowRail(state)`：任一工作流 `status === 'in_progress'` → `false`；终态与 `pending` → `true`。

### 3.2 桌面端（`src/renderer/src/components/WorkflowRail.tsx`）

- `useWorkflowRailState` 订阅 `workflowDismissed[sessionId]`，返回 `resolveVisibleWorkflowRail(...)`；Composer 的 `slot('workflow', …)` 因此同步得到「隐藏即不占槽位」。
- 主行右侧预留 `pr-8`（契约 441），`canDismissWorkflowRail(state) && !modalOpen` 时渲染 `RailDismissButton` + `Tip`；按钮平时 `opacity-0`，悬停 / 键盘聚焦浮现。大窗打开期间按钮不渲染，避免遮罩后的 EyeOff 被 Tab 聚焦回车误触而连带卸掉大窗。
- 点击写入 `state.signature`；`dismissWorkflowRail` 落 `cs.workflowDismissed`，`deleteSession` 清理该会话记忆。

### 3.3 移动端（`mobile/src/components/WorkflowRailPill.tsx` / `SwipeRail.tsx` / `SessionPage.tsx`）

- `WorkflowRailPill` 包进 `SwipeRail`：轻滑露出「隐藏」胶囊、长滑直接隐藏；`dismissingSig` 驱动 210ms 离场动画，动画末尾用 `latestRef` 复核签名，态势已推进则不落隐藏键。
- **Toast 只在真正落库后弹出**：`SwipeRail` 的 `onDismiss` 可返回 `false` / `Promise<false>`，未落库时（签名已变）不谎报「已隐藏」；210ms 定时器与结算器在撤销 / 卸载时 `clearTimeout` 并结算 `false`，撤销后不会被迟到回调写回。
- 撤销 Toast 走 `dismissWorkflowRail(sessionId, '')`：空签名删键，不记空串。
- `SwipeRail` 新增 `disabled`：进行中 workflow 时手势不吸附、不触发隐藏，已露出的胶囊立即收回，隐藏按钮 `disabled`。
- `SessionPage` 的 `workflowHasWorkflow` 改用 `resolveVisibleWorkflowRail(computeWorkflowRailState(msgWindow.items), workflowDismissed)`，与 pill 同源，避免「组件 return null、槽位仍 active」的幽灵顶线。

### 3.4 存储与文案

- 桌面 `chatStore` / 手机 `remoteStore` 新增 `workflowDismissed` + `dismissWorkflowRail`，localStorage 键 `cs.workflowDismissed`（双端同键、各自域）。
- 桌面 `workflowDismissHint`、手机 `workflowDismissToast` 中英文齐备。

## 4. 关键文件与改动

| 文件 | 改动 |
|---|---|
| `src/shared/workflowRailState.ts` | 新增 `signature`、`workflowRailSignature`、`resolveVisibleWorkflowRail`、`canDismissWorkflowRail` |
| `src/renderer/src/components/WorkflowRail.tsx` | 可见性过滤、右侧 `pr-8` EyeOff + Tip、进行中 / 大窗打开时不渲染按钮 |
| `src/renderer/src/store/chatStore.ts` | `workflowDismissed` 状态、`dismissWorkflowRail`、`deleteSession` 清账 |
| `mobile/src/components/WorkflowRailPill.tsx` | SwipeRail 左滑隐藏、210ms 复核、撤销取消挂起定时器、Toast 落库后弹、准入禁用 |
| `mobile/src/components/SwipeRail.tsx` | 新增 `disabled` 能力（手势/按钮/已露出态收回） |
| `mobile/src/pages/SessionPage.tsx` | `workflowHasWorkflow` 与 pill 共用共享可见性判据 |
| `mobile/src/store/remoteStore.ts` | `workflowDismissed` + `dismissWorkflowRail` |
| `src/renderer/src/i18n/domains/misc.ts` / `mobile/src/i18n/{zh,en,types}.ts` | 隐藏提示 / 撤销 Toast 文案 |

## 5. 验证

- 定向测试：`npx vitest run src/shared/workflowRailState.test.ts src/renderer/src/components/WorkflowRail.test.tsx mobile/src/components/WorkflowRailPill.test.tsx mobile/src/components/SwipeRail.test.tsx` → 4 文件 / 55 例全绿。
- 门禁与关联回归：`test/conformance/rails.conformance.test.ts` + `test/i18nParity.test.ts` → 19 例；`Composer.topRailsOrder` + `AirspaceMigration` + `RailAlignment` → 17 例；`SessionPage.planWidget` + `SessionPage.queueAlign` → 2 例；合计定向 11 文件 / **93 例全绿**。
- `npm run typecheck` 四配置通过；`npm run check:ci:static` **33/33** 门禁通过；`npm run lint`、`npm run scope:check` 通过。
- 按契约 417 **未跑全量**。

## 6. 待用户实测

1. **桌面**：终态 workflow 行条悬停右侧 EyeOff → 点击隐藏；再跑一场 workflow → 行条自动重现；进行中 workflow 右侧不出现 EyeOff。
2. **手机**：终态行条左滑 → 点「隐藏」→ Toast 出现 → 点「撤销」恢复；进行中行条左滑无位移、无 Toast。
3. **持久化**：刷新 / 重开会话后，已隐藏的终态行条仍隐藏，直到该会话有新的 workflow 真进展。

---

# 4.319.21 工作流卡单底色平铺与失败态信息层级收口（消除多层底色夹心「汉堡包」 · 统计行三读数同排不拆 · 失败原因纯左细红线/单行兜底分级 · 契约 871 新增 / 81 / 385 / 387）

## 1. 背景与诉求

用户实拍暗色主题工作流卡（0 成员失败折叠/展开态与运行中折叠态）反馈：「现在的 workflow 折叠态，尤其是失败的时候，一行一行背景色很不一样，看起来就像一个汉堡包，不好看」。核对桌面 `WorkflowCard.tsx` 与手机 `TurnParts.tsx` 发现内部横带各自叠底衬与硬线：

- 外框终态 `bg-bg-panel/40`、卡头透明（透出 `#1e1d1b`）→ 失败原因 `border-t border-line/60 bg-bg-canvas/20`（`#1b1a19`）→ 统计行 `border-t` + `bg-bg-canvas/30`（`#191817` 最暗）→ 内容区又叠 `bg-bg-panel/40` + `border-t`（`#201f1d` 反比卡头亮），说明展开时再多一条 `bg-bg-canvas/20` 夹层。
- 0 成员无错误原文时连出三条通栏横带（`FAILURE REASON` 大写标题 + 「引擎未提供失败原因」→ `TOTAL TIME 0.7s` → 「未启动任何子代理」），`TOTAL TIME` 被夹在失败提示与空态句中间当「肉饼」；运行中折叠态则因统计行 `bg-bg-canvas/30` 夹在两块亮色之间呈「奥利奥夹心」。

用户拍板过程：选方案 A（全卡单一底色 + 卡头下最多 1 条细线）；有真实错误正文时选「纯左细红线」（更干净，不加 `bg-err/[0.04]` 红底）；`TOTAL TIME` **不挪到卡头第一行**、保留单行读数行 —— 因为该行还可能同时有 `Tokens` 和工具调用数量，拆开或塞进首行都不妥。

## 2. 判据结论

属**视觉信息架构与跨端呈现设计收口**（多入口双端同构的设计规范对齐，非逻辑 bug；遵循公理 D1「留白 → 轻底衬 → 线」、D4「禁叠线与单向归属」与契约 81「失败态去红框」）。既有「统计行有底衬 + 每段一条 `border-t` + 失败原因恒在卡头正下方」的设计在「多短信息块叠加」场景下产生斑马纹与三明治感，需将「分段靠底衬与线」改为「全卡同底、内部靠留白与字号阶梯」。新约束沉淀为契约 **871**（`docs/agents/ui.md`，`kind: visual` 强绑定双端 `*.workflowCard.test.tsx`）。

## 3. 落地细节

### 3.1 全卡单一底色与最多 1 条头身细线（双端同构）

- 删除 `[data-meta-row]`、说明揭示条、失败原因块上的 `bg-bg-canvas/20`、`bg-bg-canvas/30`，删除内容区重复叠加的 `bg-bg-panel/40`；全卡所有横带区块直铺外卡同一底色（运行态 `bg-bg-panel`；桌面终态 `bg-bg-panel/40`、手机终态 `bg-bg-panel/60` 为外卡既有规格，本次不动外框）。
- 卡头下方**只有首个可见块**挂 `border-t border-line/50`（`metaRow` → `descRow` → `failure` → `body` 依次判定前面块是否存在）；运行态 `showSweep`（`card-sweep` 1px 金线）下全卡 0 条 `border-t`，内部各块之间纯靠 `pt/pb` 留白与字号阶梯区分。
- **静态守卫踩坑**：首轮把判定提前存成 `showMetaTopDivider` 等局部布尔变量再插值进 `className`，被 `ui-guard.mjs` U10'（`card-sweep-adjacent-border-t`）判为未受 `!showSweep` 保护；改为在 `className` 模板字符串里**内联** `${showSweep || hasMetaRow ? '' : 'border-t border-line/50 '}`（守卫正则可识别 `INACTIVE_GUARD_RE` 的 `!showSweep` / 三元条件）后 U10' 全绿。

### 3.2 层序固定与统计行完整同排

- 层序固定为：**卡头 → `[data-meta-row]`（`flex flex-wrap`）→ 说明揭示条 → 失败原因块（仍在 `max-h-[440px]` / `max-h-[380px]` 滚动容器之外、不随卡级 `open` 消失）→ 阶段列表 / 空态**。
- `Tokens` / `Tool calls`（`TOOL CALLS`）/ `Total time`（`TOTAL TIME`）三个指标始终并排留在同一 `[data-meta-row]` 内（窄宽只允许同行内 `flex-wrap` 折行），不拆散、不塞进卡头第一行、也不再被失败原因块夹在中间。`hasMetaRow` 仍由 `hasWorkflowMetaRow` 按真实读数决定，零读数整行不渲染（契约 387 演进后 ⓘ 已在卡头）。
- 卡级 `open=false` 只收起阶段内 step 列表与底部结论摘要（`open && failure.summaryText`）；统计行、展开中的说明、失败原因与阶段标题行保持可见（契约 385 `headerIntent` 与 `isWorkflowHeaderExpanded` 未改）。

### 3.3 失败原因块按 `failure.text` 轻重分级与间距收口

- **有真实错误正文（`failure.text` 非空）**：外层 `[data-workflow-failure]` 透明无红框无红底，内部包一层 `border-l-2 border-err/50 pl-2.5` 纯左细红线；保留红色 `FAILURE REASON` 微标（`CircleAlert` 10px + 大写 10px）、`展开/收起`（`reasonOpen`）与 `复制`（`useCopyFeedback`，桌面带 `Tip`，手机 28px `h-7` 热区与轻触感规则）及正文 `line-clamp-2` / 展开限高滚动（桌面 `inlineDetailEnabled` 240px、否则 120px；手机 200px）。`pt` 与 `pb` 拆开写（无上方块 `pt-2.5 pb-1`、有上方块 `pt-2 pb-1`），避免 `py-2.5` 与下方 `body` `pt-2` 叠加出 18–24px 跳变间距（审核 P2 修复）。
- **无真实错误正文（`failure.text === ''`）**：省去大写 `FAILURE REASON` 标题行与复制/展开按钮、不挂 `.border-l-2`，收成单行 `flex items-start gap-1.5 text-[11.5px] leading-[18px] text-ink-soft`（小红 `CircleAlert` 12px `mt-[3px] text-err/80` 精确对齐 18px 首行盒中心，窄屏折行时图标锚定首行）；保留 `id={wfFailureId}` 与 `data-workflow-failure-body="1"`。下方 0 成员空态句用 `py-0.5`、滚动区 `pt-0.5` 紧凑衔接，不再出现三句各占一条色带的松散结构。

### 3.4 既有契约兼容

契约 81（终态失败外框仍中性 `border-line`，左细线属内缩语义条非四边红框）、契约 385（`headerIntent` 三态与箭头方向不变）、契约 387（说明按需揭示、揭示条在滚动区外、本地 `descOpen` 态、28px 触屏热区）、契约 300（`card-sweep` 与 `showSweep` 判据不变）、契约 851（`mission-card` 下 `inlineDetailEnabled=false` 的 120px 原因限高、200px 内容限高与行点击直开窗口级大窗 `openExecTranscript` 不变）均保持兼容。

## 4. 关键文件与改动

| 文件 | 改动 |
|---|---|
| `src/renderer/src/components/WorkflowCard.tsx` | 单底色去横带底衬、首个可见块单线归属（内联 `showSweep` 守卫）、层序重排（meta → desc → failure → body）、失败原因纯左细红线 / 单行兜底分级与紧凑留白 |
| `mobile/src/components/TurnParts.tsx` | 同上双端同构（保留 `haptics.impact('light')`、28px 热区与 `max-h-[380px]` 滚动容器判据） |
| `src/renderer/src/components/MessageItem.workflowCard.test.tsx` | `WfFixture` / `makeWorkflowMsg` 支持 `usage`（返回类型收窄为 `Extract<UnifiedMessage, { kind: 'tool_call' }>`）；更新统计行单底色断言并补齐无读数缺原因、三读数同排、仅说明展开终态/运行态、说明+失败共存 `border-t` 计数矩阵（`=== 1` / `=== 0`）、`outerHTML` 与 `.border-l-2` 精确断言、桌面折叠后原因仍在 |
| `mobile/src/components/TurnParts.workflowCard.test.tsx` | 与桌面对偶更新/补齐断言；修正测试复用 `root` 导致本地 `descOpen` 串扰（运行态用例先 `unmount` 再新建 `createRoot`） |
| `docs/agents/ui.md`、`scripts/contract-verify.json` | 新增契约 871 及 `kind: visual` 强绑定（文档攒批留工作区，未进代码 commit） |

## 5. 验证

- **只读子代理代码审核**：审核实现本体 **0 P0 / 0 P1**，报 4 条 P2（`py-2.5` 间距跳变、补 `usage` 后「缺原因 + 无读数」失测、`innerHTML` 漏检外层类名的假绿洞与边界缺口、双端断言不对等）与 Nit 标题/注释 —— 全部 P2 与过时测试标题已在原 4 文件内修完。
- **定向单测（按契约 417 未跑全量）**：`npx vitest run src/renderer/src/components/MessageItem.workflowCard.test.tsx mobile/src/components/TurnParts.workflowCard.test.tsx src/renderer/src/components/WorkflowCard.execModal.test.tsx src/renderer/src/components/mission/LiveSessionCard.subagentModal.test.tsx` → 初跑 4 文件 **109/109 通过**；收窄 `makeWorkflowMsg` 返回类型后单独复跑 `MessageItem.workflowCard.test.tsx` **31/31 通过**。
- **类型与静态守卫**：`tsc --noEmit -p tsconfig.web.json`（另带 `ui-guard` 前置 tsc 段）、`npm run typecheck:mobile`、`npm run typecheck:tests` 均 exit 0；`node scripts/ui-guard.mjs` U1–U13' 全绿（含 U10' `card-sweep 叠线 0 处`），`hooks-guard` / `check-reuse` 等通过；`node scripts/agents-md.mjs sync && node scripts/agents-md.mjs check` 通过（824 条契约）。整合工作树另有并发会话的 `typecheck:node`、`arch-budget-guard` 与契约 197 强绑定报错，均不属本改动面、未触碰。
- **接缝包与改动面**：`node scripts/run-seam-tests.mjs --files src/renderer/src/components/WorkflowCard.tsx,mobile/src/components/TurnParts.tsx` 未命中接缝包（17 包已校验跳过）；本对话纯净代码 commit `cdd6a3b2` 仅含上述 4 个代码/测试文件（0 文档混入），其余并发会话在途改动未触碰。

## 6. 待用户实测

当前会话无运行中 Electron / 真机窗口，视觉**待用户实测**（未声称已验收）：

1. **图 1 场景（暗色/浅色桌面 + 手机端）**：打开 0 成员失败、无错误原文、仅有耗时的卡（如 `mr248-api-validation-review`）——整卡上下底色一致、仅卡头下 1 条细线；依次为单行 `TOTAL TIME 0.7s` → 小红图标 + 「The engine did not report a failure reason / 引擎未提供失败原因」单行提示（无大写标题、无按钮）→ 紧邻「未启动任何子代理」空态句，无夹心黑带。
2. **图 2 场景（运行中折叠卡）**：卡头下仅有金色 `card-sweep` 扫光线、无 `border-t` 叠线；`TOKENS` 与 `TOTAL TIME`（及有值时的 `TOOL CALLS`）同排在统计行与阶段行之间且同底色，点阶段行一次即开卡并展开该阶段。
3. **有真实长错误正文的失败卡**：错误块为内缩纯左细红线（无红底、无四边红框），点「展开」或卡头（`headerIntent` 允许时）可展开全文、「复制」写入完整清洗文本；再点卡头 ⓘ 展开说明时，说明位于读数行与失败原因之间且全卡仍保持单一底色、全卡 `border-t` 不超过 1 条。

> **行为口诀**：工作流卡卡头以下全卡一块底、最多首块一条细线（`card-sweep` 时零线）；读数永远三件套同排紧跟卡头、不拆不塞首行也不夹进失败里；有原文才配左细红线与小标题，无原文一行小红图标兜底到底。

