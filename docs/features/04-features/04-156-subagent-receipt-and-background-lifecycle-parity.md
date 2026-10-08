# 4.156 跨引擎子代理/后台派发回执正名与后台活跃生命周期契约 · Kimi 等待卡任务具名化 · 双端展开态「任务/结果」状态机

> 状态：✅ 已上线 · 2026-09-12
> 涉及端：主进程引擎适配层（`src/main/engine/`）+ 共享类型（`src/shared/`）+ 远程投影（`src/main/remote/`）+ 桌面端渲染层（`src/renderer/src/`）+ 移动端（`mobile/`）
> 影响范围：子代理任务卡（`TaskCard`）、工具调用流生命周期、后台任务挂起等待、跨引擎多智能体协同

---

## 1. 背景与用户诉求

在多智能体协同（Subagent）与后台任务（Background Task）场景下，用户在桌面端与移动端使用过程中遇到了以下认知混乱与生命周期状态割裂问题：

1. **「派发回执」误作「执行结果」混淆视听**：
   当上游引擎（如 Kimi KAP、Opencode、OMP、Codex 等）派发后台子代理或后台任务时，返回的往往只是一个系统派发确认（ack），如 `<task id="job-c1" state="running">` 或 `task_id: agent-xxx, status: running, next_step: ...`。前端此前一律将该工具调用的回执文本挂上「执行结果 / Result」标签，用户误以为任务已经产出了结论。
2. **回合收尾提前杀死后台活跃状态（假阳性收敛）**：
   在会话主回合结束（`turn.ended`）时，渲染层（`chatStore.ts`）此前会无差别将工具卡收敛为完成态。这导致真正的后台子代理或后台进程（如长耗时调研、后台测试）仍在跑，前台卡片却在回合一结束就闪现勾选完成，严重破坏了多智能体运行态的连续性与真实性。
3. **Kimi KAP 后台等待卡充斥随机裸 ID**：
   Kimi KAP 在等待后台任务时，前台会生成形如 `Waiting up to 600s for task bash-27lu2gp4` 的等待卡。由随机 hash 构成的任务 ID 缺乏业务语义，用户完全无法获知当前正在等待什么命令或后台任务。
4. **子代理执行中展开误显「执行结果」引发理解倒错**：
   用户反馈并附双端实拍截图：「怎么现在手机和桌面，在 subagent 刚开始执行还没出结果前，展开还显示『执行结果』『结果』，点开看到的明明是刚发出去的任务提示词，太容易让人产生误解」。

---

## 2. 根因分析

1. **系统设计遗漏「派发确认 ≠ 最终执行结果」语义分流**：此前架构未定义派发回执（Receipt）标记，将工具调用的返回文本机械等同于执行结果输出；
2. **缺乏通用的后台任务活跃态（Background）防护契约**：早期仅针对特定引擎（如 Claude 或 OMP 批量 task）做局部硬编码豁免，缺乏跨引擎统一标记，导致其他引擎的独立子代理在回合收尾时被提前置为完成；
3. **等待卡缺少任务上下文名称映射**：KimiKapAdapter 仅直传底层引擎工具入参的原始参数，未与事件流及回执中的任务描述建立关联；
4. **TaskCard 展开区文本标签静态硬编码**：无论是桌面端 `MessageItem.tsx` 还是移动端 `TurnParts.tsx`，展开区域的文本标签均固定写死为 `t('subagentResult')`（结果 / 执行结果），未建立跟随任务卡生命周期（running / completed / receipt）动态切换的状态机。

---

## 3. 架构设计与落地细节

### 3.1 跨引擎类型与标记基建（`src/shared/types.ts` / `src/shared/remote.ts`）
- 在 `ToolCallContent` 中扩充两项跨引擎通用核心标记：
  ```ts
  export interface ToolCallContent {
    /** 标记该卡由后台独立生命周期接管：回合结束（turn.ended）不得提前收敛为完成态，
     *  真实终态恒由引擎后续异步事件驱动。 */
    background?: boolean;
    /** 派发回执标记：detail 为后台任务派发确认（ack/task_id）而非最终执行产物，
     *  UI 将展开摘要标签由「结果」正名为「派发回执」。 */
    receipt?: boolean;
    // ...
  }
  ```
- 远程投影层（`src/main/remote/settingsProjection.ts`）与移动端协议（`mobile/src/rpc/protocol.ts`）同步将 `receipt` 原样透传至 `RemoteTaskCardView`，实现跨端状态同构。

### 3.2 适配层全引擎覆盖（除 antigravity/kimi ACP 保持现状外全量收口）
1. **Kimi KAP（`src/main/engine/kimi/KimiKapAdapter.ts`）**：
   - **回执改写与正名**：后台派发的 `tool.result` 不再原样抛出冗长生硬的系统参数，统一改写为本地化短文案（如 `已在后台运行，完成后自动汇报 — 任务描述` / `Running in background; will report back when done — ...`）并打上 `receipt: true`（不打 background，自身作为派发动作终态）；内置 `isError` 防御，确保派发失败报错时不误判为回执；
   - **独立执行卡活跃保活**：分派出的 `subagent:<id>` 独立执行卡打上 `background: true`，回合结束不受牵连，持续保持金色星环引力公转动效直至 `subagent.completed`。
2. **Claude（`src/main/engine/claude/ClaudeAdapter.ts` / `src/renderer/src/store/chatStore.ts`）**：
   - 异步分支开卡补齐 `background: true`；
   - `chatStore.ts` 中彻底删除原先 `stamp?.engine !== 'claude'` 的引擎名硬编码豁免，统一以通用 `if (m.content?.background) return m;` 统一收拢。
3. **Codex（`src/main/engine/codex/CodexAdapter.ts`）**：
   - 子代理开卡即附带 `background: true`，彻底消除「主回合结束先闪一下完成态勾选、数秒后真实终态到达再次刷新」的界面跳变。
4. **Opencode（`src/main/engine/opencode/OpencodeAdapter.ts`）**：
   - 拦截后台任务的原始 XML 回执（`<task id="..." state="running">`），改写为本地化友好提示并打上 `receipt: true`。
5. **OMP（`src/main/engine/omp/OmpAdapter.ts`）**：
   - 单发异步 task 卡补发 `tool.upsert` 附带 `receipt: true` 标记（批量 fan-out 批量 task 维持既有 background 拆卡机制）。

### 3.3 Kimi KAP 后台等待卡任务名具名化映射（`bgTaskNames` 机制）
- **三路互补登记链路**：
  1. **权威事件登记（首选）**：`background.task.started` 事件到达时，从 `info.taskId` 提取并在 `bgTaskNames` 登记 `info.description`；
  2. **回执文本提取（补充）**：`tool.result` 阶段解析回执中的 `description:` 字段建立配对；
  3. **发起卡标题回退（兜底）**：无显式 description 时（如后台 bash 进程），自动取发起工具卡的开卡标题/命令行。
- **开卡标题动态改写（`rewriteBgWaitTitle`）**：
  在 `tool.call.started` 阶段匹配 `Waiting up to Ns for task <id>` 正则，若命中了已登记的具名映射，自动转换为：
  `等待后台任务：{name}`（英文：`Waiting for background task: {name}`），彻底消灭无意义的长串 hash 裸 ID。

### 3.4 双端 TaskCard 展开内容状态机精细化重构
针对子代理在执行初期展开看到任务书却被冠以「结果」标签的缺陷，桌面端与移动端同构重构展开摘要标签状态机：
- **进行中（`active` / `status === 'running'` 且非 receipt）**：
  标签展示为「**任务 / Task**」（桌面/移动新增 i18n 词条 `subagentBrief`）；用户点击展开时清晰明确当前看到的是发给子代理的**任务书/提示词**；
- **已完成（`completed` / `idle`）**：
  标签切换为「**执行结果 / Result**」（`subagentResult`），此时文本已被子代理实际执行输出覆盖；
- **派发回执（`receipt === true`）**：
  优先展示「**派发回执 / Dispatch receipt**」（`subagentReceipt`），清晰标明当前内容仅为后台派发的受理凭证。

---

## 4. 改动模块与关键文件清单

| 文件 | 改动说明 |
| :--- | :--- |
| `src/shared/types.ts` | `ToolCallContent` 扩充 `background?: boolean` 与 `receipt?: boolean` 跨引擎通用标记 |
| `src/shared/remote.ts` | `RemoteTaskCardView` 补齐 `receipt?: boolean` 字段透传 |
| `src/main/remote/settingsProjection.ts` | `toRemoteTaskView` 增加 `receipt: c?.receipt || undefined` 投影放行 |
| `src/main/engine/kimi/KimiKapAdapter.ts` | 后台回执文案改写 + `receipt` 标记；`subagent` 执行卡 `background` 标记；`bgTaskNames` 等待卡任务名具名改写 |
| `src/main/engine/claude/ClaudeAdapter.ts` | 异步任务卡补齐 `background` 标记 |
| `src/main/engine/codex/CodexAdapter.ts` | 子代理开卡携带 `background` 防提前收敛 |
| `src/main/engine/opencode/OpencodeAdapter.ts` | 后台 task 抑制裸 XML，改写友好短文案并打 `receipt` |
| `src/main/engine/omp/OmpAdapter.ts` | 单发 task 工具调用补发 `receipt: true` 标记 |
| `src/renderer/src/store/chatStore.ts` | 删除 claude 引擎名硬编码豁免，统一以通用 `content.background` 守卫后台活跃态 |
| `src/renderer/src/components/MessageItem.tsx` | 桌面端 TaskCard 展开内容标签状态机（进行中「任务」vs 完成「结果」vs 派发回执） |
| `src/renderer/src/i18n/domains/misc.ts` | 补齐桌面端 `subagentBrief` 与 `subagentReceipt` 中英词条 |
| `mobile/src/rpc/protocol.ts` | 移动端 `RemoteTaskCardView` 镜像补齐 `receipt?: boolean` |
| `mobile/src/components/TurnParts.tsx` | 移动端 TaskCard 展开内容标签状态机（与桌面同构） |
| `mobile/src/i18n/zh.ts` / `en.ts` / `types.ts` | 移动端补齐 `subagentBrief` 与 `subagentReceipt` 多语言词条 |

---

## 5. 研发规范沉淀（AGENTS.md）

在 `AGENTS.md`【多引擎与子代理协同契约】章节固化两条强制规则：
1. **子代理与后台任务派发回执正名与活跃态防提前收敛契约（强制）**：
   上游引擎在派发后台任务或异步子代理时返回的系统派发确认（ack/XML/task_id）属于派发回执而非执行产物，适配层必须收敛为友好文案并标记 `receipt: true`，UI 展开摘要标签正名为「派发回执」，严禁作为执行结果混淆视听；真实在后台运行的独立子代理必须打上 `background: true`，回合结束（`turn.ended`）严禁因无增量输出将其粗暴收敛为已完成，真实终态恒由引擎后续异步事件驱动。
2. **子代理任务卡展开内容状态机与等待卡具名化契约（强制）**：
   双端任务卡（`TaskCard`）展开摘要标签必须随卡片生命周期状态机精准分流：进行中（running）且非回执时严格展示「任务 / Task」，终态完成时切换为「结果 / Result」，派发回执卡优先展示「派发回执」；Kimi 等引擎后台等待卡（`Waiting up to Ns for task <id>`）必须结合 `background.task.started` 与回执 `description` 具名映射为可读任务名（`等待后台任务：xxx`），严禁向用户暴露裸任务 ID。

---

## 6. 自动化测试与全量验证

- **单元测试**：
  - `src/main/engine/kimi/KimiKapAdapter.test.ts` 新增后台任务等待卡具名改写与回执配对测试（30/30 全绿）；
  - `src/main/engine/opencode/OpencodeAdapter.test.ts` 新增后台 task 派发回执标记与文案测试（全绿）；
  - `src/main/remote/settingsProjection.test.ts` 新增 `receipt` 字段投影透传测试（全绿）；
  - 全工程 6 大核心引擎测试文件（Claude/Codex/Opencode/OMP/Kimi/Projection）219 项单测全部 PASS。
- **静态类型与代码质量**：
  - 桌面端双配置编译检查：`npm run typecheck`（Node + Web 双配置）零错误通过；
  - 移动端 TypeScript 编译检查：`mobile/tsconfig.json`（`npx tsc --noEmit`）零错误通过。

---

## 7. 回执行在有任务书时不再呈现（2026-10-07，功能设计遗漏补齐，契约 371）

**背景与用户诉求**：用户看手机端 dsh 会话截图提问「这派发回执有啥用？都有任务书了就不需要这个了吧？」——截图里那张子代理卡已经带完整任务书（卡标题 + 任务书气泡），卡尾却还挂着一行 `started subagent ac368442-b1f1-4505-8341-acea1e3595fe`。

**根因（功能设计遗漏：只规划了「回执要正名」，没规划「回执何时是冗余」）**：§1-§6 那批工作把「派发回执」从「冒充执行结果」纠正为「如实标注为回执」，方向正确；但判据只到「这段文字是什么」，没有回答「这段文字**还需不需要呈现**」。于是凡 `receipt: true` 的卡一律渲染回执行 —— 而这张卡上「已受理」这件事本就有更准的承载（`background` 微标 + 在途进度行 + 卡头星环），多出来的那行只重复一次「已派发」；代价是 dsh 这类**未改写回执文案**的引擎会把裸 childId 直接摆上卡面（与 `docs/agents/architecture.md` 「严禁向用户暴露裸任务 ID」相冲）。

**分档按数据而非按引擎**（真机取证：全库 1085 张 `receipt` 卡，54 张命中本判据）：

| 通道 | 回执卡上是否带任务书 | 处置 |
| :--- | :--- | :--- |
| dsh / opencode / kimi KAP / omp task | ✅ 带（`captureTaskPrompt` 同卡浅合并） | 隐藏回执行 |
| claude 后台 **Bash** 命令卡 | ❌ 不带（`toolInputContent` 对 Bash 不捕获） | 保留（回执是唯一交代去向处） |
| antigravity | ❌ 不带（任务文本经 `content.text` 承载而非 `taskPrompt`） | 保留（同上） |

注：kimi 并非恒带任务书（真机早期 33 张 `keys=[text,receipt]` 无任务书 → 落「保留」档）；omp 单发 task 的回执帧本身不带任务书，靠**同一 `toolCallId` 浅合并**与开卡帧凑齐。故判据只看卡上的字段，不看引擎名。

**落地细节**：

- **判据（跨端单一真源）**：`@shared/subagentTranscript` 新增 `isReceiptRowRedundant(receipt, taskPrompt)` —— **只认「任务书正文在不在」**。`taskPromptMissing` 刻意**不参与**：它与 `taskPrompt` 同时在场是自相矛盾的陈旧旗标（codex 收卡按 `taskPromptSent` 挂 missing，而 `taskPrompt` 由浅合并保活），若让 missing 压过正文，会因远端投影在有正文时抹掉该键（`settingsProjection` 的 `taskPromptMissing: c?.taskPrompt ? undefined : …`）而导致**桌面保留、手机隐藏**的双端端差。
- **接线六处**：桌面卡面（`MessageItem.tsx` 两处摘要段门控）、手机卡面（`TurnParts.tsx` 两处）、双端放大视图（桌面 `SubagentTranscriptModal`、手机 `SubagentTranscriptBody`）。
- **只作用于呈现层**：`content.receipt` 标记本身与 codec / `historySeed` 那套「回执 ≠ 结果」数据层守卫（`codec/subagentCard` 的 `subagentResultText`）**一律不动** —— 标记是数据层语义，喂给下游模型时仍须如实标注（契约 363 / 282）。
- **连带修复（手机端空面板条）**：回执行被隐藏后，旧面板入口条件里的 `!!summary` 仍为真 ⇒ 照常渲染一个空的 `border-t` + 底色条（用户看到一条无缘无故的横线与留白）。入口条件按「块内实际会渲染什么」收紧为 `(!!summary && !briefOnly && !receiptRowHidden)`；既有的 `briefOnly` 同款空洞一并收掉。

**验证**：

- 判据与双端卡面锚点 **93 例**（`src/shared/subagentTranscript.test.ts` + `MessageItem.taskSummary.test.tsx` + `TurnParts.taskCard.test.tsx`），两处放大视图锚点另 **4 例**（此前无覆盖：摘掉门控相关套件全绿）。
- **可失败性双向验证（契约 203）**：判据改 `return false`（旧行为）→ 6 红；改 `return receipt === true`（恒真）→ 3 红；卡面摘掉 `!receiptRowHidden` → 双端各 1 红；两处放大视图摘掉门控 → 各 1 红；恢复后全绿。
- 全量：`npm run typecheck` 三配置零错误；桌面 components **1135 例**、手机 components **822 例**、`src/main/engine` + `test/conformance` + `src/main/remote` + `src/shared` + `test/` **4445 例**通过。

**待用户实测**：手机端下次遇到 dsh 后台子代理时，卡上应只剩任务书与「后台」微标，不再出现 `started subagent <uuid>` 那行。

---

> [← 返回总览](../index.md)
