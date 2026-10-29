# 4.164 上下文压缩结果前后对称百分比与释放量全引擎统一展示 · 根除单百分比歧义 · Codex / Claude / Kimi KAP / omp 跨引擎对齐与优雅降级

> 状态：✅ 已上线 · 2026-09-12
> 涉及模块：主进程引擎适配层（`src/main/engine/compactionFormat.ts`、`CodexAdapter.ts`、`ClaudeAdapter.ts`、`KimiKapAdapter.ts`、`OmpAdapter.ts`）
> 影响范围：上下文压缩结果呈现（对话消息气泡、工具行卡片、ContextRing 上下文水位对账）
> 对应单测：`src/main/engine/compactionFormat.test.ts`、`src/main/engine/omp/OmpAdapter.test.ts`

---

## 1. 背景与用户反馈

用户在多引擎对话中使用上下文压缩功能（通过 `/compact` 命令或点击输入框右侧 ContextRing 启动压缩）时，提供了真实会话截图：
- 上方统计行显示：`↑ 389k (49.1%) · ↓ 446 · 401.4 t/s · 1m 7s · $0.16`
- 下方压缩完成输出显示：`Compaction complete. Tokens: 194233 -> 93537 (saved 100696).`

用户随后反馈并质询：
> **「压缩后显示一个 百分比， 即占上下文窗口的百分比， 可以做吗？ 各个引擎检查」**
> **「Compaction complete. Tokens: 194233 -> 93537 (46.8%, saved 100696). 应该46.8%放saved后面吧或者改成从 x%降了x%到X %？这样更直观？」**
> **「这个可以：已压缩上下文：194k (97.1%) → 94k (46.8%) · 释放 101k」**

### 根因分析与认知心理学歧义排查

1. **单百分比放置位置的严重歧义**：
   - 若单放 `(46.8%)` 在后方或与 `saved 100696` 紧邻，用户会本能地将其误读为「释放率/节省率」（但实际释放率是 $\frac{100696}{194233} = 51.8\%$，数字不符造成困惑）；
   - 若单放一个 `46.8%`，缺乏压缩前的基线对比（不知道压缩前是 80% 还是 99%），且用户容易混淆是「压缩掉了 46.8%」还是「剩下 46.8%」。
2. **与回合统计行缓存率的混淆**：
   - 截图上方统计行的 `↑ 389k (49.1%)` 实际上是缓存命中率（Cache Hit Rate = cachedTokens / inputTokens）；压缩结果若仅显示孤立百分比，用户极易误以为统计行的 49.1% 是上下文占用率。
3. **跨引擎输出格式分裂**：
   - 此前 omp 透传了 CLI 原始英文字符串 `Compaction complete. Tokens: before -> after (saved saved).`；
   - Codex、Claude、Kimi KAP 则各自拼装文案（如 `已压缩上下文：194k → 94k tokens`），缺乏上下文窗口占有率这一最关键指标。

经研判，此问题属于**上下文压缩结果展示设计遗漏与全引擎跨端统一体验收口**。确定采用**「前后对称百分比 + 释放量」**（`before (beforePct) → after (afterPct) · 释放 saved`）黄金心智模型。

---

## 2. 核心设计与实现架构

### ① 统一压缩展示格式化底座（`src/main/engine/compactionFormat.ts`）

抽取无依赖纯函数模块，实现全引擎统一格式化：
- **`fmtTokensCompact(n)`**：按工业级紧凑习惯，$\ge 100\text{k}$ 显示整千（如 $194\text{k}$），$<100\text{k}$ 保留一位小数（如 $93.5\text{k}$），$<1000$ 保留原始整数。
- **`formatCompactionTitle(before, after, contextMax?, isAuto?)`**：
  - **持有窗口大小时（对称百分比）**：
    - 中文（手动）：`已压缩上下文：194k (97.1%) → 93.5k (46.8%) · 释放 101k`
    - 中文（自动）：`已自动压缩上下文：194k (97.1%) → 93.5k (46.8%) · 释放 101k`
    - 英文（手动）：`Context compacted: 194k (97.1%) → 93.5k (46.8%) · Saved 101k`
    - 英文（自动）：`Context auto-compacted: 194k (97.1%) → 93.5k (46.8%) · Saved 101k`
  - **极小百分比保护**：$<0.1\%$ 且 $>0$ 时显示 `<0.1%`，防止极端小值退化为 `0.0%`。
  - **窗口大小未就绪时（优雅回退）**：回退为纯 Token 显示 `已压缩上下文：194k → 93.5k tokens · 释放 101k`。

### ② 各引擎适配器全面接入

1. **omp 引擎（`src/main/engine/omp/OmpAdapter.ts`；2026-10-26 按 RPC 壳现状更新）**：
   - 接入形态已从 ACP 迁到 RPC 壳（`omp --mode rpc-ui`）：压缩事件面为「手动 `compact` 命令回执」+「自动 `auto_compaction_start` / `auto_compaction_end` 两帧」，旧 ACP 的 `compactPromptActive` 状态位与 `COMPACT_RESULT_RE` 文本解析路径随 ACP 退役删除；
   - 两条回执**都只带压缩前值**（手动 `CompactionResult` 无 `tokensAfter`，自动 `auto_compaction_end.result` 同）→ 收卡前补读压缩后的 `contextUsage` 取后值（`refreshContextUsage` 返回本次真读到的占用，不拿旧值兜底；补读 10s 上界，读不到即退化为只报前值）；
   - 标题统一走共享 `compactionCardTitleText`（`src/main/engine/compactionFormat.ts`）：前后值齐全即出对称百分比 + 释放量；缺后值只报前值、**绝不编造释放量**；前值 0 或缺席退化为纯标记（契约 349）。
2. **Codex 引擎（`src/main/engine/codex/CodexAdapter.ts`）**：
   - 在 `thread/tokenUsage/updated` 捕获到压缩后首个水位时，提取 `modelContextWindow` 作为 `size`；
   - 结合 `this.compactBeforeUsed` 生成对称百分比，回填 `tool.upsert` 完成态工具行标题。
3. **Claude 引擎（`src/main/engine/claude/ClaudeAdapter.ts`）**：
   - 手动压缩：`subtype === 'compact_boundary'` 结合 `this.lastContextSize` 发射格式化 `text.delta`；
   - 自动压缩：`subtype === 'compact_boundary' || subtype === 'compact_result'` 结合 `this.lastContextSize` 发射格式化 `tool.upsert`。
4. **Kimi KAP 引擎（`src/main/engine/kimi/KimiKapAdapter.ts`）**：
   - 在收到 `compaction.completed` 事件时，从 payload 提取 `tokensBefore` 与 `tokensAfter`，结合 `this.lastCtx.size` 格式化工具行标题。

---

## 3. 研发与设计规范沉淀（`AGENTS.md`）

在根目录 `AGENTS.md` 沉淀设计契约：
- **引擎上下文压缩结果展示与对称百分比契约（强制）**：全引擎上下文压缩完成提示统一采用「前后成对绑定百分比 + 释放量」（`before (beforePct) → after (afterPct) · 释放 saved`）格式，严禁将单一百分比置于文末或紧贴 saved（消除与释放率及缓存命中率的认知混淆）；持有 contextWindow 时展示对称百分比（极小值 `<0.1%`），未持有窗口时优雅降级为纯 Token 回退展示。

---

## 4. 自动化测试与验证

1. **独立单元测试（`src/main/engine/compactionFormat.test.ts`）**：
   - 验证 `fmtTokensCompact` 数字缩略；
   - 验证持有 `contextMax` 时的双语对称百分比；
   - 验证自动压缩前缀分流；
   - 验证缺失 `contextMax` 时的优雅降级；
   - 验证极小百分比 `<0.1%` 保护。
2. **回归测试（`src/main/engine/omp/OmpAdapter.test.ts`）**：
   - 增加压缩后 `text.delta` 精确携带 `已压缩上下文：201k (19.2%) → 90.5k (8.6%) · 释放 111k` 的测试断言。

---

## 5. 2026-10-02 追加：冷启动/唤醒后窗口立即补发与双端卡片全宽零抖动排版优化

### ① 背景与报障现象
用户报障附截图：「已压缩上下文之前不是有从%压缩到%，节省了%吗，现在怎么百分比没有了」，并进一步提请：「桌面端压缩卡没有占整行感觉有点奇怪。包括桌面端压缩过程中的执行提示也没有整行。这个样式该怎么优化一下呢？包括手机端样式。」

### ② 根因分析（时序断层与样式缺陷）
1. **冷启动/唤醒后窗口断层**：会话因长时间闲置被 `idle-sweep` 挂起回收后，用户重新唤醒会话会创建全新适配器实例（`lastContextSize` 初始为 `0`）。用户唤醒后首个操作若直接是压缩（`/compact`），压缩卡片标题在 `compact_boundary` 事件处理器里当场根据适配器的窗口字段计算。此时适配器尚未收到常规对话回合的 `modelUsage`，且主进程原有的窗口补发逻辑（`usage.update` 中 `size <= 0` 处）比卡片文案计算晚一个事件，导致适配器拿到 `0 / undefined` 窗口并触发无窗口降级（生成纯 token 格式 `1020k → 10.0k tokens · 释放 1010k`，百分比整块丢失）。
2. **桌面端排版断层**：桌面端完成态被锁死在 `max-w-lg`（512px，而消息流内容列为 720px），右侧空缺 208px 产生孤儿感，与同级兄弟卡片（`TaskCard`/`EditCard`/`ShellCard`）两端错位；进行态写了 `max-w-xl`（576px）且缺少 `w-full`，在 flex 容器中退化为仅 140px 的窄短小气泡。
3. **状态机切换抖动（Layout Jitter）**：旧实现进行态为 `rounded-xl px-3 py-2`，完成态为 `rounded-2xl px-3.5 py-2.5`，压缩刚完成时外框圆角与内边距突变产生抽搐感。

### ③ 落地方案
1. **冷启动/唤醒窗口补发（`SessionManager.ts`）**：在 `startRuntimeInner` 里，适配器创建后、`adapter.start()` 之前，主动调用 `adapter.setContextWindow?.(knownWindow)`，取值与 `replaySeedBudgetForSync` 同源（内存快照优先，回落持久化 `meta.contextWindow`），引擎自报仍优先覆盖。
2. **桌面端满宽整行对齐（`CompactionCard.tsx`）**：移除 `max-w-lg` 与 `max-w-xl`，统一声明 `w-full` 撑满整行。
3. **双端零尺寸抖动与进行态微金光晕**：双端进行态与完成态外框统一采用 `rounded-2xl px-3.5 py-2.5 my-2`；进行态严格恪守契约 51（微金描边与底衬光晕 `border border-accent/25 bg-bg-panel/60 shadow-[0_2px_12px_rgba(212,168,83,0.06)]`，不挂载 `card-sweep`），配备 `BrandSpinner` 13px + `.activity-text` 流光；移动端次行添加 `flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5` 窄屏防溢出。

### ④ 自动化测试与验证
1. `src/main/engine/SessionManager.contextWindow.test.ts` 新增 5 例冷启动时序回归锚点；
2. `src/renderer/src/components/CompactionCard.test.tsx` 新增桌面端全宽与防抖断言；
3. `mobile/src/components/CompactionCard.test.tsx` 新增移动端全宽与防抖断言；
4. 契约 203 能红可失败性自检全量验证通过；
5. `npm run typecheck`（Node + Web + Mobile + hooks-guard + check-reuse + ui-guard）全量通过。

---

## 6. 2026-10-26 追加：omp 压缩卡补齐对称百分比（回执只带前值时的后值来源）

### ① 背景与报障现象
用户附手机端截图报障：「这个对话 omp 引擎压缩卡怎么不显示前后压缩比例那些标准内容」—— 卡面只剩标题「已压缩上下文」+ 正文「已压缩上下文（压缩前 310210 tokens）」，无前后对比行、无「−X 已释放」，标题还重复两遍。

### ② 根因（形态遗漏，非样式问题）
双端 `CompactionCardView` 的指标行与右侧释放徽标都以 `parseCompaction` 能解析出 before/after 为前提。omp 两条压缩回执**都只带压缩前值**（手动 `compact` 的 `CompactionResult` 无 `tokensAfter`，自动 `auto_compaction_end.result` 同），适配器便把该值直接写成自由文案「已压缩上下文（压缩前 N tokens）」—— 解析器认不出指标，落无指标兜底分支，标题被当正文再铺一遍。本模块 §2 的「统一格式化底座」只覆盖了「回执成对自带前后值」的引擎形态，**漏了「只带前值」形态的后值来源**，属功能设计遗漏。

### ③ 落地方案
1. **后值补读（`src/main/engine/omp/OmpAdapter.ts`）**：收卡前补读压缩后的 `contextUsage`（串行阻塞命令的响应到达即压缩已提交，紧随其后的读数即压缩后真值）；`refreshContextUsage` 增返回本次真读到的占用并支持超时参数，补读 10s 上界，读不到即退化为只报前值，绝不编造释放量。
2. **标题定型外移（`src/main/engine/compactionFormat.ts`）**：新增 `compactionCardTitleText(before, after, contextMax, isAuto)` 作各引擎共用的压缩卡标题定型入口 —— 前后齐全走 `formatCompactionTitle` 标准形态；缺后值只报前值；前值 0 或缺席退化为纯标记（契约 349）。
3. **双端零改动**：`CompactionCardView` 本就按标准形态渲染，标题一改，桌面与手机同帧出指标行与释放徽标。

### ④ 自动化测试与验证
1. `src/main/engine/compactionFormat.test.ts` 新增 4 例（标准形态 / 缺后值不解析出 after 与释放 / 前值 0 或缺席退纯标记 / 无窗口上限走纯 token 形态）；
2. `src/main/engine/omp/OmpAdapter.test.ts` 新增 4 例（手动标准形态 + 占用环回灌 / 补读失败只报前值 / 自动标准形态 / `tokensBefore:0` 不编造）；
3. `test/conformance` 的 omp 压缩探针断言逐字钉死手动与自动两路标题；
4. 定向 `src/main/engine/omp` 46 例、`test/conformance` 218 例、`compactionFormat` + `compactionHistory` 15 例、共享卡面 28 例全绿；`tsc` node / web / mobile / tests 四配置 0 错误；按契约 417 未跑全量。**待用户实测**：omp 会话触发一次压缩，卡面出「−X 已释放」与前后对比行。
