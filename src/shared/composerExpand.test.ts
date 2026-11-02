import { describe, expect, it } from 'vitest';

import {
  computeCollapsedInputHeight,
  EXPAND_LINE_THRESHOLD,
  hasMinLines,
  isOverExpandLineThreshold,
  MOBILE_INPUT_MAX_HEIGHT,
  MOBILE_INPUT_MIN_HEIGHT,
  resolveExpandedCaret,
} from './composerExpand';

describe('composerExpand 纯规则', () => {
  it('hasMinLines 按换行符精确计数，处理空串、边界行数与末尾空行', () => {
    expect(hasMinLines('', 1)).toBe(true);
    expect(hasMinLines('', 2)).toBe(false);
    expect(hasMinLines('a\nb\nc', EXPAND_LINE_THRESHOLD)).toBe(false);
    expect(hasMinLines('a\nb\nc\n', EXPAND_LINE_THRESHOLD)).toBe(true);
    expect(hasMinLines('1\n2\n3\n4', EXPAND_LINE_THRESHOLD)).toBe(true);
  });

  it('isOverExpandLineThreshold 同时识别硬换行与软折行溢出', () => {
    expect(isOverExpandLineThreshold('1\n2\n3', false)).toBe(false);
    expect(isOverExpandLineThreshold('单行超长软折行', true)).toBe(true);
    expect(isOverExpandLineThreshold('1\n2\n3\n4', false)).toBe(true);
  });

  it('computeCollapsedInputHeight 在保底与封顶区间内夹紧，并对非有限数回退最小高度', () => {
    expect(computeCollapsedInputHeight(0)).toBe(MOBILE_INPUT_MIN_HEIGHT);
    expect(computeCollapsedInputHeight(32)).toBe(MOBILE_INPUT_MIN_HEIGHT);
    expect(computeCollapsedInputHeight(72)).toBe(72);
    expect(computeCollapsedInputHeight(140)).toBe(MOBILE_INPUT_MAX_HEIGHT);
    expect(computeCollapsedInputHeight(Number.NaN)).toBe(MOBILE_INPUT_MIN_HEIGHT);
  });

  it('resolveExpandedCaret 无落点时落末尾，有落点时夹紧到合法区间并维持 end >= start', () => {
    expect(resolveExpandedCaret(12, null)).toEqual({ start: 12, end: 12 });
    expect(resolveExpandedCaret(12, undefined)).toEqual({ start: 12, end: 12 });
    expect(resolveExpandedCaret(10, { start: 4, end: 7 })).toEqual({ start: 4, end: 7 });
    expect(resolveExpandedCaret(10, { start: -3, end: 50 })).toEqual({ start: 0, end: 10 });
    expect(resolveExpandedCaret(10, { start: 6, end: 2 })).toEqual({ start: 6, end: 6 });
    expect(resolveExpandedCaret(-5, { start: 3, end: 3 })).toEqual({ start: 0, end: 0 });
  });
});
