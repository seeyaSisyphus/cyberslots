/**
 * pricingCheck — 官网费率巡检的**报告 / 状态**契约（跨进程单一真源）。
 *
 * 权威定义见 `.dev/pricing-check-spec.md` §4.4.1（报告）与 §4.4.2（状态）：
 * 维护脚本产出一份自包含、版本化的 JSON（`<userData>/pricing-check.json`），
 * 主进程只读该文件 → `parsePricingCheckReport` → `summarizePricingCheckReport`
 * → IPC 给渲染层。本文件是**纯净层**：零运行时依赖、零 IO、零网络，只有类型与纯函数。
 *
 * 校验纪律（§4.4.1）：只校验 `version===1`、`tool/baseline/summary/generatedAt`
 * 的必要标量、以及 `sources[]` 的 `{id∈枚举, status, checkedAt, rows.length,
 * reason(若 stale)}`。`rows` 本体与 `diffs` **刻意不校验**：它们只由脚本 / CI 消费，
 * app 永远不把它们深拷贝进状态，避免把解析页面的知识搬进主进程。
 *
 * 状态投影（§6.3）只做「投影 + 派生」：
 *   - `fresh/stale/total` 按 sources 的 status 数；
 *   - `drift/shape/catalog` 按每源 `diffs[].kind` 归类求和（report.summary 是脚本
 *     自报值，不作为 app 的计数真源 —— I-17 要求状态与 sources 一致）；
 *   - `coverageGaps` = `baselineRows===0` 的源；`lastFreshAt=max(checkedAt)`。
 *
 * 一处经批准的偏离：§4.4.1 没有逐源 `baselineRows`，但 §4.4.2 的状态需要它。
 * 本文件把 `PricingCheckSource.baselineRows` 定义为**可选**透传字段（脚本 audit
 * 已算出该值），缺失时以 `BASELINE_ROWS_UNKNOWN = -1` 表达「未知」，绝不用 0
 * 冒充缺口（0 专指「内置表无该家族基线」）。
 */

/** 报告 schema 版本；主进程用它把旧/未知版本分流到 `unsupported`。 */
export const PRICING_CHECK_REPORT_VERSION = 1 as const;

/** 厂商枚举。**顺序有语义**：报告 `sources[]` 与 UI 词典都按此顺序展示。 */
export const VENDOR_IDS = ['kimi', 'deepseek', 'minimax', 'zhipu', 'volc'] as const;
export type VendorId = (typeof VENDOR_IDS)[number];

/** stale 原因码（6 值，UI 词典逐值映射；新增值必须同时补 4 处 i18n）。 */
export const STALE_REASONS = [
  'unreachable',
  'bad-response',
  'identity',
  'structure',
  'values',
  'fixtures',
] as const;
export type Reason = (typeof STALE_REASONS)[number];

/** 单源采信状态：fresh = 本次解析成功；stale = 沿用上次快照。 */
export const SOURCE_STATUSES = ['fresh', 'stale'] as const;
export type SourceStatus = (typeof SOURCE_STATUSES)[number];

/** 差异分类（§4.4.1）。前三组进横幅计数，info 只留诊断。 */
export const DIFF_KINDS = [
  'value',
  'currency',
  'tiers',
  'offpeak',
  'output-tier',
  'catalog-page-only',
  'catalog-table-only',
  'match-suffix',
  'match-prefix-near-miss',
  'resale',
  'coverage-gap',
] as const;
export type DiffKind = (typeof DIFF_KINDS)[number];

/** 状态机出口（§4.4.4 U0–U8 的输入）。 */
export const PRICING_CHECK_STATES = ['missing', 'ok', 'unreadable', 'unsupported'] as const;
export type PricingCheckState = (typeof PRICING_CHECK_STATES)[number];

/** `unreadable` 的细分原因（由 IO 侧有界读 / JSON.parse / 形状校验判定）。 */
export const PRICING_CHECK_ERRORS = ['too-large', 'io', 'parse', 'shape'] as const;
export type PricingCheckError = (typeof PRICING_CHECK_ERRORS)[number];

/** 基线工作树状态：报告没带 `tool.usageDirty` 时只能是 unknown。 */
export const WORK_TREE_STATES = ['clean', 'dirty', 'unknown'] as const;
export type WorkTreeState = (typeof WORK_TREE_STATES)[number];

/** 逐源基线行数未知（报告未携带 `baselineRows`）；与「0 = 覆盖缺口」严格区分。 */
export const BASELINE_ROWS_UNKNOWN = -1;

/** 单条观测行（脚本 / CI 消费；app 不校验、不解读）。 */
export interface ObservedRow {
  model: string;
  pageName: string;
  currency: 'cny';
  input: number;
  output: number;
  cacheRead: number;
  inputMax?: number | null;
  outputMax?: number | null;
  period?: 'base' | 'offpeak';
  unit: 'cny-per-mtok';
  extras?: Record<string, string>;
}

/** 单条差异（脚本 / CI 消费；app 只按 kind 归类计数）。 */
export interface DiffEntry {
  kind: DiffKind;
  model: string;
  tableModel?: string;
  field?: 'input' | 'output' | 'cacheRead';
  page?: number;
  table?: number;
  note?: string;
}

/** 单源的解析账目（完整性等式，§5.5；app 不校验）。 */
export interface PricingCheckAccounting {
  tables: number;
  consumedRows: number;
  skippedRows: number;
  ignoredTables: number;
}

/** 报告里的单源（§4.4.1）。`baselineRows` 见文件头「一处经批准的偏离」。 */
export interface PricingCheckSource {
  id: VendorId;
  status: SourceStatus;
  reason?: Reason | null;
  detail?: string;
  url: string;
  finalUrl?: string;
  httpStatus?: number;
  bytes?: number;
  contentHash?: string;
  checkedAt: number;
  carriedFrom: number | null;
  rows: ObservedRow[];
  diffs: DiffEntry[];
  warnings: string[];
  accounting: PricingCheckAccounting;
  baselineRows?: number;
}

/** 报告（§4.4.1）。`usageDirty` 缺失时状态投影为 `workTree: 'unknown'`（§6.3）。 */
export interface PricingCheckReport {
  version: typeof PRICING_CHECK_REPORT_VERSION;
  tool: {
    name: 'pricing-check';
    mode: 'live' | 'fixtures';
    vendors: VendorId[];
    gitHead: string;
    usageDirty?: string[];
    argv: string[];
  };
  baseline: {
    kind: 'builtin';
    rows: number;
    fingerprint: string;
    note?: string;
  };
  generatedAt: number;
  sources: PricingCheckSource[];
  summary: {
    total: number;
    fresh: number;
    stale: number;
    drift: number;
    shape: number;
    catalog: number;
    coverageGaps: VendorId[];
    lastFreshAt: number;
  };
}

/** 单源状态（§4.4.2；只含枚举与计数，不传 rows 本体）。 */
export interface PricingCheckSourceStatus {
  id: VendorId;
  status: SourceStatus;
  reason?: Reason | null;
  checkedAt: number;
  carriedFrom: number | null;
  rows: number;
  drift: number;
  catalog: number;
  baselineRows: number;
}

/** 跨 IPC 的状态（§4.4.2）。 */
export interface PricingCheckStatus {
  state: PricingCheckState;
  error?: PricingCheckError;
  workTree: WorkTreeState;
  file: string;
  generatedAt: number;
  lastFreshAt: number;
  total: number;
  fresh: number;
  stale: number;
  drift: number;
  shape: number;
  catalog: number;
  coverageGaps: VendorId[];
  sources: PricingCheckSourceStatus[];
}

/** `summarizePricingCheckReport` 的调用参数：state 由 IO 侧判定后传入。 */
export interface PricingCheckSummaryOptions {
  state: PricingCheckState;
  file: string;
  /** 仅 `unreadable` 有值；其余状态由调用方省略。 */
  error?: PricingCheckError;
}

export type ParsePricingCheckErrorCode = 'shape' | 'version';
export type ParsePricingCheckResult =
  | { ok: true; report: PricingCheckReport }
  | { ok: false; code: ParsePricingCheckErrorCode };

type UnknownRecord = Record<string, unknown>;

const VENDOR_ID_SET: ReadonlySet<string> = new Set(VENDOR_IDS);
const STALE_REASON_SET: ReadonlySet<string> = new Set(STALE_REASONS);

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isCount(value: unknown): value is number {
  return isTimestamp(value) && Number.isInteger(value);
}

function isVendorId(value: unknown): value is VendorId {
  return typeof value === 'string' && VENDOR_ID_SET.has(value);
}

function isReason(value: unknown): value is Reason {
  return typeof value === 'string' && STALE_REASON_SET.has(value);
}

const SUMMARY_COUNT_KEYS = ['total', 'fresh', 'stale', 'drift', 'shape', 'catalog'] as const;

/**
 * 最小形状校验（§4.4.1）：版本错与形状错**分开出口** —— 版本不认识时不能拿旧字段
 * 硬猜（`unsupported` 要提示重新生成），所以 `version !== 1` 优先于其余检查。
 * 非对象（含 null / 数组 / 字符串）没有版本可读，归 `shape`。
 */
export function parsePricingCheckReport(raw: unknown): ParsePricingCheckResult {
  if (!isRecord(raw)) return { ok: false, code: 'shape' };
  if (raw.version !== PRICING_CHECK_REPORT_VERSION) return { ok: false, code: 'version' };

  const { tool, baseline, summary, sources } = raw;
  if (!isRecord(tool) || tool.name !== 'pricing-check') return { ok: false, code: 'shape' };
  if (tool.mode !== 'live' && tool.mode !== 'fixtures') return { ok: false, code: 'shape' };

  if (!isRecord(baseline) || baseline.kind !== 'builtin') return { ok: false, code: 'shape' };
  if (!isCount(baseline.rows) || typeof baseline.fingerprint !== 'string') {
    return { ok: false, code: 'shape' };
  }

  if (!isTimestamp(raw.generatedAt)) return { ok: false, code: 'shape' };
  if (!isRecord(summary)) return { ok: false, code: 'shape' };
  for (const key of SUMMARY_COUNT_KEYS) {
    if (!isCount(summary[key])) return { ok: false, code: 'shape' };
  }
  if (!isTimestamp(summary.lastFreshAt)) return { ok: false, code: 'shape' };
  if (!Array.isArray(summary.coverageGaps) || !summary.coverageGaps.every(isVendorId)) {
    return { ok: false, code: 'shape' };
  }

  if (!Array.isArray(sources)) return { ok: false, code: 'shape' };
  for (const source of sources) {
    if (!isRecord(source)) return { ok: false, code: 'shape' };
    if (!isVendorId(source.id)) return { ok: false, code: 'shape' };
    if (source.status !== 'fresh' && source.status !== 'stale') return { ok: false, code: 'shape' };
    if (!isTimestamp(source.checkedAt)) return { ok: false, code: 'shape' };
    // `rows.length` 是状态需要的唯一行信息；本体内容不校验。
    if (!Array.isArray(source.rows)) return { ok: false, code: 'shape' };
    // baselineRows 是可选透传字段（旧报告没有）；存在时必须是「行数」而不是任意标量。
    if (source.baselineRows !== undefined && !isCount(source.baselineRows)) {
      return { ok: false, code: 'shape' };
    }
    // stale 必须能解释「为什么没有本次数据」；fresh 的 reason 无意义，忽略。
    if (source.status === 'stale' && !isReason(source.reason)) return { ok: false, code: 'shape' };
  }

  // 最小校验通过后原样返回（保留 rows/diffs 供脚本与状态计数，不做深拷贝）。
  return { ok: true, report: raw as unknown as PricingCheckReport };
}

/** diff kind → 计数桶；`coverage-gap` 单独成桶（它同时决定 `baselineRows=0`）。 */
const DIFF_KIND_BUCKET: Readonly<Record<DiffKind, 'drift' | 'shape' | 'catalog' | 'info' | 'gap'>> = {
  value: 'drift',
  currency: 'drift',
  tiers: 'shape',
  offpeak: 'shape',
  'output-tier': 'shape',
  'catalog-page-only': 'catalog',
  'catalog-table-only': 'catalog',
  'match-suffix': 'info',
  'match-prefix-near-miss': 'info',
  resale: 'info',
  'coverage-gap': 'gap',
};

interface DiffCounts {
  drift: number;
  shape: number;
  catalog: number;
  gap: number;
}

function countDiffs(raw: unknown): DiffCounts {
  const counts: DiffCounts = { drift: 0, shape: 0, catalog: 0, gap: 0 };
  if (!Array.isArray(raw)) return counts;
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const { kind } = entry;
    // kind 来自 JSON，先 hasOwn 再用作 Record 下标，避免原型链键（constructor 等）。
    if (typeof kind !== 'string' || !Object.hasOwn(DIFF_KIND_BUCKET, kind)) continue;
    const bucket = DIFF_KIND_BUCKET[kind as DiffKind];
    if (bucket !== 'info') counts[bucket] += 1;
  }
  return counts;
}

function projectSource(source: UnknownRecord, summaryGaps: ReadonlySet<string>): {
  status: PricingCheckSourceStatus;
  shape: number;
} {
  const status: SourceStatus = source.status === 'stale' ? 'stale' : 'fresh';
  const counts = countDiffs(source.diffs);
  const declaredBaseline = isCount(source.baselineRows) ? source.baselineRows : undefined;
  const gap = declaredBaseline === 0 || counts.gap > 0 || summaryGaps.has(String(source.id));
  return {
    status: {
      id: source.id as VendorId,
      status,
      reason: status === 'stale' && isReason(source.reason) ? source.reason : null,
      checkedAt: isTimestamp(source.checkedAt) ? source.checkedAt : 0,
      carriedFrom: isTimestamp(source.carriedFrom) ? source.carriedFrom : null,
      rows: Array.isArray(source.rows) ? source.rows.length : 0,
      drift: counts.drift,
      catalog: counts.catalog,
      baselineRows: gap ? 0 : declaredBaseline ?? BASELINE_ROWS_UNKNOWN,
    },
    shape: counts.shape,
  };
}

/**
 * 报告 → 状态（§4.4.2 / §6.3）。
 *
 * `state` 由调用方（IO 侧）判定；`missing/unreadable/unsupported` 没有可投影的数据，
 * 一律返回零计数（`file` 仍回填，供 UI 展示报告路径；`workTree` 只能 unknown）。
 * `ok` 分支完全从 sources 派生计数，不采信 `report.summary` 的自报值 —— 这是
 * I-17（round-trip 后 state/fresh/stale/drift 与 sources 一致）的落点。
 */
export function summarizePricingCheckReport(
  report: PricingCheckReport | undefined,
  options: PricingCheckSummaryOptions,
): PricingCheckStatus {
  const errorPart = options.error === undefined ? {} : { error: options.error };
  const emptyCounts = {
    generatedAt: 0,
    lastFreshAt: 0,
    total: 0,
    fresh: 0,
    stale: 0,
    drift: 0,
    shape: 0,
    catalog: 0,
    coverageGaps: [] as VendorId[],
    sources: [] as PricingCheckSourceStatus[],
  };
  if (!report || options.state !== 'ok') {
    return {
      state: options.state,
      ...errorPart,
      workTree: 'unknown',
      file: options.file,
      ...emptyCounts,
    };
  }

  const rawSources = Array.isArray(report.sources) ? report.sources : [];
  const reportedGaps = Array.isArray(report.summary?.coverageGaps) ? report.summary.coverageGaps : [];
  const summaryGaps = new Set<string>(reportedGaps);

  const sources: PricingCheckSourceStatus[] = [];
  let fresh = 0;
  let drift = 0;
  let shape = 0;
  let catalog = 0;
  let lastFreshAt = 0;
  for (const raw of rawSources) {
    if (!isRecord(raw) || !isVendorId(raw.id)) continue; // parse 已保证；防御手搓报告
    const projected = projectSource(raw, summaryGaps);
    sources.push(projected.status);
    if (projected.status.status === 'fresh') fresh += 1;
    drift += projected.status.drift;
    shape += projected.shape;
    catalog += projected.status.catalog;
    if (projected.status.checkedAt > lastFreshAt) lastFreshAt = projected.status.checkedAt;
  }

  const coverageGaps: VendorId[] = [];
  for (const source of sources) {
    if (source.baselineRows === 0 && !coverageGaps.includes(source.id)) coverageGaps.push(source.id);
  }

  const usageDirty = report.tool?.usageDirty;
  const workTree: WorkTreeState = Array.isArray(usageDirty)
    ? usageDirty.length > 0
      ? 'dirty'
      : 'clean'
    : 'unknown';

  return {
    state: 'ok',
    ...errorPart,
    workTree,
    file: options.file,
    generatedAt: isTimestamp(report.generatedAt) ? report.generatedAt : 0,
    lastFreshAt,
    total: sources.length,
    fresh,
    stale: sources.length - fresh,
    drift,
    shape,
    catalog,
    coverageGaps,
    sources,
  };
}
