# BP-ENG-032：同一 toolCallId 的二次 tool_call 帧被推成两条，前条永久 in_progress

- **症状**：子代理过程流里工具步数翻倍；同一工具出现「裸名字 + 富化名字」两张卡（`Bash` + `Ran …`、`Edit` + 文件卡），且前一张永久停在 `in_progress`（编辑卡表现为一直 `Generating…`）；活动窗里出现多个并存的 `Exploring`。
- **根因**：KAP 对同一 `toolCallId` 先发裸 `tool.call.started`（只有工具名），入参 / display 就绪后再发一次 enriched 帧。子代理侧事件入口对两次都 `pushToolCall`（没有「同 id 更新」这一步），渲染层 `buildTranscriptMessages` 又用后一条的下标覆写 `toolAt` ⇒ `tool_result` 只把后一条翻成终态，前一条永远留在 `in_progress`；步数按条目数统计，于是翻倍。
- **修复模式**：结构事件在入口处先「按 `toolCallId` 原地富化、未命中才新建」（`SubagentStream.patchTool` 支持 `input` / `toolKind` / `toolName`），迟到的裸帧不得降级已富化字段；渲染层 `buildTranscriptMessages` 遇同 `toolCallId` 重复条目必须原地合并（保留更丰富标题 / 分类 / 正文、不回退终态），并**只在新建卡时写 `toolAt`**。两条路都要做：入口防新增，渲染层治历史已落盘数据。
- **错误示例**：`entries.findIndex((e) => e.toolCallId === id)` 不限条目类型 + 每次 started 都 push；`toolAt.set(id, out.length)` 写在 push 之前的无条件路径。
- **正确实现**：`src/main/engine/subagentStream.ts`（`patchTool` 只匹配 `kind === 'tool_call'`）、`src/main/engine/kimi/kapSubagentEvents.ts`（patch 优先、未命中才 push）、`src/shared/subagentTranscript.ts`（同 id 原地合并分支）。
- **回归锚点/守卫**：`src/main/engine/subagentStream.test.ts`、`src/main/engine/kimi/kapSubagentEvents.test.ts`、`src/shared/subagentTranscript.test.ts`、`mobile/src/components/SubagentTranscript.test.tsx`。
- **相关模式**：BP-ENG-011（进度行双写者）。
