# BP-ENG-011：子代理卡进度行双写者竞争 —— 高频闪跳

- **症状**：omp 子代理任务卡（如 `PlanCritic`）卡头下的实时进度行在两段文字之间高频来回跳（实测约 7 次/秒），终态只留下最后写入的那个值。两段文字通常是引擎 `lastIntent`（如 `Waiting for reviewer output`）与子代理正文/思考的末行（如 `Reading MessageUser template and hydration refs`）。
- **根因**：同一个 `content.progress.line` 槽位存在两个写者 —— ① `OmpAdapter.onSubagentProgress` 每帧把 `progress.lastIntent` 经 `SubagentStream.setLine` 写入；② `onSubagentEvent` 的 `pushText` / `pushThink` 未传 `line: false`，共享件按正文尾缓冲自动推导并 `setLine`。omp 的 `subagent_progress` 峰值约 60 帧/秒，两个写者各自「正确」但语义不同（当前意图 vs 最近正文尾行），逐帧交替覆盖；同时 `onSubagentProgress` 每帧无条件 `emitSubagentCard`，放大了空转。
- **修复模式**：**行源单一化 + per-view 粘滞兜底 + 卡帧签名去重**。① 适配器自给行源时 `pushText` / `pushThink` 必须传 `line: false`；② 引擎 `lastIntent` 出现即锁定为唯一行源，缺席时才按 `lastIntent → recentTools.intent/tool → 正文尾行` 的优先级兜底，且用 per-view 标志粘滞、不得逐帧切换；③ 卡面进度帧按 line/stats/model 等签名去重，但去重不得短路后台 rail 自己的字段去重，也不得吞掉终态、重试首帧与 transcript 帧；④ `rebuildView` / 槽位复用必须重置签名与行锁。
- **错误示例**：
  ```ts
  // ❌ 引擎 intent 与正文尾行同时写同一个 line 槽位
  view.stream.setLine(intent);
  view.stream.pushText(delta); // 未传 line:false → 自动从正文尾缓冲 setLine
  ```
- **正确实现**：
  ```ts
  // ✓ 出现引擎 intent 后锁定行源，正文 delta 不再自动推导
  view.lineLockedToEngine = true;
  view.stream.setLine(intent);
  view.stream.pushText(delta, { line: false });
  ```
- **回归锚点/守卫**：`src/main/engine/omp/OmpAdapter.subagent.test.ts` —— `★ lastIntent 与正文/思考 delta 交替：进度行锁定引擎 intent，不翻转`、`★ lastIntent 缺失：recentTools.intent 兜底；再无则正文尾行兜底`、`★ 相同 progress 帧不重复发卡；仅 model 变化仍更新卡面`、`★ 行未变的 300ms 尾沿不得重复发卡`；`OmpAdapter.backgroundTask.test.ts` 覆盖「卡面签名不变时 rail 仍按自身字段更新」；`OmpAdapter.splitCards.test.ts` 覆盖重试后同 line/stats 首帧不被旧签名吞掉。
- **相关模式**：BP-ENG-010（后台派发未入共享账本）同属「同一状态槽位有多个事实源、必须单一真源」家族；共享件 `src/main/engine/subagentStream.ts` 头注「行源策略」是判据出处。
