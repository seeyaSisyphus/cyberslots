/**
 * pricingAudit — 官网定价页观测行 vs 内置费率表的审计（纯函数，无 fs / 网络 / electron）。
 *
 * 三个真源复用（契约 202 / 384，本文件**不实现第二套归一或哈希**）：
 * - 匹配：只用 `./pricing` 的 `findPricing`；
 * - 币种：只用 `entryCurrency`；
 * - 指纹：逐行 `pricingFingerprint` + 按 model 排序 + sha256。
 *
 * 核心语义（spec D-2 / D-4 / D-5 / D-6 / D-7）：
 * - 三分：`drift`（currency/value）、`shape`（tiers/offpeak/output-tier）、
 *   `catalog`（page-only/table-only）；`match-*`/`resale`/`coverage-gap` 只做 info。
 * - 匹配只认 exact / variant / 日期版本后缀。`findPricing` 的前缀命中若后缀是词
 *   （`GLM-5.3-Flash` → `glm-5.3`）降级为 prefix near-miss，**不进 drift**。
 * - `table-only` 用「正向命中覆盖集合」计算，**不做反向 findPricing**（它非对称）。
 * - 基线家族 0 行（如火山豆包）是一等 `coverage-gap`，全行进 catalog，不静默。
 *
 * 注：`AuditObservedRow` / `AuditDiffEntry` 与 `@shared/pricingCheck` 的
 * `ObservedRow` / `DiffEntry` 结构同形；该文件属另一片落地，本文件不 import
 * 尚不存在的模块（结构可赋值，接线时无需改调用点）。
 */

import { createHash } from 'node:crypto';

import { cutText } from '@shared/text';
import type { DiffEntry as SharedDiffEntry, DiffKind as SharedDiffKind, ObservedRow as SharedObservedRow } from '@shared/pricingCheck';
import type { PricingEntry } from '@shared/types';

import { entryCurrency, findPricing, pricingFingerprint } from './pricing';

/** spec §4.4.1 的 DiffKind；drift / shape / catalog 之外的都只做 info。 */
export type DiffKind =
  | 'value'
  | 'currency'
  | 'tiers'
  | 'offpeak'
  | 'output-tier'
  | 'catalog-page-only'
  | 'catalog-table-only'
  | 'match-suffix'
  | 'match-prefix-near-miss'
  | 'resale'
  | 'coverage-gap';

export type DiffClass = 'drift' | 'shape' | 'catalog' | 'info';

/** 单条差异；`page`/`table` 只在 value diff 上带数值（人工核对用）。 */
export interface AuditDiffEntry {
  kind: DiffKind;
  model: string;
  tableModel?: string;
  field?: 'input' | 'output' | 'cacheRead';
  page?: number;
  table?: number;
  note?: string;
}

/** 页面观测行（镜像 `@shared/pricingCheck` 的 ObservedRow）。 */
export interface AuditObservedRow {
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

/** audit 只需 VendorSpec 的 `id` + `owns`；完整 VendorSpec 可直接赋值。 */
export interface AuditVendorSpec {
  id: string;
  owns: RegExp;
}

export interface AuditVendorResult {
  /** 该源在基线里的家族行数（0 = coverage-gap）。 */
  baselineRows: number;
  coverageGap: boolean;
  /** 正向命中覆盖到的表行名（table-only 的补集）。 */
  compared: string[];
  /** 页面上非本家（转售）的模型名；只计数、不进 drift。 */
  resale: string[];
  diffs: AuditDiffEntry[];
  warnings: string[];
  counts: { drift: number; shape: number; catalog: number; info: number };
}

/** 数值容差：契约 238 要求字面量，不用 `10 ** -k`。 */
const TOLERANCE = 1e-6;

/** 日期/版本后缀白名单：`-250414`、`-0813`、`-v2`（spec §11.2）。 */
const DATE_OR_VERSION_SUFFIX = /^-(?:\d{4,8}|v\d+)$/;

/* 编译期一致性守卫（契约 202 的轻量版）：本地镜像类型必须与 @shared/pricingCheck 双向可赋值，
 * 共享契约新增/改名 DiffKind 或 ObserveRow 字段时，这里直接 tsc 红，避免静默分叉。 */
type _EnsureDiffKind = DiffKind extends SharedDiffKind ? (SharedDiffKind extends DiffKind ? true : never) : never;
type _EnsureObservedRow = AuditObservedRow extends SharedObservedRow
  ? SharedObservedRow extends AuditObservedRow
    ? true
    : never
  : never;
type _EnsureDiffEntry = AuditDiffEntry extends SharedDiffEntry
  ? SharedDiffEntry extends AuditDiffEntry
    ? true
    : never
  : never;
const _pricingContractParity: [_EnsureDiffKind, _EnsureObservedRow, _EnsureDiffEntry] = [true, true, true];
void _pricingContractParity;

export type MatchKind = 'exact' | 'variant' | 'suffix' | 'prefix';

export function diffClass(kind: DiffKind): DiffClass {
  switch (kind) {
    case 'value':
    case 'currency':
      return 'drift';
    case 'tiers':
    case 'offpeak':
    case 'output-tier':
      return 'shape';
    case 'catalog-page-only':
    case 'catalog-table-only':
      return 'catalog';
    default:
      return 'info';
  }
}

function canonicalName(name: string): string {
  return name.trim().toLowerCase().replace(/[\s_]+/g, '-');
}

/** `-`↔`.` 数字段互换（`deepseek-v4-1-flash` ↔ `deepseek-v4.1-flash`）。 */
function dotVariant(name: string): string {
  return name.replace(/(\d)-(\d)/g, '$1.$2');
}

/**
 * 只**分类** `findPricing` 的命中方式，不重写匹配（契约 202 / D-5）：
 * - `exact`：归一（trim/小写/空白下划线→连字符）后相等；
 * - `variant`：`-`↔`.` 数字段互换后相等；
 * - `suffix`：页面名 = 表名 + `-` + 纯数字（4..8 位）或 `v数字`；
 * - `prefix`：其余段前缀命中 = 近失配，调用侧不比对（防 `GLM-5.3-Flash` 10 倍假 drift）。
 */
export function classifyMatch(pageModel: string, baselineKey: string): MatchKind {
  const page = canonicalName(pageModel);
  const key = canonicalName(baselineKey);
  if (!page || !key) return 'prefix';
  if (page === key) return 'exact';
  if (dotVariant(page) === dotVariant(key)) return 'variant';
  for (const candidate of new Set([page, dotVariant(page)])) {
    for (const base of new Set([key, dotVariant(key)])) {
      if (candidate.startsWith(base) && DATE_OR_VERSION_SUFFIX.test(candidate.slice(base.length))) {
        return 'suffix';
      }
    }
  }
  return 'prefix';
}

/** `owns` 是页面家族正则（如 `/^(kimi-|k3-)/`）；页面原名可能带大小写/空格，
 *  与基线 key 一样先走与 `findPricing` 同口径的归一（小写、空白下划线→连字符）。 */
function ownsModel(owns: RegExp, model: string): boolean {
  owns.lastIndex = 0;
  const hit = owns.test(canonicalName(model));
  owns.lastIndex = 0;
  return hit;
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 基线指纹（D-7）：逐行 `pricingFingerprint`（覆盖 contextTiers / offpeak.windows /
 * timezone / workdaysOnly），按 model 排序后 sha256。只改分档边界或错峰窗口也必须变。
 */
export function baselineFingerprint(baseline: readonly PricingEntry[]): string {
  const lines = [...baseline]
    .sort((a, b) => compareNames(a.model, b.model))
    .map((e) => `${e.model}:${pricingFingerprint(e)}`);
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}

function compareValues(
  diffs: AuditDiffEntry[],
  model: string,
  tableModel: string,
  page: { input: number; output: number; cacheRead: number },
  table: { input: number; output: number; cacheRead: number },
  note?: string,
): void {
  for (const field of ['input', 'output', 'cacheRead'] as const) {
    if (Math.abs(page[field] - table[field]) > TOLERANCE) {
      diffs.push({ kind: 'value', model, tableModel, field, page: page[field], table: table[field], note });
    }
  }
}

function byInputMax(a: { inputMax?: number | null }, b: { inputMax?: number | null }): number {
  return (a.inputMax ?? Number.POSITIVE_INFINITY) - (b.inputMax ?? Number.POSITIVE_INFINITY);
}

function byTierMax(a: { max?: number }, b: { max?: number }): number {
  return (a.max ?? Number.POSITIVE_INFINITY) - (b.max ?? Number.POSITIVE_INFINITY);
}

/** 基准（period 缺省/base）行 vs 条目基准三值 / contextTiers。 */
function compareBase(diffs: AuditDiffEntry[], entry: PricingEntry, rows: readonly AuditObservedRow[]): void {
  const pageName = rows[0]?.pageName ?? entry.model;
  const pageTiers = [...rows].sort(byInputMax);
  // PricingEntry 无输出档维度：outputMax 一旦出现即 shape，数值进 note 供人工判断。
  if (pageTiers.some((r) => r.outputMax !== undefined)) {
    const detail = pageTiers
      .map((r) => `${r.outputMax == null ? '∞' : r.outputMax}:${r.input}/${r.output}/${r.cacheRead}`)
      .join('; ');
    diffs.push({ kind: 'output-tier', model: pageName, tableModel: entry.model, note: cutText(detail, 160) });
    return;
  }
  const tableTiers = entry.contextTiers?.length ? [...entry.contextTiers].sort(byTierMax) : undefined;
  if (!tableTiers) {
    if (pageTiers.length > 1) {
      diffs.push({ kind: 'tiers', model: pageName, tableModel: entry.model, note: `page tiers=${pageTiers.length} table tiers=1` });
      return;
    }
    const only = pageTiers[0];
    if (only) compareValues(diffs, pageName, entry.model, only, entry);
    return;
  }
  if (pageTiers.length !== tableTiers.length) {
    diffs.push({ kind: 'tiers', model: pageName, tableModel: entry.model, note: `page tiers=${pageTiers.length} table tiers=${tableTiers.length}` });
    return;
  }
  for (let i = 0; i < pageTiers.length; i += 1) {
    const page = pageTiers[i]!;
    const table = tableTiers[i]!;
    // 末档 max 不参与：null 与 1_000_000 都是「到此为止」；非末档边界才是 shape。
    if (i < pageTiers.length - 1 && (page.inputMax ?? null) !== (table.max ?? null)) {
      diffs.push({
        kind: 'tiers',
        model: pageName,
        tableModel: entry.model,
        note: `tier ${i + 1} boundary page=${page.inputMax ?? '∞'} table=${table.max ?? '∞'}`,
      });
    }
    compareValues(diffs, pageName, entry.model, page, table, `tier ${i + 1}/${pageTiers.length}`);
  }
}

/** 错峰行 vs 条目 offpeak 三值；页面不提供 windows/timezone/workdaysOnly（只警告）。 */
function compareOffpeak(diffs: AuditDiffEntry[], entry: PricingEntry, rows: readonly AuditObservedRow[]): void {
  const pageName = rows[0]?.pageName ?? entry.model;
  if (!entry.offpeak) {
    diffs.push({ kind: 'offpeak', model: pageName, tableModel: entry.model, note: 'page lists offpeak rows; table has no offpeak tier' });
    return;
  }
  for (let i = 0; i < rows.length; i += 1) {
    compareValues(diffs, pageName, entry.model, rows[i]!, entry.offpeak, rows.length > 1 ? `offpeak ${i + 1}/${rows.length}` : 'offpeak');
  }
}

function compareDiffs(a: AuditDiffEntry, b: AuditDiffEntry): number {
  const order: Record<string, number> = { input: 0, output: 1, cacheRead: 2 };
  return compareNames(a.kind, b.kind) || compareNames(a.model, b.model) || (order[a.field ?? ''] ?? 9) - (order[b.field ?? ''] ?? 9);
}

/**
 * 逐源审计（spec §6.1）。
 *
 * @param observed 页面解析结果（见 pricingPages.observeSource）
 * @param baseline 内置表（builtin-only；在线层/用户覆盖不参与）
 * @param spec     任意带 `{ id, owns }` 的 VendorSpec
 */
export function auditVendor(
  observed: readonly AuditObservedRow[],
  baseline: readonly PricingEntry[],
  spec: AuditVendorSpec,
): AuditVendorResult {
  const diffs: AuditDiffEntry[] = [];
  const warnings: string[] = [];
  const resale: string[] = [];
  const compared = new Set<string>();
  const family = baseline.filter((e) => ownsModel(spec.owns, e.model));
  const coverageGap = family.length === 0;

  if (coverageGap) {
    // 无基线是一等状态：不静默降级成 info，也不拿别的家族行硬比。
    diffs.push({ kind: 'coverage-gap', model: spec.id, note: `no builtin baseline rows for ${spec.id}` });
    warnings.push('baselineRows==0');
  }

  const buckets = new Map<string, { entry: PricingEntry; base: AuditObservedRow[]; offpeak: AuditObservedRow[] }>();
  for (const row of observed) {
    const pageName = row.pageName || row.model;
    if (!ownsModel(spec.owns, row.model)) {
      resale.push(pageName);
      diffs.push({ kind: 'resale', model: pageName, note: 'not an own-brand row; resale price not audited' });
      continue;
    }
    if (coverageGap) {
      diffs.push({ kind: 'catalog-page-only', model: pageName, note: 'no baseline family → catalog only' });
      continue;
    }
    const hit = findPricing(row.model, baseline);
    if (!hit) {
      diffs.push({ kind: 'catalog-page-only', model: pageName });
      continue;
    }
    const match = classifyMatch(row.model, hit.model);
    if (match === 'prefix') {
      diffs.push({
        kind: 'match-prefix-near-miss',
        model: pageName,
        tableModel: hit.model,
        note: `prefix hit with non-date suffix: ${row.model} → ${hit.model}`,
      });
      diffs.push({ kind: 'catalog-page-only', model: pageName, tableModel: hit.model, note: 'near-miss not compared' });
      continue;
    }
    compared.add(hit.model);
    if (match !== 'exact') {
      diffs.push({ kind: 'match-suffix', model: pageName, tableModel: hit.model, note: match });
    }
    let bucket = buckets.get(hit.model);
    if (!bucket) {
      bucket = { entry: hit, base: [], offpeak: [] };
      buckets.set(hit.model, bucket);
    }
    if (row.period === 'offpeak') bucket.offpeak.push(row);
    else bucket.base.push(row);
  }

  for (const bucket of buckets.values()) {
    const sample = bucket.base[0] ?? bucket.offpeak[0];
    if (!sample) continue;
    if (sample.currency !== entryCurrency(bucket.entry)) {
      diffs.push({
        kind: 'currency',
        model: sample.pageName || sample.model,
        tableModel: bucket.entry.model,
        note: `page ${sample.currency} vs table ${entryCurrency(bucket.entry)}`,
      });
    }
    if (bucket.base.length) compareBase(diffs, bucket.entry, bucket.base);
    if (bucket.offpeak.length) {
      compareOffpeak(diffs, bucket.entry, bucket.offpeak);
      if (bucket.entry.offpeak) warnings.push('offpeak-window-not-audited');
    }
  }

  // table-only = 基线家族中未被任何**正向**命中覆盖的行（D-6：不做反向 findPricing）。
  for (const entry of family) {
    if (!compared.has(entry.model)) diffs.push({ kind: 'catalog-table-only', model: entry.model });
  }

  diffs.sort(compareDiffs);
  const counts = { drift: 0, shape: 0, catalog: 0, info: 0 };
  for (const diff of diffs) counts[diffClass(diff.kind)] += 1;
  return {
    baselineRows: family.length,
    coverageGap,
    compared: [...compared].sort(compareNames),
    resale,
    diffs,
    warnings: [...new Set(warnings)],
    counts,
  };
}
