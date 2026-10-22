# BP-ENG-001：合成 toolCallId 跨适配器代并卡

- **症状**：同一逻辑卡（如压缩卡）的多帧没有配对到新卡，而是并进几天前的历史旧卡；手机端点压缩后正文没有新卡、旧卡被就地改写、用量环却已刷新。
- **根因**：合成 `toolCallId` 用了适配器局部计数器（如 `compact-<turnId>`）或墙钟（`Date.now()`）。适配器代在空闲收口/崩溃热重启后会重建，局部号从 1 重计；消息折叠只按 `toolCallId` 认卡、不比对 `turnId`，于是新帧命中旧卡。
- **修复模式**：凡「同一逻辑卡多帧配对」或「跨回合/跨代复用同一 id 空间」的合成 id，一律走 `toolCard.syntheticCardId(prefix)`（`randomUUID`，跨代/跨进程唯一）。引擎原生 id（`tool_use_id` / `callId` / `item.id`）不在此列。
- **错误示例**：`toolCallId: 'compact-' + String(this.turnId)`。
- **正确实现**：`toolCallId: syntheticCardId('compact')`；同轮多帧配对按 `{turnId, id}` memo 复用同号。
- **回归锚点/守卫**：`scripts/check-reuse.mjs` R6（族级门禁，禁止局部计数器/墙钟/常量拼 `toolCallId`）；`toolCard.test.ts` 的 `syntheticCardId` 唯一性用例。
- **相关模式**：BP-ENG-002（用量账同类「跨回合/跨代」口径问题）。
