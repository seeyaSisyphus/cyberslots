# 4.268 上下文压缩卡片（CompactionCard）全链路状态机与极简无嵌套排版重塑（全引擎统一 toolKind: compact · 根除正文流出与正在压缩历史残留 · 释放处增加百分比 · 彻底去除四重嵌套盒 Box-in-Box · 手机端双层绝对贯通排版 · 契约 21 升级）

## 1. 概述与背景

上下文压缩（Context Compaction）是各 AI 引擎（Claude Code、Oh My Pi、Codex、Kimi 等）在上下文窗口接近上限时，将较早历史提炼为摘要以释放有效窗口空间的系统级运维行为。

此前在交互与视觉呈现上存在数个严重缺陷：
1. **正文流污染与生硬大黑字**：部分适配层（如 `ClaudeAdapter`、`OmpAdapter`）直接通过 `text.delta` 将「正在压缩上下文…」和「已压缩上下文：...」作为助手的普通正文流出，Markdown 渲染为普通大号黑字段落，不仅视觉粗糙，且被赛马交接、引用与导出当成普通 AI 结论正文；
2. **状态流转未闭环**：压缩完成时，首行「正在压缩上下文…」未被原地替换，依然作为历史文本残留，上下两行自相矛盾；
3. **关键收益指标缺乏百分比**：仅展示 `释放 922k`，用户无法直观感知该释放量相当于上下文窗口多大比例的减负；
4. **盒套盒（Box-in-Box）视觉过载**：初版重塑时引入了大卡片容器套图标小灰盒、绿色椭圆胶囊盒、第二行全宽长条灰色底槽，4 重嵌套方盒层叠，导致用户反馈「框框太多了」；
5. **手机端窄屏排版溢出**：若强行单行平铺，全长内容高达 $\sim 402\text{px}$，在手机竖屏 $336\text{px} \sim 350\text{px}$ 可用视口下必定遭遇截断或折断。

本次重塑全面建立**双端统一的 `CompactionCard` 状态机组件**，全引擎收拢为标准化 `toolKind: 'compact'`，释放处补齐统一基准的释放百分比，彻底去除所有内层嵌套盒，在手机端采用「首行两端对齐 + 次行贯通缩进」的极简两层无盒纯净排版。

---

## 2. 核心架构与落地细节

### 2.1 纯逻辑与解析中枢（`src/shared/compaction.ts`）

将压缩格式化与文本解析下沉为全平台单一真源（SSOT）：
1. **格式化扩展释放百分比**：
   - 当持有上下文窗口大小时，按统一基准输出释放百分比：
     - 中文：`已压缩上下文：before (beforePct) → after (afterPct) · 释放 saved (savedPct)`
     - 英文：`Context compacted: before (beforePct) → after (afterPct) · Saved saved (savedPct)`
   - 释放百分比严格计算为 $\text{savedPct} = \frac{\text{saved}}{\text{contextMax}} \times 100\%$；
2. **智能双轨解析器 `parseCompaction`**：
   - 提取字段：`isCompaction`、`isAuto`、`status`（in_progress / completed）、`beforeTokens`、`beforePct`、`afterTokens`、`afterPct`、`savedTokens`、`savedPct`；
   - 兼容支持从新格式直接提取 `savedPct`，以及从存量未带释放百分比的文本（如用户截图中的历史文本）基于 `beforePct - afterPct` 自动数学推导出 `savedPct`；
   - 自动清洗多行存量文本（如 `正在压缩上下文...\n\n已压缩上下文：...`），剥离多余的前置在途文本并收敛为已完成态；
3. **识别谓词 `isCompactionTitle` 与 `isCompactionMsg`**：
   - 为前端消息流与折叠管线提供精准判定。

---

### 2.2 全引擎适配层收拢发射 `toolKind: 'compact'`

彻底终结各引擎行为分歧：
1. **ClaudeAdapter**：
   - `compactPromptActive` 时，`ev.status === 'compacting'` 发射 `tool.upsert`（`status: 'in_progress'`, `toolKind: 'compact'`, `title: '正在压缩上下文…'`）；
   - 收到 `compact_boundary` / `compact_result` 时，原地更新该卡为 `status: 'completed'`；auto-compact 同样发射 `toolKind: 'compact'`；彻底移除 `text.delta` 污染；
   - **手输 `/compact` 超窗失败收口与占用真值回灌（2026-10-01 追加，功能设计遗漏收口）**：
     - **背景与根因**：手输 `/compact` 遇到上游 400 上下文超窗拒收时，CLI 2.1.274 在 NDJSON 中输出 `status{status: null, compact_result: 'failed', compact_error: 'Error during compaction: API Error: 400 ...'}`，随后照常收尾派发 `result{subtype: 'success'}`。原适配层未消费失败帧，导致压缩卡只能被 `finishTurn` 兜底收成 canceled（「未发生压缩」），语义错配；且报错文本中的最新实际 token 数未回灌，ContextRing 滞留旧读数制造未超窗假象；
     - **收口改动**：
       1. 消费 `ev.compact_result === 'failed'`，立即发射 `status: 'failed'` 终态卡（`toolKind: 'compact'`, 标题为「上下文压缩失败」），并将 `compactCardSettled = true` 闭锁兜底，彻底终结 canceled 语义错配；
       2. 调用跨引擎纯函数 `parseContextOverflowError(ev.compact_error)` 提取输入真实占用 `overflow.used`，即时发射 `usage.update({ used: overflow.used, size: 0 })`（`size: 0` 由 SessionManager 依据会话当前模型补齐真实窗口，不改写模型 max）；
       3. 覆写 `this.lastApiInputTokens = overflow.used`，防随后的 result 帧因携带全 0 用量而在 `handleResult` 处顶回旧读数；
       4. `log.warn('engine.claude', ...)` 记录摘要，不派发 `turnError` 与重试；CLI 原生 synthetic assistant 错误说明流入正文。
2. **OmpAdapter**：
   - `/compact` 回合起跑发射 `in_progress` 的 `compact` 工具卡；
   - 收尾时解析回执并原地更新为 `completed`；
3. **CodexAdapter**：
   - `contextCompaction` 项起跑发 `in_progress`，完成发 `completed`，水位更新事件到达时二次刷新同卡；`toolKind` 统一为 `'compact'`；
4. **KimiKapAdapter**：
   - `compaction.started` 发射 `in_progress`，`compaction.completed` 原地更新为 `completed`；`toolKind` 统一为 `'compact'`；
5. **KimiAdapter (ACP)**：
   - `/compact` 回合起跑与收尾发射规范化卡片，`agent_message_chunk` 在压缩期屏蔽正文流出；
6. **OpencodeAdapter**：
   - `session.compacted` 统一发射 `toolKind: 'compact'`；
7. **SessionManager 赛马产物保护**：
   - `trackTurnText` 增加 `event.toolKind !== 'compact'` 守卫，确保压缩进度卡绝不重置赛马正文暂存。

---

### 2.3 消息流折叠守卫（`src/shared/turnFold.ts`）

在回合级二次折叠管线中：
- 将 `toolKind === 'compact' || isCompactionTitle(m.title)` 从过程块（process item）中排除，并在 `collapsed` 函数中声明 `return false`；
- 压缩卡片作为系统维护一等公民，绝不折入 `Worked for Xs`，在主对话流与只读流中恒定常驻可见。

---

### 2.4 双端 CompactionCard 极简无嵌套盒与宽度舒展设计

桌面端（`src/renderer/src/components/CompactionCard.tsx`）与移动端（`mobile/src/components/CompactionCard.tsx`） $100\%$ 同构对齐：

```
┌─────────────────────────────────────────────────────────────┐
│ ⤢ 已压缩上下文                        −922k (92.2%) 释放    │  ← 宽约 205px，两端对齐
│   932k (93.2%)  →  10.4k (1.0%)                             │  ← 宽约 186px，pl-[21px] 贯通首字
└─────────────────────────────────────────────────────────────┘
```

1. **消除四重嵌套盒**：
   - 彻底移除图标外层的灰色圆角底方块，`<FoldVertical size={13} />` 矢量标自然居中；
   - 彻底移除第二行全宽灰色长条底槽，数值直接排布；
   - 彻底移除药丸厚背景框，释放量直接以轻盈翡翠绿等宽文字（`text-ok font-mono font-medium`）呈现；
   - 整卡仅保留外层 1 个通透圆角底板（`rounded-2xl bg-bg-panel/60 border border-line/35 px-3.5 py-2.5`），内部 0 嵌套盒；
2. **手机端宽度与对齐保障**：
   - 首行总宽 $\sim 205\text{px}$，在 $360\text{px}\sim 390\text{px}$ 手机屏上预留充裕呼吸间隙；
   - 次行总宽 $\sim 186\text{px}$，挂载 `pl-[21px]`（13px 图标 + 8px gap），使数字起始位置与首行文字「已」绝对垂直贯通（残差 $0.0\text{px}$），绝不溢出或碎折；
3. **进行态平滑突变**：
   - 压缩中展示 13px `BrandSpinner`（品牌三星错峰脉冲）搭配 `.activity-text` 流光 `正在压缩上下文…`；
   - 完成时原地平滑更新为完成卡片；
4. **历史存量消息智能自愈**：
   - 桌面端 `MessageItem.tsx` 与移动端 `MessageBubble.tsx` 在 `case 'text':` 分支拦截命中压缩特征的纯文本消息，直接提升为 `CompactionCard` 渲染，彻底清除存量历史中的生硬大黑字。
5. **失败 / 未压缩终态渲染（2026-09-30 追加，功能设计遗漏收口）**：
   - **根因**：原 `CompactionCard` 的渲染分支设计时只规划了「进行中 / 已完成」两态，未规划压缩**失败**与**未发生压缩**两个终态 —— 二者会落进完成态文案，把「没压成」渲染成「已压缩上下文」（纯误导）；且这两个终态的标题往往仍是进行态文案（`正在压缩上下文…`，由加载期收敛或 `finishTurn` 兜底改写状态而**不改标题**），原 `inProgress` 判据（`status !== 'completed' && parsed 为进行态`）会把它们重新判回进行中 → 卡片**永远转圈**（2026-09-30 事故：上游 400 超窗时压缩卡停在 in_progress，用户手机端一直显示「正在压缩上下文…」，直到应用重启才被加载期收敛）。
   - **收口改动（双端 `CompactionCard.tsx` 逐字同构）**：新增 `status === 'failed' | 'canceled'` 终态分支，渲染「上下文压缩失败」（红，`CircleAlert` + `--err`）/「未发生压缩」（灰，`FoldVertical` + `--ink-soft`）；该分支**必须排在 `inProgress` 判定之前**（否则终态被重新判成进行中，分支永不可达）；i18n 新增 `contextCompactFailed` / `contextNotCompacted` 两键（桌面 `i18n/domains/transcript.ts`、移动端 `i18n/{zh,en,types}.ts`）。
   - **回归锚点**：双端各新增 3 例（失败态不得落到「已压缩上下文」/ 未发生压缩态 / **终态卡标题仍是进行态文案时仍按终态渲染且无 spinner**），锁死「分支顺序」这一唯一失效点。

---

## 3. 验证结果

- **单元测试**：
  - `src/shared/compaction.test.ts`（10/10 PASS，覆盖释放百分比生成与双向解析）
  - `src/main/engine/compactionFormat.test.ts`（5/5 PASS）
  - `src/shared/turnFold.test.ts`（66/66 PASS，覆盖免折叠守卫）
  - `src/renderer/src/components/CompactionCard.test.tsx`（6/6 PASS，覆盖桌面端两层排版与百分比断言）
  - `mobile/src/components/CompactionCard.test.tsx`（7/7 PASS，覆盖移动端中英双语、两层排版与百分比断言）
  - `src/main/engine/claude/ClaudeAdapter.test.ts`（132/132 PASS，包含新增的 `★ status{compact_result:failed} 直接收 failed 卡并回灌真值` 回归用例）
  - `src/main/engine/omp/OmpAdapter.test.ts`（84/84 PASS）
  - `src/main/engine/codex/CodexAdapter.test.ts`（44/44 PASS）
  - `src/main/engine/kimi/KimiKapAdapter.test.ts`（37/37 PASS）
  - `src/main/engine/kimi/KimiAdapter.test.ts`（13/13 PASS）
  - `src/main/engine/opencode/OpencodeAdapter.test.ts`（33/33 PASS）
- **类型检查**：
  - `npm run typecheck`（Node + Web 双配置 + hooks-guard + check-reuse）：全量 0 错误通过；
  - `tsc -p mobile/tsconfig.json`：移动端全量 0 错误通过。
