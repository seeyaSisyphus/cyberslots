/**
 * webLru 判据单测 —— 纯函数、无 electron 依赖。
 *
 * 覆盖两条安全线：keepAlive 永不被 LRU 选中、含 keepAlive 的组不被整组销毁。
 * 每条断言都配反例（能红）：改坏 keepAlive 过滤/组保护，用例必须变红。
 */

import { describe, expect, it } from 'vitest';

import { pickLruVictim, shouldEvictGroup, type LruTab } from './webLru';

function tab(over: Partial<LruTab> & { id: string }): LruTab {
  return {
    frozen: false,
    owner: 'user',
    keepAlive: false,
    lastActiveAt: 0,
    ...over,
  };
}

describe('pickLruVictim', () => {
  it('存活数未超限 → 不选任何受害', () => {
    const tabs = [tab({ id: 'a' }), tab({ id: 'b' })];
    expect(pickLruVictim(tabs, 3, 'a')).toBeNull();
  });

  it('超限 → 选最久未活动的非活动 tab', () => {
    const tabs = [
      tab({ id: 'active', lastActiveAt: 100 }),
      tab({ id: 'old', lastActiveAt: 10 }),
      tab({ id: 'new', lastActiveAt: 50 }),
    ];
    // limit=2，存活 3 个超限；active 排除，剩 old/new，old 最久
    expect(pickLruVictim(tabs, 2, 'active')?.id).toBe('old');
  });

  it('keepAlive tab 永不被选（默认保活语义）', () => {
    const tabs = [
      tab({ id: 'active', lastActiveAt: 100 }),
      tab({ id: 'kept', lastActiveAt: 1, keepAlive: true }), // 最久但保活
      tab({ id: 'cold', lastActiveAt: 5 }), // 未保活，才是受害者
    ];
    expect(pickLruVictim(tabs, 2, 'active')?.id).toBe('cold');
  });

  it('全部非活动 tab 都保活 → 不冻任何（宁可超限）', () => {
    const tabs = [
      tab({ id: 'active', lastActiveAt: 100 }),
      tab({ id: 'k1', lastActiveAt: 1, keepAlive: true }),
      tab({ id: 'k2', lastActiveAt: 2, keepAlive: true }),
    ];
    expect(pickLruVictim(tabs, 1, 'active')).toBeNull();
  });

  it('活动 tab 不被选（即使最久未活动）', () => {
    const tabs = [
      tab({ id: 'active', lastActiveAt: 0 }),
      tab({ id: 'other', lastActiveAt: 99 }),
    ];
    expect(pickLruVictim(tabs, 1, 'active')?.id).toBe('other');
  });

  it('agent tab 不参与用户 tab 的 LRU', () => {
    const tabs = [
      tab({ id: 'active', lastActiveAt: 100 }),
      tab({ id: 'agent1', owner: 'agent', lastActiveAt: 1 }),
      tab({ id: 'u1', lastActiveAt: 5 }),
    ];
    // agent 不计入存活；存活 user = active + u1 = 2，limit=1 → 选 u1
    expect(pickLruVictim(tabs, 1, 'active')?.id).toBe('u1');
  });

  it('已冻结的 tab 不重复计入存活', () => {
    const tabs = [
      tab({ id: 'active', lastActiveAt: 100 }),
      tab({ id: 'froz', frozen: true, lastActiveAt: 1 }),
    ];
    // 存活仅 active=1，limit=1 不超限
    expect(pickLruVictim(tabs, 1, 'active')).toBeNull();
  });
});

describe('shouldEvictGroup', () => {
  it('组内有 keepAlive tab → 受保护，不可整组销毁', () => {
    expect(shouldEvictGroup([tab({ id: 'a' }), tab({ id: 'b', keepAlive: true })])).toBe(false);
  });

  it('组内无 keepAlive tab → 可回收', () => {
    expect(shouldEvictGroup([tab({ id: 'a' }), tab({ id: 'b' })])).toBe(true);
  });

  it('空组 → 可回收（无保护对象）', () => {
    expect(shouldEvictGroup([])).toBe(true);
  });

  it('含存活（非冻结）agent tab 的组 → 受保护，不可被跨会话 LRU 连组销毁（含重启恢复的冻结用户页场景）', () => {
    expect(shouldEvictGroup([tab({ id: 'ag', owner: 'agent', keepAlive: false })])).toBe(false);
    expect(
      shouldEvictGroup([
        tab({ id: 'restored-user', owner: 'user', frozen: true, keepAlive: false }),
        tab({ id: 'ag', owner: 'agent', frozen: false, keepAlive: false }),
      ]),
    ).toBe(false);
  });

  it('agent tab 已冻结或已回收（仅剩非保活/冻结用户页）→ 失去保护可回收', () => {
    expect(
      shouldEvictGroup([tab({ id: 'ag-frozen', owner: 'agent', frozen: true, keepAlive: false })]),
    ).toBe(true);
    expect(
      shouldEvictGroup([tab({ id: 'restored-user', owner: 'user', frozen: true, keepAlive: false })]),
    ).toBe(true);
  });
});
