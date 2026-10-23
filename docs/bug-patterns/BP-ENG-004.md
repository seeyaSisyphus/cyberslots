# BP-ENG-004：工作流卡聚合用量把累计快照逐拍累加

- **症状**：dsh 动态工作流卡的卡头「用量」远大于成员行 Tokens 之和；N 个成员时按结算顺序重复加权（首结算成员计 N 次、末结算只计 1 次）。实测一次 run：5 成员合计 44,085,188，卡头 101,546,670（2.30×）；run 结束后落库终态卡 158,467,295（6 成员真值 56,920,625，2.78×）。同类读数在 5 个会话共 15 张卡上复现（其中 10 张成员数 ≥3、比值 ≥1.3，形态与「Σ 前缀和」逐位吻合）。
- **根因**：`src/main/engine/workflowView.ts` 的 `workflowViewAddUsage` 对 `totalTokens` 是**累加**语义，而 dsh 侧两个调用点（`refreshWorkflowMemberUsage` 的 agent-end 实时拍、`enrichWorkflowUsage` 的 run-end 兜底拍）传的都是「全部成员累计和」**快照** → 每拍把累计和再加一次，卡头 = Σ 前缀和。终态路径更重：`onWorkflowRunEnd` 先克隆已被逐拍膨胀的 live 视图，再并一次全量快照。
- **修复模式**：累计口径字段只做**快照合并**（`Math.max(prev, snapshot)`，只增不减），增量字段（如 run 墙钟 `durationMs`）才做加法；聚合行与成员行必须同源。
- **错误示例**：

  ```ts
  // tokens 是「全部成员累计和」，这里再加一次 = 重复加权
  totalTokens: prev.totalTokens + tokens
  ```

- **正确实现**：

  ```ts
  totalTokens: Math.max(prev.totalTokens, tokens) // 快照，只增不减
  durationMs: prev.durationMs + duration          // 增量，才累加
  ```

  另：`workflowViewClone` 连 `usage` 一起复制 —— 合并是「整体赋新对象」的 copy-on-write，克隆共享引用会让将来改成原地写时把已 emit / 已落库的帧追溯改写。
- **回归锚点/守卫**：`src/main/engine/workflowView.test.ts`（快照不累加 / 更小快照不倒退 / 纯时长拍不清零 tokens / `memberTokens` 只覆盖命中成员 / clone 复制 usage）；`src/main/engine/dsh/DshAdapter.workflow.test.ts`（运行中逐成员结算 100→300→700；真实时序「结算已落地后再 run-end」旧实现 1800、新实现 700）。口径契约见 `docs/agents/engine.md` 契约 383 的「卡面口径」。
- **相关模式**：BP-ENG-002（同属「累计口径与增量语义混用」，方向相反：那条把累计值按帧重置/错差分导致**少计蒸发**，本条把累计快照喂给累加导致**多计膨胀**）。
