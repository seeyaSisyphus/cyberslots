# 4.291 dsh 引擎子代理任务卡接入（父流三条事实缝合 callId↔childId · 任务书/结果/后台标/跟踪标四项如实映射 · 过程/模型/用量经子会话实时流 + 结算兜底补齐 · 回执不得留作结论）

## 现象与根因

用户在手机端看着一条 dsh 引擎的会话截图提问：「这个对话里有 subagent？但没显示 subagent 卡？」

会话里**确实**派发了两个子代理（`fea0fa99-5bc4-4377-879c-639e71069e8e`，seq 217/218 两次
`tool/call name='subagent'`，一个跑完、一个失败），但界面上只有两条标题为 `subagent` 的普通工具行。

### 根因：协议事实被读成「引擎没有这个概念」

`src/shared/engineCapabilities.ts` 原先整行声明 dsh 的子代理面 unsupported，理由是
「dsh 协议无子代理事件（`mapToolKind` 返回值域无 `task`）」。这句**只对了一半**：

- 对的一半 —— `DshAdapter.mapToolKind` 确实没有 `task` 分支，工具名 `subagent` 落到 `'other'`；
- 错的一半 —— dsh 的**会话日志里一直有**子代理事实，只是适配器没读。

真机日志（`~/.dsh/sessions/--D--ai-agent-cyberslots--/fea0fa99…/session.v4.jsonl.zstd`）实证三条：

| 事实 | 事件 | 实测 seq |
|---|---|---|
| 子代理创建 | `subagent/catalog` `{version, childId, childCreatedAt, mode:'continuable', label}` | 219 / 221 |
| 派发回执 | `tool/result` 文本 = `started subagent <childId>` | 220 / 222 |
| 终态 + 结果 | `user/message` `source:{kind:'subagent-settled', form:'notice', summary, senderSessionId}` | 425（completed）/ 586（failed） |

### 三个必须处理的坑

1. **父流没有 `callId ↔ childId` 的显式关联**。`subagent/catalog` 只有 `{childId, mode, label}`，
   发起它的 `tool/call` 只有 `{callId, arguments:{description,prompt}}`。唯一的桥是
   **`label === description`**（宿主把同一个值写进两处，实测逐字节相等），兜底取最早未认领的一张。
2. **派发回执会被当成结果**。`content.text` 先落 `started subagent <id>`，结算时若不覆盖，
   「结果摘要」栏就把这句 ack 当成子代理产出 —— 真机回放第一版正是这样假绿，被 `failed.text`
   断言逮到（`expected 'started subagent f200d790-…' to be undefined`）。
3. **`mode:'unknown'` 的子代理没有已知终态通道**，必须如实标 `bgTracking:'detached'`
   （契约 212），否则卡会看起来「会等到结果」。

## 实施

### ① 协议层（`src/main/engine/dsh/protocol.ts`）

- 新增归一化事件 `subagentCatalog` 与 `subagentSettled`；
- `normalizeSessionEvent` 的 `user/message` 分支把 `kind:'subagent-settled'` **提前分流**
  （它虽然落成 `role:'user'`，但一条子代理结算不是人说的话，先走 userMessage 会被渲染成用户输入）；
- 新增 `subagentSettlementStatus(summary)`：把宿主的结算文案逐条映射终态
  （`finished and will do no further work…` → completed；`was stopped…` → canceled；
  `failed before it finished.` / `declined the task.` / `ran out of room…` / `ended abnormally…` → failed），
  **命中不了归 unknown，绝不默认 completed**；
- 新增 `subagentSettlementBody`：剥掉宿主信封（`content[0]` 的 summary 回声 + `Its closing message:` /
  `It left no closing message.` 引导行），卡上只留子代理自己写的那段。

### ② 适配器（`src/main/engine/dsh/DshAdapter.ts`）

- 新增子代理台账 `subagents: Map<childId, DshSubagentView>` + `pendingSubagents`（已开卡未认领）；
- `isSubagentToolName(name)`：`name === 'subagent' || name.startsWith('subagent_')`（与渲染层
  `isSubagentDelegationTool` 同口径，覆盖出厂的 `subagent` 与 `subagent_fork`）。
  **控制面工具不算**（`send_message` / `list_agents` / `interrupt_agent`）——
  它们操作已存在的子代理，映射成任务卡会凭空多出一张「正在派发」的卡；
- `openSubagentCard`：`toolKind:'task'` + 标题取 `description` + 任务书经
  `captureTaskPrompt(prompt)` 全量捕获 + `background:true` + `subagent:{}`（**派发阶段**
  在场但空 —— 让卡面说出「这是一张子代理卡」而不是静默；模型随子会话实时流早出、
  用量于结算后由 `hydrateSubagent` 读子会话补上）；
- `attachSubagentCatalog`：按 `label === description` 认领，`mode:'unknown'` 补发 `bgTracking:'detached'`；
- `settleSubagentDispatch` / `settleSubagent` / `settleSubagentByCallId`：回执只落文案保持
  `in_progress`；结算时收终态 + 落结果正文 + **显式翻回** `background:false, receipt:false`
  （浅合并语义，不翻回卡会永远挂徽标）；
- 无收尾正文时用**引擎自己的结算陈述**兜底 —— 关键作用是覆盖掉屏幕上那份派发回执。

台账只存三样**真正被读**的东西（`callId` / `label` / `turnId`）+ 一个幂等闸 `settled`：
`childId` 只作 Map 键、`mode` 只在认领那一刻用于判 `detached`。本仓纪律是「无消费方的字段
删除而非保留」，故认领后不再留存这两项（首版曾把 `childId`/`detached` 一并塞进 view，
两者都写而不读，已删）。

### ③ 能力表（`src/shared/engineCapabilities.ts`）

`subagentCards` 与 `subagentCardFields` 两面的 dsh 格由 `unsupported` 改为 `native`。
字段表经**同日二次修订**（过程/模型/用量三格改由结算后读子会话补齐），现为
**七 native / 一 unsupported**：

| 字段 | 态 | 依据 |
|---|---|---|
| `taskPrompt` | native | `tool/call` 的 `prompt` 入参，走统一 `captureTaskPrompt` |
| `resultText` | native | 结算通知的子代理收尾正文 |
| `background` | native | continuable / 后台作业都有真终态事件 |
| `bgTracking` | native | `mode:'unknown'` 无终态通道 → `detached` |
| `transcript` | native | **运行中实时流**（`session/follow` 的 subagent 地址 + `assistantStream`，官方 openChild 同款；正文增量/工具活动**未收卡即见**，`SubagentStream` 共享件组装）＋ 结算兜底（流未覆盖的卡用 `turnOutline` 逐回合预览补齐） |
| `stats` | native | 同上取 `tokenUsage` 四桶求和（引擎对子会话的折叠，非本端估算） |
| `model` | native | 同上取 `modelSelection.lastUsed`（**实际路由**，非派发请求值；`modelSource:'engine'`） |
| `agentType` | unsupported | **全链无此概念**：工具无角色入参、catalog 不带、子会话投影只折 mode/label |

同时修正 `subagentRoles` / `builtinAgentSwitches` / `swarm` 等格的理由文案 ——
它们**仍然 unsupported（逐角色模型配置本端确实改不动）**，但原文「dsh 无子代理概念」已是假话。

## 验收

- `src/main/engine/dsh/DshAdapter.subagent.test.ts`（10 例）：开卡/收卡/失败/并发认领/未知 mode/
  控制面不铸卡/信封剥离/结算文案逐条映射/作业结算/未认领记账；
- **真机回放**（一次性探针，验证后删除）：把实测会话日志逐帧喂进适配器，断言恰好 2 张卡、
  状态 `['completed','failed']`、标题为两个真实派发描述、任务书全文 > 1000 字符、
  且任何卡的结果都**不以 `started …subagent` 开头**（回执不得留作结论）。该探针在修复前
  真的红了 —— 它逮到的正是「回执当结果」这条假绿；
- `test/conformance/capability.subagentCard.test.ts` 新增 dsh 驱动与 7 条字段级断言
  （含类别/模型的**如实不产/产出**断言，与 native 格一一对应）；同日补
  `driveHydratingDsh`（子会话读取桩）与三条补明细用例（过程/用量/模型）；
- `test/conformance/capability.anchors.test.ts` 新增 `dsh.subagentCards` 锚点；
- `test/engineCapabilityEmitParity.test.ts` 关键格复核翻转为 native，并钉死
  「stats 只能由子会话读回值映射」（源码级防伪锚在 conformance 包）。

全量相关套件 288 例全绿；补明细（含对抗评审修复与实时流升格：子会话 follow / 双通道防双显 / 结算兜底不覆盖 / 唯一收卡漏斗 / 回合空行分段 / 请求体 sessionId）后 dsh 套件 117 例（含实时流 9 例）、conformance 包 59 例全绿。

## 已知边界（如实登记；可修的三项已修，余下无源不修）

> **2026-09-30 源码级复核 + 同日改判；2026-10-01 二次改判（实时化）**（用户实测再问「dsh subagent 只有任务书没有过程和角色名和模型？」后逐条查证）：
> 三项都不在父流里，且看源码是**引擎的设计边界**（官方哲学：子代理 = 独立新对话，要看就 openChild）而非本端漏读。
> 首轮决定「不 hack，等上游」；**用户同日改判**：上游不会为我们的卡片改这个哲学，**本端主动读，数据齐全**；
> **10-01 再改判**（「会话结束了才有？这不合理吧」）：读取从「结算后一次」升格为**运行中实时流
> （openChild 同款）+ 结算兜底**（见下「补明细 =」条）。核验出处与
> 「升级后怎么办」见 `04-47-dsh-engine.md` 的「⏳ dsh 升级时必查清单」第 2 条。
>
> - **角色名**：**dsh 全链无此概念 —— 唯一仍缺的一项**。派发工具参数只有 `description`/`prompt`/（可选）
>   `provider`/`model`/`reasoning_effort`（`subagent/tool-subagent/src/index.ts:389`），**无角色/型别入参**；
>   父侧投影条目恒为 `{id, createdAt, mode, label}`（`SubagentCatalogEntry`）；`list_agents` 只回
>   `{id, label, status}`；子会话侧同样没有（`subagent/descriptor` 及其 `subagent` 投影只承载 mode/label）；
>   设置面只有「子代理默认模型选择」这类配置，**无命名角色注册表**。→ 无源可接，如实留 unsupported。
> - **模型 / 过程流**：真值只在子会话（模型在 `subagent/descriptor`（v3，continuable 携 `agentModel`/
>   `agentProvider`/`agentReasoningEffort`/`persona`），父侧 `subagent` 投影**刻意只保留 mode+label**
>   —— `subagent/src/projection.ts:147-164` 的 `descriptorIdentity` 显式丢弃其余字段；过程流父流不转发）。
>   派发入参里的 `model` 是**请求值**（可省略 → 引擎按配置解析或继承父路由），**当真值显示即撒谎**。
>   → 已改读子会话：**一次** `session/projections(childId)` 取 `modelSelection.lastUsed`（实际路由，
>   与请求值区分）/ `turnOutline`（逐回合**预览**） / `tokenUsage`，收卡后补进卡面
>   （`DshAdapter.hydrateSubagent`，唯一收卡漏斗触发）；读失败/无样本时**如实不产**，绝不造值。
> - **~~明确不做~~ → 已改判并落地（2026-10-01）**：给每个子代理挂 `session/follow`
>   （subagent 地址 + `assistantStream`）曾以「事件数随子代理数线性膨胀」为由不做；用户裁定
>   「会话结束了才有？这不合理吧」后**反转为主通道**（与本仓 opencode v2 的子会话订阅同模式）：
>   认领即开流（运行中模型/过程/工具活动未收卡即见），收卡即收流（退订 + 冲刷尾条），
>   结算后仍以一次 `session/projections` 兜底（权威 lastUsed / 用量 / 流未覆盖时的预览转录）。
>   「膨胀」代价被接受：事件量正比于子代理的**真实活动**，且与 opencode v2 既有先例一致。

- **重启后未认领的结算通知只记账不造卡**：历史回放/别端创建的子代理没有本端开出的卡可收，
  `compatAudit` 记 `subagent-settled:unknown-child`；孤立进行中的卡由既有的加载期收敛
  （`reconcilePersistedMessages`）标 canceled 兜底。
- **续跑（send_message 唤醒 continuable 子代理）无实时流**（如实登记的边界）：收卡即收流且
  `childStreams` 去重，续跑不会重挂。续跑期间的运行过程不上卡面；下一次结算时会再走一次
  兜底补明细（流未覆盖 → turnOutline 预览转录）。要覆盖需在续跑信号处重挂流（暂无此信号）。
- **补明细 = 实时流（运行中）+ 结算兜底（终态）**：
  - **实时流**：`subagent/catalog` 认领即挂子会话 follow（`host.subscribeSubagent`；官方
    openChild 同款）。正文明细由共享件 `SubagentStream` 组装（节流/环形窗口/结构事件时序的
    唯一实现）；双通道防双显（本段已有增量则不重复补结算文本）；断线由宿主重连重开、按
    seq 台账补档；地址被拒以 `streamError` 收流、如实不产。
  - **结算兜底**：**唯一收卡漏斗**（`settleSubagentByCallId`）—— 三个收卡调用点（结算通知 /
    前台就地 / 作业通知）先收流（退订 + 冲刷尾条），再异步补一次 `session/projections`
    （权威 lastUsed 模型 / 用量；**流已落过程条目的卡跳过 transcript/line** —— seq 体系不同
    会互踩，且流式全文保真高于 turnOutline 预览，绝不反向覆盖）。幂等闸在收尾之前（重复结算
    不重发）。未认领（无 childId）不补；历史会话不补 —— 卡面维持「引擎未回报」的如实形态。
- **多回合过程流以空行分段**：渲染层对相邻同类转录条目按 delta 语义**直接拼接**
  （`buildTranscriptMessages`），故第 2 回合起前置空行保住回合边界（只影响呈现，不改写引擎文本）。
  连带：结果摘要去重判据（`isSummaryRedundantByTranscript`）的短摘要档补「**逐段相等**」
  —— 末回合产出与结算摘要同文时，「结果」区不再重复渲染一遍。
