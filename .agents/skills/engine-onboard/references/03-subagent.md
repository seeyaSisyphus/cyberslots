# 03 · 子代理三件套（任务卡 / 过程流 / 结果）

用户能看到的「子代理」就是一张卡：**任务书 + 过程流 + 结果**。新引擎接入时按本册逐项对齐；
拿不到的必须写成 `waived` + 机制理由，**不许假装有**（会造出永远转圈的卡）。

## 1. 权威锚点：让卡被识别为「子代理卡」

呈现分类已收口到双端唯一真源 `@shared/toolPresentation` 的 `toolPresentationOf`（契约 442）：

```
toolKind === 'task' || toolName.toLowerCase() === 'task' || content.bgWait
  || progress.transcript/events/tail 非空 || progress.activity != null
```

**严禁把裸 `progress.line`（含空串）或空数组当子代理卡判据**：kimi 等引擎的 `tool.progress` 会给普通命令卡写流式末行，认 `progress.line` 会把命令卡误判成子代理大卡。
常见编码：`omp` 走 `toolName='task'`，`claude`/`kimi`/`opencode`/`dsh`/`antigravity` 走 `toolKind='task'`，`codex`/`kimi` 后台子代理走 `toolName='subagent' + toolKind='task'`。

> ⚠️ **终态 upsert 必须原样保留 `progress` 与 `toolKind='task'`**（K7 `SubagentCardKernel` 统一兜住）：否则卡会从 TaskCard 掉回普通工具行；且 K7 通过 `getTurnId(toolCallId)` **锁定首次 `opened` 时的出生回合 `turnId`**，跨回合后台子代理的 `progress` / `settled` / `cancel-all` 恒归属该回合，严禁冲入 Turn 2。

## 2. 任务卡逐字段（9 字段，对应 `SUBAGENT_CARD_FIELDS`）

| 字段 | 要求 |
|---|---|
| `content.taskPrompt` | 引擎线网上**真实派发入参**。经 `@shared/subagentTranscript` 的 `captureTaskPrompt()` 统一捕获：只认字面字符串且 trim 非空（绝不 `String(v)` 造 `[object Object]`）。**不计大小全文产出**（2026-09-23 数据层整体去截断后，`TASK_PROMPT_MAX` 与 `truncateMiddle` 的调用点已从共享件删除），`taskPromptTruncated` 恒 `false` —— 该旗标置真的唯一来源是**引擎侧 preview 兜底**（如 codex `thread/started` 的不完整摘要） |
| `content.taskPromptTruncated` | **显式布尔**恒与任务书一起给出 —— 消费端据此提示「已截断」，不靠正文省略号反推 |
| `content.subagent.agentType` | 角色/类型名（claude `subagent_type`、KAP `agent_name`、omp `agent`、antigravity `type_name`/`role`）。**必须保活**：只带 model 的增量帧不得把它顶掉 |
| `content.subagent.name` | **逐子代理实例名**（区别于 `agentType` 角色类别，如 dsh v3 `subagent/catalog` 的 `name`）；协议无实例名时须显式登记 `unsupported`，不得拿 `agentType` 或线程通知昵称冒充 |
| `content.subagent.{model,modelsUsed,stats}` | 模型徽标与统计（tok / 耗时 / 工具数）；模型来源须如实标 `modelSource`（`'engine' | 'configured' | 'inherited'`） |
| `content.progress.line` | 卡内进度行（≤160 字符）。转录帧**必须随行携带当前真值**（空串会被渲染层浅合并冲空）；同一槽位只允许**单一写者**（契约 512：适配器自供行源时 `pushText`/`pushThink` 必须传 `line: false`） |
| `content.progress.tail` / `.events` | 旧口径的摘要回落（新引擎优先实现 `transcript`） |
| `content.progress.transcript` | 精细过程流，见 §3 |
| `content.receipt` | 该卡文本是**派发回执**而非执行结果；有 `taskPrompt` 时呈现层经 `@shared/subagentTranscript` 的 `isReceiptRowRedundant` 自动隐藏冗余回执行（契约 371） |
| `content.background` / `bgTracking` | 子代理跨回合在引擎侧后台运行（**有真终态事件**的通道才许打 `background: true`）；无终态通道按契约在 `bgTracking` 标 `'detached'` |
| `content.bgWait` | 这张卡在**等**后台任务（不是子代理本身），卡头换沙漏 |
| `content.autoApproved` | 免审批标（仅 omp headless） |
| **批量派发拆卡**（契约 463） | 单次派发携带多个子代理（如 omp `args.tasks[]`）时按成员拆成 N 张独立卡，卡号取稳定槽位键 `subagent-card:<parentToolCallId>:<slotIndex>` |

**`receipt` vs `background` 二分（契约 199，强制）**：

- **有真终态事件**的通道 → 打 `background: true` 并保持 `in_progress`，由引擎事件收卡（claude / codex）。
- **无终态事件**的通道 → **只打 `receipt: true`**（「派发即终态」是诚实表达）。
  **严禁给无终态事件的通道打 `background`** —— 卡会永远转圈（omp 有「台账挂一整夜」实证）。
  若你要把某个「无终态」通道改成 `background`，**必须同时补上收敛点**（引擎完成通知 / 下一回合起跑的兜底），
  否则就是拿掉那条实证的教训。
- 终态到达时必须**显式翻回 `background:false, receipt:false`**（浅合并语义，只发 text 会让卡永远挂着徽标）。

**一次派发 = 一张卡（2026-09-21 修订）**：后台派发**同样归并**到发起它的工具卡 —— 派发回执
（`receipt: true` + 短文案 + `background: true`）挂在这张卡上但**不写终态**，等子代理自己的
`completed/failed` 收卡。此前 kimi / opencode 把后台派发另开一张「执行卡」，同一次派发在界面上
裂成两张（回执卡立刻转灰 + 执行卡承载过程流/结果），用户读成「两个 subagent」，且在灰卡上
**永远看不到过程**（2026-09-21 报障）。例外仍各开独立卡：**找不到 `parentToolCallId`**（旧引擎）、
**swarm 成员**（N 子代理共享同一父调用）、**嵌套子代理**（父调用在另一子代理内部）、
**同一父卡已派生过子代理**（引擎内部重试：视图**存活期内**由 `parentTaken` 挡住；视图终态收卡
被删除后，归并资格随 `agentToolCalls` 条目一并失效 → 重试**另开一张独立卡**。这是有意的 ——
重试是**新的执行**，另开卡不谎报，且不必为「重新归并」把父条目永久留存（那是无界增长，见
KAP `agentToolCalls` 注释））。这四类里：**独立卡**仍由
`subagent.completed/failed` 收（有终态帧就收得掉），只有**父工具卡**是「回执即终态」
（它没有别的收尾路径）。
**已知取舍（帧序对调）**：回执先于 `spawned` 到达时，父卡会经历一次 `completed → in_progress`
翻回（卡面灰→亮闪一下）—— 这是为了不让「两张卡」复发的代价，UI 上属可接受瞬态。
各引擎的收敛点（**都必须在"有证据"处，不得按回合起跑猜** —— 后台任务跨回合存活是既定用法）：
claude = 子代理卡按工具 id 归并 + `task_notification` + child-exit/restart 的 `cancelOpenSubagentCards`；
kimi KAP = `subagent.completed/failed`（id 取 `subagentId ?? agentId`）+ 事件流确证丢失
（冷订阅重试耗尽）时 `cancelOpenSubagentCards`；opencode = ① 注入回合（按 `<task id>` jobId 精确锚、
描述兜底）② 子会话 idle（引擎自证「该会话无在途回合」）③ server 进程更替（job 是进程内 fiber）。

## 3. 过程流（`transcript`）的工程纪律

数据模型：`SubagentTranscriptEntry { seq; kind: 'text'|'think'|'tool_call'|'tool_result'; text?; input?; output?; toolCallId?; toolKind?; ok?; ts }`

**七条必须遵守**（这七条正是同一个 bug 被四家各修一遍的地方）：

1. **只发变化条目**：`text`/`think` 条目内容是**当前完整正文**（非 delta），渲染层按 `seq` 定位整体替换 —— 丢帧不损坏文本，重发幂等。
2. **`seq` 单调递增，同 seq = 同一条目更新**；`seq` 只作身份，不参与分组。
3. **尾沿节流**（`createTailCoalescer(300ms)`）：纯正文续写走 `schedule()` 合并；**结构事件（工具开条目 / 结果回填 / 终态）走 `flush()` 立即出**；卡销毁/终态必须 `cancel()`，否则闭包会把已收卡的陈旧状态再发一次。
4. **单条上限 8KB**（`truncateMiddle`：头 60% + `…` + 尾 40%）—— 无上限时「每次变化重发全文」会把 IPC 与落盘吹成 O(n²)。
5. **结构事件的顺序**：先 `flush` 旧尾条 → 再 push 新条目 → 再 flush 新条目。顺序反了，边界前最后一截正文会永久停留在过期版本。
6. **尾沿 flush 必须现场读回当前全文**，不能发「调度时抓的快照」（那会下发中间态）。
7. **工具调用与结果**：自足式（结果写回同一条目、`kind` 保持 `tool_call`）或分离式（另发 `tool_result`）都可，但 `kind` 改成 `tool_result` 会让重建式消费方失去与工具名的配对（工具卡退化成无名卡）。**配不上时单独成卡，绝不静默丢内容。**

**环形上限 2000 条**；自足式实现由共享件 `SubagentStream.patchTool` 按 id 检索（不再手写 `toolAt` 下标平移）。
按需查看**完整历史**（契约 440）时走「直接增量读转写文件（4MB / 20000 条有界 + realpath 双锚校验）为主，引擎 `readSubagentTranscript` RPC 仅作一次性兜底」。

## 4. 结果

- 落点：`content.text`（卡内文本）。渲染层标签按 `receipt ? 派发回执 : active ? 任务 : 结果摘要` 切换。
- 截断：**用共享常量** `SUBAGENT_TRANSCRIPT_ARG_MAX` / `SUBAGENT_TRANSCRIPT_OUTPUT_MAX`
  （`@shared/subagentTranscript`，入参 2000 / 输出 4000）—— 2026-09-21 收敛前四家各写一份
  且**值完全相同**，而当时文档与代码注释都写着「各家不同」（错结论，实测值一致、截断函数
  同为 `truncateMiddle`）。新引擎直接 import，别自定上限。
- 失败：`status:'failed'` + `content.text = error`；中断：`status:'canceled'`。
- **不要**把任务书原文当结果（KAP 刻意让 `content.text === taskPrompt` 同源同规范化，靠全等去重；
  写成未经 trim 的原文会让任务书重复显示一遍）。

## 4.5 子代理**用量与生成时长**必须并入父回合（契约 412）

- **两条铁律**：
  1. 子代理烧掉的 token 属于**它所在的那个回合** —— 必须并入 `turn.ended.usage`，
     并按模型分账（`byModel`，各段之和 ≡ 总量；引擎未自报模型的部分由统计侧按残差归行模型）。
  2. **派生流生成时长必须与 token 同批次、同入口入账**（契约 412）：子代理输出并入父回合账本时，
     适配器必须通过 `usage.subagent-duration`（父回合 `turnId` + 实测时长 `durationMs`）同批上报，
     禁止只把 token 并入父回合而分母只量父级流（会把 t/s 放大 7~20 倍）；拿不到时间戳真值就只向少计容错、不上报、不拿父卡墙钟兜底。
  实测口径差：claude / opencode 都曾**只把子代理用量留在卡上或干脆丢掉**（opencode 连卡上都没有
  —— 子会话 `step-finish` 落进了 `default: return`），codex / KAP 曾并入了总量但**记在主模型名下**。
- **卡上的数字不是消费量**：claude 子代理卡的 `stats.totalTokens` 是**上下文大小**
  （实测 13436 vs 该子代理真实消耗 38646，差 3 倍），**不能**拿它当用量并入统计。
- **拿一次真机回合自证**：Σ各模型 ≡ 回合总量；子代理模型在 `byModel` 里有名有姓。
  探针见 `scripts/probe-claude-usage-split.mjs`（真适配器 + 真 CLI，8 条断言）。
- 统计侧实现：`UsageRow.byModel` / `UsageRow.genMs` → 四出口唯一真源 `src/main/usage/effectiveUsageCore.ts`（`computeRowSegments` / `computePricedRowSegments` / `collectEffectiveSessionRows` 统一处理残差归段、费率分摊与跨源去重；`SessionManager.rowSegments` 仅作兼容委派）→ `usageStats` 按模型桶 / `ownUsageCost` / `snapshotSessionUsage` / `turnUsageCosts`（四个出口，见 `04-pitfalls.md` 元坑 11）。

## 5. 引擎能力矩阵（现行 8 引擎真况）

> 历史对照说明：`kimi ACP` 已于 2026-09 移除（引擎只剩 KAP 通道），`qoder` 已于 2026-11 退役删除，`antigravity` 已重接并认证为现行 8 引擎之一。

| 维度 | claude | codex | kimi KAP | opencode | omp（RPC） | dsh | antigravity | pi |
|---|---|---|---|---|---|---|---|---|
| 任务书全文 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅（`captureTaskPrompt`） | ❌（无子代理面） |
| 角色/类型名 `agentType` | ✅ | ✅（`agentRole`） | ✅ | ✅ | ✅ | ❌ 协议无此入参 | ✅（`type_name`/`role`） | ❌ |
| 实例名 `name` | ❌ | ❌ | ❌ | ❌ | ❌（入参自选名不作权威身份） | ✅（v3 `catalog.name`） | ❌ | ❌ |
| 过程流 `transcript` | ✅ | ✅ | ✅ | ✅ | ✅（`set_subagent_subscription('events')` + `SubagentStream`） | ✅（子会话 `follow` 实时流 + `turnOutline` 兜底） | ✅（brain `transcript_full.jsonl` 增量尾随 + `SubagentStream`） | ❌ |
| 摘要进度行 | ✅ | ⚠️ 仅 line | ✅ | ⚠️ 仅 line | ✅ | ✅（末回合产出首行） | ✅ | ❌ |
| 结果 `resultText` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ 结算通知收尾正文 | ✅（子会话完成消息收卡；回执标 `receipt`） | ❌ |
| 卡面统计 `stats` | ✅ | ❌ | ❌ | ✅ | ✅（`progress.tokens` 等，不含 cacheRead） | ✅（子会话 `projections`） | ❌ | ❌ |
| transcript 落盘读取 | ⚠️ `outputFile` | ❌ | ❌ | ❌ | ✅ `sessionFile` 同目录 `<agentId>.jsonl` | ⚠️ 子会话自存（实时走 follow） | ✅ `sessionFile` 直读 brain `transcript_full.jsonl` | ❌ |
| 状态机完整性 | ✅ | ✅ | ✅ | ✅ | ✅（`subagent_lifecycle` + `agent_end`/`session_settled`） | ✅（`catalog` + 结算通知） | ✅（异步子会话完成收卡 + `bgTracking` 按可控性标 `live`/`detached`） | ❌（9 字段全标 `unsupported`） |
| 用量并入父回合 + 按模型分账 | ✅ | ✅ | ✅ | ✅（含 `genMs`） | ✅（转写增量全桶 + `SubagentGenClock` 时长） | ❌ 父流无该通道（子会话只读补卡面） | ❌ | — |
| 角色模型配置 | ✅ hotApply | ✅ spawn 级 | ✅ unified | ✅ 全局 env | ✅ config overlay | ❌ | ❌ | ❌ |
| 并发 / 嵌套 | 并发✅ 嵌套只留一行 | 并发✅ 孙代理静默丢 | 并发✅ | 并发✅ 孙代不订阅 | 并发✅ fanout 按槽位拆 N 卡 | 并发✅（每 child 一条 catalog + 结算通知） | 并发✅ | — |
>
> **完整历史与磁盘路径**：卡内实时过程流随消息落盘；暴露 `sessionFile` 的引擎（`omp` / `antigravity`）按契约 440 由主进程增量直读转写文件补全完整历史，其余未暴露可直读文件系统的引擎如实不伪造独立回放路径。
>
> **dsh 的父流子代理面**（与「引擎无此概念」的写法区分开）：跟随父会话的那一条
> `session/follow` 流上，关于一个子代理只有三样东西 ——
> `subagent/catalog`（创建事实：`childId` / `mode` / `label`）、
> `tool/result` 的 `started subagent <id>`（派发回执）、
> `user/message{source.kind:'subagent-settled'}`（终态：`summary` + 子代理收尾正文）。
> **父流没有 callId ↔ childId 的显式关联**，适配层靠 `label === description` 缝合
> （`DshAdapter.attachSubagentCatalog`）。过程流 / 用量 / 模型在父流没有 —— 本端用
> **子会话 follow 实时流**（`session/follow` 的 subagent 地址 + `assistantStream`，
> 官方 openChild 同款；认领即开、收卡即收）补运行中明细，收卡后再以
> **一次性** `session/projections(childId)` 兜底权威模型/用量
> （`DshAdapter.hydrateSubagent`）；**角色**则全链无此
> 概念（工具无角色入参、父/子投影都不带），如实不产。

## 6. 拿不到时的正确写法

| 情况 | 写法 |
|---|---|
| 任务书拿不到 | `content.text` 承载任务书 + `receipt:true` 正名「派发回执」，并在矩阵写 `waived` + 机制理由 |
| 过程流拿不到 | 矩阵写 `waived`（附「上游协议不暴露子代理流」的**证据**，如源码位置或报文），卡上给一句诚实的固定文案（例：「已派发，子代理后台运行中（headless 不回传过程流）」） |
| 结果拿不到 | 同上；回合末统一收卡，**不要**让卡永远 `in_progress` |
| 派发回执会留作结论 | 收卡时**必须**用结果或引擎自己的结算陈述覆盖 `content.text` —— 否则「结果摘要」栏会显示 `started subagent <id>`（dsh 真机回放实测到的假结果） |

**绝不允许**：为了「看起来完整」而伪造过程流 / 结果，或给无终态事件的通道打 `background`。
