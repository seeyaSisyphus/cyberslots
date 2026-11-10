/**
 * pricingAudit 契约测试（spec §7 I-6 / I-7 / I-8 / I-9，§6.1，D-2/D-4/D-5/D-6/D-7）。
 *
 * 能红口径：这些用例钉住「匹配分类 → drift/shape/catalog 三分 → 指纹」；
 * 退化实现（直接拿 findPricing 结果比对、反向 findPricing 算 table-only、
 * 自造 6 字段哈希）会分别打红匹配组、table-only 组与指纹组。
 */

import { describe, expect, it } from 'vitest';

import type { PricingEntry } from '@shared/types';

import { BUILTIN_TABLE_FOR_TEST, findPricing } from './pricing';
import {
  auditVendor,
  baselineFingerprint,
  classifyMatch,
  diffClass,
  type AuditObservedRow,
  type AuditVendorSpec,
} from './pricingAudit';

const row = (
  model: string,
  input: number,
  output: number,
  cacheRead: number,
  extra: Partial<AuditObservedRow> = {},
): AuditObservedRow => ({
  model,
  pageName: model,
  currency: 'cny',
  input,
  output,
  cacheRead,
  unit: 'cny-per-mtok',
  ...extra,
});

const ZHIPU: AuditVendorSpec = { id: 'zhipu', owns: /^glm-/ };
const DEEPSEEK: AuditVendorSpec = { id: 'deepseek', owns: /^deepseek-/ };
const MINIMAX: AuditVendorSpec = { id: 'minimax', owns: /^minimax-/ };
const VOLC: AuditVendorSpec = { id: 'volc', owns: /^doubao/ };

describe('auditVendor：精确命中与值域', () => {
  const single: PricingEntry[] = [{ model: 'glm-5.3', currency: 'cny', input: 8, output: 28, cacheRead: 2 }];

  it('精确命中同价 → 零 diff', () => {
    const r = auditVendor([row('glm-5.3', 8, 28, 2)], single, ZHIPU);
    expect(r.diffs).toEqual([]);
    expect(r.counts).toEqual({ drift: 0, shape: 0, catalog: 0, info: 0 });
    expect(r.compared).toEqual(['glm-5.3']);
  });

  it('值变化 → drift（value，带 page/table 数值）', () => {
    const r = auditVendor([row('glm-5.3', 9, 28, 2)], single, ZHIPU);
    expect(r.counts.drift).toBe(1);
    expect(r.diffs[0]).toMatchObject({ kind: 'value', model: 'glm-5.3', tableModel: 'glm-5.3', field: 'input', page: 9, table: 8 });
  });

  it('免费=0 与内置 0 相等（不得把 0 当缺失）', () => {
    const free: PricingEntry[] = [{ model: 'glm-4-flash', currency: 'cny', input: 0, output: 0, cacheRead: 0 }];
    const r = auditVendor([row('GLM-4-Flash', 0, 0, 0)], free, ZHIPU);
    expect(r.counts.drift).toBe(0);
    expect(r.diffs).toEqual([]);
  });

  it('币种不同 → drift（currency），数值相同也不放过', () => {
    const opus = BUILTIN_TABLE_FOR_TEST.find((e) => e.model === 'claude-opus-5')!;
    const r = auditVendor(
      [row('claude-opus-5', opus.input, opus.output, opus.cacheRead)],
      BUILTIN_TABLE_FOR_TEST,
      { id: 'anthropic', owns: /^claude-/ },
    );
    expect(r.diffs.filter((d) => diffClass(d.kind) === 'drift').map((d) => d.kind)).toEqual(['currency']);
    expect(r.counts.drift).toBe(1);
  });
});

describe('匹配分类（I-8 / D-5）', () => {
  it('classifyMatch 只认 exact / variant / 日期版本后缀', () => {
    expect(classifyMatch('GLM-5.3', 'glm-5.3')).toBe('exact');
    expect(classifyMatch('deepseek-v4-1-flash', 'deepseek-v4.1-flash')).toBe('variant');
    expect(classifyMatch('GLM-4-Flash-250414', 'glm-4-flash')).toBe('suffix');
    expect(classifyMatch('deepseek-v4-pro-0813', 'deepseek-v4-pro')).toBe('suffix');
    expect(classifyMatch('glm-5.3-v2', 'glm-5.3')).toBe('suffix');
    expect(classifyMatch('GLM-5.3-Flash', 'glm-5.3')).toBe('prefix');
    expect(classifyMatch('k3-256k', 'kimi-k3')).toBe('prefix');
  });

  it('GLM-5.3-Flash（0.8/2.8/0.23）对 glm-5.3（8/28/2）不产生 drift', () => {
    const table: PricingEntry[] = [{ model: 'glm-5.3', currency: 'cny', input: 8, output: 28, cacheRead: 2 }];
    const r = auditVendor([row('GLM-5.3', 8, 28, 2), row('GLM-5.3-Flash', 0.8, 2.8, 0.23)], table, ZHIPU);
    expect(r.counts.drift).toBe(0);
    expect(r.diffs.filter((d) => d.kind === 'match-prefix-near-miss')).toHaveLength(1);
    expect(r.diffs.filter((d) => d.kind === 'catalog-page-only').map((d) => d.model)).toEqual(['GLM-5.3-Flash']);
    expect(r.diffs.some((d) => d.kind === 'value')).toBe(false);
  });

  it('GLM-4-Flash-250414 正向命中 glm-4-flash（suffix，可比对）', () => {
    expect(findPricing('GLM-4-Flash-250414', BUILTIN_TABLE_FOR_TEST)?.model).toBe('glm-4-flash');
    const r = auditVendor([row('GLM-4-Flash-250414', 0, 0, 0)], BUILTIN_TABLE_FOR_TEST, ZHIPU);
    expect(r.counts.drift).toBe(0);
    expect(r.diffs.filter((d) => d.kind === 'match-suffix')).toEqual([
      expect.objectContaining({ model: 'GLM-4-Flash-250414', tableModel: 'glm-4-flash', note: 'suffix' }),
    ]);
  });

  it('deepseek-v4-pro-0813 命中 deepseek-v4-pro（suffix，按表内值比对）', () => {
    const pro = BUILTIN_TABLE_FOR_TEST.find((e) => e.model === 'deepseek-v4-pro')!;
    expect(findPricing('deepseek-v4-pro-0813', BUILTIN_TABLE_FOR_TEST)?.model).toBe('deepseek-v4-pro');
    expect(classifyMatch('deepseek-v4-pro-0813', pro.model)).toBe('suffix');
    const r = auditVendor([row('deepseek-v4-pro-0813', pro.input, pro.output, pro.cacheRead)], BUILTIN_TABLE_FOR_TEST, DEEPSEEK);
    expect(r.counts.drift).toBe(0);
    expect(r.compared).toContain('deepseek-v4-pro');
  });
});

describe('table-only 用正向命中覆盖集合（D-6）', () => {
  const table: PricingEntry[] = [
    { model: 'deepseek-v4-pro', currency: 'cny', input: 9, output: 27, cacheRead: 0.3 },
    { model: 'deepseek-v4', currency: 'cny', input: 9, output: 27, cacheRead: 0.3 },
  ];

  it('页面后缀命中 pro → 表内别名 v4 进 catalog，不产生 drift', () => {
    const r = auditVendor([row('deepseek-v4-pro-0813', 9, 27, 0.3)], table, DEEPSEEK);
    expect(r.counts.drift).toBe(0);
    expect(r.diffs.filter((d) => d.kind === 'catalog-table-only')).toEqual([
      expect.objectContaining({ kind: 'catalog-table-only', model: 'deepseek-v4' }),
    ]);
  });

  it('页面确实出现别名时被正向覆盖，不误判 table-only', () => {
    const r = auditVendor([row('deepseek-v4', 9, 27, 0.3)], table, DEEPSEEK);
    expect(r.compared).toEqual(['deepseek-v4']);
    expect(r.diffs.some((d) => d.kind === 'catalog-table-only' && d.model === 'deepseek-v4')).toBe(false);
    expect(r.diffs.filter((d) => d.kind === 'catalog-table-only').map((d) => d.model)).toEqual(['deepseek-v4-pro']);
  });
});

describe('coverage-gap 与转售行（D-2 / A2 / I-9）', () => {
  it('火山豆包无基线 → coverage-gap 一等状态，全行 catalog，不静默', () => {
    const rows = [row('doubao-seed-2.1-pro', 6, 24, 1.2), row('doubao-seed-2.1-lite', 1, 4, 0.2)];
    const r = auditVendor(rows, BUILTIN_TABLE_FOR_TEST, VOLC);
    expect(r.coverageGap).toBe(true);
    expect(r.baselineRows).toBe(0);
    expect(r.warnings).toContain('baselineRows==0');
    expect(r.diffs.some((d) => d.kind === 'coverage-gap')).toBe(true);
    expect(r.diffs.filter((d) => d.kind === 'catalog-page-only')).toHaveLength(2);
    expect(r.counts).toMatchObject({ drift: 0, shape: 0, catalog: 2 });
  });

  it('转售行只进 resale（改价 99/199 也不产生 drift）', () => {
    const rows = [row('kimi-k3.1-pro', 99, 199, 9), row('doubao-seed-2.1-pro', 6, 24, 1.2)];
    const r = auditVendor(rows, BUILTIN_TABLE_FOR_TEST, VOLC);
    expect(r.counts.drift).toBe(0);
    expect(r.resale).toEqual(['kimi-k3.1-pro']);
    expect(r.diffs.filter((d) => d.kind === 'resale')).toHaveLength(1);
    expect(r.diffs.filter((d) => d.kind === 'catalog-page-only')).toHaveLength(1);
  });
});

const mmTable = (firstMax: number, lastMax: number | undefined = 1_000_000): PricingEntry[] => [
  {
    model: 'minimax-m3',
    currency: 'cny',
    input: 2.1,
    output: 8.4,
    cacheRead: 0.42,
    contextTiers: [
      { max: firstMax, input: 2.1, output: 8.4, cacheRead: 0.42 },
      { max: lastMax, input: 4.2, output: 16.8, cacheRead: 0.84 },
    ],
  },
];

const m3Page = (): AuditObservedRow[] => [
  row('MiniMax-M3', 2.1, 8.4, 0.42, { inputMax: 512_000 }),
  row('MiniMax-M3', 4.2, 16.8, 0.84, { inputMax: null }),
];

describe('分档（I-6 / §5.4）', () => {
  it('≤512k 映射 512_000；末档 max（null vs 1_000_000）不参与 → 无 shape', () => {
    const r = auditVendor(m3Page(), mmTable(512_000, 1_000_000), MINIMAX);
    expect(r.diffs).toEqual([]);
    expect(r.counts.shape).toBe(0);
  });

  it('非末档边界改动 → shape（tiers）', () => {
    const r = auditVendor(m3Page(), mmTable(1_000_000, 1_000_000), MINIMAX);
    expect(r.counts.shape).toBe(1);
    expect(r.diffs).toEqual([expect.objectContaining({ kind: 'tiers', note: expect.stringContaining('boundary') })]);
  });

  it('档数不一致 → shape（tiers），不做逐档值比对', () => {
    const page = [...m3Page(), row('MiniMax-M3', 8.4, 33.6, 1.68, { inputMax: null })];
    const r = auditVendor(page, mmTable(512_000), MINIMAX);
    expect(r.counts.shape).toBe(1);
    expect(r.diffs).toEqual([expect.objectContaining({ kind: 'tiers', note: 'page tiers=3 table tiers=2' })]);
  });

  it('outputMax 出现 → output-tier shape（PricingEntry 无输出档维度）', () => {
    const table: PricingEntry[] = [{ model: 'glm-4.7', currency: 'cny', input: 2, output: 8, cacheRead: 0 }];
    const page = [row('GLM-4.7', 2, 8, 0, { outputMax: 200 }), row('GLM-4.7', 3, 14, 0, { outputMax: null })];
    const r = auditVendor(page, table, ZHIPU);
    expect(r.counts.shape).toBe(1);
    expect(r.diffs[0]).toMatchObject({ kind: 'output-tier' });
  });
});

const dsOffpeak = (): PricingEntry[] => [
  {
    model: 'deepseek-v4-pro',
    currency: 'cny',
    input: 9,
    output: 27,
    cacheRead: 0.3,
    offpeak: {
      input: 4.5,
      output: 13.5,
      cacheRead: 0.15,
      windows: [
        { start: 10, end: 1 },
        { start: 4, end: 6 },
      ],
      timezone: 'beijing',
      workdaysOnly: true,
    },
  },
];

describe('峰谷（§5.4 / §5.5：窗口未审计只警告，不 stale）', () => {
  it('基准 + 错峰两行与表内一致 → 零 diff，只出 offpeak-window-not-audited 警告', () => {
    const page = [row('deepseek-v4-pro', 9, 27, 0.3), row('deepseek-v4-pro', 4.5, 13.5, 0.15, { period: 'offpeak' })];
    const r = auditVendor(page, dsOffpeak(), DEEPSEEK);
    expect(r.diffs).toEqual([]);
    expect(r.warnings).toContain('offpeak-window-not-audited');
  });

  it('错峰值变化 → drift（value，note 标 offpeak）', () => {
    const r = auditVendor([row('deepseek-v4-pro', 4.5, 14, 0.15, { period: 'offpeak' })], dsOffpeak(), DEEPSEEK);
    expect(r.counts.drift).toBe(1);
    expect(r.diffs[0]).toMatchObject({ kind: 'value', field: 'output', page: 14, table: 13.5, note: 'offpeak' });
  });

  it('页面有错峰行而表内无 offpeak → shape（offpeak）', () => {
    const table: PricingEntry[] = [{ model: 'deepseek-v4-pro', currency: 'cny', input: 9, output: 27, cacheRead: 0.3 }];
    const r = auditVendor([row('deepseek-v4-pro', 4.5, 13.5, 0.15, { period: 'offpeak' })], table, DEEPSEEK);
    expect(r.counts.shape).toBe(1);
    expect(r.diffs[0]).toMatchObject({ kind: 'offpeak' });
  });
});

function fpBaseline(): PricingEntry[] {
  return [
    {
      model: 'minimax-m3',
      currency: 'cny',
      input: 2.1,
      output: 8.4,
      cacheRead: 0.42,
      contextTiers: [
        { max: 512_000, input: 2.1, output: 8.4, cacheRead: 0.42 },
        { max: 1_000_000, input: 4.2, output: 16.8, cacheRead: 0.84 },
      ],
    },
    {
      model: 'deepseek-v4-pro',
      currency: 'cny',
      input: 9,
      output: 27,
      cacheRead: 0.3,
      offpeak: {
        input: 4.5,
        output: 13.5,
        cacheRead: 0.15,
        windows: [
          { start: 10, end: 1 },
          { start: 4, end: 6 },
        ],
        timezone: 'beijing',
        workdaysOnly: true,
      },
    },
  ];
}

describe('baselineFingerprint（D-7 / I-7）', () => {
  it('与行序无关，且同内容稳定', () => {
    const fp = baselineFingerprint(fpBaseline());
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(baselineFingerprint([...fpBaseline()].reverse())).toBe(fp);
  });

  it('只改 contextTiers.max → 指纹必变', () => {
    const before = baselineFingerprint(fpBaseline());
    const mutated = fpBaseline();
    mutated.find((e) => e.model === 'minimax-m3')!.contextTiers![0]!.max = 500_000;
    expect(baselineFingerprint(mutated)).not.toBe(before);
  });

  it('只改 offpeak.windows → 指纹必变', () => {
    const before = baselineFingerprint(fpBaseline());
    const mutated = fpBaseline();
    mutated.find((e) => e.model === 'deepseek-v4-pro')!.offpeak!.windows[1]!.end = 7;
    expect(baselineFingerprint(mutated)).not.toBe(before);
  });

  it('只改 timezone / workdaysOnly → 指纹必变（计费语义输入）', () => {
    const before = baselineFingerprint(fpBaseline());
    const tz = fpBaseline();
    tz.find((e) => e.model === 'deepseek-v4-pro')!.offpeak!.timezone = 'utc';
    const wd = fpBaseline();
    wd.find((e) => e.model === 'deepseek-v4-pro')!.offpeak!.workdaysOnly = false;
    expect(baselineFingerprint(tz)).not.toBe(before);
    expect(baselineFingerprint(wd)).not.toBe(before);
  });
});
