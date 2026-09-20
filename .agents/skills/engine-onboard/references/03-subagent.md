# 03 · 子代理三件套（任务卡 / 过程流 / 结果）

用户能看到的「子代理」就是一张卡：**任务书 + 过程流 + 结果**。新引擎接入时按本册逐项对齐；
拿不到的必须写成 `waived` + 机制理由，**不许假装有**（会造出永远转圈的卡）。

## 1. 三条硬锚点：让卡被识别为「子代理卡」

渲染层三处同口径拷贝判定（改一处必漏其余，故判据要靠适配器侧锚点）：

```
toolName.toLowerCase() === 'task'  ||  toolKind === 'task'  ||  !!content.progress
```

**三选一即可**：omp 走 `toolName='task'`，claude/kimi/opencode 走 `toolKind='task'`，
codex/KAP 走 `toolName='subagent' + toolKind='task'`。

> ⚠️ **终态 upsert 必须原样保留 `progress`**：否则卡会从 TaskCard 掉回普通工具行
> （omp / antigravity 的源码注释都专门警告过这一点）。同理 `toolKind='task'` 不能在收卡帧丢失。

## 2. 任务卡逐字段

| 字段 | 要求 |
|---|---|
| `content.taskPrompt` | 引擎线网上**真实派发入参**。经 `@shared/subagentTranscript` 的 `captureTaskPrompt()` 统一捕获：只认字面字符串且 trim 非空（绝不 `String(v)` 造 `[object Object]`），超长按 `truncateMiddle` 截到 `TASK_PROMPT_MAX`（64KB） |
| `content.taskPromptTruncated` | **显式布尔**恒与任务书一起给出 —— 消费端据此提示「已截断」，不靠正文省略号反推 |
| `content.subagent.agentType` | 角色/类型名（claude `subagent_type`、KAP `agent_name`、omp `agent`）。**必须保活**：只带 model 的增量帧不得把它顶掉 |
| `content.subagent.{model,modelsUsed,stats}` | 模型徽标与统计（tok / 耗时 / 工具数） |
| `content.progress.line` | 卡内进度行（≤160 字符）。转录帧**必须随行携带当前真值**（空串会被渲染层浅合并冲空） |
| `content.progress.tail` / `.events` | 旧口径的摘要回落（新引擎优先实现 `transcript`） |
| `content.progress.transcript` | 精细过程流，见 §3 |
| `content.receipt` | 该卡文本是**派发回执**而非执行结果 |
| `content.background` | 子代理跨回合在引擎侧后台运行（**有真终态事件**的通道才许打） |
| `content.bgWait` | 这张卡在**等**后台任务（不是子代理本身），卡头换沙漏 |
| `content.autoApproved` | 免审批标（仅 omp headless） |

**`receipt` vs `background` 二分（契约 199，强制）**：

- **有真终态事件**的通道 → 打 `background: true` 并保持 `in_progress`，由引擎事件收卡（claude / codex）。
- **无终态事件**的通道 → **只打 `receipt: true`**（「派发即终态」是诚实表达）。
  **严禁给无终态事件的通道打 `background`** —— 卡会永远转圈（omp 有「台账挂一整夜」实证）。
- 终态到达时必须**显式翻回 `background:false, receipt:false`**（浅合并语义，只发 text 会让卡永远挂着徽标）。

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

**环形上限 400 条**；自足式实现**必须同步平移 `toolAt` 下标**（否则结果回填到错的条目）。

## 4. 结果

- 落点：`content.text`（卡内文本）。渲染层标签按 `receipt ? 派发回执 : active ? 任务 : 结果摘要` 切换。
- 截断：各家不同（claude 4000 / codex 尾部 2000 / KAP 2000 / opencode 父 part 输出），**新引擎要给个明确上限**。
- 失败：`status:'failed'` + `content.text = error`；中断：`status:'canceled'`。
- **不要**把任务书原文当结果（KAP 刻意让 `content.text === taskPrompt` 同源同规范化，靠全等去重；
  写成未经 trim 的原文会让任务书重复显示一遍）。

## 5. 八引擎能力矩阵（「完整」长什么样，以及对齐的现状）

| 维度 | claude | codex | kimi KAP | opencode | omp | kimi ACP† | dsh | antigravity（冻结） |
|---|---|---|---|---|---|---|---|---|
| 任务书全文 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ❌ | ⚠️ 自建 2000 字截断，不走 `captureTaskPrompt` |
| 角色/类型名 | ✅ | ❌ | ✅ | ✅ | ✅ | ✅ | ❌ | ✅ |
| 过程流 transcript | ✅ | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| 摘要进度行 | ✅ | ⚠️ 仅 line | ✅ | ⚠️ 仅 line | ⚠️ 仅 line | ❌ | ❌ | ⚠️ 固定文案 |
| 结果 | ✅ | ✅ | ✅ | ✅ | ✅ | ⚠️ | ❌ | ❌ 回合末统一收卡 |
| 子会话 id | ⚠️ 内部 | ✅ 内部 | ✅ 内部 | ✅ 内部 | ⚠️ jobId | ❌ | ❌ | ✅ `conversation_id` |
| transcript **落盘路径** | ⚠️ 异步子代理 outputFile 轮询（只进进度行） | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ `log_uri` 未读 |
| 可回放 / 导出 | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ | ❌ |
| 状态机完整性 | ✅ | ✅ | ✅ | ✅ | ⚠️ 文本回执嗅探 | ❌ | ❌ | ⚠️ 派发 + 回合末收卡 |
| 角色模型配置 | ✅ hotApply | ✅ spawn 级 | ✅ unified | ✅ 全局 env | ✅ config overlay | ❌ | ❌ | ❌ |
| 并发 / 嵌套 | 并发✅ 嵌套只留一行 | 并发✅ 孙代理静默丢 | 并发✅ | 并发✅ 孙代不订阅 | fanout 拆 N 卡 | — | — | 多卡 / 嵌套无表达 |

> † kimi ACP 已于 2026-09 移除（引擎只剩 KAP 通道），此列仅作历史对照。
>
> **没有任何引擎暴露可回放的子会话 transcript 路径** —— 子代理过程只活在该卡的内容里
> （随消息落盘），没有独立文件。新引擎不必为此努力，但要如实登记。

## 6. 拿不到时的正确写法

| 情况 | 写法 |
|---|---|
| 任务书拿不到 | `content.text` 承载任务书 + `receipt:true` 正名「派发回执」，并在矩阵写 `waived` + 机制理由 |
| 过程流拿不到 | 矩阵写 `waived`（附「上游协议不暴露子代理流」的**证据**，如源码位置或报文），卡上给一句诚实的固定文案（例：「已派发，子代理后台运行中（headless 不回传过程流）」） |
| 结果拿不到 | 同上；回合末统一收卡，**不要**让卡永远 `in_progress` |

**绝不允许**：为了「看起来完整」而伪造过程流 / 结果，或给无终态事件的通道打 `background`。
