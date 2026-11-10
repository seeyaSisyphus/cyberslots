/**
 * pricingCheck 单测 —— 报告最小校验 + 状态投影（§4.4.1 / §4.4.2 / §6.3）。
 *
 * 覆盖（每条都能红，关键断言用 toEqual 钉死精确值而非 truthy）：
 *   - 枚举常量与 spec 逐值一致（渲染层词典映射的单一真源）；
 *   - parse：版本错 → version、缺必要标量 / 未知厂商 / stale 无 reason → shape、
 *     以及「rows 本体与 diffs 刻意不校验」「baselineRows 可选但存在须为非负整数」；
 *   - summarize：missing / unsupported 零投影、ok 全 fresh、全 stale、部分 stale、
 *     coverageGaps（未知基线 -1 不算缺口）、lastFreshAt=0、workTree 三态；
 *   - 计数从 sources/diffs 派生而不采信 report.summary（I-17 的核心口径）。
 */
import { describe, expect, it } from 'vitest';

import {
  BASELINE_ROWS_UNKNOWN,
  DIFF_KINDS,
  PRICING_CHECK_ERRORS,
  PRICING_CHECK_REPORT_VERSION,
  PRICING_CHECK_STATES,
  SOURCE_STATUSES,
  STALE_REASONS,
  VENDOR_IDS,
  WORK_TREE_STATES,
  parsePricingCheckReport,
  summarizePricingCheckReport,
} from './pricingCheck';
import type {
  DiffEntry,
  ObservedRow,
  PricingCheckReport,
  PricingCheckSource,
  VendorId,
} from './pricingCheck';

const row = (model: string): ObservedRow => ({
  model,
  pageName: model,
  currency: 'cny',
  input: 1,
  output: 2,
  cacheRead: 0,
  unit: 'cny-per-mtok',
});

function makeSource(id: VendorId, over: Partial<PricingCheckSource> = {}): PricingCheckSource {
  return {
    id,
    status: 'fresh',
    reason: null,
    url: `https://example.test/${id}`,
    checkedAt: 1_000,
    carriedFrom: null,
    rows: [],
    diffs: [],
    warnings: [],
    accounting: { tables: 1, consumedRows: 0, skippedRows: 0, ignoredTables: 0 },
    ...over,
  };
}

function makeReport(over: Partial<PricingCheckReport> = {}): PricingCheckReport {
  const sources = over.sources ?? [makeSource('kimi')];
  const fresh = sources.filter((source) => source.status === 'fresh').length;
  return {
    version: PRICING_CHECK_REPORT_VERSION,
    tool: {
      name: 'pricing-check',
      mode: 'live',
      vendors: [...VENDOR_IDS],
      gitHead: 'deadbeef',
      usageDirty: [],
      argv: [],
    },
    baseline: { kind: 'builtin', rows: 48, fingerprint: 'fingerprint', note: 'builtin-only' },
    generatedAt: 5_000,
    sources,
    summary: {
      total: sources.length,
      fresh,
      stale: sources.length - fresh,
      drift: 0,
      shape: 0,
      catalog: 0,
      coverageGaps: [],
      lastFreshAt: 0,
    },
    ...over,
  };
}

/** 可随意删字段的深拷贝（模拟磁盘上的旧 / 缺字段报告）。 */
function rawReport(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(makeReport())) as Record<string, unknown>;
}

function sourceAt(raw: Record<string, unknown>, index = 0): Record<string, unknown> {
  const sources = raw.sources;
  if (!Array.isArray(sources)) throw new Error('test raw report missing sources');
  const source = sources[index];
  if (typeof source !== 'object' || source === null) throw new Error('test raw report missing source');
  return source as Record<string, unknown>;
}

const EMPTY_STATUS = {
  generatedAt: 0,
  lastFreshAt: 0,
  total: 0,
  fresh: 0,
  stale: 0,
  drift: 0,
  shape: 0,
  catalog: 0,
  coverageGaps: [] as VendorId[],
  sources: [],
};

describe('枚举常量', () => {
  it('厂商 / stale 原因 / diff 分类 / 状态与 spec 逐值一致', () => {
    expect(VENDOR_IDS).toEqual(['kimi', 'deepseek', 'minimax', 'zhipu', 'volc']);
    expect(STALE_REASONS).toEqual([
      'unreachable',
      'bad-response',
      'identity',
      'structure',
      'values',
      'fixtures',
    ]);
    expect(DIFF_KINDS).toEqual([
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
    ]);
    expect(SOURCE_STATUSES).toEqual(['fresh', 'stale']);
    expect(PRICING_CHECK_STATES).toEqual(['missing', 'ok', 'unreadable', 'unsupported']);
    expect(PRICING_CHECK_ERRORS).toEqual(['too-large', 'io', 'parse', 'shape']);
    expect(WORK_TREE_STATES).toEqual(['clean', 'dirty', 'unknown']);
    expect(PRICING_CHECK_REPORT_VERSION).toBe(1);
    expect(BASELINE_ROWS_UNKNOWN).toBe(-1);
  });
});

describe('parsePricingCheckReport — 版本与最小形状', () => {
  it('非对象输入一律 shape', () => {
    for (const bad of [null, undefined, 'report', 42, []]) {
      expect(parsePricingCheckReport(bad)).toEqual({ ok: false, code: 'shape' });
    }
  });

  it('version !== 1（含缺 version）→ version，不拿旧字段硬猜', () => {
    const v2 = rawReport();
    v2.version = 2;
    expect(parsePricingCheckReport(v2)).toEqual({ ok: false, code: 'version' });

    const missing = rawReport();
    delete missing.version;
    expect(parsePricingCheckReport(missing)).toEqual({ ok: false, code: 'version' });
  });

  it('缺必要标量 → shape', () => {
    const cases: Array<[string, (raw: Record<string, unknown>) => void]> = [
      ['tool', (raw) => delete raw.tool],
      ['baseline.rows', (raw) => delete (raw.baseline as Record<string, unknown>).rows],
      ['generatedAt', (raw) => delete raw.generatedAt],
      ['summary.total', (raw) => delete (raw.summary as Record<string, unknown>).total],
      ['summary.coverageGaps', (raw) => delete (raw.summary as Record<string, unknown>).coverageGaps],
      ['sources', (raw) => delete raw.sources],
      ['source.checkedAt', (raw) => delete sourceAt(raw).checkedAt],
      ['source.rows', (raw) => delete sourceAt(raw).rows],
    ];
    for (const [name, mutate] of cases) {
      const raw = rawReport();
      mutate(raw);
      expect(parsePricingCheckReport(raw), name).toEqual({ ok: false, code: 'shape' });
    }
  });

  it('sources 的 id 必须在枚举内、status 必须二值', () => {
    const unknownId = rawReport();
    sourceAt(unknownId).id = 'openai';
    expect(parsePricingCheckReport(unknownId)).toEqual({ ok: false, code: 'shape' });

    const badStatus = rawReport();
    sourceAt(badStatus).status = 'error';
    expect(parsePricingCheckReport(badStatus)).toEqual({ ok: false, code: 'shape' });
  });

  it('stale 必须带合法 reason；fresh 的 reason 不校验', () => {
    const raw = rawReport();
    const source = sourceAt(raw);
    source.status = 'stale';
    expect(parsePricingCheckReport(raw)).toEqual({ ok: false, code: 'shape' });

    source.reason = 'timeout';
    expect(parsePricingCheckReport(raw)).toEqual({ ok: false, code: 'shape' });

    source.reason = 'structure';
    const result = parsePricingCheckReport(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.sources[0]?.reason).toBe('structure');

    const fresh = rawReport();
    sourceAt(fresh).reason = 'whatever';
    expect(parsePricingCheckReport(fresh).ok).toBe(true);
  });

  it('baselineRows 可缺失（旧报告兼容），存在时必须是非负整数', () => {
    const missing = rawReport();
    expect('baselineRows' in sourceAt(missing)).toBe(false);
    expect(parsePricingCheckReport(missing).ok).toBe(true);

    for (const bad of [-1, 1.5, '48', null]) {
      const raw = rawReport();
      sourceAt(raw).baselineRows = bad;
      expect(parsePricingCheckReport(raw), String(bad)).toEqual({ ok: false, code: 'shape' });
    }

    const okRaw = rawReport();
    sourceAt(okRaw).baselineRows = 9;
    expect(parsePricingCheckReport(okRaw).ok).toBe(true);
  });

  it('rows 本体与 diffs 刻意不校验（app 不解读页面）', () => {
    const raw = rawReport();
    const source = sourceAt(raw);
    source.rows = [{ nonsense: 1 }];
    source.diffs = 'not-an-array';
    const result = parsePricingCheckReport(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.sources[0]?.rows.length).toBe(1);
  });
});

describe('summarizePricingCheckReport — 全出口投影', () => {
  it('missing：零计数 + workTree unknown，file 仍回填', () => {
    expect(
      summarizePricingCheckReport(undefined, { state: 'missing', file: '/u/pricing-check.json' }),
    ).toEqual({
      state: 'missing',
      workTree: 'unknown',
      file: '/u/pricing-check.json',
      ...EMPTY_STATUS,
    });
  });

  it('unsupported / unreadable：忽略传入报告，error 原样透传', () => {
    expect(
      summarizePricingCheckReport(makeReport(), { state: 'unsupported', file: 'f' }),
    ).toEqual({ state: 'unsupported', workTree: 'unknown', file: 'f', ...EMPTY_STATUS });

    expect(
      summarizePricingCheckReport(undefined, { state: 'unreadable', file: 'f', error: 'parse' }),
    ).toEqual({
      state: 'unreadable',
      error: 'parse',
      workTree: 'unknown',
      file: 'f',
      ...EMPTY_STATUS,
    });
  });

  it('ok 全 fresh：计数、lastFreshAt、逐源字段精确投影', () => {
    const report = makeReport({
      sources: [
        makeSource('kimi', { rows: [row('kimi-k3'), row('kimi-k2')], checkedAt: 100, baselineRows: 9 }),
        makeSource('deepseek', { rows: [row('deepseek-v4')], checkedAt: 300, baselineRows: 7 }),
      ],
    });
    expect(summarizePricingCheckReport(report, { state: 'ok', file: 'f' })).toEqual({
      state: 'ok',
      workTree: 'clean',
      file: 'f',
      generatedAt: 5_000,
      lastFreshAt: 300,
      total: 2,
      fresh: 2,
      stale: 0,
      drift: 0,
      shape: 0,
      catalog: 0,
      coverageGaps: [],
      sources: [
        {
          id: 'kimi',
          status: 'fresh',
          reason: null,
          checkedAt: 100,
          carriedFrom: null,
          rows: 2,
          drift: 0,
          catalog: 0,
          baselineRows: 9,
        },
        {
          id: 'deepseek',
          status: 'fresh',
          reason: null,
          checkedAt: 300,
          carriedFrom: null,
          rows: 1,
          drift: 0,
          catalog: 0,
          baselineRows: 7,
        },
      ],
    });
  });

  it('ok 全 stale：fresh=0、lastFreshAt=0，reason 与无快照逐源保留', () => {
    const report = makeReport({
      sources: [
        makeSource('minimax', { status: 'stale', reason: 'structure', checkedAt: 0, rows: [] }),
        makeSource('zhipu', { status: 'stale', reason: 'values', checkedAt: 0, rows: [] }),
      ],
    });
    const status = summarizePricingCheckReport(report, { state: 'ok', file: 'f' });
    expect({
      total: status.total,
      fresh: status.fresh,
      stale: status.stale,
      lastFreshAt: status.lastFreshAt,
    }).toEqual({ total: 2, fresh: 0, stale: 2, lastFreshAt: 0 });
    expect(status.sources.map((source) => [source.id, source.reason, source.carriedFrom])).toEqual([
      ['minimax', 'structure', null],
      ['zhipu', 'values', null],
    ]);
  });

  it('ok 部分 stale：fresh=1 / stale=1，carriedFrom 与每源 drift 精确', () => {
    const report = makeReport({
      sources: [
        makeSource('kimi', { checkedAt: 500, rows: [row('k3')], baselineRows: 9 }),
        makeSource('zhipu', {
          status: 'stale',
          reason: 'values',
          checkedAt: 100,
          carriedFrom: 400,
          rows: [row('glm-5.2')],
          diffs: [{ kind: 'value', model: 'glm-5.2', field: 'input' }],
        }),
      ],
    });
    const status = summarizePricingCheckReport(report, { state: 'ok', file: 'f' });
    expect({
      total: status.total,
      fresh: status.fresh,
      stale: status.stale,
      lastFreshAt: status.lastFreshAt,
      drift: status.drift,
    }).toEqual({ total: 2, fresh: 1, stale: 1, lastFreshAt: 500, drift: 1 });
    expect(status.sources[1]).toEqual({
      id: 'zhipu',
      status: 'stale',
      reason: 'values',
      checkedAt: 100,
      carriedFrom: 400,
      rows: 1,
      drift: 1,
      catalog: 0,
      baselineRows: BASELINE_ROWS_UNKNOWN,
    });
  });

  it('coverageGaps 只认 baselineRows===0；未知基线 -1 不算缺口', () => {
    const report = makeReport({
      sources: [
        makeSource('kimi', { baselineRows: 9 }),
        makeSource('volc', {
          rows: [row('doubao-seed-2.1-pro')],
          baselineRows: 0,
          diffs: [
            { kind: 'coverage-gap', model: 'doubao-seed-2.1-pro' },
            { kind: 'catalog-page-only', model: 'doubao-seed-2.1-pro' },
          ],
        }),
        // 旧报告没有逐源 baselineRows：状态里只能是 -1（未知），绝不能冒充缺口。
        makeSource('deepseek', { rows: [row('deepseek-v4')] }),
      ],
      summary: {
        total: 3,
        fresh: 3,
        stale: 0,
        drift: 0,
        shape: 0,
        catalog: 0,
        coverageGaps: ['volc'],
        lastFreshAt: 0,
      },
    });
    const status = summarizePricingCheckReport(report, { state: 'ok', file: 'f' });
    expect(status.coverageGaps).toEqual(['volc']);
    expect(status.sources.map((source) => source.baselineRows)).toEqual([
      9,
      0,
      BASELINE_ROWS_UNKNOWN,
    ]);
    // coverage-gap 是独立一等状态，不再重复计入 catalog；page-only 才计 catalog。
    expect(status.sources[1]?.catalog).toBe(1);
    expect(status.sources[2]?.baselineRows).not.toBe(0);
  });

  it('drift / shape / catalog 按 diff kind 归类；info 类不计入', () => {
    const diffs: DiffEntry[] = [
      { kind: 'value', model: 'a' },
      { kind: 'currency', model: 'a' },
      { kind: 'tiers', model: 'a' },
      { kind: 'offpeak', model: 'a' },
      { kind: 'output-tier', model: 'a' },
      { kind: 'catalog-page-only', model: 'b' },
      { kind: 'catalog-table-only', model: 'c' },
      { kind: 'match-suffix', model: 'd' },
      { kind: 'match-prefix-near-miss', model: 'e' },
      { kind: 'resale', model: 'f' },
    ];
    const report = makeReport({ sources: [makeSource('kimi', { diffs, baselineRows: 9 })] });
    const status = summarizePricingCheckReport(report, { state: 'ok', file: 'f' });
    expect({ drift: status.drift, shape: status.shape, catalog: status.catalog }).toEqual({
      drift: 2,
      shape: 3,
      catalog: 2,
    });
    expect(status.sources[0]).toMatchObject({ drift: 2, catalog: 2 });
  });

  it('workTree 三态：usageDirty 非空 / 空 / 缺字段', () => {
    const dirty = makeReport({ tool: { ...makeReport().tool, usageDirty: ['src/main/usage/pricing.ts'] } });
    expect(summarizePricingCheckReport(dirty, { state: 'ok', file: 'f' }).workTree).toBe('dirty');

    const clean = makeReport({ tool: { ...makeReport().tool, usageDirty: [] } });
    expect(summarizePricingCheckReport(clean, { state: 'ok', file: 'f' }).workTree).toBe('clean');

    const unknown = makeReport();
    delete unknown.tool.usageDirty;
    expect(summarizePricingCheckReport(unknown, { state: 'ok', file: 'f' }).workTree).toBe(
      'unknown',
    );
  });

  it('计数从 sources/diffs 派生，不采信 report.summary 自报值', () => {
    const report = makeReport({
      sources: [
        makeSource('kimi', { checkedAt: 42, baselineRows: 3, diffs: [{ kind: 'value', model: 'x' }] }),
      ],
    });
    report.summary = {
      total: 99,
      fresh: 0,
      stale: 99,
      drift: 99,
      shape: 99,
      catalog: 99,
      coverageGaps: ['volc'],
      lastFreshAt: 777,
    };
    const status = summarizePricingCheckReport(report, { state: 'ok', file: 'f' });
    expect({
      total: status.total,
      fresh: status.fresh,
      stale: status.stale,
      drift: status.drift,
      shape: status.shape,
      catalog: status.catalog,
      lastFreshAt: status.lastFreshAt,
      coverageGaps: status.coverageGaps,
    }).toEqual({
      total: 1,
      fresh: 1,
      stale: 0,
      drift: 1,
      shape: 0,
      catalog: 0,
      lastFreshAt: 42,
      coverageGaps: [],
    });
  });
});
