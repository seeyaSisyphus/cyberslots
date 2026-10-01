import { describe, expect, it } from 'vitest';

import { inOffpeakAt, inWindow, isNonWorkday, localDayKey, shiftWindowHour, windowToDisplay, windowToUtc } from './offpeakWindow';

describe('offpeakWindow 时区换算', () => {
  it('北京时段 → UTC：同一天窗口 -8', () => {
    expect(windowToUtc({ start: 9, end: 12 }, 'beijing')).toEqual({ start: 1, end: 4 });
  });

  it('北京时段 → UTC：跨午夜窗口保持环绕语义', () => {
    // 北京时间 22–6（= 前一天 22 点到当天 6 点）→ UTC 14–22（同一天）
    expect(windowToUtc({ start: 22, end: 6 }, 'beijing')).toEqual({ start: 14, end: 22 });
  });

  it('UTC → 北京时段：DeepSeek 默认窗口', () => {
    expect(windowToDisplay({ start: 0, end: 1 }, 'beijing')).toEqual({ start: 8, end: 9 });
    expect(windowToDisplay({ start: 4, end: 6 }, 'beijing')).toEqual({ start: 12, end: 14 });
    expect(windowToDisplay({ start: 10, end: 24 }, 'beijing')).toEqual({ start: 18, end: 8 });
  });

  it('UTC 模式原样往返（含 24 点边界）', () => {
    const w = { start: 22, end: 6 };
    expect(windowToUtc(windowToDisplay(w, 'utc'), 'utc')).toEqual(w);
    expect(windowToUtc({ start: 0, end: 24 }, 'utc')).toEqual({ start: 0, end: 24 });
  });

  it('shiftWindowHour 24 点与跨 0 点归一', () => {
    expect(shiftWindowHour(24, -8)).toBe(16);
    expect(shiftWindowHour(22, 8)).toBe(6);
  });
});

describe('localDayKey —— 本地日切分（不用 getUTCDay）', () => {
  it('北京时间日键与星期', () => {
    // 2026-08-17 是周一；北京 10:00 = UTC 02:00
    expect(localDayKey(Date.UTC(2026, 7, 17, 2), 'beijing')).toEqual({ key: '2026-08-17', weekday: 1 });
  });

  it('UTC 深夜在北京已是次日：日键必须跟着走', () => {
    // UTC 2026-08-16 21:00 = 北京 2026-08-17 05:00（周一）
    expect(localDayKey(Date.UTC(2026, 7, 16, 21), 'beijing')).toEqual({ key: '2026-08-17', weekday: 1 });
    // 同刻按 UTC 口径仍是周日 —— 这正是不能用 getUTCDay 的原因
    expect(localDayKey(Date.UTC(2026, 7, 16, 21), 'utc')).toEqual({ key: '2026-08-16', weekday: 0 });
  });

  it('缺省时区 = UTC（兼容旧条目）', () => {
    expect(localDayKey(Date.UTC(2026, 7, 16, 21))).toEqual({ key: '2026-08-16', weekday: 0 });
  });
});

describe('isNonWorkday —— 法定工作日口径', () => {
  const CAL = { days: { '2026-10-01': true, '2026-10-10': false } };

  it('周末非工作日、周一~周五工作日', () => {
    expect(isNonWorkday(Date.UTC(2026, 7, 22, 2), 'beijing', CAL)).toBe(true); // 周六
    expect(isNonWorkday(Date.UTC(2026, 7, 23, 2), 'beijing', CAL)).toBe(true); // 周日
    expect(isNonWorkday(Date.UTC(2026, 7, 17, 2), 'beijing', CAL)).toBe(false); // 周一
    expect(isNonWorkday(Date.UTC(2026, 7, 21, 2), 'beijing', CAL)).toBe(false); // 周五
  });

  it('法定节假日：工作日也判非工作日', () => {
    expect(isNonWorkday(Date.UTC(2026, 9, 1, 2), 'beijing', CAL)).toBe(true); // 周四国庆
  });

  it('调休补班日：周末也判工作日', () => {
    expect(isNonWorkday(Date.UTC(2026, 9, 10, 2), 'beijing', CAL)).toBe(false); // 周六补班
  });

  it('无日历（降级）：只认周末，不误判节假日为休息', () => {
    expect(isNonWorkday(Date.UTC(2026, 7, 22, 2), 'beijing')).toBe(true);
    expect(isNonWorkday(Date.UTC(2026, 9, 1, 2), 'beijing')).toBe(false); // 周四 → 工作日
  });

  it('日历只覆盖部分日期时，未收录日期回退周末规则', () => {
    const partial = { days: { '2026-10-01': true } };
    expect(isNonWorkday(Date.UTC(2026, 9, 10, 2), 'beijing', partial)).toBe(true); // 周六未收录 → 周末
  });
});

describe('inOffpeakAt —— 窗口 + 日历条件', () => {
  const CAL = { days: { '2026-10-01': true, '2026-10-10': false } };
  const OP = { windows: [{ start: 10, end: 1 }, { start: 4, end: 6 }], timezone: 'beijing' as const, workdaysOnly: true };

  it('工作日：窗口内谷价 / 窗口外高峰（北京 09–12、14–18 为高峰）', () => {
    expect(inOffpeakAt(OP, Date.UTC(2026, 7, 17, 0), CAL)).toBe(true); // 北京 08:00
    expect(inOffpeakAt(OP, Date.UTC(2026, 7, 17, 4), CAL)).toBe(true); // 北京 12:00
    expect(inOffpeakAt(OP, Date.UTC(2026, 7, 17, 2), CAL)).toBe(false); // 北京 10:00 高峰
    expect(inOffpeakAt(OP, Date.UTC(2026, 7, 17, 8), CAL)).toBe(false); // 北京 16:00 高峰
  });

  it('非工作日：窗口外也全天谷价（周末 10:00 北京）', () => {
    expect(inOffpeakAt(OP, Date.UTC(2026, 7, 22, 2), CAL)).toBe(true);
  });

  it('workdaysOnly 关闭：非工作日不享受全天谷价（旧行为）', () => {
    const legacy = { windows: OP.windows, timezone: 'beijing' as const };
    expect(inOffpeakAt(legacy, Date.UTC(2026, 7, 22, 2), CAL)).toBe(false);
    expect(inOffpeakAt(legacy, Date.UTC(2026, 7, 22, 0), CAL)).toBe(true); // 窗口内仍是谷价
  });
});

describe('inWindow —— 纯小时窗（无日历维度）', () => {
  it('跨午夜环绕与同日窗口', () => {
    expect(inWindow(23, [{ start: 22, end: 6 }])).toBe(true);
    expect(inWindow(3, [{ start: 22, end: 6 }])).toBe(true);
    expect(inWindow(12, [{ start: 22, end: 6 }])).toBe(false);
    expect(inWindow(10, [{ start: 10, end: 12 }])).toBe(true);
    expect(inWindow(12, [{ start: 10, end: 12 }])).toBe(false); // 右开区间
  });
});
