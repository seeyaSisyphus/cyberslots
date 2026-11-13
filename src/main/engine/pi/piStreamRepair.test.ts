/**
 * 流自愈判定：**只补确定的前缀后缀**，对不上一律不拼接（见 `piStreamRepair.ts` 文件头）。
 *
 * 反例自检：
 *  · 把 `mismatch` 分支改成返回 `{ kind: 'tail', tail: authoritative.slice(seen.length) }`
 *    → 「非前缀绝不返回尾巴（abc + xyz123 不得拼成 abc123）」必红；
 *  · 把前缀判据改成 `authoritative.length >= seen.length`
 *    → 同一条必红（长度够但不是前缀也会被当成可拼接）。
 */
import { describe, expect, it } from 'vitest';

import { decidePiStreamRepair } from './piStreamRepair';

describe('decidePiStreamRepair · 前缀成立时只补尾巴', () => {
  it('权威 = 已见 + 尾巴：只给尾巴（自愈漏收的 delta）', () => {
    expect(decidePiStreamRepair('abc', 'abcdef')).toEqual({ kind: 'tail', tail: 'def' });
  });

  it('已见为空：整段都是尾巴（首帧就丢 delta 的场景）', () => {
    expect(decidePiStreamRepair('', 'hello')).toEqual({ kind: 'tail', tail: 'hello' });
  });

  it('完全一致：noop（不重复发同一段正文）', () => {
    expect(decidePiStreamRepair('abc', 'abc')).toEqual({ kind: 'noop' });
  });

  it('两段都为空：noop', () => {
    expect(decidePiStreamRepair('', '')).toEqual({ kind: 'noop' });
  });
});

describe('decidePiStreamRepair · 对不上时不拼接（诚实降级）', () => {
  it('★ 非前缀：返回 mismatch，且**绝不**给尾巴（abc + xyz123 不得拼成 abc123）', () => {
    const r = decidePiStreamRepair('abc', 'xyz123');
    expect(r.kind).toBe('mismatch');
    expect('tail' in r, '不得携带任何可拼接的尾巴').toBe(false);
    // 若按 seen.length 切片会得到 '123' —— 正是那条错字事故的形态。
    expect(r).toEqual({ kind: 'mismatch', seenLength: 3, authoritativeLength: 6 });
  });

  it('★ 中间改了一个字（长度相同）：仍是 mismatch（长度相等 ≠ 前缀）', () => {
    const r = decidePiStreamRepair('abcdef', 'abcXef');
    expect(r.kind).toBe('mismatch');
    expect('tail' in r).toBe(false);
  });

  it('★ 权威比已见短（上游回退/截断）：mismatch（短串不可能是长串的前缀）', () => {
    expect(decidePiStreamRepair('abcdef', 'abc').kind).toBe('mismatch');
  });

  it('权威为空而已见非空：mismatch（不把已显示内容清空）', () => {
    expect(decidePiStreamRepair('abc', '').kind).toBe('mismatch');
  });

  it('换行/空白差异也算不一致（不做 trim 猜意图）', () => {
    expect(decidePiStreamRepair('a b', 'a  b').kind).toBe('mismatch');
  });
});
