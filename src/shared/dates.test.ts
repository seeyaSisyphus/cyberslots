/**
 * dates 单测 —— 双端共用的日期小口径。
 *
 * 钉住的是「本地时区自然日」这条语义：两端 cron 组件此前各持一份实现，一旦
 * 一端改成 UTC 归一或换掉 setHours 口径，同一任务的「今天」边界就会错开一天，
 * 而这种偏差不报错、只让两端落在不同时刻。
 */

import { describe, expect, it } from 'vitest';

import { defaultOnceAt, formatBuildTime, formatTrendTickLabel, hourLabel, rangeMinTs, sameDay, stampLabel, startOfDay, two, WEEKDAY_EN_SHORT, WEEKDAY_ZH_SHORT } from './dates';

describe('two — 两位补零', () => {
  it('个位补零、两位原样、跨两位不截断', () => {
    expect(two(0)).toBe('00');
    expect(two(9)).toBe('09');
    expect(two(10)).toBe('10');
    expect(two(123)).toBe('123');
  });
});

describe('hourLabel — 小时标签（半小时粒度）', () => {
  it('整点补零、半点记 30、24 取模', () => {
    expect(hourLabel(8)).toBe('08:00');
    expect(hourLabel(0)).toBe('00:00');
    expect(hourLabel(8.5)).toBe('08:30');
    expect(hourLabel(23.5)).toBe('23:30');
    // 24 取模：24 点 = 次日 0 点（热力图滚动窗口会给到 24）
    expect(hourLabel(24)).toBe('00:00');
    expect(hourLabel(24.5)).toBe('00:30');
  });

  it('与合并前的两份拷贝逐字等价（UsageView.fmtTipHour / SettingsView.fmtHour）', () => {
    // 旧实现：`${String(Math.floor(h) % 24).padStart(2, '0')}:${h % 1 ? '30' : '00'}`
    const legacy = (h: number): string => `${String(Math.floor(h) % 24).padStart(2, '0')}:${h % 1 ? '30' : '00'}`;
    for (const h of [0, 1.5, 8, 8.5, 12, 13.25, 23, 23.5, 24, 24.5, 47.5]) {
      expect(hourLabel(h)).toBe(legacy(h));
    }
  });
});

describe('startOfDay / sameDay — 本地时区自然日', () => {
  it('startOfDay 归零到当日 00:00，且幂等', () => {
    const t = new Date(2026, 8, 20, 17, 43, 21, 500).getTime();
    const s = startOfDay(t);
    const d = new Date(s);
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()]).toEqual([
      2026, 8, 20, 0, 0, 0, 0,
    ]);
    expect(startOfDay(s)).toBe(s);
  });

  it('sameDay 跨分钟/小时同真，跨自然日同假', () => {
    const a = new Date(2026, 8, 20, 0, 0, 1).getTime();
    const b = new Date(2026, 8, 20, 23, 59, 59).getTime();
    const c = new Date(2026, 8, 21, 0, 0, 0).getTime();
    expect(sameDay(a, b)).toBe(true);
    expect(sameDay(b, c)).toBe(false);
    // 与 startOfDay 口径一致
    expect(sameDay(a, b)).toBe(startOfDay(a) === startOfDay(b));
  });
});

describe('stampLabel — 精确时间点（最后同步 / 消息时刻）', () => {
  it('当日只出 HH:MM，跨自然日补 MM-DD（本地时区，秒不进表）', () => {
    const now = new Date(2026, 9, 20, 11, 30, 45).getTime();
    // 当日：11:09:59 也是 11:09（不四舍五入、不带秒）
    expect(stampLabel(new Date(2026, 9, 20, 11, 9, 59).getTime(), now)).toBe('11:09');
    expect(stampLabel(new Date(2026, 9, 20, 0, 5, 0).getTime(), now)).toBe('00:05');
    // 跨日：补 MM-DD，仍不带年份（面板只需区分「今天 / 不是今天」）
    expect(stampLabel(new Date(2026, 9, 19, 23, 59, 0).getTime(), now)).toBe('10-19 23:59');
    expect(stampLabel(new Date(2025, 0, 2, 8, 7, 0).getTime(), now)).toBe('01-02 08:07');
  });

  it('与 sameDay 同源：同一时刻换 now 只影响是否补日期', () => {
    const ts = new Date(2026, 9, 20, 11, 9).getTime();
    expect(stampLabel(ts, new Date(2026, 9, 20, 23, 59).getTime())).toBe('11:09');
    expect(stampLabel(ts, new Date(2026, 9, 21, 0, 1).getTime())).toBe('10-20 11:09');
  });
});

describe('defaultOnceAt — 一次性任务默认时刻', () => {
  it('当前 +1 小时，秒/毫秒归零（对齐整分）', () => {
    const now = new Date(2026, 8, 20, 10, 7, 43, 900).getTime();
    const d = new Date(defaultOnceAt(now));
    expect(d.getHours()).toBe(11);
    expect(d.getMinutes()).toBe(7);
    expect(d.getSeconds()).toBe(0);
    expect(d.getMilliseconds()).toBe(0);
  });
});

describe('rangeMinTs — 范围预设起点', () => {
  it('today = 当日 00:00；all = 0；近 N 天 = now − N 天', () => {
    const now = Date.now();
    expect(rangeMinTs('all')).toBe(0);
    expect(rangeMinTs('today')).toBe(startOfDay(now));
    const d7 = rangeMinTs('d7');
    expect(Math.abs(now - d7 - 7 * 86_400_000)).toBeLessThan(50);
  });
});

describe('星期短标签表', () => {
  it('均为 7 项且索引 0 = 周日（与 Date.getDay 对齐）', () => {
    expect(WEEKDAY_ZH_SHORT).toHaveLength(7);
    expect(WEEKDAY_EN_SHORT).toHaveLength(7);
    expect(WEEKDAY_ZH_SHORT[0]).toBe('日');
    expect(WEEKDAY_EN_SHORT[0]).toBe('Su');
  });
});

describe('formatTrendTickLabel — 用量趋势图 X 轴刻度标签', () => {
  it('hourly 且同一天：精简为等宽 HH:00，彻底去除冗余 MM/DD', () => {
    const t1 = new Date(2026, 8, 29, 0, 0, 0).getTime();
    const t2 = new Date(2026, 8, 29, 5, 0, 0).getTime();
    const t3 = new Date(2026, 8, 29, 23, 0, 0).getTime();
    expect(formatTrendTickLabel(t1, true, true)).toBe('00:00');
    expect(formatTrendTickLabel(t2, true, true)).toBe('05:00');
    expect(formatTrendTickLabel(t3, true, true)).toBe('23:00');
  });

  it('hourly 但跨天：输出完整 MM/DD HH:00 确保跨日识别', () => {
    const t1 = new Date(2026, 8, 29, 5, 0, 0).getTime();
    expect(formatTrendTickLabel(t1, true, false)).toBe('09/29 05:00');
  });

  it('daily（日分桶）：输出 MM/DD 纯日期', () => {
    const t1 = new Date(2026, 8, 29, 0, 0, 0).getTime();
    expect(formatTrendTickLabel(t1, false, false)).toBe('09/29');
    expect(formatTrendTickLabel(t1, false, true)).toBe('09/29');
  });
});

describe('formatBuildTime — 构建时间本地时区自适应', () => {
  it('有效时间戳按运行设备本地时区输出 YYYY-MM-DD HH:mm:ss', () => {
    const iso = '2026-11-24T09:05:07.123Z';
    const d = new Date(iso);
    const expected = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
    expect(formatBuildTime(iso)).toBe(expected);
  });

  it('空串返回空串、非法时间戳原样返回', () => {
    expect(formatBuildTime('')).toBe('');
    expect(formatBuildTime('not-a-date')).toBe('not-a-date');
  });
});
