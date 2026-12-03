/**
 * format — 共享格式化真源的特征化黄金用例。
 *
 * 迁移依据：本文件在迁移前先用「旧实现逐字节对比」（tmp/legacy-format.compare.test.ts）
 * 钉死双端现状输出，再冻结为下表。每个函数 20+ 组边界（中英各档 / 空串 / 负数 /
 * NaN / Infinity / 跨天 / 跨年 / 超大规模 / 中文路径 等）。
 * 说明：fmtClock / fmtMtime 依赖本机时区，断言用独立本地时间拼装（另有 Asia/Shanghai 下的具体值断言）。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  baseName,
  countdown,
  effortLabel,
  fmtBytes,
  fmtClock,
  fmtCost,
  fmtCostNative,
  fmtCtxWindow,
  fmtDuration,
  fmtDurationCron,
  fmtDurationPadded,
  fmtDurationShort,
  fmtDurationUsage,
  fmtElapsed,
  fmtElapsedClock,
  fmtInt,
  fmtMoney,
  fmtSeconds,
  fmtShort,
  fmtTokens,
  fmtTurnElapsed,
  fmtWorkedStages,
  formatMtime,
  timeAgo,
  timeAgoHuman,
  splitPrefixEmoji,
  timeAgoLong,
} from './format';

const NOW = new Date('2026-01-15T12:00:00.000Z').getTime();
const D = (ms: number): number => NOW - ms;
/** 独立本地时间拼装（与实现无关，避免时区差异导致用例不可移植）。 */
const localStamp = (ts: number): string => {
  const d = new Date(ts);
  const p = (v: number): string => String(v).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const localClock = (ts: number): string => {
  const d = new Date(ts);
  const p = (v: number): string => String(v).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

describe('format 共享真源', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('timeAgo：短档中英各 27 组边界', () => {
    const cases: Array<[number, string, string]> = [
    [D(0), "刚刚", "now"],
    [D(1), "刚刚", "now"],
    [D(999), "刚刚", "now"],
    [D(5000), "刚刚", "now"],
    [D(9999), "刚刚", "now"],
    [D(10000), "刚刚", "now"],
    [D(30000), "刚刚", "now"],
    [D(59999), "刚刚", "now"],
    [D(60000), "1m", "1m"],
    [D(61000), "1m", "1m"],
    [D(300000), "5m", "5m"],
    [D(600000), "10m", "10m"],
    [D(1800000), "30m", "30m"],
    [D(3500000), "58m", "58m"],
    [D(3599999), "59m", "59m"],
    [D(3600000), "1h", "1h"],
    [D(3600001), "1h", "1h"],
    [D(7200000), "2h", "2h"],
    [D(43200000), "12h", "12h"],
    [D(86399999), "23h", "23h"],
    [D(86400000), "1d", "1d"],
    [D(86400001), "1d", "1d"],
    [D(172800000), "2d", "2d"],
    [D(2592000000), "30d", "30d"],
    [D(216000000), "2d", "2d"],
    [D(2592000000), "30d", "30d"],
    [D(31536000000), "365d", "365d"],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const [ts, zh, en] of cases) {
      expect(timeAgo(ts, 'zh')).toBe(zh);
      expect(timeAgo(ts, 'en')).toBe(en);
    }
  });

  it('timeAgo：未来时间戳（时钟偏移）按最短档兜底', () => {
    const cases: Array<[number, string, string]> = [
    [D(-1), "刚刚", "now"],
    [D(-60000), "刚刚", "now"],
    [D(-86400000), "刚刚", "now"],
    ];
    for (const [ts, zh, en] of cases) {
      expect(timeAgo(ts, 'zh')).toBe(zh);
      expect(timeAgo(ts, 'en')).toBe(en);
    }
  });

  it('timeAgoLong：长档中英各 27 组边界', () => {
    const cases: Array<[number, string, string]> = [
    [D(0), "刚刚", "just now"],
    [D(1), "刚刚", "just now"],
    [D(999), "刚刚", "just now"],
    [D(5000), "刚刚", "just now"],
    [D(9999), "刚刚", "just now"],
    [D(10000), "刚刚", "just now"],
    [D(30000), "刚刚", "just now"],
    [D(59999), "刚刚", "just now"],
    [D(60000), "1 分钟前", "1m ago"],
    [D(61000), "1 分钟前", "1m ago"],
    [D(300000), "5 分钟前", "5m ago"],
    [D(600000), "10 分钟前", "10m ago"],
    [D(1800000), "30 分钟前", "30m ago"],
    [D(3500000), "58 分钟前", "58m ago"],
    [D(3599999), "59 分钟前", "59m ago"],
    [D(3600000), "1 小时前", "1h ago"],
    [D(3600001), "1 小时前", "1h ago"],
    [D(7200000), "2 小时前", "2h ago"],
    [D(43200000), "12 小时前", "12h ago"],
    [D(86399999), "23 小时前", "23h ago"],
    [D(86400000), "1 天前", "1d ago"],
    [D(86400001), "1 天前", "1d ago"],
    [D(172800000), "2 天前", "2d ago"],
    [D(2592000000), "30 天前", "30d ago"],
    [D(216000000), "2 天前", "2d ago"],
    [D(2592000000), "30 天前", "30d ago"],
    [D(31536000000), "365 天前", "365d ago"],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const [ts, zh, en] of cases) {
      expect(timeAgoLong(ts, 'zh')).toBe(zh);
      expect(timeAgoLong(ts, 'en')).toBe(en);
    }
  });

  it('timeAgoHuman：i18n 键路由（含参数）', () => {
    const cases: Array<[number, string]> = [
    [D(0), "justNow"],
    [D(1), "justNow"],
    [D(999), "justNow"],
    [D(5000), "justNow"],
    [D(9999), "justNow"],
    [D(10000), "timeSecsAgo(10)"],
    [D(30000), "timeSecsAgo(30)"],
    [D(59999), "timeSecsAgo(59)"],
    [D(60000), "timeMinsAgo(1)"],
    [D(61000), "timeMinsAgo(1)"],
    [D(300000), "timeMinsAgo(5)"],
    [D(600000), "timeMinsAgo(10)"],
    [D(1800000), "timeMinsAgo(30)"],
    [D(3500000), "timeMinsAgo(58)"],
    [D(3599999), "timeMinsAgo(59)"],
    [D(3600000), "timeHoursAgo(1)"],
    [D(3600001), "timeHoursAgo(1)"],
    [D(7200000), "timeHoursAgo(2)"],
    [D(43200000), "timeHoursAgo(12)"],
    [D(86399999), "timeHoursAgo(23)"],
    [D(86400000), "timeHoursAgo(24)"],
    [D(86400001), "timeHoursAgo(24)"],
    [D(172800000), "timeHoursAgo(48)"],
    [D(2592000000), "timeHoursAgo(720)"],
    [D(216000000), "timeHoursAgo(60)"],
    [D(2592000000), "timeHoursAgo(720)"],
    [D(31536000000), "timeHoursAgo(8760)"],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    const t = (key: string, params?: { n: number }): string => (params ? `${key}(${params.n})` : key);
    for (const [ts, expected] of cases) expect(timeAgoHuman(ts, t)).toBe(expected);
  });

  it('countdown：重置倒计时 22 组边界', () => {
    const cases: Array<[number | undefined, string | null]> = [
    [undefined, null],
    [NOW + 0, null],
    [NOW + -1, null],
    [NOW + 1, "0m"],
    [NOW + 59999, "0m"],
    [NOW + 60000, "1m"],
    [NOW + 60001, "1m"],
    [NOW + 1799999, "29m"],
    [NOW + 1800000, "30m"],
    [NOW + 3599999, "59m"],
    [NOW + 3600000, "1h0m"],
    [NOW + 3600001, "1h0m"],
    [NOW + 5400000, "1h30m"],
    [NOW + 7199999, "1h59m"],
    [NOW + 7200000, "2h0m"],
    [NOW + 7200001, "2h0m"],
    [NOW + 86400000, "24h0m"],
    [NOW + 86400001, "24h0m"],
    [NOW + 90000000, "1d1h"],
    [NOW + 172800000, "2d0h"],
    [NOW + 604800000, "7d0h"],
    [NOW + 2592000000, "30d0h"],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const [ts, expected] of cases) expect(countdown(ts)).toBe(expected);
  });

  it('baseName：中文/UNC/根路径/尾斜杠 22 组', () => {
    const cases: Array<[string, string]> = [
    ["C:\\Users\\user\\proj", "proj"],
    ["C:/Users/user/proj/", "proj"],
    ["C:\\", "C:"],
    ["C:", "C:"],
    ["", ""],
    ["/", "/"],
    ["//", "//"],
    ["\\\\", "\\\\"],
    ["///", "///"],
    ["a", "a"],
    ["./a/b", "b"],
    ["/usr/local/", "local"],
    ["a/b//", "b"],
    ["\\\\server\\share\\dir", "dir"],
    ["proj", "proj"],
    ["C:\\a b\\c-d", "c-d"],
    ["潜/中文/目录/", "目录"],
    [".", "."],
    ["..", ".."],
    ["a\\", "a"],
    ["deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/deep/leaf", "leaf"],
    ["C:\\Users\\user", "user"],
    ["x/y/z/w/v", "v"],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const [p, expected] of cases) expect(baseName(p)).toBe(expected);
  });

  it('fmtInt：千分位 20 组（含负数与极大值）', () => {
    const cases: Array<[number, string]> = [
    [0, "0"],
    [1, "1"],
    [2, "2"],
    [42, "42"],
    [999, "999"],
    [1000, "1,000"],
    [1001, "1,001"],
    [1234, "1,234"],
    [9999, "9,999"],
    [12345, "12,345"],
    [65535, "65,535"],
    [999999, "999,999"],
    [1234567, "1,234,567"],
    [10000000, "10,000,000"],
    [1000000000000, "1,000,000,000,000"],
    [1e+21, "1,000,000,000,000,000,000,000"],
    [-1, "-1"],
    [-1234, "-1,234"],
    [-999999, "-999,999"],
    [123.456, "123.456"],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const [n, expected] of cases) expect(fmtInt(n)).toBe(expected);
    expect(fmtInt(undefined)).toBe('');
    expect(fmtInt(null)).toBe('');
  });

  it('fmtShort：zh 万/亿 + 低位走 fmtTokens（与 main 合流后的统一口径）22 组', () => {
    const cases: Array<[number, string, string]> = [
    [0, "0", "0"],
    [1, "1", "1"],
    [999, "999", "999"],
    [1000, "1k", "1k"],
    [9999, "10k", "10k"],
    [10000, "1.0 万", "10k"],
    [12345, "1.2 万", "12.3k"],
    [99999, "10.0 万", "100k"],
    [100000, "10.0 万", "100k"],
    [999999, "100.0 万", "1000k"],
    [1000000, "100.0 万", "1M"],
    [1500000, "150.0 万", "1.5M"],
    [10000000, "1000.0 万", "10M"],
    [99999999, "10000.0 万", "100M"],
    [100000000, "1.00 亿", "100M"],
    [150000000, "1.50 亿", "150M"],
    [1000000000, "10.00 亿", "1000M"],
    [1500000000, "15.00 亿", "1500M"],
    [1000000000000, "10000.00 亿", "1000000M"],
    [-5, "0", "0"],
    [123456789, "1.23 亿", "123.46M"],
    [0.5, "1", "1"],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const [n, zh, en] of cases) {
      expect(fmtShort(n, 'zh')).toBe(zh);
      expect(fmtShort(n, 'en')).toBe(en);
    }
  });

  it('fmtMoney / fmtCost / fmtCostNative：USD 与 CNY（含汇率）', () => {
    const money: Array<[number, string]> = [
    [0, "<$0.01"],
    [-1, "<$0.01"],
    [0.001, "<$0.01"],
    [0.005, "<$0.01"],
    [0.0099, "<$0.01"],
    [0.01, "$0.01"],
    [0.014, "$0.01"],
    [0.02, "$0.02"],
    [0.1, "$0.10"],
    [0.5, "$0.50"],
    [1, "$1.00"],
    [7.2, "$7.20"],
    [12.345, "$12.35"],
    [99.99, "$99.99"],
    [999.99, "$999.99"],
    [1000, "$1,000"],
    [1234.5, "$1,235"],
    [100000, "$100,000"],
    [1000000000, "$1,000,000,000"],
    ];
    for (const [v, expected] of money) expect(fmtMoney(v, '$', 0.01)).toBe(expected);
    const cases: Array<[number, string, string, string, string, string]> = [
    [0, "$0", "¥0", "¥0", "$0", "¥0"],
    [-1, "$0", "¥0", "¥0", "$0", "¥0"],
    [NaN, "$0", "¥0", "¥0", "$0", "¥0"],
    [Infinity, "$0", "¥0", "¥0", "$0", "¥0"],
    [0.001, "<$0.01", "<¥0.07", "<¥0.07", "<$0.01", "<¥0.01"],
    [0.005, "<$0.01", "<¥0.07", "<¥0.07", "<$0.01", "<¥0.01"],
    [0.0099, "<$0.01", "¥0.07", "<¥0.07", "<$0.01", "<¥0.01"],
    [0.01, "$0.01", "¥0.07", "¥0.07", "$0.01", "¥0.01"],
    [0.014, "$0.01", "¥0.10", "¥0.10", "$0.01", "¥0.01"],
    [0.02, "$0.02", "¥0.14", "¥0.14", "$0.02", "¥0.02"],
    [0.1, "$0.10", "¥0.72", "¥0.70", "$0.10", "¥0.10"],
    [0.5, "$0.50", "¥3.60", "¥3.50", "$0.50", "¥0.50"],
    [1, "$1.00", "¥7.20", "¥7.00", "$1.00", "¥1.00"],
    [7.2, "$7.20", "¥51.84", "¥50.40", "$7.20", "¥7.20"],
    [12.345, "$12.35", "¥88.88", "¥86.42", "$12.35", "¥12.35"],
    [99.99, "$99.99", "¥719.93", "¥699.93", "$99.99", "¥99.99"],
    [999.99, "$999.99", "¥7,200", "¥7,000", "$999.99", "¥999.99"],
    [1000, "$1,000", "¥7,200", "¥7,000", "$1,000", "¥1,000"],
    [1234.5, "$1,235", "¥8,888", "¥8,642", "$1,235", "¥1,235"],
    [100000, "$100,000", "¥720,000", "¥700,000", "$100,000", "¥100,000"],
    [1000000000, "$1,000,000,000", "¥7,200,000,000", "¥7,000,000,000", "$1,000,000,000", "¥1,000,000,000"],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const [c, usd, cny, cny7, natUsd, natCny] of cases) {
      expect(fmtCost(c, 'usd')).toBe(usd);
      expect(fmtCost(c, 'cny')).toBe(cny);
      expect(fmtCost(c, 'cny', 7)).toBe(cny7);
      expect(fmtCostNative(c, 'usd')).toBe(natUsd);
      expect(fmtCostNative(c, 'cny')).toBe(natCny);
    }
  });

  it('fmtTokens：带 M 档单实现（合流 main 语义：null 安全 + 去冗余 0）24 组', () => {
    const cases: Array<[number | undefined | null, string]> = [
    [undefined, "0"],
    [null, "0"],
    [NaN, "0"],
    [-10, "0"],
    [0, "0"],
    [1, "1"],
    [42, "42"],
    [500, "500"],
    [999, "999"],
    [999.4, "999"],
    [1000, "1k"],
    [1500, "1.5k"],
    [9040, "9k"],
    [9999, "10k"],
    [44509, "44.5k"],
    [99999, "100k"],
    [100000, "100k"],
    [527706, "527.7k"],
    [619307, "619.3k"],
    [999999, "1000k"],
    [1000000, "1M"],
    [1500000, "1.5M"],
    [5391052, "5.39M"],
    [6010000, "6.01M"],
    ];
    for (const [n, expected] of cases) expect(fmtTokens(n)).toBe(expected);
    expect(cases.length).toBeGreaterThanOrEqual(20);
    // 严格杜绝任何千分位逗号（吸收 main formatTokens 测试契约）
    for (const s of [1000, 9040, 44509, 619307, 5391052, 10000000]) {
      expect(fmtTokens(s)).not.toContain(',');
    }
  });

  it('fmtCtxWindow：K/M 档 20 组', () => {
    const cases: Array<[number, string]> = [
    [0, "0"],
    [1, "1"],
    [999, "999"],
    [1000, "1K"],
    [1500, "2K"],
    [199999, "200K"],
    [200000, "200K"],
    [202752, "203K"],
    [262144, "262K"],
    [500000, "500K"],
    [999999, "1000K"],
    [1000000, "1M"],
    [1048576, "1.0M"],
    [1500000, "1.5M"],
    [2000000, "2M"],
    [8000000, "8M"],
    [200000000, "200M"],
    [32768, "33K"],
    [65536, "66K"],
    [131072, "131K"],
    ];
    for (const [n, expected] of cases) expect(fmtCtxWindow(n)).toBe(expected);
    expect(cases.length).toBeGreaterThanOrEqual(20);
  });

  it('fmtBytes：B/KB/MB/GB 20 组', () => {
    const cases: Array<[number, string]> = [
    [0, "0 B"],
    [1, "1 B"],
    [512, "512 B"],
    [1023, "1023 B"],
    [1024, "1.0 KB"],
    [1536, "1.5 KB"],
    [2048, "2.0 KB"],
    [10240, "10.0 KB"],
    [512000, "500.0 KB"],
    [1048575, "1024.0 KB"],
    [1048576, "1.0 MB"],
    [1572864, "1.5 MB"],
    [10485760, "10.0 MB"],
    [1073741824, "1.0 GB"],
    [1610612736, "1.5 GB"],
    [2684354560, "2.5 GB"],
    [1099511627776, "1024.0 GB"],
    [999, "999 B"],
    [1025, "1.0 KB"],
    [4096, "4.0 KB"],
    // <1KB 的小数（速率 = 字节/耗时，会带浮点长尾）：最多两位小数，去尾零，不归零
    [14.010507880910684, "14.01 B"],
    [7.2, "7.2 B"],
    [0.5, "0.5 B"],
    [0.004, "0.01 B"],
    [1023.99, "1023.99 B"],
    ];
    for (const [n, expected] of cases) expect(fmtBytes(n)).toBe(expected);
    expect(cases.length).toBeGreaterThanOrEqual(20);
  });

  it('fmtSeconds / fmtElapsed：一位小数与分钟档 22 组', () => {
    const sec: Array<[number, string]> = [
    [0, "0"],
    [0.0001, "0.001"],
    [0.004, "0.004"],
    [0.0094, "0.009"],
    [0.0095, "0.01"],
    [0.01, "0.01"],
    [0.04, "0.04"],
    [0.049, "0.05"],
    [0.05, "0.05"],
    [0.094, "0.09"],
    [0.095, "0.1"],
    [0.14, "0.1"],
    [0.15, "0.2"],
    [0.25, "0.3"],
    [1, "1"],
    [1.5, "1.5"],
    [1.95, "2"],
    [2.05, "2.1"],
    [12.34, "12.3"],
    [59.96, "60"],
    [60, "60"],
    [61.4, "61.4"],
    [123.456, "123.5"],
    [3599.9, "3599.9"],
    [3600, "3600"],
    [3661.5, "3661.5"],
    [86400, "86400"],
    [-3, "-3"],
    [0.001, "0.001"],
    [99.99, "100"],
    ];
    for (const [s, expected] of sec) expect(fmtSeconds(s)).toBe(expected);
    const cases: Array<[number, string]> = [
    [-50, "0s"],
    [0, "0s"],
    [1, "0.001s"],
    [2, "0.002s"],
    [12, "0.01s"],
    [40, "0.04s"],
    [99, "0.1s"],
    [499, "0.5s"],
    [500, "0.5s"],
    [999, "1s"],
    [1000, "1s"],
    [1001, "1s"],
    [1499, "1.5s"],
    [1500, "1.5s"],
    [12345, "12.3s"],
    [59000, "59s"],
    [59499, "59.5s"],
    [59500, "59.5s"],
    [59999, "60s"],
    [60000, "1m 0s"],
    [61000, "1m 1s"],
    [65000, "1m 5s"],
    [65400, "1m 5s"],
    [90000, "1m 30s"],
    [599000, "9m 59s"],
    [3599000, "59m 59s"],
    [3600000, "60m 0s"],
    [3661000, "61m 1s"],
    [7265000, "121m 5s"],
    [90061000, "1501m 1s"],
    [86400000, "1440m 0s"],
    [172800000, "2880m 0s"],
    ];
    for (const [ms, expected] of cases) expect(fmtElapsed(ms)).toBe(expected);
    expect(cases.length).toBeGreaterThanOrEqual(20);
  });

  it('fmtElapsedClock：冒号表款 28 组', () => {
    const cases: Array<[number, string]> = [
    [0, "0:00"],
    [1, "0:00"],
    [99, "0:00"],
    [499, "0:00"],
    [500, "0:00"],
    [999, "0:00"],
    [1000, "0:01"],
    [1001, "0:01"],
    [1499, "0:01"],
    [1500, "0:01"],
    [12345, "0:12"],
    [59000, "0:59"],
    [59499, "0:59"],
    [59500, "0:59"],
    [59999, "0:59"],
    [60000, "1:00"],
    [61000, "1:01"],
    [65000, "1:05"],
    [65400, "1:05"],
    [90000, "1:30"],
    [599000, "9:59"],
    [3599000, "59:59"],
    [3600000, "1:00:00"],
    [3661000, "1:01:01"],
    [7265000, "2:01:05"],
    [90061000, "25:01:01"],
    [86400000, "24:00:00"],
    [172800000, "48:00:00"],
    ];
    for (const [ms, expected] of cases) expect(fmtElapsedClock(ms)).toBe(expected);
    expect(cases.length).toBeGreaterThanOrEqual(20);
  });

  it('fmtDuration（面板款）/ fmtDurationPadded（赛马表格款）', () => {
    const panel: Array<[number, string]> = [
    [0, "0ms"],
    [1, "1ms"],
    [99, "99ms"],
    [499, "499ms"],
    [500, "500ms"],
    [999, "999ms"],
    [1000, "1s"],
    [1001, "1s"],
    [1499, "1.5s"],
    [1500, "1.5s"],
    [12345, "12.3s"],
    [59000, "59s"],
    [59499, "59.5s"],
    [59500, "59.5s"],
    [59999, "60s"],
    [60000, "60s"],
    [61000, "61s"],
    [65000, "65s"],
    [65400, "65.4s"],
    [90000, "90s"],
    [599000, "599s"],
    [3599000, "3599s"],
    [3600000, "3600s"],
    [3661000, "3661s"],
    [7265000, "7265s"],
    [90061000, "90061s"],
    [86400000, "86400s"],
    [172800000, "172800s"],
    ];
    for (const [ms, expected] of panel) expect(fmtDuration(ms)).toBe(expected);
    const padded: Array<[number, string]> = [
    [0, "0s"],
    [1, "0s"],
    [99, "0s"],
    [499, "0s"],
    [500, "1s"],
    [999, "1s"],
    [1000, "1s"],
    [1001, "1s"],
    [1499, "1s"],
    [1500, "2s"],
    [12345, "12s"],
    [59000, "59s"],
    [59499, "59s"],
    [59500, "1m 00s"],
    [59999, "1m 00s"],
    [60000, "1m 00s"],
    [61000, "1m 01s"],
    [65000, "1m 05s"],
    [65400, "1m 05s"],
    [90000, "1m 30s"],
    [599000, "9m 59s"],
    [3599000, "59m 59s"],
    [3600000, "1h 00m"],
    [3661000, "1h 01m"],
    [7265000, "2h 01m"],
    [90061000, "25h 01m"],
    [86400000, "24h 00m"],
    [172800000, "48h 00m"],
    ];
    for (const [ms, expected] of padded) expect(fmtDurationPadded(ms)).toBe(expected);
    expect(padded.length).toBeGreaterThanOrEqual(20);
  });

  it('fmtTurnElapsed（本轮计时款，桌面 Heartbeat 与手机端顶栏胶囊同源）：整数秒 + 满分钟补零', () => {
    const cases: Array<[number, string]> = [
      [0, '0s'],
      [-5, '0s'],
      [999, '0s'],
      [1000, '1s'],
      [12500, '12s'],
      [59999, '59s'],
      [60000, '1m00s'],
      [65000, '1m05s'],
      [61000, '1m01s'],
      [3599000, '59m59s'],
      [3600000, '60m00s'],
      [7265000, '121m05s'],
    ];
    for (const [ms, expected] of cases) expect(fmtTurnElapsed(ms)).toBe(expected);
  });

  it('fmtDurationShort（紧凑款）/ fmtDurationUsage（抽屉款）/ fmtDurationCron（运行详情款）', () => {
    const short: Array<[number, string]> = [
    [-50, "0s"],
    [0, "0s"],
    [1, "0.001s"],
    [12, "0.01s"],
    [40, "0.04s"],
    [99, "0.1s"],
    [499, "0.5s"],
    [500, "0.5s"],
    [999, "1s"],
    [1000, "1s"],
    [1001, "1s"],
    [1499, "1.5s"],
    [1500, "1.5s"],
    [12345, "12.3s"],
    [59000, "59s"],
    [59499, "59.5s"],
    [59500, "59.5s"],
    [59999, "60s"],
    [60000, "1m 0s"],
    [61000, "1m 1s"],
    [65000, "1m 5s"],
    [65400, "1m 5s"],
    [90000, "1m 30s"],
    [599000, "9m 59s"],
    [3599000, "59m 59s"],
    [3600000, "60m 0s"],
    [3661000, "61m 1s"],
    [7265000, "121m 5s"],
    [90061000, "1501m 1s"],
    [86400000, "1440m 0s"],
    [172800000, "2880m 0s"],
    ];
    for (const [ms, expected] of short) expect(fmtDurationShort(ms)).toBe(expected);
    const usage: Array<[number, string]> = [
    [0, "0s"],
    [-1, "0s"],
    [NaN, "0s"],
    [0, "0s"],
    [1, "0s"],
    [99, "0s"],
    [499, "0s"],
    [500, "1s"],
    [999, "1s"],
    [1000, "1s"],
    [1001, "1s"],
    [1499, "1s"],
    [1500, "2s"],
    [12345, "12s"],
    [59000, "59s"],
    [59499, "59s"],
    [59500, "1m"],
    [59999, "1m"],
    [60000, "1m"],
    [61000, "1m 1s"],
    [65000, "1m 5s"],
    [65400, "1m 5s"],
    [90000, "1m 30s"],
    [599000, "9m 59s"],
    [3599000, "59m 59s"],
    [3600000, "60m"],
    [3661000, "61m 1s"],
    [7265000, "121m 5s"],
    [90061000, "1501m 1s"],
    [86400000, "1440m"],
    [172800000, "2880m"],
    ];
    for (const [ms, expected] of usage) expect(fmtDurationUsage(ms)).toBe(expected);
    const cron: Array<[number, string]> = [
    [0, "0s"],
    [1, "0s"],
    [99, "0s"],
    [499, "0s"],
    [500, "1s"],
    [999, "1s"],
    [1000, "1s"],
    [1001, "1s"],
    [1499, "1s"],
    [1500, "2s"],
    [12345, "12s"],
    [59000, "59s"],
    [59499, "59s"],
    [59500, "1m"],
    [59999, "1m"],
    [60000, "1m"],
    [61000, "1m1s"],
    [65000, "1m5s"],
    [65400, "1m5s"],
    [90000, "1m30s"],
    [599000, "9m59s"],
    [3599000, "59m59s"],
    [3600000, "1h"],
    [3661000, "1h1m"],
    [7265000, "2h1m"],
    [90061000, "25h1m"],
    [86400000, "24h"],
    [172800000, "48h"],
    ];
    for (const [ms, expected] of cron) expect(fmtDurationCron(ms)).toBe(expected);
    expect(short.length).toBeGreaterThanOrEqual(20);
  });

  it('fmtWorkedStages：只有多阶段外层显示阶段数后缀', () => {
    expect(fmtWorkedStages()).toBe('');
    expect(fmtWorkedStages(2)).toBe(' · 2 stages');
    expect(fmtWorkedStages(9)).toBe(' · 9 stages');
  });

  it('formatMtime / fmtClock：本地时区格式（可移植断言 + 沪时区具体值）', () => {
    const mtimes: Array<[number, string]> = [
      [undefined as unknown as number, ''],
      [0, ''],
      [1, localStamp(1)],
      [999, localStamp(999)],
      [1000, localStamp(1000)],
      [1600000000000, localStamp(1600000000000)],
      [1767225600000, localStamp(1767225600000)],
      [1700000000000, localStamp(1700000000000)],
      [1800000000000, localStamp(1800000000000)],
      [4102444800000, localStamp(4102444800000)],
      [946684800000, localStamp(946684800000)],
      [1000000000000, localStamp(1000000000000)],
      [1234567890000, localStamp(1234567890000)],
      [1500000000000, localStamp(1500000000000)],
      [1600000000001, localStamp(1600000000001)],
      [1650000000000, localStamp(1650000000000)],
      [1690000000000, localStamp(1690000000000)],
      [1720000000000, localStamp(1720000000000)],
      [1750000000000, localStamp(1750000000000)],
      [1790000000000, localStamp(1790000000000)],
      [1820000000000, localStamp(1820000000000)],
    ];
    for (const [ts, expected] of mtimes) expect(formatMtime(ts)).toBe(expected);
    const clocks: Array<[number, string]> = [
      [0, localClock(0)],
      [1, localClock(1)],
      [999, localClock(999)],
      [1000, localClock(1000)],
      [1600000000000, localClock(1600000000000)],
      [1767225600000, localClock(1767225600000)],
      [1700000000000, localClock(1700000000000)],
      [1800000000000, localClock(1800000000000)],
      [4102444800000, localClock(4102444800000)],
      [946684800000, localClock(946684800000)],
      [1000000000000, localClock(1000000000000)],
      [1234567890000, localClock(1234567890000)],
      [1500000000000, localClock(1500000000000)],
      [1600000000001, localClock(1600000000001)],
      [1650000000000, localClock(1650000000000)],
      [1690000000000, localClock(1690000000000)],
      [1720000000000, localClock(1720000000000)],
      [1750000000000, localClock(1750000000000)],
      [1790000000000, localClock(1790000000000)],
      [1820000000000, localClock(1820000000000)],
    ];
    for (const [ts, expected] of clocks) expect(fmtClock(ts)).toBe(expected);
    expect(mtimes.length).toBeGreaterThanOrEqual(20);
    expect(clocks.length).toBeGreaterThanOrEqual(20);
    // Asia/Shanghai 下的具体值（格式正确性锚点；其他时区跳过，避免用例不可移植）
    if (new Date(0).getTimezoneOffset() === -480) {
      expect(formatMtime(1767225600000)).toBe('2026/01/01 08:00');
      expect(fmtClock(1767225600000)).toBe('08:00:00');
    }
  });

  it('effortLabel：英文档位标签（大小写不敏感 + 原样回退）', () => {
    const cases: Array<[string, string]> = [
    ["minimal", "Minimal"],
    ["low", "Low"],
    ["medium", "Medium"],
    ["high", "High"],
    ["xhigh", "Extra high"],
    ["max", "Max"],
    ["none", "Off"],
    ["off", "Off"],
    ["auto", "Auto"],
    ["thinking", "Thinking"],
    ["LOW", "Low"],
    ["HIGH", "High"],
    ["XHigh", "Extra high"],
    ["MAX", "Max"],
    ["AUTO", "Auto"],
    ["unknown", "unknown"],
    ["ultra", "ultra"],
    ["", ""],
    ["  ", "  "],
    ["xhighx", "xhighx"],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const [id, expected] of cases) expect(effortLabel(id)).toBe(expected);
  });

  it('splitPrefixEmoji：前缀 emoji 剥离与正文保真', () => {
    const cases: Array<[string, { emoji?: string; text: string }]> = [
      ['', { text: '' }],
      ['   ', { text: '   ' }],
      ['普通中文无 emoji', { text: '普通中文无 emoji' }],
      ['echo "chatStore hydrate"', { text: 'echo "chatStore hydrate"' }],
      ['✅ 6/6 tests passed', { emoji: '✅', text: '6/6 tests passed' }],
      ['✅6/6 tests passed', { emoji: '✅', text: '6/6 tests passed' }],
      ['✅  双空格测试', { emoji: '✅', text: '双空格测试' }],
      ['✅', { emoji: '✅', text: '' }],
      ['✔️ All green', { emoji: '✔️', text: 'All green' }],
      ['☑️ Checked item', { emoji: '☑️', text: 'Checked item' }],
      ['❌ Failed build', { emoji: '❌', text: 'Failed build' }],
      ['⚠️ Warning found', { emoji: '⚠️', text: 'Warning found' }],
      ['🎯 目标已达成', { emoji: '🎯', text: '目标已达成' }],
      ['🚀 部署进行中', { emoji: '🚀', text: '部署进行中' }],
      ['💡 计划评审', { emoji: '💡', text: '计划评审' }],
      ['✨ 新特性支持', { emoji: '✨', text: '新特性支持' }],
      ['🔥 热重载', { emoji: '🔥', text: '热重载' }],
      ['中间包含 ✅ 不误切', { text: '中间包含 ✅ 不误切' }],
      ['👨‍💻 工程师编码中', { emoji: '👨‍💻', text: '工程师编码中' }],
      ['⏳ 等待就绪', { emoji: '⏳', text: '等待就绪' }],
    ];
    expect(cases.length).toBeGreaterThanOrEqual(20);
    for (const [input, expected] of cases) {
      expect(splitPrefixEmoji(input)).toEqual(expected);
    }
  });
});
