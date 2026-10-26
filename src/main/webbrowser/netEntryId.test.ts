/**
 * netEntryId 契约（§5.7 / 契约 209② / I15）：
 *   1. 子 target（OOPIF/Worker）的 requestId 只在各自 session 内唯一 → 复合 id 必须带 sessionId 前缀；
 *   2. 事件路径反解只认 `netSessions` 里登记过的 session（陈旧/异常形状不切错）；
 *   3. 取体路径 `cdpRefOf` 用**条目自身** sessionId 路由，不依赖可变 `netSessions` —— detach 清空
 *      登记后仍必须解出原始 requestId + sessionId（否则取体会落到页面会话，报
 *      "No resource with given identifier"）。
 *
 * 变异点（改坏这里会红）：
 *   - 把 `cdpRefOf` 改成 `splitNetEntryId(entry.id, liveSessions)`：detach 用例里 liveSessions 已空，
 *     复合 id 不再拆分 → 第 4 组第 3 条红。
 *   - 把 `splitNetEntryId` 改成「有冒号就切」：未登记前缀用例红（页面 id 被切错）。
 *   - 把 `netEntryId` 改成永远加前缀 / 永远不加：前两组各有一条红。
 */
import { describe, expect, it } from 'vitest';

import { cdpRefOf, entryScope, netEntryId, splitNetEntryId } from './netEntryId';

describe('netEntryId · 复合 id 编码', () => {
  it('页面会话（无 sessionId）保持裸 requestId', () => {
    expect(netEntryId(undefined, '1234.5')).toBe('1234.5');
  });

  it('子 target 加 sessionId 前缀，避免两个 target 的短号相撞', () => {
    expect(netEntryId('S1', '1234.5')).toBe('S1:1234.5');
    expect(netEntryId('S2', '1234.5')).toBe('S2:1234.5');
    expect(netEntryId('S1', '1234.5')).not.toBe(netEntryId('S2', '1234.5'));
  });
});

describe('splitNetEntryId · 事件路径反解（只认已登记 session）', () => {
  it('无冒号 → 原样作为 requestId', () => {
    expect(splitNetEntryId('1234.5', new Map())).toEqual({ requestId: '1234.5' });
  });

  it('前缀在 netSessions 里登记过 → 拆成 requestId + sessionId', () => {
    const sessions = new Map([['S1', 'iframe']]);
    expect(splitNetEntryId('S1:1234.5', sessions)).toEqual({ requestId: '1234.5', sessionId: 'S1' });
  });

  it('前缀未登记（陈旧条目/异常形状）→ 不切，整串当 requestId', () => {
    const sessions = new Map([['S1', 'iframe']]);
    expect(splitNetEntryId('stale:7', sessions)).toEqual({ requestId: 'stale:7' });
    // 已登记的另一个 session 也不能误认：只按精确前缀命中
    expect(splitNetEntryId('S2:7', sessions)).toEqual({ requestId: 'S2:7' });
  });
});

describe('entryScope · 子 target 归属标注', () => {
  it('已登记子 target → sessionId + targetKind', () => {
    const sessions = new Map([['S1', 'worker']]);
    expect(entryScope(sessions, 'S1:9')).toEqual({ sessionId: 'S1', targetKind: 'worker' });
  });

  it('页面条目 / 未登记前缀 → 空归属（不误标成子 target）', () => {
    expect(entryScope(new Map(), '9')).toEqual({});
    expect(entryScope(new Map([['S1', 'worker']]), 'other:9')).toEqual({});
  });
});

describe('cdpRefOf · 取体路径反解（条目自身 sessionId，与 netSessions 无关）', () => {
  it('复合条目 → 原始 requestId + 自身 sessionId', () => {
    expect(cdpRefOf({ id: 'S1:42', sessionId: 'S1' })).toEqual({ requestId: '42', sessionId: 'S1' });
  });

  it('页面条目（无 sessionId）→ 只给 requestId', () => {
    expect(cdpRefOf({ id: '42' })).toEqual({ requestId: '42' });
  });

  it('detach 清空 netSessions 后仍正确（旧口径会失配，这正是要修的缺陷）', () => {
    const entry = { id: 'S1:42', sessionId: 'S1' };
    const liveSessions = new Map<string, string>(); // detach 后登记已清空
    // 对照：事件路径口径在 detach 后无法再解出复合 id（会整串发给页面会话）。
    expect(splitNetEntryId(entry.id, liveSessions)).toEqual({ requestId: 'S1:42' });
    // 取体路径只认条目自身 sessionId，detach 不影响。
    expect(cdpRefOf(entry)).toEqual({ requestId: '42', sessionId: 'S1' });
  });

  it('id 与 sessionId 前缀不自洽时保留原 id（不切掉有效字符）', () => {
    expect(cdpRefOf({ id: '42', sessionId: 'S1' })).toEqual({ requestId: '42', sessionId: 'S1' });
    expect(cdpRefOf({ id: 'S2:42', sessionId: 'S1' })).toEqual({ requestId: 'S2:42', sessionId: 'S1' });
  });
});
