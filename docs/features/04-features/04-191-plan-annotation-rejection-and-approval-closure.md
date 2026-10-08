# 4.191 计划批注驳回与审批卡生命周期闭环（批注重审按 body 精确配对结束挂起卡 · reject 类选项应答 · Claude 回合内 deny message 附批注直接修订 · 多引擎计划驳回闭环）

## 1. 业务背景与用户诉求

在 CyberSlots 的技术方案规划（Plan Mode）工作流中，用户可开启计划模式让各引擎（Claude Code / OMP / Kimi 等）生成详细实施方案。计划产出后，系统一方面在底部或抽屉弹出**计划审批卡**（`PermissionSheet` / `ApprovalCard`，带「批准执行」、「拒绝/修改」等选项），另一方面支持用户在右侧展开**完整计划预览面板**（`PlanDocPanel`）。

在计划预览面板中，用户可划选文字添加逐条批注，并点击「根据批注重审方案」将批注汇总发回模型。此前用户反馈了核心体验阻断与交互疑惑：
1. **旧审批卡悬挂**：「计划批注发送后，原计划审批卡应该结束」——用户点击发送批注后，原本挂在输入框上方的计划审批卡依然处于未答状态，一直占据弹层首位；即便 AI 修订后生成了新版计划，弹出的新审批卡也会被旧审批卡遮蔽；
2. **拒绝后交互心智不明确**：「点击拒绝后怎么交互？」——用户对计划审批卡被拒绝（或因批注重审而被程序化拒绝）后，系统与底层 AI 引擎的状态流转缺乏清晰心智预期。

---

## 2. 根因剖析与功能设计遗漏

经过梳理 `PlanDocPanel.tsx`、`chatStore.ts` 以及各引擎适配层（特别是 `ClaudeAdapter.ts` 与 `OmpAdapter.ts`）的权限与消息交互全链路，确认该问题属于典型的**功能设计遗漏与生命周期闭环收口**：

### 2.1 功能设计遗漏：批注重审与审批卡生命周期脱节
- 原版 `PlanDocPanel.tsx` 的 `reviewWithAnnotations` 函数在处理「根据批注重审方案」时，仅负责将前端划选的高亮批注格式化为 `t('planReviewPrompt')` 文本，并通过 `sendPromptTo` 作为一条普通用户提问投递到会话中；
- 该流程完全**漏掉了与会话当前挂起的计划审批卡之间的生命周期联动**：审批卡的 `answeredOptionId` 始终未被赋值，导致审批卡判定为待答（`m.answeredOptionId === undefined`），永远占用 `PermissionSheet` 的激活卡槽，流内的「Waiting for approval」状态行也无法自然消退。

### 2.2 引擎能力与交互协议差异：在途并发冲突 vs 拒绝附反馈
不同引擎对「计划审批被拒」与「提交修改意见」的处理机制不同：
1. **Claude Code（CLI 交互工具协议）**：
   - Claude Code 提出计划走的是 `ExitPlanMode` 工具（`can_use_tool` 权限控制请求）；
   - 在该工具等待审批期间，Claude CLI 的主回合处于在途状态（`promptActive = true`）；若前端直接调用 `sendPromptTo` 发送 prompt，`ClaudeAdapter` 会依据排他互斥逻辑强行拒绝并发（抛错「回合进行中」），批注无法投递；
   - Claude Code 原生支持在权限拒绝（`control_response` 的 `behavior: 'deny'`）时携带 `message` 字段（即 "reject with feedback" 拒绝并附反馈）：模型在同一回合内直接读取 `deny message`，理解用户的修改要求并就地重写方案重新触发 `ExitPlanMode`，实现单回合内的无缝修订闭环；
2. **OMP（ACP 协议 elicitation / propose）**：
   - OMP 在提议方案时走 ACP `request_permission` 或 `elicitation`；
   - 拒绝选项（如 `Refine plan` / `reject_once`）应答后，当前主回合平稳收尾，引擎留在 plan 模式显式等待用户输入下一轮修改意见；此时由前端继续发送批注 prompt，顺畅触发修订回合；
3. **Kimi（KAP / ACP 通道）**：
   - 收到 `reject` 选项后保持在 plan 模式，用户随后发送的修改批注即可触发新一轮规划。

---

## 3. 核心修复与状态机闭环

针对上述设计遗漏，在前端交互层、全局 Store 与主进程适配层进行了端到端收口：

### 3.1 审批卡按 body 精确配对与程序化驳回（`PlanDocPanel.tsx`）
在 `reviewWithAnnotations` 中，发送批注前首先在会话消息流中检索与当前计划完全对应的未决审批卡：
```ts
// 批注重审 = 否决当前计划稿（留在 plan 模式）+ 发批注。挂着的计划审批卡
// 必须随作答结束 —— 不作答会一直占着待批弹层首位，新一轮审批卡到了也
// 先展旧计划。卡与本面板同源（permission.request 的 body 即面板全文），
// 按 body 精确配对；reject 类选项即「拒绝/修改计划」语义（claude
// reject_once / omp Refine plan / kimi reject）。
const pendingCard = (store.ui[sessionId]?.messages ?? []).find(
  (m) => m.kind === 'permission' && m.answeredOptionId === undefined && m.body === text,
);
if (pendingCard?.kind === 'permission') {
  const rejectId = pendingCard.options.find((o) => o.kind.startsWith('reject'))?.optionId;
  if (store.sessions.find((m) => m.id === sessionId)?.engine === 'claude') {
    // claude 回合在途无法另投 prompt（prompt() 拒绝并发），批注原文随 deny message 喂回模型
    await store.answerPermissionTo(sessionId, pendingCard.requestId, rejectId, prompt);
    return;
  }
  await store.answerPermissionTo(sessionId, pendingCard.requestId, rejectId);
}
void store.sendPromptTo(sessionId, prompt);
```

### 3.2 Claude 适配层支持 deny message 携带批注原文（`ClaudeAdapter.ts`）
在 `ClaudeAdapter.ts` 的 `answerPermission` 方法中，针对 `deny` 分支优先提取 `note` 字段作为 `message`：
```ts
// optionId 语义：allow_once/allow_always → allow；其余/undefined → deny。
// deny 附 note（计划批注驳回）→ 原文作 deny message 喂回模型 —— 等同
// Claude Code 原生「拒绝并附反馈」，模型在回合内直接按反馈修订。
const allow = optionId === 'allow' || optionId === 'allow_once' || optionId === 'allow_always';
pending.resolve(
  allow
    ? { behavior: 'allow', updatedInput: pending.input }
    : {
        behavior: 'deny',
        message:
          note?.trim() ||
          (optionId === undefined ? L('用户取消', 'User cancelled') : L('用户拒绝', 'User rejected')),
      },
);
```

### 3.3 全局 Store 链路扩充 note 字段透传（`chatStore.ts`）
在 `chatStore.ts` 中，为跨面板直批方法 `answerPermissionTo` 扩充第四个可选参数 `note?: string`，无缝透传给主进程 IPC `window.cyberslots.sessionAnswerPermission`：
```ts
answerPermissionTo(sessionId: string, requestId: string, optionId?: string | string[], note?: string): Promise<void>;
```

---

## 4. 计划审批拒绝交互心智模型（统一交互规范）

用户点击「拒绝」或通过批注提交驳回后的完整交互生命周期在全引擎保持高度一致的心智模型：

| 交互阶段 | 界面与引擎行为表现 |
|---|---|
| **① 审批卡立即定格收起** | 当前计划审批卡从输入框上方 `PermissionSheet` 待批列表中即刻移除，对话流内「Waiting for approval」活动行同步消除。 |
| **② 绝不退出计划模式** | 引擎与前端界面恒定维持在 Plan 模式，严禁越界进入代码编写与工具执行阶段。 |
| **③ 反馈即刻喂回模型** | **Claude Code**：批注直接作为 deny message 回传，当前回合在途继续，模型立即开始重写方案；<br>**OMP / Kimi**：审批卡结束并等待，随后由批注 prompt 触发新回合重审。 |
| **④ 新一版方案重新弹卡** | 模型完成方案修订并重新提交后，触发全新的计划审批卡（展示修订后的正文）；用户可继续批注修改，直至点击「批准执行」方可切入实施。 |

---

## 5. 研发与架构契约沉淀（`AGENTS.md`）

在根目录 `AGENTS.md` 沉淀第 121 条强制规范：

> 121. **计划批注重审与计划审批卡生命周期闭环契约（强制）**：用户在计划预览面板（`PlanDocPanel`）发起「根据批注重审方案」（`reviewWithAnnotations`）时，系统必须在发送批注前按 `m.body === text` 精确配对当前会话挂起的未答计划审批卡，以 reject 类选项（`reject_once`/`Refine plan`/`reject`）应答结束旧卡，严禁未作答旧卡永久占位待批弹层首位；Claude 引擎回合在途无法并发投递 prompt，批注原文必须作为 `note` 透传随 `deny message` 喂回模型（等同 Claude Code 原生「拒绝并附反馈」在回合内直接修订），其余引擎应答后按计划模式等待规则投递批注 prompt。

---

## 6. 自动化回归与全量验证

1. **Claude 适配层回归测试（`src/main/engine/claude/ClaudeAdapter.test.ts`）**：
   - 补充专用用例 `拒绝附 note（计划批注）→ deny message 用批注原文喂回模型`，验证收到带有 note 的 reject 时，向 CLI 的 stdin 写入带有批注原文的 `control_response`（`behavior: 'deny', message: '...'`）；
   - 执行 `npx vitest run src/main/engine/claude/ClaudeAdapter.test.ts`，71 项用例全部 PASS；
2. **多引擎适配器全量回归**：
   - 执行 `npx vitest run src/main/engine/claude/ClaudeAdapter.test.ts src/main/engine/omp/OmpAdapter.test.ts src/main/engine/kimi/KimiKapAdapter.test.ts`，139 项用例全部 PASS；
3. **全项目编译与静态守卫检查**：
   - 执行 `npm run typecheck`（Node + Web 双配置 + 162 个 hooks-guard 守卫），100% 零错误通过。

---

## 7. 2026-10-06 全引擎扩展：双端批注入口 + 计划评审面三形态判据 + 投递分档（承接本对话，以最新代码为准）

**背景**：本对话进一步追问「codex 没有批注接口吗？桌面端 codex 的计划能批注吗？dsh 呢？」——核查后确认三处功能设计遗漏，并落地为全引擎对齐。

### 7.1 计划评审面判据三形态（单一真源 `@shared/planAnnotation`）

新增 `isPlanReviewSurface(card)`：`planReview`（claude/kimi/omp 审批卡）/ `planDocument`（opencode plan_exit 合成卡，当前为死路径保留兜底）/ **`planReviewIntent`**（dsh 的计划评审提问卡）。

- **为什么新增第三形态**：dsh 的 `exit_plan_mode` 经 `userQuestions.ask()` 发的是**提问卡**且**刻意不置 `planReview`**（置了会让 `messageFold` 额外合成 planDoc 正文卡，而 dsh 无 `planExitRequestId` 通道 ⇒ 造出按下去不生效的假实施按钮）。适配器按引擎 `intent.kind === 'plan-review'` 置 `planReviewIntent: true`，经 `messageFold` → `settingsProjection` → 手机 `protocol.ts` 全链路透传。
- **严禁标题字符串匹配**：标题是 `L()` 本地化产物（中/英二选一），且 kimi 的 `displayView` 复用「计划评审」文案 —— 文案漂移或撞名会静默误判。
- **dock 判据三处收敛**：手机 `SessionPage`（两处）与 `RaceLaneSheet` 的 `planReview || planDocument` 全部替换为 `isPlanReviewSurface`（否则 dsh 计划评审卡命中大抽屉渲染分支却拿到非 dock 容器 ⇒ 布局错乱，且违反契约 66）。

### 7.2 批注投递按引擎能力分档（全引擎穷举）

| 档位 | 引擎 | 通道 |
|---|---|---|
| note 一次送达 | claude / kimi / opencode | `claude`：note 随 `deny message`；**`kimi`：KAP approvals 的 `feedback` 字段**（引擎侧实测 feedback 非空则**不 `stopTurn`**，把「User rejected the plan. Feedback: …」作 tool result 喂回**同一回合**继续修订，无 feedback 才收尾）；opencode：reject 附 message |
| 纯 custom | dsh | 必须发 `optionId: null` + note（引擎 `plan-mode` 按 `custom !== undefined` 判定 keep-planning + feedback；**不得**同时带 selected label） |
| 应答后补发 | omp 等 | 先答掉挂起卡，omp 须**显式 `session.cancel` 并等状态回落**，再带 nonce 经忙拒（4009）退避重投 |
| 正文卡直发 | codex / opencode / antigravity | 计划是 `planDoc` 正文卡（无挂起卡可否决）⇒ 退化为发一条批注消息 |

**kimi 新增 `feedback` 透传**（`src/main/engine/kimi/KimiKapAdapter.ts`）：`reject` 时把 `note` 装进 `{ decision: 'rejected', feedback }`；此前 note 被直接丢弃。

### 7.3 双端批注 UI 与共享件

- **新增 `mobile/src/components/usePlanAnnotation.ts`**：手机端批注交互唯一实现（选区弹窗 / 高亮矩形 / 序号徽章 / 编辑删除 / 底部自由附言 / 缓存键语义），`ApprovalCard` 与 `MessageBubble.PlanDocCard` 共用（禁止第三份拷贝）。
- **缓存键必须含稳定 id**（`sessionId + requestId/msgId`），**严禁用 body 文本作键**：同会话两张同文卡会共用条目、流式换代会把旧批注写进新键。空/禁用键短路不读不写（防跨会话串味 + 防模块级 Map 无界增长）。
- **手机 `MessageBubble.PlanDocCard` 新增批注层**，经**显式门控 `canReviewPlan`**（`StreamRenderContext` → `MessageBubble` → `PlanDocCard`），仅主会话注入：赛马泳道 / 子代理转录里 `session.send` 会被 4004 拒，批注只会进不可达草稿。归档只读视图同样不注入。
- **桌面 `PermissionSheet`（dsh 计划评审提问卡）新增批注层**：正文升格可批注容器（`max-h-72` + 高亮层 + 弹窗，含外点关闭与 Escape），底部批注清单 + 「根据批注重审方案」。
- **桌面 `PlanDocPanel`**：判据换共享真源、dsh 走纯 custom、加 `archived` 门控（归档会话主进程必拒，入口不该出现）。

### 7.4 失败绝不静默 + note 上限显式化

- 手机 `ApprovalCard` / `MessageBubble.PlanDocCard` / 桌面 `PlanDocPanel`：任一批注投递失败都**把批注原文还回草稿/输入框**并如实 Toast（`planReviewBusy` / `planReviewFailed` / `planReviewTooLong`）。
- **`note` 超限改为显式拒收**（`src/main/remote/rpcHandler.ts` 新增 `MAX_APPROVAL_NOTE_CHARS = 8000`）：此前是静默 `slice(0, 8000)` —— 批注清单被截断而 UI 报「已发送」，是「批注丢了但用户不知道」的最隐蔽形态。
- **`retryWhileBusy` 加总时长预算**（缺省 45s）：忙拒退避不再可能把按钮挂死数分钟。

### 7.5 验证（2026-10-06 在最新代码上复跑）

- `npx vitest run` 本对话相关 8 个测试文件（`src/shared/planAnnotation.test.ts`、`mobile/src/components/usePlanAnnotation.test.tsx`、`MessageBubble.planAnnotate.test.tsx`、`ApprovalCard.test.tsx`、`DshAdapter.question.test.ts`、`KimiKapAdapter.test.ts`、`PermissionSheet.planAnnotate.test.tsx`、`rpcHandler.approvalNoteLimit.test.ts`）：**111 项全部 PASS**。
- `npm run typecheck`（node + web + mobile + hooks-guard + check-reuse + ui-guard + agents-md + notes-guard）：**全绿**。
- 两轮子代理对抗审核（方案 3 路 + 实施后 3 路）：变异测试 7 次，6 次精准转红（1 次为等价变异）。

### 7.6 与既有实现的差异说明（以最新代码为准）

- 桌面 `PermissionSheet` 的批注提交当前仍是 `onNote(prompt)`（`void` 无 catch）；本对话曾补「await + 失败回填 + Toast」，该改动**未落库**。手机端与 `PlanDocPanel` 两条路径的失败回填与 Toast 均在。

---

## 8. 2026-10-08 批注输入框占位符文案收口（去括号示例 + 「内容」→「意见」）

**用户诉求**（附手机端实拍截图）：「计划模式那个 placeholder 改一下。**不要括号里的内容**。输入批注内容改成输入批注意见。」

### 8.1 改法（唯一真源，调用点零改动）

该占位符是计划评审批注框的**唯一文案键** `planAnnotatePlaceholder`，双端共用；改键值即全量生效，**7 个调用点一行未动**：

| 端 | 文件 | 键值（改后） |
|---|---|---|
| 手机 zh | `mobile/src/i18n/zh.ts` | `输入批注意见…` |
| 手机 en | `mobile/src/i18n/en.ts` | `Type your annotation…` |
| 桌面 zh | `src/renderer/src/i18n/domains/transcript.ts` | `输入批注意见…` |

- **去括号示例**：手机端 zh 原为 `输入批注内容（如：默认一律保活）…`、en 原为 `Add an annotation (e.g. keep-alive by default)…`，两处括号示例整段删除；桌面端原本就无括号，未动。
- **「内容」→「意见」**：桌面 zh 原为 `输入批注内容…`，与手机端一并收口为「输入批注意见」；桌面 en 原已是 `Type your annotation…`，与手机端 en 收敛为同措辞。
- **调用点（7 处，零改动）**：手机 `ApprovalCard.tsx`（选区弹窗 356 / 底部常驻 403）、手机 `MessageBubble.tsx`（PlanDocCard 选区弹窗 431 / 底部常驻 474）、桌面 `PlanDocPanel.tsx`（430 / 476）、桌面 `PermissionSheet.tsx`（dsh 计划评审卡，450）。
- **i18n 四处齐备（契约 206）**：改动落在双端 zh/en 四处；`mobile/src/i18n/types.ts` 仅为类型声明（`planAnnotatePlaceholder: string`），无需随文案变更。

### 8.2 验证

- `npx vitest run` 聚焦 5 个文件（`test/i18nParity.test.ts`、`mobile/src/components/ApprovalCard.test.tsx`、`MessageBubble.planAnnotate.test.tsx`、`usePlanAnnotation.test.tsx`、`src/renderer/src/components/PermissionSheet.planAnnotate.test.tsx`）：**5 文件 / 28 项全部 PASS**。
- **占位符集合一致性守卫**（`test/i18nParity.test.ts`）：本次只改文案、不动 `{}` 占位符，双端与端内 zh↔en 占位符集合仍一致。
- 真链路实测：`npm run deploy:all` 双端（局域网 + 云端）部署后**回读实际下发的 JS 产物**核验 —— 新文案 `输入批注意见` 命中、旧文案 `输入批注内容` 与括号示例中英两处均不再出现。

### 8.3 如实说明（手机端与桌面端的落地差异）

- 手机端两处键值随并发会话的提交一并入库（`a4fe861a` 携带），**改后键值已在 HEAD 生效**。
- 桌面端 `src/renderer/src/i18n/domains/transcript.ts` 的一行改动在本次提交落库。
- 手机端 PWA 需用户设备拉取新版本后可见（杀后台重进或下拉刷新）；产物字节已核验，仅剩设备端渲染这一步，属**待用户实测**。
