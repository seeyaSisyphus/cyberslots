# BP-ENG-008：自动压缩把「摘要调用消耗」误当「压缩后上下文水位」

- **症状**：Pi 自动压缩（threshold / overflow）后，上下文占用环与压缩卡显示的占用量
  远大于真实占用（实测出现「摘要调用消耗 1824」被当作压缩后水位，而真实水位 1492）。
- **根因**：压缩结果里同时存在两个语义不同的量 —— `result.usage` 是**生成摘要那次模型调用**
  的消耗，`result.estimatedTokensAfter` 才是**压缩后上下文占用**。适配层把 `usage.totalTokens`
  写进了 `contextUsed`，两者被当成同一个量。手工 `compact()` 路径读的是正确字段，自动压缩路径
  读错 → 两路口径分叉（真机探针与集成验收两轮各自独立发现同一处）。
- **修复模式**：用量与水位**分字段取值** —— 回合账继续按 `result.usage` 计入；`contextUsed`
  只认 `result.estimatedTokensAfter`；该字段缺失（非数值 / NaN / 负数）时**保留原水位不伪造**，
  绝不回落到 `usage.totalTokens` 兜底。
- **错误示例**：
  ```ts
  const totals = piUsageTotals(usage);
  if (totals) this.contextUsed = totals.total;   // ❌ 摘要消耗 ≠ 压缩后占用
  ```
- **正确实现**：
  ```ts
  const estimated = result?.estimatedTokensAfter;
  if (typeof estimated === 'number' && Number.isFinite(estimated) && estimated >= 0) {
    this.contextUsed = estimated;
  }
  ```
- **回归锚点/守卫**：`src/main/engine/pi/PiAdapter.test.ts` —— 自动压缩路径断言
  「水位 == `estimatedTokensAfter`」与「字段缺失时保留原水位」两例；手工 `compact()` 路径
  已有同口径用例（两路必须一致）。
- **相关模式**：BP-ENG-002（累计口径字段被按帧重置/错差分）—— 同属「上游多种量被混用」
  的家族：引擎帧里多个数值字段各有语义，适配层必须逐字段对位，不得互相顶替。
