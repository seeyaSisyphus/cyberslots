/**
 * pricing 单测：费率匹配（精确/段前缀）、费用计算口径（input 含 cached）、
 * DeepSeek 高峰/错峰分段判定与分档计费、models.dev 数据归一。
 */

import { describe, expect, it } from 'vitest';

import {
  BUILTIN_TABLE_FOR_TEST,
  effectivePricingTable,
  entryCurrency,
  estimateRowCost,
  estimateRowCostUsd,
  findPricing,
  inOffpeakWindow,
  pricingFingerprint,
  pricingTable,
  setPricingExcluded,
  setUserPricing,
} from './pricing';

/** 北京时间 2026-08-17 10:00（= UTC 02:00，高峰 = 错峰窗口外）。 */
const PEAK_TS = Date.UTC(2026, 7, 17, 2, 0, 0);
/** 北京时间 2026-08-17 22:00（= UTC 14:00，错峰窗口内）。 */
const OFFPEAK_TS = Date.UTC(2026, 7, 17, 14, 0, 0);

describe('findPricing', () => {
  it('精确命中', () => {
    expect(findPricing('deepseek-v4-pro', BUILTIN_TABLE_FOR_TEST)?.model).toBe('deepseek-v4-pro');
    expect(findPricing('kimi-k3', BUILTIN_TABLE_FOR_TEST)?.model).toBe('kimi-k3');
  });

  it('段前缀命中（版本后缀 / [1M] 已被归一剥除）', () => {
    expect(findPricing('deepseek-v4-pro-0813', BUILTIN_TABLE_FOR_TEST)?.model).toBe('deepseek-v4-pro');
    expect(findPricing('claude-sonnet-5-20261101', BUILTIN_TABLE_FOR_TEST)?.model).toBe('claude-sonnet-5');
  });

  it('裸名不被短前缀误吞（deepseek-v4-flash 不落 deepseek-v4 档）', () => {
    expect(findPricing('deepseek-v4-flash', BUILTIN_TABLE_FOR_TEST)?.model).toBe('deepseek-v4-flash');
  });
  it('deepseek-v4.1-flash 与 deepseek-flash 命中（不被 deepseek-v4 吞并）', () => {
    const v41 = findPricing('deepseek-v4.1-flash', BUILTIN_TABLE_FOR_TEST);
    expect(v41?.model).toBe('deepseek-v4.1-flash');
    expect(v41?.input).toBe(2.0);
    expect(v41?.output).toBe(8.0);
    expect(v41?.cacheRead).toBe(0.04);
    expect(v41?.offpeak?.input).toBe(1.0);
    expect(v41?.offpeak?.output).toBe(4.0);
    expect(v41?.offpeak?.cacheRead).toBe(0.02);

    expect(findPricing('deepseek-v4-1-flash', BUILTIN_TABLE_FOR_TEST)?.model).toBe('deepseek-v4.1-flash');
    expect(findPricing('deepseek-v4.1-flash-expires-on-0910', BUILTIN_TABLE_FOR_TEST)?.model).toBe('deepseek-v4.1-flash');

    const flash = findPricing('deepseek-flash', BUILTIN_TABLE_FOR_TEST);
    expect(flash?.model).toBe('deepseek-flash');
    expect(flash?.input).toBe(2.0);
    expect(flash?.output).toBe(8.0);
    expect(flash?.cacheRead).toBe(0.04);
    expect(flash?.offpeak?.input).toBe(1.0);
  });

  it('未知模型返回 undefined', () => {
    expect(findPricing('totally-unknown', BUILTIN_TABLE_FOR_TEST)).toBeUndefined();
    expect(findPricing('', BUILTIN_TABLE_FOR_TEST)).toBeUndefined();
  });

  it('Kimi 裸名/空格名与 kimi-k3 互认，k3-256k 命中半价独立条目', () => {
    expect(findPricing('k3', BUILTIN_TABLE_FOR_TEST)?.model).toBe('kimi-k3');
    expect(findPricing('kimi k3', BUILTIN_TABLE_FOR_TEST)?.model).toBe('kimi-k3');
    expect(findPricing('kimi-k3', BUILTIN_TABLE_FOR_TEST)?.model).toBe('kimi-k3');

    const k3256 = findPricing('k3-256k', BUILTIN_TABLE_FOR_TEST);
    expect(k3256?.model).toBe('k3-256k');
    expect(k3256?.input).toBe(10.0);
    expect(k3256?.output).toBe(50.0);
    expect(k3256?.cacheRead).toBe(1.0);

    expect(findPricing('kimi-k3-256k', BUILTIN_TABLE_FOR_TEST)?.model).toBe('k3-256k');
    expect(findPricing('kimi k3 256k', BUILTIN_TABLE_FOR_TEST)?.model).toBe('k3-256k');
    expect(findPricing('Kimi K3 256k', BUILTIN_TABLE_FOR_TEST)?.model).toBe('k3-256k');
  });

  it('连字符/点号变体等价（claude-opus-4-6 ↔ claude-opus-4.6）', () => {
    expect(findPricing('claude-opus-4-6', BUILTIN_TABLE_FOR_TEST)?.model).toBe('claude-opus-4.6');
    expect(findPricing('claude-sonnet-4-5-20250929', BUILTIN_TABLE_FOR_TEST)?.model).toBe('claude-sonnet-4.5');
  });
});

describe('inOffpeakWindow', () => {
  it('DeepSeek 内置窗口：UTC 10→1 环绕 + 04–06 为错峰', () => {
    const pro = findPricing('deepseek-v4-pro', BUILTIN_TABLE_FOR_TEST)!;
    const ws = pro.offpeak!.windows;
    expect(inOffpeakWindow(0, ws)).toBe(true);
    expect(inOffpeakWindow(4.5, ws)).toBe(true);
    expect(inOffpeakWindow(23.99, ws)).toBe(true);
    // 高峰：UTC 01–04 / 06–10
    expect(inOffpeakWindow(1, ws)).toBe(false);
    expect(inOffpeakWindow(3.99, ws)).toBe(false);
    expect(inOffpeakWindow(6, ws)).toBe(false);
    expect(inOffpeakWindow(9.99, ws)).toBe(false);
  });
  it('跨午夜环绕窗口（22→6）', () => {
    const ws = [{ start: 22, end: 6 }];
    expect(inOffpeakWindow(23, ws)).toBe(true);
    expect(inOffpeakWindow(3, ws)).toBe(true);
    expect(inOffpeakWindow(12, ws)).toBe(false);
  });
});

describe('estimateRowCost', () => {
  const pro = findPricing('deepseek-v4-pro', BUILTIN_TABLE_FOR_TEST)!;
  const k3 = findPricing('kimi-k3', BUILTIN_TABLE_FOR_TEST)!;

  it('国内模型为 CNY 原币，国际模型为 USD', () => {
    expect(entryCurrency(pro)).toBe('cny');
    expect(entryCurrency(k3)).toBe('cny');
    expect(entryCurrency(findPricing('claude-opus-5', BUILTIN_TABLE_FOR_TEST)!)).toBe('usd');
  });

  it('input 含 cached：fresh = input - cached，cached 按缓存价（CNY 原币）', () => {
    // 错峰 1M fresh + 1M cached + 1M output = ¥4.5 + ¥0.15 + ¥13.5
    const cost = estimateRowCost(pro, OFFPEAK_TS, 2_000_000, 1_000_000, 1_000_000);
    expect(cost).toBeCloseTo(18.15, 6);
  });

  it('estimateRowCostUsd 按设置汇率折算回 USD 汇总', () => {
    const usd = estimateRowCostUsd(pro, OFFPEAK_TS, 2_000_000, 1_000_000, 1_000_000, 7.2);
    expect(usd).toBeCloseTo(18.15 / 7.2, 6);
  });

  it('高峰翻倍', () => {
    const cost = estimateRowCost(pro, PEAK_TS, 2_000_000, 1_000_000, 1_000_000);
    expect(cost).toBeCloseTo(36.3, 6);
  });

  it('cached 超过 input 时 fresh 归零不出现负数', () => {
    const cost = estimateRowCost(pro, OFFPEAK_TS, 0, 0, 500_000);
    expect(cost).toBeCloseTo(0.075, 6);
  });

  it('MiniMax-M3 按 contextUsed 命中上下文分档', () => {
    const m3 = findPricing('minimax-m3', BUILTIN_TABLE_FOR_TEST)!;
    expect(m3.contextTiers?.length).toBe(2);
    // ≤512K 五折档：1M input + 1M output = 2.1 + 8.4
    expect(estimateRowCost(m3, PEAK_TS, 1_000_000, 1_000_000, 0, 300_000)).toBeCloseTo(10.5, 6);
    // 512K~1M 档：4.2 + 16.8
    expect(estimateRowCost(m3, PEAK_TS, 1_000_000, 1_000_000, 0, 700_000)).toBeCloseTo(21, 6);
    // 未上报 contextUsed → 回退基准价
    expect(estimateRowCost(m3, PEAK_TS, 1_000_000, 1_000_000, 0)).toBeCloseTo(10.5, 6);
  });

  it('非分段模型忽略时段（CNY 原币）', () => {
    // 1M input × ¥20 + 1M output × ¥100 = ¥120，与时段无关
    const peak = estimateRowCost(k3, PEAK_TS, 1_000_000, 1_000_000, 0);
    const offpeak = estimateRowCost(k3, OFFPEAK_TS, 1_000_000, 1_000_000, 0);
    expect(peak).toBeCloseTo(120, 6);
    expect(offpeak).toBeCloseTo(120, 6);
  });
});

describe('pricingTable 合成', () => {
  it('内置表收录 DeepSeek/Kimi/GLM 最新官网人民币价', () => {
    const t = pricingTable();
    const flash = t.find((e) => e.model === 'deepseek-v4-flash')!;
    expect(flash.input).toBe(3);
    expect(flash.output).toBe(9);
    expect(flash.cacheRead).toBe(0.1);
    expect(flash.offpeak?.input).toBe(1.5);

    const k3 = t.find((e) => e.model === 'kimi-k3')!;
    expect(k3.input).toBe(20);
    expect(k3.output).toBe(100);
    expect(k3.cacheRead).toBe(2);

    const k3256 = t.find((e) => e.model === 'k3-256k')!;
    expect(k3256.input).toBe(10);
    expect(k3256.output).toBe(50);
    expect(k3256.cacheRead).toBe(1);
    const glm53 = t.find((e) => e.model === 'glm-5.3')!;
    expect(glm53.input).toBe(8);
    expect(glm53.output).toBe(28);
    expect(glm53.cacheRead).toBe(2);
  });

  it('内置 DeepSeek 错峰窗口默认按北京时间展示（数值仍为 UTC）', () => {
    const pro = findPricing('deepseek-v4-pro', BUILTIN_TABLE_FOR_TEST)!;
    expect(pro.offpeak?.timezone).toBe('beijing');
    // 存储窗口仍为 UTC：北京时间 09–12 高峰在 UTC 01–04 窗口外。
    expect(inOffpeakWindow(1, pro.offpeak!.windows)).toBe(false);
    expect(inOffpeakWindow(12, pro.offpeak!.windows)).toBe(true);
  });

  it('内置表可用（在线表为空时直通）', () => {
    const t = pricingTable();
    expect(t.some((e) => e.model === 'deepseek-v4-pro' && e.offpeak)).toBe(true);
  });

  it('排除内置/在线行；同名用户覆盖优先复活', () => {
    setPricingExcluded(['deepseek-v4-pro', 'claude-opus-5']);
    const t = pricingTable();
    expect(t.some((e) => e.model === 'deepseek-v4-pro')).toBe(false);
    expect(t.some((e) => e.model === 'claude-opus-5')).toBe(false);
    expect(t.some((e) => e.model === 'kimi-k3')).toBe(true);

    // 用户覆盖同名 key → 优先于排除，行复活。
    setUserPricing([{ model: 'claude-opus-5', currency: 'usd', input: 4, output: 20, cacheRead: 0.4 }]);
    const revived = pricingTable().find((e) => e.model === 'claude-opus-5')!;
    expect(revived.input).toBe(4);

    setUserPricing([]);
    setPricingExcluded([]);
    expect(pricingTable().some((e) => e.model === 'deepseek-v4-pro')).toBe(true);
  });

  it('用户覆盖最高优先级：可覆盖分段条目，可新增模型', () => {
    setUserPricing([
      { model: 'deepseek-v4-pro', currency: 'usd', input: 9, output: 39, cacheRead: 1.5 },
      { model: 'my-private-model', currency: 'cny', input: 1, output: 2, cacheRead: 0 },
    ]);
    const t = pricingTable();
    // 覆盖生效（含分段模型：offpeak 被用户单档替换）
    const ds = t.find((e) => e.model === 'deepseek-v4-pro')!;
    expect(ds.input).toBe(9);
    expect(ds.offpeak).toBeUndefined();
    // 新增模型可匹配，且原币元数据保留
    const mine = findPricing('my-private-model', t)!;
    expect(mine.input).toBe(1);
    expect(mine.currency).toBe('cny');
    // 来源标记：user 覆盖 / builtin 保留
    const eff = effectivePricingTable();
    expect(eff.find((e) => e.model === 'deepseek-v4-pro')?.source).toBe('user');
    expect(eff.find((e) => e.model === 'kimi-k3')?.source).toBe('builtin');
    // 清空覆盖后回落内置双档
    setUserPricing([]);
    expect(pricingTable().find((e) => e.model === 'deepseek-v4-pro')?.offpeak).toBeDefined();
  });
});

describe('effectivePricingTable 冲突检测', () => {
  it('source=user 附官方值与指纹；与官方不一致 = userFp ≠ official.fp', () => {
    setUserPricing([{ model: 'deepseek-v4-pro', currency: 'usd', input: 9, output: 39, cacheRead: 1.5 }]);
    const row = effectivePricingTable().find((e) => e.model === 'deepseek-v4-pro')!;
    expect(row.source).toBe('user');
    expect(row.official).toBeDefined();
    expect(row.official!.origin).toBe('builtin');
    expect(row.official!.currency).toBe('cny');
    expect(row.userFp).not.toBe(row.official!.fp);
    setUserPricing([]);
  });

  it('用户值与官方完全一致时指纹相同（无差异）', () => {
    const builtin = BUILTIN_TABLE_FOR_TEST.find((e) => e.model === 'kimi-k3')!;
    setUserPricing([{ ...builtin }]);
    const row = effectivePricingTable().find((e) => e.model === 'kimi-k3')!;
    expect(row.userFp).toBe(row.official!.fp);
    setUserPricing([]);
  });

  it('纯用户新增（官方无此模型）无 official', () => {
    setUserPricing([{ model: 'my-private-model', input: 1, output: 2, cacheRead: 0 }]);
    const row = effectivePricingTable().find((e) => e.model === 'my-private-model')!;
    expect(row.source).toBe('user');
    expect(row.official).toBeUndefined();
    setUserPricing([]);
  });

  it('币种参与指纹（同数值 USD/CNY 视为不同费率）', () => {
    const usd = pricingFingerprint({ currency: 'usd', input: 1, output: 2, cacheRead: 0 });
    const cny = pricingFingerprint({ currency: 'cny', input: 1, output: 2, cacheRead: 0 });
    expect(usd).not.toBe(cny);
  });

  it('用户错峰档带窗口参与指纹（窗口不同 = 不一致）', () => {
    const builtin = BUILTIN_TABLE_FOR_TEST.find((e) => e.model === 'deepseek-v4-pro')!;
    const op = builtin.offpeak!;
    setUserPricing([
      {
        model: 'deepseek-v4-pro',
        currency: 'cny',
        input: builtin.input, output: builtin.output, cacheRead: builtin.cacheRead,
        offpeak: { input: op.input, output: op.output, cacheRead: op.cacheRead, windows: [{ start: 0, end: 12 }] },
      },
    ]);
    const row = effectivePricingTable().find((e) => e.model === 'deepseek-v4-pro')!;
    expect(row.userFp).not.toBe(row.official!.fp);
    setUserPricing([]);
  });

  /** 渲染层 hasConflict 同式判定：source=user && official && userFp≠fp && ignoredSyncFp≠fp。 */
  const hasConflict = (e: { source: string; official?: { fp: string }; userFp?: string; ignoredSyncFp?: string }): boolean =>
    e.source === 'user' && !!e.official && e.userFp !== e.official.fp && e.ignoredSyncFp !== e.official.fp;

  it('忽略当前官方值（ignoredSyncFp=official.fp）后不再判冲突', () => {
    const builtin = BUILTIN_TABLE_FOR_TEST.find((e) => e.model === 'kimi-k3')!;
    setUserPricing([
      { model: 'kimi-k3', currency: 'cny', input: 4, output: 20, cacheRead: 0.4, ignoredSyncFp: pricingFingerprint(builtin) },
    ]);
    const row = effectivePricingTable().find((e) => e.model === 'kimi-k3')!;
    // 用户值 ≠ 官方值（有差异），但忽略指纹 = 官方当前指纹 → 不提示
    expect(row.userFp).not.toBe(row.official!.fp);
    expect(row.ignoredSyncFp).toBe(row.official!.fp);
    expect(hasConflict(row)).toBe(false);
    setUserPricing([]);
  });

  it('官方值再变（指纹 ≠ ignoredSyncFp）→ 忽略失效，冲突重现', () => {
    setUserPricing([
      { model: 'kimi-k3', currency: 'cny', input: 4, output: 20, cacheRead: 0.4, ignoredSyncFp: '["stale-official-fp"]' },
    ]);
    const row = effectivePricingTable().find((e) => e.model === 'kimi-k3')!;
    expect(row.ignoredSyncFp).not.toBe(row.official!.fp);
    expect(hasConflict(row)).toBe(true);
    setUserPricing([]);
  });
});
