# BP-PROC-004：提交未跑类型检查，空值解引用进 HEAD 致快照编译红

- **症状**：工作区 `npm run typecheck` 绿，但 `git archive HEAD` 快照单独跑 tsc 报
  `TS18048: 'x' is possibly 'undefined'`（本次：Pi 自动压缩读 `result.estimatedTokensAfter`
  而 `result` 是 `Record<string, unknown> | undefined`）。
- **根因**：改动里的空值解引用**未被类型检查拦下**就提交（提交前只看了工作区里后续被修掉的
  中间态，或根本没跑 typecheck）；随后工作区被补上可选链，**提交本身**却带着 TS 错误留在
  HEAD 上 —— 于是「HEAD 快照编译失败」与「工作区绿」长期并存，掩盖真实门禁信号。
- **修复模式**：
  1. 读可能为 undefined 的字段**一律用可选链**（`result?.field`）或先做类型收窄；
  2. 提交前必跑 `npm run typecheck`（node / web 双配置）；
  3. 提交后对 `git archive HEAD` 快照再跑一次 tsc，确认**进仓的**那一版可编译。
- **错误示例**：
  ```ts
  const result = isRecord(frame.result) ? frame.result : undefined;
  const estimated = typeof result.estimatedTokensAfter === 'number' ? result.estimatedTokensAfter : undefined;
  //                     ^ TS18048：result 可能为 undefined
  ```
- **正确实现**：
  ```ts
  const estimated = result?.estimatedTokensAfter;
  if (typeof estimated === 'number' && Number.isFinite(estimated) && estimated >= 0) { /* … */ }
  ```
- **回归锚点/守卫**：`npm run typecheck` 挂在 CI typecheck lane；`git archive HEAD` 快照编译
  检查见 BP-PROC-003（两者互补：BP-PROC-003 查「提交拆分缺依赖」，本条查「提交内容本身有错」）。
- **相关模式**：BP-PROC-003（提交只带消费方不带被依赖新模块，HEAD 快照编译失败）——
  同属「工作区绿 ≠ HEAD 绿」，但根因不同（缺依赖模块 vs 内容自带类型错误），故分列两条。
