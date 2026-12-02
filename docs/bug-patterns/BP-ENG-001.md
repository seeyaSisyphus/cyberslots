# BP-ENG-001：合成 id 跨适配器代复用（并卡 / 静默不弹卡）

- **症状**：
  - ① 压缩卡、工具卡一类「多帧配对同一逻辑卡」的条目：新帧没有开新卡，而是并进几天前的历史旧卡；界面表现为「点了没反应」但旧卡被就地改写。
  - ② 提问 / 审批卡（2026-12-02 复发）：同一会话历经 ACP 崩溃重连 / 空闲休眠唤醒 / 客户端重启后再次提问，桌面与手机**都不弹卡**（顶栏仍是 `?`、流尾停在 `Waiting for approval`），或重启后弹了卡但作答后当前回合**没有回显卡**、反倒是十几小时前的旧提问卡被改写成新答案。
- **根因**：合成 id 用了**适配器实例内的局部计数器**（如 `compact-<turnId>`、`elicitation-${++counter}`）或墙钟。适配器代在空闲收口 / 崩溃热重启 / 应用重启后会重建，局部号从 1 重计；而下游一律**只按 id 认卡**：折叠层按 `toolCallId` / `requestId` 复用旧消息、`ApprovalTracker` 按 `${sessionId}|${requestId}` 挡「已收卡重放」、`sessionNotifier` 按消息库同 id 去重、手机端 `seenApprovalIdsRef` 只增不减 —— 于是新卡被当成旧卡重放静默吞掉，作答时又反过来命中历史旧卡。
- **修复模式**：凡「跨回合 / 跨适配器代 / 跨进程复用同一 id 空间」的合成 id（`toolCallId`、提问流 `flowId`、审批 `requestId`）一律用 `randomUUID` 族——工具卡走 `toolCard.syntheticCardId(prefix)`，引擎自造的提问流走 `randomUUID()`（契约 326）；引擎原生 id（`tool_use_id` / `callId` / `item.id` / ACP `toolCallId`）不在此列。多问表单的步骤号只许拼在随机前缀之上（`<flowId>:<idx>`），不得以「回合号 + 存活流数」这种**会因清账归零**的组合造 id。
- **错误示例**：`toolCallId: 'compact-' + String(this.turnId)`；`nextElicitationId: () => \`elicitation-${++this.elicitationCounter}\``。
- **正确实现**：`toolCallId: syntheticCardId('compact')`（同轮多帧配对按 `{turnId, id}` memo 复用同号）；`nextElicitationId: () => \`elicitation-${randomUUID()}\``（`buildElicitationStep` 再拼 `:${index}`）。
- **回归锚点/守卫**：`scripts/check-reuse.mjs` R6（族级门禁，禁止局部计数器 / 墙钟 / 常量拼 `toolCallId`）、`toolCard.test.ts` 的 `syntheticCardId` 唯一性用例；提问流一侧由 `src/main/engine/antigravity/AntigravityAdapter.test.ts` 的「重建适配器实例后再次 elicitation 不撞号」用例守着（同一份 `ApprovalTracker` + 折叠消息库跨两个适配器实例：新卡照常弹、两张 `ask_user` 互不覆盖）。**R6 只覆盖 `toolCallId`，`requestId` 需靠契约 326 + 单测锚点**。
- **相关模式**：BP-ENG-002（用量账同类「跨回合 / 跨代」口径问题）；BP-ENG-035（拿自增计数器判回合所有权）。
