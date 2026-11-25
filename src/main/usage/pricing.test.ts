/**
 * pricing 单测：费率匹配（精确/段前缀）、费用计算口径（input 含 cached）、
 * DeepSeek 高峰/错峰分段判定与分档计费（含非工作日日历条件）、
 * models.dev 数据归一。
 */

import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { inOffpeakAt, inWindow } from '@shared/offpeakWindow';
import { log } from '../log/logger';
import { LITELLM_MIRRORS } from './litellmPricing';
import {
  BUILTIN_TABLE_FOR_TEST,
  effectivePricingTable,
  entryCurrency,
  estimateRowCost,
  estimateRowCostUsd,
  findPricing,
  findPricingWithGatewayFallback,
  modelsDevPricingEntries,
  noteUnpricedModelUsage,
  pricingFingerprint,
  pricingRefreshStatus,
  pricingTable,
  refreshModelPricing,
  requestPricingRefreshFor,
  resetPricingRuntimeForTest,
  setHolidayCalendar,
  setPricingExcluded,
  setUserPricing,
} from './pricing';

/** 北京时间 2026-08-17 10:00（= UTC 02:00，周一工作日高峰）。 */
const PEAK_TS = Date.UTC(2026, 7, 17, 2, 0, 0);
/** 北京时间 2026-08-17 22:00（= UTC 14:00，周一错峰窗口内）。 */
const OFFPEAK_TS = Date.UTC(2026, 7, 17, 14, 0, 0);
/** 北京时间 2026-08-22 10:00（= UTC 02:00，周六 —— 工作日高峰时段内但属周末）。 */
const SAT_PEAK_TS = Date.UTC(2026, 7, 22, 2, 0, 0);
/** 北京时间 2026-10-01 10:00（= UTC 02:00，周四，国庆法定节假日）。 */
const HOLIDAY_PEAK_TS = Date.UTC(2026, 9, 1, 2, 0, 0);
/** 北京时间 2026-10-10 10:00（= UTC 02:00，周六，国庆调休补班日）。 */
const MAKEUP_SAT_TS = Date.UTC(2026, 9, 10, 2, 0, 0);

/** 2026 年国务院通知的例外日（只列本测试用到的：节假日 + 调休补班）。 */
const CAL_2026 = {
  days: {
    '2026-10-01': true,
    '2026-10-02': true,
    '2026-10-10': false,
  },
};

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

  it('嵌套网关逐层回退：中间层专属费率优先于裸名，未配置时才落裸名', () => {
    const table = [
      { model: 'wb/deepseek-flash', input: 99, output: 88, cacheRead: 0.5 },
      { model: 'deepseek-flash', input: 1, output: 2, cacheRead: 0.1 },
    ];
    expect(findPricingWithGatewayFallback('deepseek-official/wb/deepseek-flash', table)?.model).toBe('wb/deepseek-flash');
    expect(findPricingWithGatewayFallback('deepseek-official/other/deepseek-flash', table)?.model).toBe('deepseek-flash');
    expect(findPricingWithGatewayFallback('deepseek-official/wb/deepseek-flash', [table[1]!])?.model).toBe('deepseek-flash');
  });

  it('混排斜杠与冒号的 wb/g 专属费率也不被跳过', () => {
    const table = [
      { model: 'wb/g:deepseek-flash', input: 77, output: 66, cacheRead: 0.5 },
      { model: 'deepseek-flash', input: 1, output: 2, cacheRead: 0.1 },
    ];
    expect(findPricingWithGatewayFallback('deepseek-official/wb/g:deepseek-flash', table)?.model).toBe('wb/g:deepseek-flash');
    expect(findPricingWithGatewayFallback('wb/g:deepseek-flash[1M]', table)?.model).toBe('wb/g:deepseek-flash');
  });

  it('存量带 [1M] 的用户费率条目仍按原键命中', () => {
    const table = [{ model: 'wb/g:deepseek-flash[1M]', input: 77, output: 66, cacheRead: 0.5 }];
    expect(findPricingWithGatewayFallback('wb/g:deepseek-flash[1M]', table)?.model).toBe('wb/g:deepseek-flash[1M]');
  });

  it('深层网关也能回落裸名，完全未知时返回 undefined', () => {
    const table = [{ model: 'deepseek-flash', input: 1, output: 2, cacheRead: 0.1 }];
    expect(findPricingWithGatewayFallback('a/b/c/d/deepseek-flash', table)?.model).toBe('deepseek-flash');
    expect(findPricingWithGatewayFallback('a/b/c/d/not-in-table', table)).toBeUndefined();
  });

  it('free/max/窗口变体不得剥成后缀同名费率', () => {
    const table = [
      { model: 'free', input: 9, output: 9, cacheRead: 0 },
      { model: 'max', input: 9, output: 9, cacheRead: 0 },
      { model: '1m', input: 9, output: 9, cacheRead: 0 },
    ];
    expect(findPricingWithGatewayFallback('openrouter/qwen:free', table)).toBeUndefined();
    expect(findPricingWithGatewayFallback('deepseek-flash:max', table)).toBeUndefined();
    expect(findPricingWithGatewayFallback('cantus:1m', table)).toBeUndefined();
  });

  it('真实费率表下 :max 不得被更短前缀误配到 Pro 档', () => {
    expect(findPricingWithGatewayFallback('wb/deepseek-v4.1-flash:max', BUILTIN_TABLE_FOR_TEST)).toBeUndefined();
    expect(findPricingWithGatewayFallback('openrouter/deepseek/deepseek-v4.1-flash:free', BUILTIN_TABLE_FOR_TEST)).toBeUndefined();
    expect(findPricingWithGatewayFallback('wb/deepseek-v4.1-flash', BUILTIN_TABLE_FOR_TEST)?.model).toBe('deepseek-v4.1-flash');
  });

  it('无连字符模型 + 网关变体可命中精确费率，双冒号变体不得错配', () => {
    expect(findPricingWithGatewayFallback('qoder:cantus:1m', [{ model: 'cantus:1m', input: 1, output: 2, cacheRead: 0 }])?.model).toBe('cantus:1m');
    expect(findPricingWithGatewayFallback('claude-sonnet-4.5:1m:free', [{ model: '1m:free', input: 5, output: 5, cacheRead: 0 }])).toBeUndefined();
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

describe('inOffpeakAt（错峰判定：窗口 + 非工作日日历）', () => {
  const pro = findPricing('deepseek-v4-pro', BUILTIN_TABLE_FOR_TEST)!;

  it('内置 DeepSeek 条目带 workdaysOnly（官方口径：高峰仅限法定工作日）', () => {
    for (const m of ['deepseek-v4-pro', 'deepseek-v4-flash', 'deepseek-v4.1-flash', 'deepseek-flash', 'deepseek-v4']) {
      expect(findPricing(m, BUILTIN_TABLE_FOR_TEST)?.offpeak?.workdaysOnly, m).toBe(true);
    }
  });

  it('工作日：仅窗口内为谷价（UTC 10→1 环绕 + 04–06）', () => {
    const op = pro.offpeak!;
    expect(inOffpeakAt(op, Date.UTC(2026, 7, 17, 0), CAL_2026)).toBe(true); // 北京 08:00
    expect(inOffpeakAt(op, Date.UTC(2026, 7, 17, 4.5), CAL_2026)).toBe(true); // 北京 12:30
    expect(inOffpeakAt(op, Date.UTC(2026, 7, 17, 23.99), CAL_2026)).toBe(true); // 北京次日 08:00
    // 高峰：北京 09–12 / 14–18 = UTC 01–04 / 06–10
    expect(inOffpeakAt(op, Date.UTC(2026, 7, 17, 1), CAL_2026)).toBe(false);
    expect(inOffpeakAt(op, Date.UTC(2026, 7, 17, 3.99), CAL_2026)).toBe(false);
    expect(inOffpeakAt(op, Date.UTC(2026, 7, 17, 6), CAL_2026)).toBe(false);
    expect(inOffpeakAt(op, Date.UTC(2026, 7, 17, 9.99), CAL_2026)).toBe(false);
  });

  it('周末：高峰时段内也是谷价（日历条件生效，修「周末被按高峰算」）', () => {
    const op = pro.offpeak!;
    // 周六 10:00 北京时间 —— 旧实现（只看小时窗）会判 false 即高峰，高估一倍
    expect(inOffpeakAt(op, SAT_PEAK_TS, CAL_2026)).toBe(true);
    // 周日同样
    expect(inOffpeakAt(op, Date.UTC(2026, 7, 23, 2), CAL_2026)).toBe(true);
  });

  it('法定节假日：工作日也全天谷价（2026-10-01 周四）', () => {
    expect(inOffpeakAt(pro.offpeak!, HOLIDAY_PEAK_TS, CAL_2026)).toBe(true);
  });

  it('调休补班日：周六仍按工作日计高峰（法定工作日口径）', () => {
    // 2026-10-10 周六补班，北京 10:00 属高峰时段 → 高峰
    expect(inOffpeakAt(pro.offpeak!, MAKEUP_SAT_TS, CAL_2026)).toBe(false);
  });

  it('日历缺失（降级）：只认周末，绝不把法定节假日当工作日高峰', () => {
    // 无日历：周末仍谷价（比按高峰算准），节假日则退化为按星期判 → 10-01 周四判高峰
    expect(inOffpeakAt(pro.offpeak!, SAT_PEAK_TS)).toBe(true);
    expect(inOffpeakAt(pro.offpeak!, HOLIDAY_PEAK_TS)).toBe(false);
  });

  it('workdaysOnly 关闭（存量条目）：周末不受日历影响，旧行为不变', () => {
    const legacy = { windows: [{ start: 10, end: 1 }, { start: 4, end: 6 }] };
    expect(inOffpeakAt(legacy, SAT_PEAK_TS, CAL_2026)).toBe(false); // 周六 10:00 仍是高峰
    expect(inOffpeakAt(legacy, OFFPEAK_TS, CAL_2026)).toBe(true);
  });

  it('星期按 timezone 的本地日切分，不用 getUTCDay（跨午夜窗口陷阱）', () => {
    // 北京 22–6 = UTC 14–22：周一 05:00 北京 = 周日 21:00 UTC，
    // 用 UTC 判星期会误判成周末。这里断言它仍按周一（工作日）判。
    const overnight = { windows: [{ start: 14, end: 22 }], timezone: 'beijing' as const, workdaysOnly: true };
    expect(inOffpeakAt(overnight, Date.UTC(2026, 7, 16, 21), CAL_2026)).toBe(true); // 周一 05:00 北京，窗口内
    expect(inOffpeakAt(overnight, Date.UTC(2026, 7, 17, 3), CAL_2026)).toBe(false); // 周一 11:00 北京，窗口外
  });

  it('跨午夜环绕窗口（22→6，UTC 口径）', () => {
    const ws = { windows: [{ start: 22, end: 6 }] };
    expect(inOffpeakAt(ws, Date.UTC(2026, 7, 17, 23), CAL_2026)).toBe(true);
    expect(inOffpeakAt(ws, Date.UTC(2026, 7, 17, 3), CAL_2026)).toBe(true);
    expect(inOffpeakAt(ws, Date.UTC(2026, 7, 17, 12), CAL_2026)).toBe(false);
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

  describe('非工作日全天谷价（日历注入）', () => {
    it('周末高峰时段按谷价计费（注入日历前后对照）', () => {
      // 无日历（降级）：周末仍由星期判定为谷价 —— 1M fresh + 1M output = 4.5 + 13.5
      setHolidayCalendar({ days: {} });
      expect(estimateRowCost(pro, SAT_PEAK_TS, 1_000_000, 1_000_000, 0)).toBeCloseTo(18, 6);
      // 注入日历后同价（周末本就是非工作日）
      setHolidayCalendar(CAL_2026);
      expect(estimateRowCost(pro, SAT_PEAK_TS, 1_000_000, 1_000_000, 0)).toBeCloseTo(18, 6);
    });

    it('法定节假日按谷价、调休补班日按高峰', () => {
      setHolidayCalendar(CAL_2026);
      // 国庆 10-01（周四）10:00 北京：谷价 4.5 + 13.5
      expect(estimateRowCost(pro, HOLIDAY_PEAK_TS, 1_000_000, 1_000_000, 0)).toBeCloseTo(18, 6);
      // 10-10（周六补班）10:00 北京：高峰 9 + 27
      expect(estimateRowCost(pro, MAKEUP_SAT_TS, 1_000_000, 1_000_000, 0)).toBeCloseTo(36, 6);
      setHolidayCalendar({ days: {} });
    });

    it('降级态（无日历）：法定节假日退回高峰 —— 这是「只认周末」的已知代价', () => {
      setHolidayCalendar({ days: {} });
      expect(estimateRowCost(pro, HOLIDAY_PEAK_TS, 1_000_000, 1_000_000, 0)).toBeCloseTo(36, 6);
      setHolidayCalendar(CAL_2026);
      setHolidayCalendar({ days: {} });
    });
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
    expect(inWindow(1, pro.offpeak!.windows)).toBe(false);
    expect(inWindow(12, pro.offpeak!.windows)).toBe(true);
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

  it('workdaysOnly（非工作日全天谷价）参与指纹', () => {
    const builtin = BUILTIN_TABLE_FOR_TEST.find((e) => e.model === 'deepseek-v4-pro')!;
    const op = builtin.offpeak!;
    // 内置条目自带 workdaysOnly=true；这里显式构造「不带该字段」的旧值形态。
    const { workdaysOnly: _omit, ...opLegacy } = op;
    // 三值/窗口/时区全同，仅差 workdaysOnly —— 必须是两种不同费率，
    // 否则「官方改成非工作日谷价、用户沿用旧值」会被判成一致而漏提示。
    const withWorkdays = pricingFingerprint({ ...builtin, offpeak: { ...op, workdaysOnly: true } });
    const without = pricingFingerprint({ ...builtin, offpeak: { ...op, workdaysOnly: false } });
    const absent = pricingFingerprint({ ...builtin, offpeak: opLegacy });
    expect(withWorkdays).not.toBe(without);
    // 缺省与显式 false 等价（存量条目不落字段）
    expect(without).toBe(absent);
    // 用户沿用「只按窗口」的旧值 vs 官方带日历 → 冲突必须成立
    setUserPricing([
      {
        model: 'deepseek-v4-pro',
        currency: 'cny',
        input: builtin.input, output: builtin.output, cacheRead: builtin.cacheRead,
        offpeak: { input: op.input, output: op.output, cacheRead: op.cacheRead, windows: op.windows.map((w) => ({ ...w })), timezone: 'beijing' },
      },
    ]);
    const row = effectivePricingTable().find((e) => e.model === 'deepseek-v4-pro')!;
    expect(row.userFp).not.toBe(row.official!.fp);
    expect(hasConflict(row)).toBe(true);
    setUserPricing([]);
  });

  /** 渲染层 hasConflict 同式判定：source=user && official && userFp≠fp && ignoredSyncFp≠fp。 */
  const hasConflict = (e: { source: string; official?: { fp: string }; userFp?: string; ignoredSyncFp?: string }): boolean =>
    e.source === 'user' && !!e.official && e.userFp !== e.official.fp && e.ignoredSyncFp !== e.official.fp;

  it('timezone 参与指纹（时区是「哪一天算非工作日」的判定输入，非纯展示项）', () => {
    const base = { input: 4.5, output: 13.5, cacheRead: 0.15, windows: [{ start: 0, end: 8 }], workdaysOnly: true };
    const bj = pricingFingerprint({ currency: 'cny', input: 9, output: 27, cacheRead: 0.3, offpeak: { ...base, timezone: 'beijing' } });
    const utc = pricingFingerprint({ currency: 'cny', input: 9, output: 27, cacheRead: 0.3, offpeak: { ...base, timezone: 'utc' } });
    const absent = pricingFingerprint({ currency: 'cny', input: 9, output: 27, cacheRead: 0.3, offpeak: { ...base } });
    // 两条费率仅时区不同 → 必须是不同指纹，否则冲突提示失明、改时区可静默改口径
    expect(bj).not.toBe(utc);
    // 缺省归一为 utc（与 sanitizeUserPricing 存储口径一致）
    expect(utc).toBe(absent);
  });

  it('仅时区不同（用户 utc vs 官方 beijing）→ 冲突必须成立', () => {
    const builtin = BUILTIN_TABLE_FOR_TEST.find((e) => e.model === 'deepseek-v4-pro')!;
    const op = builtin.offpeak!;
    // 用户把时区切成 utc 保存（窗口数值原样）：语义确实变了（日界不同），
    // 必须出黄标提示「官方费率与你的设置不一致」，而不是静默通过。
    setUserPricing([
      {
        model: 'deepseek-v4-pro',
        currency: 'cny',
        input: builtin.input, output: builtin.output, cacheRead: builtin.cacheRead,
        offpeak: {
          input: op.input, output: op.output, cacheRead: op.cacheRead,
          windows: op.windows.map((w) => ({ ...w })),
          timezone: 'utc',
          workdaysOnly: true,
        },
      },
    ]);
    const row = effectivePricingTable().find((e) => e.model === 'deepseek-v4-pro')!;
    expect(row.userFp).not.toBe(row.official!.fp);
    expect(hasConflict(row)).toBe(true);
    setUserPricing([]);
  });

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

describe('modelsDevPricingEntries（只采信厂商官方条目）', () => {
  const cost = (input: number, output: number, cacheRead = 0) => ({ cost: { input, output, cache_read: cacheRead } });

  it('厂商官方 provider 采信，聚合/转售渠道一律不采信', () => {
    const entries = modelsDevPricingEntries({
      moonshotai: { models: { 'kimi-k3.1-pro': cost(2, 10, 0.2) } },
      // 同一模型的转售行：$3.75 是官方 $2 的 1.875 倍（真实事故数）
      venice: { models: { 'kimi-k3-1-pro': cost(3.75, 18.75, 0.375) } },
      openrouter: { models: { 'moonshotai/kimi-k3.1-pro': cost(2, 10, 0.2) } },
      nearai: { models: { 'moonshotai/kimi-k3.1-pro': cost(2, 10, 0.2) } },
    });
    expect(entries.map((e) => e.model)).toEqual(['kimi-k3.1-pro']);
    // 官方 moonshotai $2 按官网人民币口径回标（×7.2 快照汇率 = 14.4）；
    // 若被 venice 的 $3.75 命中会变成 27。
    expect(entries[0]!.input).toBe(14.4);
    expect(entries.some((e) => e.model === 'kimi-k3-1-pro')).toBe(false);
  });

  it('聚合渠道排在官方之前也不采信（真实目录里转售商就在下标 0）', () => {
    const entries = modelsDevPricingEntries({
      // JSON 顺序模拟真实目录：空转售商在前
      unorouter: { models: { 'claude-sonnet-5': cost(9.9, 9.9, 9.9) } },
      boundless: { models: { 'gpt-6-sol': cost(8.8, 8.8, 8.8) } },
      openai: { models: { 'gpt-6-sol': cost(2, 10, 0.2) } },
      anthropic: { models: { 'claude-sonnet-5': cost(2, 10, 0.2) } },
    });
    expect(entries.map((e) => e.model).sort()).toEqual(['claude-sonnet-5', 'gpt-6-sol']);
    expect(entries.find((e) => e.model === 'gpt-6-sol')!.input).toBe(2);
    expect(entries.find((e) => e.model === 'claude-sonnet-5')!.input).toBe(2);
  });

  it('google-vertex 整条不收：别家模型（llama/mistral/codestral/glm-maas/claude@default）一条都进不来', () => {
    const entries = modelsDevPricingEntries({
      google: { models: { 'gemini-3.8-flash': cost(0.75, 3.75, 0.075) } },
      'google-vertex': {
        models: {
          'gemini-3.8-flash': cost(0.75, 3.75, 0.075), // 与 google 同价，由 google 先到
          'meta/llama-4-scout-17b-16e-instruct-maas': cost(0.25, 0.8),
          'mistral-medium-3': cost(0.4, 2),
          'codestral-2': cost(0.3, 1.5),
          'glm-5.2-maas': cost(1.4, 4.4),
          'claude-sonnet-5@default': cost(2, 10, 0.2),
        },
      },
      'google-vertex-anthropic': { models: { 'claude-opus-5': cost(5, 25, 0.5) } },
    });
    expect(entries.map((e) => e.model)).toEqual(['gemini-3.8-flash']);
  });

  it('百炼只取 qwen 系列：平台转售的 DeepSeek/Kimi 不入表', () => {
    const entries = modelsDevPricingEntries({
      alibaba: {
        models: {
          'qwen3.8-max': cost(2, 6, 0.25),
          'qvq-max': cost(1.2, 4.8),
          'deepseek-v4.1-flash': cost(0.3, 1.19),
          'kimi-k3': cost(1, 2),
        },
      },
    });
    expect(entries.map((e) => e.model).sort()).toEqual(['qvq-max', 'qwen3.8-max']);
  });

  it('火山只取豆包系列：平台上转售的 DeepSeek 不入表', () => {
    const entries = modelsDevPricingEntries({
      volcengine: {
        models: {
          'doubao-seed-2-0-pro-260215': cost(0.47, 2.37, 0.095),
          'deepseek-v4-pro-ga-260813': cost(1.33, 4.0, 0.04),
        },
      },
    });
    // 原键 + 去版本后缀别名（引擎上报的是无后缀名，前缀匹配方向接不住更长的键）
    expect(entries.map((e) => e.model)).toEqual(['doubao-seed-2-0-pro-260215', 'doubao-seed-2-0-pro']);
    expect(entries.some((e) => e.model.includes('deepseek'))).toBe(false);
  });

  it('腾讯 TokenHub 自有混元模型在册（赛马真机角色 hy4-preview 靠它给价）', () => {
    const entries = modelsDevPricingEntries({
      'tencent-tokenhub': {
        models: {
          'hy4-preview': { cost: { input: 0.834, output: 2.501, cache_read: 0.042 } },
          hy3: { cost: { input: 0, output: 0, cache_read: 0 } }, // 套餐 0 元 → 跳过
          'glm-5': { cost: { input: 0.1, output: 0.2 } }, // 平台转售第三方 → 不取
        },
      },
    });
    expect(entries.map((e) => e.model)).toEqual(['hy4-preview']);
    expect(entries[0]!.input).toBe(6); // 0.834 × 7.2 快照汇率（CNY 原价回标）
  });

  it('qwq（Qwen 推理系列）与 qwen 同属自有家族，转售第三方仍不进', () => {
    const entries = modelsDevPricingEntries({
      alibaba: {
        models: {
          'qwq-plus': cost(1.6, 6.4),
          'qwen3.8-max': cost(2, 6, 0.25),
          'glm-5.3': cost(1.1, 3.8),
        },
      },
    });
    expect(entries.map((e) => e.model).sort()).toEqual(['qwen3.8-max', 'qwq-plus']);
  });

  it('同一 base 多个日期快照：别名取日期最大的一条（不靠目录顺序）', () => {
    const entries = modelsDevPricingEntries({
      volcengine: {
        models: {
          'doubao-seed-2-1-pro-260101': cost(9, 9), // 旧快照（价格高 9 倍）
          'doubao-seed-2-1-pro-260628': cost(1, 5),
        },
      },
    });
    const alias = entries.find((e) => e.model === 'doubao-seed-2-1-pro');
    expect(alias?.input).toBe(7.2); // 取 260628（1 USD × 7.2），不是 260101 的 64.8
  });

  it('订阅套餐（cost 全 0）与代理型 anthropic 镜像不入表', () => {
    const entries = modelsDevPricingEntries({
      'kimi-code-plan-cn': { models: { 'k3.1-pro': cost(0, 0) } },
      'alibaba-token-plan': { models: { 'qwen3.8-max': cost(0, 0) } },
      'google-vertex-anthropic': { models: { 'claude-sonnet-5': cost(2, 10, 0.2) } },
      anthropic: { models: { 'claude-sonnet-5': cost(2, 10, 0.2) } },
    });
    expect(entries.map((e) => e.model)).toEqual(['claude-sonnet-5']);
  });

  it('同 key 官方优先：国内官方站先于国际站（列表顺序即优先级）', () => {
    const entries = modelsDevPricingEntries({
      moonshotai: { models: { 'kimi-k3.1-pro': cost(2, 10, 0.2) } },
      'moonshotai-cn': { models: { 'kimi-k3.1-pro': cost(1.9437, 10.1671, 0.1944) } },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.currency).toBe('cny');
    expect(entries[0]!.input).toBe(13.99); // 1.9437 × 7.2 快照汇率
  });
});

describe('内置官方费率（官网人民币原价）', () => {
  it('K3.1 Pro 与 Highspeed 各归各档，不被 kimi-k3 / 互相段前缀吞掉', () => {
    const pro = findPricing('k3.1-pro', BUILTIN_TABLE_FOR_TEST)!;
    expect(pro.model).toBe('kimi-k3.1-pro');
    expect([pro.input, pro.output, pro.cacheRead]).toEqual([13, 68, 1.3]);

    // 点线互换名（转售商常用 kimi-k3-1-pro）必须落同一官方档
    expect(findPricing('kimi-k3-1-pro', BUILTIN_TABLE_FOR_TEST)?.model).toBe('kimi-k3.1-pro');

    const fast = findPricing('kimi-k3.1-pro-highspeed', BUILTIN_TABLE_FOR_TEST)!;
    expect(fast.model).toBe('kimi-k3.1-pro-highspeed');
    expect([fast.input, fast.output]).toEqual([26, 136]);
  });

  it('K2 系列逐条内置：不被 kimi-k2 家族兜底档吞掉（离线少 10 倍）', () => {
    const k27 = findPricing('kimi-k2.7-code', BUILTIN_TABLE_FOR_TEST)!;
    expect(k27.model).toBe('kimi-k2.7-code');
    expect([k27.input, k27.output, k27.cacheRead]).toEqual([6.5, 27, 1.3]);

    const fast = findPricing('kimi-k2.7-code-highspeed', BUILTIN_TABLE_FOR_TEST)!;
    expect(fast.model).toBe('kimi-k2.7-code-highspeed');
    expect([fast.input, fast.output]).toEqual([13, 54]);

    const k26 = findPricing('kimi-k2.6', BUILTIN_TABLE_FOR_TEST)!;
    expect(k26.model).toBe('kimi-k2.6');
    expect([k26.input, k26.output, k26.cacheRead]).toEqual([6.5, 27, 1.1]);

    // 点线互换名同样落最新代（不被兜底档吞）
    expect(findPricing('kimi-k2-7-code', BUILTIN_TABLE_FOR_TEST)?.model).toBe('kimi-k2.7-code');
  });

  it('MiniMax M3.1-Flash 有自己的行，不被 minimax-m3 段前缀吞掉', () => {
    const m31 = findPricing('minimax-m3.1-flash', BUILTIN_TABLE_FOR_TEST)!;
    expect(m31.model).toBe('minimax-m3.1-flash');
    expect([m31.input, m31.output, m31.cacheRead]).toEqual([1, 4, 0.1]);
  });
});

describe('refreshModelPricing 缓存代数与刷新出口', () => {
  const oldCache = {
    fetchedAt: Date.now(), // 未过 7 天节流：旧代码会直接采信这批行
    models: [
      // 转售商点线互换名（真实事故键，官方 $2 的 1.875 倍）
      { model: 'kimi-k3-1-pro', currency: 'usd', input: 3.75, output: 18.75, cacheRead: 0.375 },
      // 国际行同样不可辨出处（旧条目已丢 provider），不得采信
      { model: 'gemini-3.8-flash', currency: 'usd', input: 9.99, output: 9.99, cacheRead: 9.99 },
    ],
  };

  it('旧缓存（无 version）整份不采信：拉取失败时只用内置官方表', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cs-pricing-'));
    const file = join(dir, 'model-pricing.json');
    await writeFile(file, JSON.stringify(oldCache), 'utf8');
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    try {
      await refreshModelPricing(file);
      const t = pricingTable();
      // 转售行没有机会被命中：只剩内置官方档（官网 ¥13/68/1.3）
      expect(t.some((e) => e.model === 'kimi-k3-1-pro')).toBe(false);
      const kimi = findPricing('k3.1-pro', t)!;
      expect([kimi.input, kimi.output, kimi.cacheRead]).toEqual([13, 68, 1.3]);
      // 国际旧行同样不采信（宁缺勿假：宁可无价也不用出处不明的价）
      expect(findPricing('gemini-3.8-flash', t)).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('拉取成功：落盘当前代数，聚合/转售渠道行不入表（只留官方 provider）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cs-pricing-'));
    const file = join(dir, 'model-pricing.json');
    await writeFile(file, JSON.stringify(oldCache), 'utf8');
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: true,
        json: async () => ({
          moonshotai: { models: { 'kimi-k3.1-pro': { cost: { input: 2, output: 10, cache_read: 0.2 } } } },
          venice: { models: { 'kimi-k3-1-pro': { cost: { input: 3.75, output: 18.75, cache_read: 0.375 } } } },
          openrouter: { models: { 'moonshotai/kimi-k3.1-pro': { cost: { input: 2, output: 10, cache_read: 0.2 } } } },
        }),
      }),
    );
    try {
      await refreshModelPricing(file);
      const written = JSON.parse(await readFile(file, 'utf8')) as { version?: number; models: Array<{ model: string }> };
      expect(written.version).toBe(4);
      expect(written.models.map((e) => e.model)).toEqual(['kimi-k3.1-pro']);
      // 内置 CNY 官方价仍然优先于在线行（moonshotai 按官网人民币口径回标）
      expect(findPricing('k3.1-pro', pricingTable())?.input).toBe(13);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('空的当代缓存也要清表：不复活上一轮在线行', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cs-pricing-'));
    const file = join(dir, 'model-pricing.json');
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: true,
        json: async () => ({ openai: { models: { 'gpt-6-sol': { cost: { input: 2, output: 10, cache_read: 0.2 } } } } }),
      }),
    );
    try {
      await refreshModelPricing(file);
      expect(findPricing('gpt-6-sol', pricingTable())?.model).toBe('gpt-6-sol');
      // 第二轮：合法当代缓存但内容为空 → 在线表必须清空（宁可无价也不留旧行）
      await writeFile(file, JSON.stringify({ version: 4, fetchedAt: Date.now(), models: [] }), 'utf8');
      vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
      await refreshModelPricing(file);
      expect(pricingTable().some((e) => e.model === 'gpt-6-sol' && e.currency === 'usd')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('写盘失败不影响本次生效（内存表已更新，不抛错）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cs-pricing-'));
    // 目标是目录：写必然失败（EISDIR）
    const file = join(dir, 'as-dir');
    await mkdir(file);
    vi.stubGlobal('fetch', () =>
      Promise.resolve({
        ok: true,
        json: async () => ({ openai: { models: { 'gpt-6-sol': { cost: { input: 2, output: 10, cache_read: 0.2 } } } } }),
      }),
    );
    try {
      await expect(refreshModelPricing(file)).resolves.toBeUndefined();
      expect(findPricing('gpt-6-sol', pricingTable())?.model).toBe('gpt-6-sol');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('美国模型以 LiteLLM 为准，models.dev 只补国内空位（同 key 不覆盖）', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cs-pricing-'));
    const file = join(dir, 'model-pricing.json');
    const isLitellm = (u: string): boolean => LITELLM_MIRRORS.includes(u);
    vi.stubGlobal('fetch', (u: unknown) =>
      Promise.resolve({
        ok: true,
        json: async () =>
          isLitellm(String(u))
            ? {
                'gpt-6-sol': {
                  litellm_provider: 'openai',
                  mode: 'chat',
                  input_cost_per_token: 2e-6,
                  output_cost_per_token: 1e-5,
                  cache_read_input_token_cost: 2e-7,
                },
              }
            : {
                // 同 key 的 models.dev 行（价不同）不得顶掉 LiteLLM
                openai: { models: { 'gpt-6-sol': { cost: { input: 99, output: 99, cache_read: 99 } } } },
                moonshotai: { models: { 'kimi-k3.1-pro': { cost: { input: 2, output: 10, cache_read: 0.2 } } } },
              },
      }),
    );
    try {
      await refreshModelPricing(file);
      const gpt = pricingTable().find((e) => e.model === 'gpt-6-sol')!;
      expect([gpt.input, gpt.output]).toEqual([2, 10]);
      // 国内行由 models.dev 补齐（价仍以官网 CNY 内置行为准）
      expect(findPricing('k3.1-pro', pricingTable())?.input).toBe(13);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('LiteLLM 首个镜像失败时按序回退到下一个镜像', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cs-pricing-'));
    const file = join(dir, 'model-pricing.json');
    const seen: string[] = [];
    vi.stubGlobal('fetch', (u: unknown) => {
      const url = String(u);
      seen.push(url);
      if (url === LITELLM_MIRRORS[0]) return Promise.reject(new Error('cdn down'));
      if (LITELLM_MIRRORS.includes(url)) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            'claude-sonnet-5-5': {
              litellm_provider: 'anthropic',
              mode: 'chat',
              input_cost_per_token: 2e-6,
              output_cost_per_token: 1e-5,
              cache_read_input_token_cost: 1e-7,
            },
          }),
        });
      }
      return Promise.reject(new Error('models.dev down'));
    });
    try {
      await refreshModelPricing(file);
      expect(seen).toContain(LITELLM_MIRRORS[0]);
      expect(seen).toContain(LITELLM_MIRRORS[1]);
      const row = findPricing('claude-sonnet-5-5', pricingTable());
      expect([row?.input, row?.output, row?.cacheRead]).toEqual([2, 10, 0.1]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** LiteLLM 目录形态的单条 gemini 行（gemini-4-hydrogen：in 1.5 / out 7.5 / cache 0.075）。 */
const litellmHydrogen = {
  'gemini/gemini-4-hydrogen': {
    litellm_provider: 'gemini',
    mode: 'chat',
    input_cost_per_token: 1.5e-6,
    output_cost_per_token: 7.5e-6,
    cache_read_input_token_cost: 7.5e-8,
  },
};

/** 当代缓存（version 4）写盘，`ageMs` 控制是否落在 7 天节流窗口内。 */
async function writeCurrentCache(file: string, ageMs: number, models: unknown[]): Promise<number> {
  const fetchedAt = Date.now() - ageMs;
  await writeFile(file, JSON.stringify({ version: 4, fetchedAt, models }), 'utf8');
  return fetchedAt;
}

describe('手动刷新（force 跳过节流）与未定价补价刷新', () => {
  it('force 跳过 7 天节流：未过期缓存默认不重拉，手动刷新立即可见新模型', async () => {
    resetPricingRuntimeForTest();
    const dir = await mkdtemp(join(tmpdir(), 'cs-pricing-'));
    const file = join(dir, 'model-pricing.json');
    const fetchedAt = await writeCurrentCache(file, 86_400_000, [
      { model: 'gemini-3.8-flash', currency: 'usd', input: 0.75, output: 3.75, cacheRead: 0.075 },
    ]);
    const fetchSpy = vi.fn(() => Promise.resolve({ ok: true, json: async () => litellmHydrogen }));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      // 节流窗口内：启动路径不拉网络，也没有新模型的价（= 用户看到的「—」）
      await refreshModelPricing(file);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(findPricing('gemini-4-hydrogen', pricingTable())).toBeUndefined();

      // 手动刷新 = force：立刻重拉并生效
      await refreshModelPricing(file, { force: true });
      expect(fetchSpy).toHaveBeenCalled();
      const hit = findPricing('gemini-4-hydrogen', pricingTable())!;
      expect([hit.input, hit.output, hit.cacheRead]).toEqual([1.5, 7.5, 0.075]);

      // 状态如实反映「刚更新过」：时刻推进、在线条目数、可信态、无失败摘要
      const s = pricingRefreshStatus();
      expect(s.updatedAt).toBeGreaterThan(fetchedAt);
      expect(s.onlineCount).toBe(1);
      expect(s.usable).toBe(true);
      expect(s.refreshEveryMs).toBe(7 * 24 * 3_600_000);
      expect(s.lastError).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      resetPricingRuntimeForTest();
    }
  });

  it('两源都拉不到：状态透出失败摘要，且旧在线缓存不被清空', async () => {
    resetPricingRuntimeForTest();
    const dir = await mkdtemp(join(tmpdir(), 'cs-pricing-'));
    const file = join(dir, 'model-pricing.json');
    // 过期（8 天）当代缓存：本次启动确实会尝试重拉
    const fetchedAt = await writeCurrentCache(file, 8 * 24 * 3_600_000, [
      { model: 'gemini-4-hydrogen', currency: 'usd', input: 1.5, output: 7.5, cacheRead: 0.075 },
    ]);
    vi.stubGlobal('fetch', () => Promise.reject(new Error('offline http://cdn.example.com/x')));
    try {
      await refreshModelPricing(file, { force: true });
      const s = pricingRefreshStatus();
      // 失败必须可见（否则用户以为表已是最新），且摘要里不带镜像 URL
      expect(s.lastError).toBeTruthy();
      expect(s.lastError).not.toContain('http');
      // 旧缓存照旧生效：宁可修不了，也不能把已有价弄丢
      expect(s.updatedAt).toBe(fetchedAt);
      expect(findPricing('gemini-4-hydrogen', pricingTable())?.model).toBe('gemini-4-hydrogen');
    } finally {
      vi.unstubAllGlobals();
      resetPricingRuntimeForTest();
    }
  });

  it('未定价模型触发一次补价刷新：每模型一次 + 全局冷却，且未登记路径时零网络', async () => {
    resetPricingRuntimeForTest();
    const dir = await mkdtemp(join(tmpdir(), 'cs-pricing-'));
    const file = join(dir, 'model-pricing.json');
    await writeCurrentCache(file, 60_000, []);
    const fetchSpy = vi.fn(() => Promise.resolve({ ok: true, json: async () => litellmHydrogen }));
    vi.stubGlobal('fetch', fetchSpy);
    try {
      // 未登记缓存路径（启动 20s 之前 / 单测）：读路径绝不引入网络副作用
      requestPricingRefreshFor('gemini-4-hydrogen');
      expect(fetchSpy).not.toHaveBeenCalled();

      await refreshModelPricing(file); // 登记路径；当代缓存未过期 → 本轮不拉
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(findPricing('gemini-4-hydrogen', pricingTable())).toBeUndefined();

      // 真的未定价 → 排队一次非节流刷新，命中上游后立即可查
      requestPricingRefreshFor('gemini-4-hydrogen');
      await vi.waitFor(() => expect(findPricing('gemini-4-hydrogen', pricingTable())).toBeDefined());
      const after = fetchSpy.mock.calls.length;

      // 同模型重复登记 / 冷却期内别的模型：都不再拉（一次刷新约 10MB，不能被读路径放大）
      requestPricingRefreshFor('gemini-4-hydrogen');
      requestPricingRefreshFor('brand-new-model-xyz');
      await new Promise((r) => setTimeout(r, 20));
      expect(fetchSpy.mock.calls.length).toBe(after);
    } finally {
      vi.unstubAllGlobals();
      resetPricingRuntimeForTest();
    }
  });

  it('内置表含 gemini-4-carbon 费率且 gemini-pro-orchestrator 统一映射至它（无重复内置行）', () => {
    const carbon = findPricing('gemini-4-carbon', BUILTIN_TABLE_FOR_TEST);
    const orch = findPricing('gemini-pro-orchestrator', BUILTIN_TABLE_FOR_TEST);
    expect(carbon).toBeDefined();
    expect([carbon!.input, carbon!.output, carbon!.cacheRead]).toEqual([2, 10, 0.1]);
    expect(orch).toBe(carbon);
    expect(BUILTIN_TABLE_FOR_TEST.filter((e) => e.model === 'gemini-pro-orchestrator')).toHaveLength(0);
    expect(
      findPricingWithGatewayFallback('antigravity/gemini-pro-orchestrator', BUILTIN_TABLE_FOR_TEST)?.model,
    ).toBe('gemini-4-carbon');

    setUserPricing([{ model: 'gemini-4-carbon', input: 5, output: 20, cacheRead: 0.5 }]);
    try {
      const overridden = findPricingWithGatewayFallback('antigravity/gemini-pro-orchestrator', pricingTable());
      expect(overridden?.input).toBe(5);
      expect(overridden?.output).toBe(20);
    } finally {
      setUserPricing([]);
    }
  });

  it('内置表含 gemini-4-neon / gemini-4-argon 费率且 1.5.12 Orchestrator 映射至对应底层条目', () => {
    const neon = findPricing('gemini-4-neon', BUILTIN_TABLE_FOR_TEST);
    const orchNeon = findPricing('gemini-pro-orchestrator-neon', BUILTIN_TABLE_FOR_TEST);
    expect(neon).toBeDefined();
    expect([neon!.input, neon!.output, neon!.cacheRead]).toEqual([3, 15, 0.15]);
    expect(orchNeon).toBe(neon);
    expect(findPricing('gemini-4-neon-xhigh', BUILTIN_TABLE_FOR_TEST)).toBe(neon);
    expect(findPricing('gemini-pro-orchestrator-neon-high', BUILTIN_TABLE_FOR_TEST)).toBe(neon);

    const argon = findPricing('gemini-4-argon', BUILTIN_TABLE_FOR_TEST);
    const orchArgon = findPricing('gemini-pro-orchestrator-g1-pro', BUILTIN_TABLE_FOR_TEST);
    const orchArgonAlias = findPricing('gemini-pro-orchestrator-argon', BUILTIN_TABLE_FOR_TEST);
    expect(argon).toBeDefined();
    expect([argon!.input, argon!.output, argon!.cacheRead]).toEqual([2, 10, 0.1]);
    expect(orchArgon).toBe(argon);
    expect(orchArgonAlias).toBe(argon);
    expect(findPricing('gemini-pro-orchestrator-g1-pro-high', BUILTIN_TABLE_FOR_TEST)).toBe(argon);
    expect(findPricing('gemini-pro-orchestrator-argon-high', BUILTIN_TABLE_FOR_TEST)).toBe(argon);

    expect(
      BUILTIN_TABLE_FOR_TEST.filter(
        (e) =>
          e.model === 'gemini-pro-orchestrator-neon' ||
          e.model === 'gemini-pro-orchestrator-g1-pro' ||
          e.model === 'gemini-pro-orchestrator-argon',
      ),
    ).toHaveLength(0);
    expect(
      findPricingWithGatewayFallback('antigravity/gemini-pro-orchestrator-neon', BUILTIN_TABLE_FOR_TEST)?.model,
    ).toBe('gemini-4-neon');
    expect(
      findPricingWithGatewayFallback('antigravity/gemini-pro-orchestrator-g1-pro', BUILTIN_TABLE_FOR_TEST)?.model,
    ).toBe('gemini-4-argon');
    expect(
      findPricingWithGatewayFallback('antigravity/gemini-pro-orchestrator-argon', BUILTIN_TABLE_FOR_TEST)?.model,
    ).toBe('gemini-4-argon');
    expect(findPricingWithGatewayFallback('gemini-pro-orchestrator-neon:max', BUILTIN_TABLE_FOR_TEST)).toBeUndefined();

    setUserPricing([
      { model: 'gemini-4-neon', input: 6, output: 30, cacheRead: 0.6 },
      { model: 'gemini-4-argon', input: 4, output: 16, cacheRead: 0.4 },
    ]);
    try {
      expect(findPricingWithGatewayFallback('antigravity/gemini-pro-orchestrator-neon', pricingTable())).toMatchObject({
        input: 6,
        output: 30,
      });
      expect(findPricingWithGatewayFallback('antigravity/gemini-pro-orchestrator-g1-pro', pricingTable())).toMatchObject({
        input: 4,
        output: 16,
      });
    } finally {
      setUserPricing([]);
    }
  });

  it('noteUnpricedModelUsage 按 (engine, model) 6h 去重记录 pricing.unmatched，且忽略 unknown', () => {
    resetPricingRuntimeForTest();
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => {});
    try {
      noteUnpricedModelUsage('unknown', { engine: 'codex', surface: 'test' });
      expect(warnSpy).not.toHaveBeenCalled();

      noteUnpricedModelUsage('brand-new-unpriced-alpha[1m]', { engine: 'kimi', surface: 'ownUsageCost' });
      noteUnpricedModelUsage('brand-new-unpriced-alpha', { engine: 'kimi', surface: 'usageStats' });
      noteUnpricedModelUsage('brand-new-unpriced-alpha', { engine: 'codex', surface: 'ownUsageCost' });

      const calls = warnSpy.mock.calls.filter((c) => c[1] === 'pricing.unmatched');
      expect(calls).toHaveLength(2);
      expect(calls[0]![2]).toMatchObject({ model: 'brand-new-unpriced-alpha', engine: 'kimi', surface: 'ownUsageCost' });
      expect(calls[1]![2]).toMatchObject({ model: 'brand-new-unpriced-alpha', engine: 'codex', surface: 'ownUsageCost' });

      resetPricingRuntimeForTest();
      noteUnpricedModelUsage('brand-new-unpriced-alpha', { engine: 'kimi', surface: 'ownUsageCost' });
      expect(warnSpy.mock.calls.filter((c) => c[1] === 'pricing.unmatched')).toHaveLength(3);
    } finally {
      warnSpy.mockRestore();
      resetPricingRuntimeForTest();
    }
  });
});
