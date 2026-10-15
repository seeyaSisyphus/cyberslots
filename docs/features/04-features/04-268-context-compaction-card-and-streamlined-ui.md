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
   - **收尾按回执三出口归一（2026-10-06 追加，功能设计遗漏补齐，契约 349）**：
     - **背景与根因**：契约 22 早已要求「压缩失败帧必须直接收尾为 failed 并闭锁兜底」，**Claude 侧已实现而 omp 侧从未实现** —— 同一交互跨引擎只规划了其中一端。原实现只有「成功形态正则（`Compaction complete. Tokens: r -> a`）+ catch-all」两支，catch-all **硬编码 `status: 'completed'`** 并把引擎原文当标题。实测事故：切引擎 fork 后 28s 内点压缩，此时 omp 引擎侧会话**是空的**（历史仍挂在 `contextSeed`，首条 prompt 两分钟后才投递），引擎如实回 `Compaction failed: Nothing to compact (session too small)` ⇒ 落成一张 `completed` 卡、标题为引擎原文，而 `parseCompaction` 对不可解析标题返回 `null` ⇒ 卡片冒认「已压缩上下文」且丢弃原文（全链路零 `usage.update`，环没动是**正确**的）。
     - **收口改动**：
       1. 失败签名 `COMPACT_FAILED_RE` **行锚定**（`(?:^|\n)\s*Compaction failed:`，防正文/摘要复述同形文本被误判）且捕获**余下全文**（`[\s\S]{0,500}`，多行 provider 错误体不再被削掉一半）→ 收 `status: 'failed'`、捕获文本裁剪 500 字作 title（空捕获则不建 title 键）；
       2. 有指标者一律走 `formatCompactionTitle` **诚实渲染真实前后值**（含 `after >= before` 未降反升 —— 旧实现此时静默退回原文标题，等于把没压下去的卡伪装成成功）；
       3. 无指标**成功**回执须**字面匹配** `COMPACT_COMPLETE_RE`（`/^\s*Compaction complete\.?\s*$/`）才归一为本地化成功标记；**未识别文本收 `failed` 并保留原文**（堵住「缓冲非空即成功」这条与事故同形的静默通道，如 `/compact snapcompact …` 的拒收回执）；零输出收 `canceled`（杜绝卡片停在 in_progress）；
       4. 超窗真值经 `parseContextOverflowError` 回填，**判据用 `overflow?.used !== undefined`、不以 `lastUsage` 为前提**（fork 后的空引擎会话正是最需纠偏的形态）；刻意不发 `error` 事件（Claude 同款：回合本身没报错，`turnError` 会悬挂到下一回合并误派失败通知）。
     - **闭锁兜底三件套**：四帧一律传 `settled: this.settledTools`；新增 `compactCardSettled` 台账让位真实结果（初值 `true`，起跑复位）；`catch` 与「重投等待期用户停止」两条不经收尾块的退出路径补发终态帧 —— **必须限压缩回合、并按「`compactCardId?.turnId === turnId` 本回合确实开过卡」自证**（对抗审核逮出的真实回归：初值写反 + 早退漏守卫会在**非压缩回合**凭空落一张双端常驻的「未发生压缩」幻影卡）。
     - **看门狗归属**：`onTurnWatchdogFire` 记录 `watchdogFiredTurnId`，兜底按**按回合的火警**判 `failed` —— `promptCancelRequested` 会被看门狗自身的 `cancel()` 一并置真，单看旗标会把 error 回合误收成契约明令禁止的「未发生压缩」。
     - **卡号同源**：`compactCardIdFor(turnId)` 由调用方显式传入本回合号（原读字段 `this.turnId`，压缩回合在途被第二个 prompt 抢先自增时会取到新号 ⇒ 起跑卡永不收尾的孤儿转圈卡 + 同回合重复终态卡）。
3. **CodexAdapter**：
   - `contextCompaction` 项起跑发 `in_progress`，完成发 `completed`，水位更新事件到达时二次刷新同卡；`toolKind` 统一为 `'compact'`；
   - **生命周期判据按通知方法名 + 双调用点兜底收尾（2026-10-15 追加，功能设计遗漏补齐，契约 413）**：
     - **背景与根因**：codex app-server 协议 `ThreadItem::ContextCompaction` **只有 `id`、无 `status`**（对照同协议 FileChange/McpToolCall 均带 status；rollout 实证压缩 turn 只发 `item_completed` 且 item 无 status 字段）；旧实现按 `item.status ?? 'inProgress'` 判完成 ⇒ completed 分支永不可达 ⇒ 完成帧被误判为进行帧、卡片永远转圈（2026-10-11 用户手机端实测「正在压缩上下文…」无结束态）。跨引擎对照：OMP（三出口归一 + `settleCompactCardFallback`）与 Claude（`compactCardSettled` 闭锁兜底）均有兜底收尾，codex 侧缺失 —— 属「跨引擎协议形态覆盖不全」的功能设计遗漏。
     - **收口改动**：
       1. 生命周期判据改按**通知方法名**（`onItem` 增 `phase: 'started' | 'completed'` 参数；`completed = phase === 'completed' || item.status === 'completed'` 并集兼容）；
       2. 压缩回合起跑（`turn/started`）即记录 before 水位快照 `compactBeforeUsed`（防压缩任务自身 token_count 小值污染 —— 完成帧往往晚于该帧到达）；完成帧发**简单完成卡**即时收尾，数字由下一条消息的 `usage.update` 同 id 回填（`formatCompactionTitle` 出「X→Y · 释放 Z」）；
       3. 兜底抽 `settleCompactCardFallback(status, turnId)`：**双调用点**（`endBackgroundTurn` 背景压缩回合 + prompt 回合收尾 —— 引擎内联自动压缩 `run_pre_sampling_compact` 不进背景回合）；状态三分（`completed → 成功卡` / `failed → 失败卡` / `其余（interrupted/cancelled/未知）→ canceled +「未发生压缩」`）；让位三规则（`compactCardSettled` 已收尾 / 无卡 id 不造幻影卡 / 回合号不匹配防残留误报）；成功收尾补 `compactReportId`（数字回填链路可达）；
       4. 看门狗中止按**按回合火警台账**（`watchdogFiredTurnId`，`onTurnWatchdogFire` 记录、回合收尾消费）判 `failed` —— `cancel()` 会把用户停止旗标一并置真，单看 status 会把 error 回合误收成「未发生压缩」（契约 349 同款口径，对齐 OMP 的 `watchdogFiredTurnId`）；
       5. 边界：回填/兜底帧挂压缩回合号（`compactLocalTurnId`，不随消费帧的新回合漂移，防 `outputDuration` 按回合匹配把回填当新回合「首次工具出现」切段记账）；回填护栏 `!backgroundIsCompact`（压缩任务自身 usage 不当压缩后水位）；竞态取号（压缩帧晚于排队 prompt 回合到达时按 `backgroundLocalTurnId` 归属取号，防兜底让位被跳过）；引擎吞掉压缩请求后起跑快照作废（兜底 `cardId` 空时清 before）；进行帧复位收尾标志（同回合第二张卡不串）。
     - **验证**：`CodexAdapter.test.ts` **63/63**（新增 15 例回归锚点：事故锚点 / 全链路回填 / 完成帧缺失兜底 / 中断 canceled / prompt 内联 / 看门狗 failed / 竞态取号 / 快照作废 / 双帧序列 / 两连压缩 / 残留 before 防护等）；能红自检 5 项（还原 phase 判据 / 看门狗 / 竞态 / 快照作废 / before 判据 ⇒ 对应用例精准转红）；`npm run typecheck` 通过。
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
6. **不可解析标题不得冒认成功 + 失败卡「原因行」（2026-10-06 追加，功能设计遗漏收口，契约 349）**：
   - **根因**：`parseCompaction` 对任何**不以压缩标记开头**的标题返回 `null`（如 omp 失败原文、`Compaction complete.`），而原实现在 `parsed === null` 时**无条件**贴 `t('contextCompacted')`「已压缩上下文」标签，同时 `fallback` 因 `parsed && …` 短路恒为 `undefined` ⇒ **引擎原文被整个丢弃**、失败静默伪装成功（2026-10-03 事故的用户可见形态：卡片说「已压缩」但没有「压了多少」，环也没动）。
   - **收口改动（双端 `CompactionCard.tsx` 逐字同构）**：
     1. 在 `inProgress` 判定之后、成功标签之前插入 `!parsed` 守卫：**如实铺标题原文**（`trimmedRaw`）；`raw` 空白时直接 `return null`，严禁产出只有边框没有内容的空壳；
     2. `failed` / `canceled` 分支在通用标签之外铺出引擎原文「原因行」：与**通用标签集合**逐字相同（`isGenericCompactionLabel`，zh + en 双份 + 各引擎短标题，单一真源在 `@shared/compaction`）或本身是纯标记（`isBareCompactionMarker`，如中断留下的「正在压缩上下文…」）时不铺 —— 只比当前语言标签会在**跨语言查看**时双写（标题由主进程按写入时刻语言定型，标签由视图端 locale 渲染）；
     3. 桌面端补 `overscroll-contain` 与移动端对齐（原为已分叉点）。
   - **历史坏卡加载期收敛（`src/main/engine/SessionManager.ts`）**：已落库的「`completed` + 失败原文标题」卡在 `reconcilePersistedMessages` 就地翻为 `failed`，**只翻 status、保留标题**（标题就是引擎原文，正是原因行的数据源），幂等。判据用 `isCompactionFailureText`（**失败签名**）而**不是**「标题不可解析」—— 后者集合更大，会把修复前 catch-all 在**合法成功**回执（`Compaction complete.`）上写下的卡一起翻红，等于用一次假失败替换原来的假成功。全机 961 份会话文件 / 74 张压缩卡复核：符合判据的恰 3 张且全为本事故卡，零误伤。渲染层不得改判（契约 210），故只在这一处收敛。
   - **回归锚点（双端各 5 例）**：事故原文 + `status='completed'` ⇒ 铺原文且 `textContent` **不含**「已压缩上下文」（该例在修复前必红）/ failed 卡带原文 ⇒ 标签与原因行同时可见 / 标题即通用标签 ⇒ 不重复铺 / 空白标题 ⇒ 不渲染 / 原因为纯标记 ⇒ 不复读进行态文案。`src/shared/compaction.test.ts` 另加**红线反向锚点** 3 例：`parseCompaction('Compaction failed: …')` 必须为 `null`（若把失败前缀并进 `COMPACTION_MARKER_RE`，`parseCompaction` 会落到兜底分支返回 `status:'completed'`，`!parsed` 守卫与加载期收敛**同时失效**，假标签原样复活）。

---

## 3. 验证结果

- **单元测试**：
  - `src/shared/compaction.test.ts`（17/17 PASS，覆盖释放百分比生成与双向解析 + **红线反向锚点 3 例**：`parseCompaction('Compaction failed: …')` 必须为 `null`）
  - `src/main/engine/compactionFormat.test.ts`（5/5 PASS）
  - `src/shared/turnFold.test.ts`（66/66 PASS，覆盖免折叠守卫）
  - `src/renderer/src/components/CompactionCard.test.tsx`（15/15 PASS，覆盖桌面端两层排版与百分比断言 + **不可解析标题 5 例**）
  - `mobile/src/components/CompactionCard.test.tsx`（16/16 PASS，覆盖移动端中英双语、两层排版与百分比断言 + **不可解析标题 5 例**）
  - `src/main/engine/claude/ClaudeAdapter.test.ts`（132/132 PASS，包含新增的 `★ status{compact_result:failed} 直接收 failed 卡并回灌真值` 回归用例）
  - `src/main/engine/omp/OmpAdapter.test.ts`（125/125 PASS，含压缩面 13 例：失败回执 `failed` + 原文 / 无指标回执归一 / 未降反升诚实出指标 / 零输出 canceled / 未识别文本 failed / 超窗回填（`lastUsage` 未定义）/ 兜底让位 / catch 与早退两条兜底 / **非压缩回合不得凭空发卡**）
  - `src/main/engine/SessionManager.displayText.test.ts`（7/7 PASS，含加载期收敛 1 例：completed + 失败签名 → failed，且合法成功回执与空标题卡不误伤、幂等）
  - `src/main/engine/SessionManager.messageStore.test.ts`（16/16 PASS）
  - `src/main/engine/codex/CodexAdapter.test.ts`（44/44 PASS）
  - `src/main/engine/kimi/KimiKapAdapter.test.ts`（37/37 PASS）
  - `src/main/engine/kimi/KimiAdapter.test.ts`（13/13 PASS）
  - `src/main/engine/opencode/OpencodeAdapter.test.ts`（33/33 PASS）
- **类型检查**：
  - `npm run typecheck`（Node + Web 双配置 + hooks-guard + check-reuse）：全量 0 错误通过；
  - `tsc -p mobile/tsconfig.json`：移动端全量 0 错误通过。
- **2026-10-06 追加改动的验证（契约 349，绑定终态）**：
  - `npm run typecheck` EXIT=0（含 `hooks-guard` / `check-reuse`（R6 合成 id 通过）/ `ui-guard` / `agents-md` / `notes-guard` 全绿）；
  - 定向 6 文件 **196 例全绿**（`OmpAdapter` 125 / 移动 `CompactionCard` 16 / 桌面 `CompactionCard` 15 / `compaction` 17 / `displayText` 7 / `messageStore` 16）；
  - **可失败性自检（契约 203）五处**：① 适配器失败分支改回硬编码 `completed` ⇒ 2 例红；② 桌面卡片守卫失效（`!parsed && false`）⇒ 2 例红；③ 移动端同款守卫失效 ⇒ 2 例红；④ 加载期收敛判据失效 ⇒ 1 例红；⑤ 幻影卡双重防线（`if (compactTurn)` 与「本回合开过卡」自证）**同时**移除 ⇒ 1 例红（单移任一守卫仍绿，证明两层互为冗余）。全部逐项还原并复跑全绿；
  - `node scripts/scope-guard.mjs --scope .dev/scope-compact-fail.json`：本改动 10 个文件**零越界**。
  - **待用户实测**：切引擎到 omp 后**立刻**点压缩（引擎侧空会话）→ 期望出**红色「上下文压缩失败」**卡并铺出 `Nothing to compact (session too small)`，不得再出「已压缩上下文」；打开事故会话历史卡应显示引擎原文；正常压缩（引擎回 `Tokens: r -> a`）仍出带指标卡。

