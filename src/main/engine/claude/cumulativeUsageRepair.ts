/**
 * cumulativeUsageRepair — claude 历史 `turn_end` 用量行的**累计口径修复**（唯一实现）。
 *
 * 为什么存在（2026-09-24 实测）：`result.modelUsage` 是**进程累计**快照，而修复前的
 * 适配器把它当逐回合值直接落进 `turn_end.usage` —— 于是每一行都记着「会话到该回合
 * 为止的总量」。后果（用户实报）：
 *   · 会话顶栏「本对话累计用量」按 turn_end 行求和 → 把累计值再累一遍，实测
 *     f47c3a47 记成 38.9 亿上行（真值 1.76 亿，21 倍）；
 *   · 全局统计同源 → 总量与按模型表一起虚高；
 *   · 子代理模型的 token 落在「进程累计」里，分账行看起来正常但值同样虚高。
 *
 * 写路径已修（`ClaudeAdapter.handleResult` 逐帧 `diffCumulative`），本模块负责
 * **读侧历史行**：把累计快照还原成逐回合增量，使修复前后的行在同一口径下相加。
 *
 * 判据（为什么只认这三条）：
 *   1. `engine === 'claude'` —— 其余引擎的 `byModel` 本就是逐回合增量（kimi / omp
 *      实测各有 byModel 行，语义完全不同，误改即破坏其正确数据）；
 *   2. `usage.byModel` 存在 —— 该字段与累计口径**同一版本引入**（2cb20d8 的
 *      Σ modelUsage 改造），修复前的行来自 `result.usage`（**逐回合**，实测
 *      19,136 → 19,332 两条各自独立），不可差分；
 *   3. 同会话内按 `createdAt` 升序的**相邻差分**，以「三代」识别重置：
 *      计数器回退（input 与 output 同时小于前一帧）即视为重新开账，整份计入
 *      （与 `diffCumulative` 同判据 —— 引擎换进程/端点换号时计数器归零）。
 *
 * 为什么在**加载期就地修复**而不是读侧即时差分：同一份行有三个消费面 ——
 * 主进程聚合（usageStats / sessionUsageCost）、渲染层会话顶栏（直接对消息数组
 * 求和）、手机端投影。读侧修复要改三处且必然漂移；加载期修复只改一处，
 * 渲染层与手机端**天然**看到修好的值。
 *
 * 诚实边界：
 *  1. **差分链的起点**（本会话最早一条累计行）整份计入。若该行之前还有非累计行
 *     （`byModel` 引入前的旧数据），这段会被多计一次 —— 存量实测仅 5 个会话有这种
 *     过渡，且多计幅度 ≤ 该行自身（不是数量级错误）。
 *  2. **台账行与消息行分别成链**（消息行在加载期按消息文件内差分；台账行按
 *     `diffLedgerRows` 以消息行累计快照为基线）。严格口径是把两者按 `turnId`
 *     合成**一条**链（台账行可能夹在两个消息行之间并成为后者的前驱），但那要求
 *     消息加载期能读到台账 —— 架构上不通。实测差异 2 个会话 / 合计 −0.3%
 *     （**少计**方向，与契约 213「只向少计方向容错」一致），故保留为已知近似。
 *  3. **进程重启点**（计数器回退）按「新一代从零起跑」整份计入。引擎是否把重启
 *     后的计数器按历史**播种**（resume 时接着旧值涨）本应用无从观测；两种解释
 *     在数值上不可区分。此处刻意与写路径 `turnUsage.diffCumulative` **同判据**
 *     —— 读侧历史与写侧新数据必须同一口径，否则同一会话会被两套约定统计。
 *     存量残留：4 行 / 约 1.16 亿 token（占修复后总量 1.9%），全部落在这类重启点。
 *
 * 幂等：修复结果带 `usageRepaired` 标记（随行持久化），重放跳过 —— 修复后的值是
 * 逐回合增量，与其它增量行无法从数值上区分，标记是唯一自证。
 */

import type { UnifiedMessage, UsageModelSegment } from '@shared/types';

/** 修复判据的引擎限定：只有 claude 的 `byModel` 行是进程累计口径。 */
const CUMULATIVE_ENGINE = 'claude';

/** 一行累计快照（按模型分账的原始值，已按模型名建键）。 */
export type ModelSnapshot = Map<string, { input: number; cached: number; output: number; calls?: number }>;

/** 差分所需的最小形状（消息行与台账行共用的视图）。 */
interface CumulativePoint {
  models: ModelSnapshot;
  /** 本行的行级总量（Σ 各段）—— 重置判定的基准，见 `diffSnapshot`。 */
  total: { input: number; output: number };
}

interface SnapshotRow extends CumulativePoint {
  /** 在消息数组里的下标（就地替换用）。 */
  index: number;
  ts: number;
  /** 被窄化到 `turn_end` 的原消息（类型安全地读回 `usage`）。 */
  msg: Extract<UnifiedMessage, { kind: 'turn_end' }>;
  /** fork / 换引擎**继承来的历史行**（早于本会话创建）。 */
  inherited: boolean;
}

/** `usage.byModel` → 模型名建键的快照（零值段保留，差分后才知是否为 0）。 */
function snapshotModels(segs: readonly UsageModelSegment[] | undefined): ModelSnapshot {
  const out: ModelSnapshot = new Map();
  for (const s of segs ?? []) {
    if (!s || typeof s.model !== 'string') continue;
    const prev = out.get(s.model);
    out.set(s.model, {
      input: (prev?.input ?? 0) + (s.inputTokens ?? 0),
      cached: (prev?.cached ?? 0) + (s.cachedInputTokens ?? 0),
      output: (prev?.output ?? 0) + (s.outputTokens ?? 0),
      ...(prev?.calls != null || s.calls != null ? { calls: (prev?.calls ?? 0) + (s.calls ?? 0) } : {}),
    });
  }
  return out;
}

/**
 * 段级 `calls` 是**逐回合**口径，与 token 桶**不同源**（实测 `1c68aa51`：段 calls
 * 33 → 18 递减，而同段 input 2,324,885 → 4,720,304 递增；写侧 `ClaudeAdapter` 的
 * `callsDelta` 本就是「累计集 − 已报」的逐回合增量）。故差分时**原样沿用本代值**
 * （见 `diffSnapshot`），绝不逐代相减 —— 相减会把请求数少计（实测 −18%）。
 */

/** 行级总量（Σ 各段）—— 与 `byModel` 同源，故「Σ段 ≡ 总量」结构性成立。 */
function rowTotal(models: ModelSnapshot): { input: number; output: number } {
  let input = 0;
  let output = 0;
  for (const b of models.values()) {
    input += b.input;
    output += b.output;
  }
  return { input, output };
}

/**
 * 两代快照的**逐模型差分**。
 *
 * 重置判据与 `turnUsage.diffCumulative` 同源（`input` 与 `output` **同时**回退 =
 * 计数器重新开账，整份计入；只看两个恒有值的桶，`cached` 是 input 的子集不构成信号），
 * 但基准取**行级总量**而非逐模型 —— 进程重启时**每个模型的计数器一起归零**，
 * 若逐模型判定，某个模型恰好「上一代值更小」时会被误判成「没重置」而只记差值
 * （实测 26b6e60a：重启后 `deepseek-flash` 7,366,666 < 前代 468,268,153 被正确识别，
 * 但 `k3-256k` 6,433,858 > 前代 0 会漏判 —— 行级总量一票判定即消除该二义性）。
 */
function diffSnapshot(prev: CumulativePoint, cur: CumulativePoint): ModelSnapshot {
  const reset = cur.total.input < prev.total.input && cur.total.output < prev.total.output;
  const out: ModelSnapshot = new Map();
  for (const [model, c] of cur.models) {
    const p = reset ? undefined : prev.models.get(model);
    if (!p) {
      // 本代新出现的模型（或整代重启）：它的累计从本代起跑归零，整份计入。
      out.set(model, { ...c });
      continue;
    }
    out.set(model, {
      input: Math.max(0, c.input - p.input),
      cached: Math.max(0, c.cached - p.cached),
      output: Math.max(0, c.output - p.output),
      // 段级 calls 逐回合口径：**原样沿用本代值**（见 `callsOf` 注释）。
      ...(c.calls != null ? { calls: c.calls } : {}),
    });
  }
  return out;
}

/** 差分结果 → `usage.byModel`（零值段丢弃；调用数 0 不建键，与 `modelSegments` 同纪律）。 */
function segmentsOf(models: ModelSnapshot): UsageModelSegment[] {
  const out: UsageModelSegment[] = [];
  for (const [model, b] of models) {
    if (b.input === 0 && b.output === 0 && b.cached === 0 && (b.calls ?? 0) === 0) continue;
    const seg: UsageModelSegment = { model, inputTokens: b.input, outputTokens: b.output };
    if (b.cached > 0) seg.cachedInputTokens = b.cached;
    if (b.calls != null && b.calls > 0) seg.calls = b.calls;
    out.push(seg);
  }
  if (!out.length) return [];
  out.sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  return out;
}

/** 差分结果 → 行级总量（Σ 各段；与 `byModel` 同源，故「Σ段 ≡ 总量」结构性成立）。 */
function totalsOf(models: ModelSnapshot): { input: number; output: number; cached: number; calls: number } {
  let input = 0;
  let output = 0;
  let cached = 0;
  let calls = 0;
  for (const b of models.values()) {
    input += b.input;
    output += b.output;
    cached += b.cached;
    calls += b.calls ?? 0;
  }
  return { input, output, cached, calls };
}

/**
 * 就地修复累计口径的 claude `turn_end` 行；无改动时返回**原数组引用**（调用方据此
 * 判断是否需要标脏，见 `MessageStore` 的加载期整理钩子）。
 */
export function repairCumulativeClaudeUsage(
  messages: readonly UnifiedMessage[],
  /** 本会话创建时刻：早于它的行 = fork/换引擎**继承来的历史**。继承行不参与
   *  差分 —— fork 复制的是父会话的累计流，而 fork 自己的引擎进程是**新起**的，
   *  两套计数器不可比：拿父的最后一代值去减自有回合的独立计数，会把整笔夹成 0
   *  （实测 29731cf9：自有回合 300,388 会被 1.6 亿的父值削平）。缺省 = 全部参与
   *  （老数据退回旧行为）。 */
  sessionCreatedAt?: number,
): UnifiedMessage[] {
  const rows: SnapshotRow[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.kind !== 'turn_end') continue;
    if (m.engine !== CUMULATIVE_ENGINE) continue;
    // 已修复的行**不再参与差分**：它现在是逐回合增量，值与其它增量行无法从数值上
    // 区分，重放会把增量当累计再差一次（且逐次削值）。标记是幂等的唯一自证。
    if (m.usageRepaired) continue;
    const segs = m.usage?.byModel;
    if (!segs?.length) continue;
    const models = snapshotModels(segs);
    const inherited =
      sessionCreatedAt !== undefined && Number.isFinite(sessionCreatedAt) && m.createdAt < sessionCreatedAt;
    rows.push({ index: i, ts: m.createdAt, msg: m, models, total: rowTotal(models), inherited });
  }
  if (rows.length === 0) return messages as UnifiedMessage[];

  // 同会话内按时间升序差分（消息数组天然有序，但 fork / 切引擎复制后不保证，
  // 故显式排序；下标仍指回原数组，就地替换不移动元素）。
  rows.sort((a, b) => a.ts - b.ts);

  const replacements = new Map<number, UnifiedMessage>();
  let prev: SnapshotRow | undefined;
  for (const row of rows) {
    // 继承行自成**一条独立链**（那是父会话的累计流），自有行同样独立起链 ——
    // 两套计数器不可比：fork 自己的引擎进程是新起的，拿父的最后一代值去减
    // 自有回合的独立计数会把整笔夹成 0（实测 29731cf9：自有回合 300,388 会被
    // 1.6 亿的父值削平）。故「继承↔自有」边界上重置前驱。
    const delta = prev && prev.inherited === row.inherited ? diffSnapshot(prev, row) : row.models;
    prev = row;
    const segs = segmentsOf(delta);
    const totals = totalsOf(delta);
    const before = row.msg;
    const usage = before.usage;
    if (!usage) continue;
    replacements.set(row.index, {
      ...before,
      usageRepaired: true,
      // 原（累计）快照留档：台账行（检查点/回退/删除）记的是**同一条累计流的**
      // 中途快照，其正确基线正是「前驱回合的累计值」—— 修复后该值已被增量取代，
      // 不留档则台账行再也无法还原（只能整份计入）。见 `diffLedgerRows`。
      usageCumulative: row.models.size
        ? {
            inputTokens: row.total.input,
            outputTokens: row.total.output,
            byModel: segmentsOf(row.models),
          }
        : undefined,
      usage: {
        ...usage,
        inputTokens: totals.input,
        outputTokens: totals.output,
        ...(totals.cached > 0 ? { cachedInputTokens: totals.cached } : { cachedInputTokens: undefined }),
        ...(totals.input + totals.output > 0 ? { totalTokens: totals.input + totals.output } : { totalTokens: undefined }),
        ...(segs.length ? { byModel: segs } : { byModel: undefined }),
      },
    });
  }

  const out = messages.slice();
  for (const [index, msg] of replacements) out[index] = msg;
  return out;
}

/** 链上的一行（消息行或台账行；只保留差分需要的字段）。 */
export interface CumulativeRowView extends CumulativePoint {
  turnId: number;
  /** fork / 换引擎继承来的历史行（早于本会话创建）—— 台账链在与消息链**同一处**
   *  判据上重置前驱：父会话的累计值与 fork 自有回合的独立计数不可比。 */
  inherited?: boolean;
}

/** 从「行总量 + 逐模型段」构造链上视图（台账行与消息行共用）。 */
export function cumulativeRowView(
  turnId: number,
  rowTotalIn: number,
  rowTotalOut: number,
  segs: readonly UsageModelSegment[] | undefined,
  inherited?: boolean,
): CumulativeRowView {
  const models = snapshotModels(segs);
  return {
    turnId,
    models,
    // 行总量取**行级字段**（台账行的 input/output 是冻结值，可能与其段之和略有出入：
    // 段是引擎自报、行是统计口径）；段缺失时用行总量兜底。
    total: { input: rowTotalIn, output: rowTotalOut },
    // 三态必须保真：`true` = 继承行、`false` = 自有行、`undefined` = 未知
    // （无 `sessionCreatedAt` 的旧数据）。**不能**把 `false` 折叠成「缺失」——
    // 那会让「自有行 vs 继承前驱」与「未知 vs 未知」混成同一比较结果。
    ...(inherited !== undefined ? { inherited } : {}),
  };
}

/**
 * 把一串**同会话的累计行**（消息行 ∪ 台账行，按 `turnId` 升序）差分还原，
 * 返回每行的逐模型增量（与入参等长、同序）。
 *
 * 为什么台账行必须与消息行**同链**：检查点/回退台账记的是「回合中途的累计快照」，
 * 其正确基线是**同代际前驱回合的累计值**，而那个前驱往往只存在于消息文件里
 * （回合正常收尾）—— 台账单独差分会把整个会话历史重复计一遍（实测 +8.6 亿）。
 * 反过来，消息行也依赖台账行提供被截断回合的累计值（undo 后消息里已无该回合）。
 */
export function diffCumulativeChain(rows: readonly CumulativeRowView[]): ModelSnapshot[] {
  const sorted = rows
    .map((r, index) => ({ r, index }))
    .sort((a, b) => a.r.turnId - b.r.turnId || a.index - b.index);
  const out: ModelSnapshot[] = new Array(rows.length);
  let prev: CumulativeRowView | undefined;
  for (const { r, index } of sorted) {
    out[index] = prev ? diffSnapshot(prev, r) : r.models;
    prev = r;
  }
  return out;
}

/** 差分结果 → `UsageRow` 口径的段与总量（台账行写回用）。 */
export function rowFromDelta(delta: ModelSnapshot): {
  input: number;
  output: number;
  cached: number;
  calls: number;
  byModel: UsageModelSegment[] | undefined;
} {
  const totals = totalsOf(delta);
  const segs = segmentsOf(delta);
  return {
    input: totals.input,
    output: totals.output,
    cached: totals.cached,
    // 段级 calls 之和可能小于行级（引擎只对部分调用报了模型名），且可能是 0
    // （残差-only 行：段全无 calls、行级有）—— 调用方须保留自己的行级值，
    // 别用这个数覆盖（见 `diffLedgerRows`）。
    calls: totals.calls,
    byModel: segs.length ? segs : undefined,
  };
}

/** 台账行的最小形状（`usageLedger.UsageRow` 的子集，避免反向依赖）。 */
export interface RepairableLedgerRow {
  turnId?: number;
  input: number;
  output: number;
  cached: number;
  calls: number;
  byModel?: UsageModelSegment[];
  /** 已过修复的行原样放行（见 `diffLedgerRows`）。 */
  usageRepaired?: true;
}

/**
 * 台账行（检查点 / 回退）的累计口径修复：基线 = 消息文件里**前驱回合的累计快照**。
 *
 * 判定：`row ≥ 前驱累计`（同代）→ 差分为增量；否则值回退 = 引擎换了进程
 * （新一代计数器）→ 整份计入；无前驱（回合早于全部消息行）→ 整份计入。
 *
 * `baselines` 由 `baselineSnapshots(messages)` 从消息行产出（含 `usageCumulative`
 * 留档与「从未被修复过」的原始行 —— 后者本身就还是累计值）。
 * 返回**新数组**；无 `byModel` 的行（本就不是累计口径）原样保留。
 */
export function diffLedgerRows(
  rows: readonly RepairableLedgerRow[],
  baselines: readonly CumulativeRowView[],
): RepairableLedgerRow[] {
  const chain = [...baselines].sort((a, b) => a.turnId - b.turnId);
  return rows.map((row) => {
    // 已修复行（或本就不是累计口径的行）原样放行。两类来源：
    //   ① **写路径**自证 —— `checkpointRow` 对 claude 打标（修复后 `turn.ended.usage`
    //      已是逐回合增量）；
    //   ② **读侧重放** —— 本函数每次读取都重算，**结果不回写台账**（没有写路径把
    //      修复值存回去）。算法幂等故数值无误，但「重放跳过」的契约在台账侧并不
    //      存在：别据本标记的存在就删掉读侧修复。
    if (!row.byModel?.length || row.usageRepaired) return row;
    const turnId = row.turnId;
    if (turnId === undefined) return row;
    let prev: CumulativeRowView | undefined;
    let exact: CumulativeRowView | undefined;
    for (const b of chain) {
      if (b.turnId < turnId) prev = b;
      else {
        if (b.turnId === turnId) exact = b;
        break;
      }
    }
    // 本行归属：同 turnId 的基线自证优先（消息行与台账行同号时口径一致），
    // 否则沿用前驱（台账行只是「中途快照」，通常比消息行更早，无同号基线）。
    // 台账行自身没有 `createdAt`，`??` 会在 `false` 上短路 —— 这里要的是
    // 「`false` 也算已知」，故显式判 `!== undefined`。
    const cur = cumulativeRowView(
      turnId,
      row.input,
      row.output,
      row.byModel,
      exact?.inherited !== undefined ? exact.inherited : prev?.inherited,
    );
    // 「继承↔自有」边界重置前驱 —— 与消息链（`repairCumulativeClaudeUsage`）**同一处**
    // 判据：fork 子的自有回合紧跟继承回合（实测 efd856bf 继承 1–20 / 自有 21–32），
    // 若照旧拿父会话的累计值当基线，会把自有回合的独立计数逐字段夹成 0（少计整笔；
    // 两桶同时回退时才走 reset 侥幸整份计入）。两侧都 `undefined`（无 createdAt 的
    // 旧数据）视为同段 —— 保持原行为。
    const delta = prev && prev.inherited === cur.inherited ? diffSnapshot(prev, cur) : cur.models;
    const next = rowFromDelta(delta);
    // 行级 `calls` 是引擎自报的逐回合值（本就非累计口径）——**保留原值**：
    // Σ段 只覆盖了「报得出模型名的那部分调用」，残差-only 行的 Σ段 = 0，
    // 用它覆盖会把整笔请求数归零（实测 f47c3a47 turn20/34、efd856bf turn31、
    // 26b6e60a turn8 全部 1 → 0）。
    return { ...row, input: next.input, output: next.output, cached: next.cached, byModel: next.byModel };
  });
}

/**
 * 从消息数组抽取**累计基线**（`turnId` → 原始累计快照）：
 *   · 已修复行取 `usageCumulative` 留档；
 *   · 未修复行（`byModel` 且无标记）本身就是原始累计值，直接取用；
 *   · 无 `byModel` 的行是逐回合口径，不构成累计基线。
 */
export function baselineSnapshots(messages: readonly UnifiedMessage[], sessionCreatedAt?: number): CumulativeRowView[] {
  const out: CumulativeRowView[] = [];
  for (const m of messages) {
    if (m.kind !== 'turn_end' || m.engine !== CUMULATIVE_ENGINE) continue;
    const archived = m.usageCumulative;
    const source = archived ?? (m.usageRepaired ? undefined : m.usage);
    const segs = source?.byModel;
    if (!segs?.length) continue;
    out.push(
      cumulativeRowView(
        m.turnId,
        source!.inputTokens ?? 0,
        source!.outputTokens ?? 0,
        segs,
        sessionCreatedAt !== undefined && Number.isFinite(sessionCreatedAt) && m.createdAt < sessionCreatedAt,
      ),
    );
  }
  return out;
}
