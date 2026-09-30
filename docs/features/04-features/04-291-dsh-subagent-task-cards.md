# 4.290 dsh 引擎子代理任务卡接入（父流三条事实缝合 callId↔childId · 任务书/结果/后台标/跟踪标四项如实映射 · 过程流与用量如实缺席 · 回执不得留作结论）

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
  `captureTaskPrompt(prompt)` 全量捕获 + `background:true` + `subagent:{}`（在场但空，
  让卡面说「用量不可得」而不是静默）；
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

`subagentCards` 与 `subagentCardFields` 两面的 dsh 格由 `unsupported` 改为 `native`，
并按**父流可得性**逐格如实表态（四 native / 四 unsupported）：

| 字段 | 态 | 依据 |
|---|---|---|
| `taskPrompt` | native | `tool/call` 的 `prompt` 入参，走统一 `captureTaskPrompt` |
| `resultText` | native | 结算通知的子代理收尾正文 |
| `background` | native | continuable / 后台作业都有真终态事件 |
| `bgTracking` | native | `mode:'unknown'` 无终态通道 → `detached` |
| `transcript` | unsupported | 子代理是独立会话，父流不转发其过程 |
| `stats` | unsupported | 用量各会话自算，父会话的行只计父会话自身 |
| `agentType` | unsupported | `subagent` 工具无角色入参，catalog 也不带 |
| `model` | unsupported | 实际模型在子会话 descriptor 里；入参里的 model 是请求值，当真值即误导 |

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
  （含过程流/用量/类别/模型的**如实不产**断言，与 native 格一一对应）；
- `test/conformance/capability.anchors.test.ts` 新增 `dsh.subagentCards` 锚点；
- `test/engineCapabilityEmitParity.test.ts` 关键格复核翻转为 native 并钉死「不产 progress/stats」。

全量相关套件 288 例全绿。

## 已知边界（如实登记，不修）

> **2026-09-30 源码级复核**（用户实测再问「dsh subagent 只有任务书没有过程和角色名和模型？」后逐条查证）：
> 下表三项**当前都不在父流里**，且看源码是**引擎的设计边界**而非本端漏读 —— 故**决定不 hack，等上游**
> （用户口径：源码不支持就先不做；dsh 更新频率高）。核验出处与「升级后怎么办」见
> `04-47-dsh-engine.md` 的「⏳ dsh 升级时必查清单」第 2 条。
>
> - **角色名**：**dsh 无此概念**。派发工具参数只有 `description`/`prompt`/（可选）`provider`/`model`/
>   `reasoning_effort`（`subagent/tool-subagent/src/index.ts:389`），**无角色/型别入参**；父侧投影条目恒为
>   `{id, createdAt, mode, label}`（`SubagentCatalogEntry`）；`list_agents` 只回 `{id, label, status}`；
>   设置面只有「子代理默认模型选择」这类配置，**无命名角色注册表**。
> - **模型**：真值在**子会话**的 `subagent/descriptor`（v3 对 continuable 子代理携 `agentModel`/
>   `agentProvider`/`agentReasoningEffort`/`persona`），而父侧 `subagent` 投影**刻意只保留 mode+label**
>   （`subagent/src/projection.ts:147-164` 的 `descriptorIdentity` 显式丢弃其余字段）。派发入参里的 `model`
>   是**请求值**（可省略 → 引擎按配置解析或继承父路由）—— **当真值显示即撒谎**，原文判断正确。
> - **过程流**：父流不转发子会话事件；**官方 UI 的定位亦是「目录显示 label+status，要看内容就打开子会话」**
>   （`ui-subagent/src/client/SubagentHeaderLineage.tsx:454` 只消费 `snapshot.values.subagentCatalog`，
>   另有 `openChild`/`openChildAside`）。
> - **被明确否决的做法**：给每个子代理另开 `session/follow`（事件数随子代理数线性膨胀），或逐子代理调
>   `session/projections({sessionId:childId})` 把子会话的 `modelSelection`/`turnOutline` 拉上父卡 ——
>   二者技术可行，但**超出引擎在父侧的既定暴露面**，属自造语义。

- **过程流与用量拿不到**：要补必须对每个子代理另开一条 `session/follow({address:{kind:'subagent',…}})`
  或读 `session/projections({sessionId:childId})`。本适配器刻意不做 —— 那会让一个会话的事件数
  随子代理数线性膨胀，而 dsh 的 follow 流按会话订阅、不聚合。用户要过程需打开子会话
  （`~/.dsh/sessions/<project>/<childId>/`）。
- **重启后未认领的结算通知只记账不造卡**：历史回放/别端创建的子代理没有本端开出的卡可收，
  `compatAudit` 记 `subagent-settled:unknown-child`；孤立进行中的卡由既有的加载期收敛
  （`reconcilePersistedMessages`）标 canceled 兜底。
