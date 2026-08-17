import { describe, expect, it } from 'vitest';

import { shiftWindowHour, windowToDisplay, windowToUtc } from './offpeakWindow';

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
