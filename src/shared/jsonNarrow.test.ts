import { describe, expect, it } from 'vitest';
import {
  asRecord,
  isPlainRecord,
  isRecord,
  num,
  numOrZero,
  optBool,
  optNum,
  optSafeNonNegInt,
  optStr,
  str,
  strOrEmpty,
  trimmedStr,
} from './jsonNarrow';

describe('jsonNarrow', () => {
  it('isPlainRecord / isRecord / asRecord 拒绝 null、数组与原始值，放行普通对象', () => {
    for (const bad of [null, undefined, [], [1], 'str', 42, true]) {
      expect(isPlainRecord(bad)).toBe(false);
      expect(isRecord(bad)).toBe(false);
      expect(asRecord(bad)).toBeUndefined();
    }
    const obj = { a: 1 };
    expect(isPlainRecord(obj)).toBe(true);
    expect(asRecord(obj)).toBe(obj);
  });

  it('optStr / str / trimmedStr / strOrEmpty 按空白与空串精确分流', () => {
    expect(optStr('ok')).toBe('ok');
    expect(str('ok')).toBe('ok');
    expect(optStr('')).toBeUndefined();
    expect(optStr(123)).toBeUndefined();

    expect(trimmedStr('  hi  ')).toBe('hi');
    expect(trimmedStr('   ')).toBeUndefined();
    expect(trimmedStr(null)).toBeUndefined();

    expect(strOrEmpty('')).toBe('');
    expect(strOrEmpty('abc')).toBe('abc');
    expect(strOrEmpty(null)).toBe('');
  });

  it('optNum / num / numOrZero / optSafeNonNegInt / optBool 拒绝 NaN/Infinity 与非法类型', () => {
    expect(optNum(0)).toBe(0);
    expect(num(3.5)).toBe(3.5);
    expect(optNum(Number.NaN)).toBeUndefined();
    expect(optNum(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(optNum('1')).toBeUndefined();

    expect(numOrZero(4)).toBe(4);
    expect(numOrZero(Number.NaN)).toBe(0);
    expect(numOrZero('x')).toBe(0);

    expect(optSafeNonNegInt(0)).toBe(0);
    expect(optSafeNonNegInt(5)).toBe(5);
    expect(optSafeNonNegInt(-1)).toBeUndefined();
    expect(optSafeNonNegInt(1.5)).toBeUndefined();

    expect(optBool(true)).toBe(true);
    expect(optBool(false)).toBe(false);
    expect(optBool('true')).toBeUndefined();
  });
});
