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

1. **omp 引擎（`src/main/engine/omp/OmpAdapter.ts`）**：
   - 引入 `compactPromptActive` 状态位；在 `/compact` 回合延迟原始文本块即时推送；
   - 在 `prompt()` 收尾时通过 `COMPACT_RESULT_RE` 提取 `before` 与 `after`，结合 `this.lastUsage.size` 计算对称百分比；
   - 调用 `formatCompactionTitle` 通过 `text.delta` 发射双语规范文案，彻底消除生硬的英文字符串。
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
