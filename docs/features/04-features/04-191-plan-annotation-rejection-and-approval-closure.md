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
