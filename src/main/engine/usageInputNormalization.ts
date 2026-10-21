/**
 * usageInputNormalization — 历史 turn_end.usage 的**上行口径归一修复**（唯一实现）。
 *
 * 为什么存在（2026-09-25 全库审计实测）：2026-09-20 的公共件抽取（提交 2cb20d8）
 * 之前，部分适配器把引擎原始 usage **原样透传**，而引擎的 inputTokens 语义是
 * **不含缓存**（缓存单列）—— 于是这些行的 inputTokens 比「总上行」少一份缓存：
 *
 *   · **omp**（实测 115 行，全部 <= 2026-09-19）：旧代码把 resUsage.inputTokens 原样写入、
 *     totalTokens 也原样沿用引擎值（引擎的 total 本就是三桶和）
 *     → 行的 totalTokens === inputTokens + cachedInputTokens + outputTokens，
 *     而 cachedInputTokens <= inputTokens（故读时归一不触发）。
 *   · **claude**（实测 6 行，09-22..09-24）：读侧累计修复（claude/cumulativeUsageRepair）
 *     把行总量算成「Σ 各段」时，段的 cached 未做归一 —— 当某段 cached > input
 *     （Anthropic 的 input_tokens 不含缓存，cache_read 可远超它）时，写出
 *     totalTokens === inputTokens 而 cachedInputTokens > inputTokens 的行。
 *
 * 危害（这是**用户可见**的）：读时归一 normalizeInputTokens 只在 cached > input 时
 * 触发（见 @shared/usageSummary）。上述行要么 cached <= input（不触发）、要么 total
 * 与归一口径不符，导致：
 *   · 会话面板 / 全局统计的上行**少算**那一份缓存（A 类实测少算 1,152 万 token）；
 *   · 缓存命中率、以及按 fresh = input - cached 计价的费用随之失真。
 *
 * 判据（两条，各自带引擎限定 —— 已交叉验证「零越界命中」）：
 *   · **A 类（omp）**：total === input + cached + output 且 cached > 0 且 cached <= input；
 *   · **B 类（claude）**：cached > input 且 total === input + output。
 * 命中即把 inputTokens 改写为「总上行」input + cached（与今日出口同口径），并重算
 * totalTokens = input + output（恒等式；A 类行的原 total 恰好已等于修正后的值 ——
 * 实测 1001/1001 全等，说明当年只有 input 少算，total 本身是对的）。
 *
 * 为什么在**加载期就地修复**而不是读侧即时改写：同一份行有多个消费面（主进程聚合、
 * 渲染层会话顶栏、手机端投影、以及删除/回退时沉淀的台账副本），读侧要改多处且必然
 * 漂移；加载期只改一处，各端天然看到修好的值 —— 与 cumulativeUsageRepair 同一架构
 * 理由与同一落点（reconcileLoadedMessages）。
 *
 * 幂等：修复结果带 usageInputRepaired 标记（随行持久化），重放跳过。标记是必需的
 * —— 修复后的值与其它已归一的行在数值上不可区分（这正是目标形态），没有标记就无法
 * 自证幂等。该标记与 claude 累计修复的 usageRepaired **相互独立**：两者改的是不同
 * 维度（前者上行口径，后者累计↔增量），可能同时出现在一行上。
 *
 * 诚实边界：
 *   1. 台账副本（删除 / 回退 / 检查点）**不由本模块改写** —— 它们是「落账时刻冻结」的
 *      历史值，且聚合侧有内容指纹对账（rowFp）保证「消息行 + 台账副本」只计一次。
 *      若在此改写台账而不改消息行（或反之），指纹对账会因数值不同而认不出副本 →
 *      **反而新增双计**。故本模块只改消息行；台账副本的失真在统计上被「消息行优先 +
 *      指纹对账」覆盖（实测 A 类在删除台账 0 命中、回退台账 3 命中，均已被消息行占键）。
 *   2. 只认上述两条判据，**不猜**其它形态：cached === 0、total 缺失、input 缺失等
 *      一律原样保留（那些是「引擎未上报」而非「口径错」）。
 *   3. A 类判据取严格恒等式 total === input + cached + output。若某行还带非零
 *      cacheWrite（引擎 total 会再高一份），本判据不命中 —— 实测全库该形态 0 行，
 *      按「宁可少改不可改错」保留为已知边界。
 */

import type { UnifiedMessage } from '@shared/types';

/** A 类判据的引擎限定：只有 **omp（ACP）的旧行**是「未归一透传」。
 *  `omp-rpc` **刻意不列入**：它的适配器是新增的，用量一律经 `turnUsage` 归一出口
 *  （input 已含缓存），不存在历史坏行；且即便列入也永不命中（归一行满足
 *  total = input + output，而 A 类恒等式 total = input + cached + output 在 cached > 0
 *  时不成立）。列入只会让「哪家的出口曾漏归一」这段史实变模糊。 */
const RAW_INPUT_ENGINE = 'omp' as string;
/** B 类判据的引擎限定：只有 claude 的读侧修复行是「total 陈旧」。 */
const STALE_TOTAL_ENGINE = 'claude';

/** 单行是否命中两条判据之一 —— 导出供测试与审计脚本共用同一真源。 */
export function needsUsageInputRepair(m: Extract<UnifiedMessage, { kind: 'turn_end' }>): boolean {
  const u = m.usage;
  if (!u) return false;
  const i = u.inputTokens;
  const o = u.outputTokens;
  if (typeof i !== 'number' || typeof o !== 'number') return false;
  const c = u.cachedInputTokens ?? 0;
  if (!Number.isFinite(i) || !Number.isFinite(o) || !Number.isFinite(c)) return false;
  const t = u.totalTokens;
  if (typeof t !== 'number' || !Number.isFinite(t)) return false;
  // A 类：total 含缓存项而 input 不含（omp 旧出口）。cached <= input 是必须的 ——
  // 它排除「已归一但 total 陈旧」的形态；cached > 0 是必须的 —— 无缓存时两者等价。
  if (m.engine === RAW_INPUT_ENGINE && c > 0 && c <= i && t === i + c + o) return true;
  // B 类：claude 修复行的 total 停在 input（Σ段 时 cached 未归一）。
  if (m.engine === STALE_TOTAL_ENGINE && c > i && t === i + o) return true;
  return false;
}

/**
 * 就地修复历史 turn_end 的上行口径；无改动时返回**原数组引用**
 * （调用方据此判断是否需要标脏，见 MessageStore 的加载期整理钩子）。
 */
export function repairUsageInputNormalization(messages: readonly UnifiedMessage[]): UnifiedMessage[] {
  let changed = false;
  const out = messages.map((m) => {
    if (m.kind !== 'turn_end') return m;
    if (m.usageInputRepaired) return m;
    if (!needsUsageInputRepair(m)) return m;
    const u = m.usage!;
    // 判据已保证两者是有限数字；此处再取一次局部常量供收窄（TS 不跨函数边界保留收窄）。
    const i = u.inputTokens as number;
    const o = u.outputTokens as number;
    const c = u.cachedInputTokens ?? 0;
    // 正确上行 = 不含缓存的 input + 缓存（与 bucketsToBreakdown 的
    // input + cacheRead + cacheWrite 同口径）。恒等式成立时两种写法等价；
    // 这里用 i + c，与「cached 是 input 的子集」的读侧语义逐字对齐。
    const input = i + c;
    changed = true;
    return {
      ...m,
      usageInputRepaired: true as const,
      usage: { ...u, inputTokens: input, totalTokens: input + o },
    };
  });
  return changed ? out : (messages as UnifiedMessage[]);
}