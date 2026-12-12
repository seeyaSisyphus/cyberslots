// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  copyInteractionSession,
  forgetInteractionSession,
  reconcileInteractionSessions,
  reloadInteractionStateFromStorage,
  resetInteractionStateForTest,
  useInteractionStateStore,
} from './interactionStateStore';
import { DESKTOP_INTERACTION_HOST, RAIL_OPEN_STORAGE_KEY, readRailOpen } from '@shared/interactionState';

function rail(sessionId: string, feature = 'plan'): boolean | undefined {
  return readRailOpen(useInteractionStateStore.getState().railSnapshot, DESKTOP_INTERACTION_HOST, sessionId, feature);
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetInteractionStateForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetInteractionStateForTest();
});

describe('interactionStateStore 统一派生与删除', () => {
  it('显式派生同时复制宽度与 Rail，之后互不影响；forget 两者一起清', () => {
    const store = useInteractionStateStore.getState();
    store.setSessionWidth('a', 960);
    store.setRailExpanded('a', 'plan', true);

    copyInteractionSession('a', 'b');
    expect(useInteractionStateStore.getState().sessionWidths.b).toBe(960);
    expect(rail('b')).toBe(true);

    useInteractionStateStore.getState().setSessionWidth('b', 640);
    useInteractionStateStore.getState().setRailExpanded('b', 'plan', false);
    expect(useInteractionStateStore.getState().sessionWidths.a).toBe(960);
    expect(rail('a')).toBe(true);

    forgetInteractionSession('b');
    expect(useInteractionStateStore.getState().sessionWidths.b).toBeUndefined();
    expect(rail('b')).toBeUndefined();
    expect(useInteractionStateStore.getState().sessionWidths.a).toBe(960);
    expect(rail('a')).toBe(true);
  });

  it('过期完整列表不能删除请求之后派生的宽度或 Rail', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(100);
    useInteractionStateStore.getState().setSessionWidth('old', 900);
    useInteractionStateStore.getState().setRailExpanded('old', 'plan', true);
    useInteractionStateStore.getState().setSessionWidth('source', 800);
    useInteractionStateStore.getState().setRailExpanded('source', 'queue', false);

    now.mockReturnValue(200);
    copyInteractionSession('source', 'fresh');
    reconcileInteractionSessions([], 150);

    expect(useInteractionStateStore.getState().sessionWidths.old).toBeUndefined();
    expect(rail('old')).toBeUndefined();
    expect(useInteractionStateStore.getState().sessionWidths.fresh).toBe(800);
    expect(rail('fresh', 'queue')).toBe(false);
  });
});

describe('interactionStateStore Rail 存储故障边界', () => {
  it('损坏原文留证后从默认值恢复，不触发崩溃', () => {
    localStorage.setItem(RAIL_OPEN_STORAGE_KEY, '{bad');
    reloadInteractionStateFromStorage();

    expect(rail('a')).toBeUndefined();
    expect(localStorage.getItem(`${RAIL_OPEN_STORAGE_KEY}.corrupt`)).toBe('{bad');
    useInteractionStateStore.getState().setRailExpanded('a', 'plan', true);
    expect(rail('a')).toBe(true);
  });

  it('读异常期间即使内存为空也记录删除墓碑，恢复后不复活', () => {
    localStorage.setItem(RAIL_OPEN_STORAGE_KEY, '{"v":1,"h":{"desktop":{"victim":{"plan":{"v":true,"t":1}}}}}');
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    reloadInteractionStateFromStorage();
    expect(useInteractionStateStore.getState().railSnapshot.h.desktop).toBeUndefined();

    forgetInteractionSession('victim');
    getItem.mockRestore();
    useInteractionStateStore.getState().setRailExpanded('other', 'plan', true);
    expect(rail('victim')).toBeUndefined();
    expect(rail('other')).toBe(true);
    expect(localStorage.getItem(RAIL_OPEN_STORAGE_KEY)).toContain('"d"');
  });

  it('未来版本只读，用户本次操作仅留内存且绝不回写旧代码不认识的数据', () => {
    const future = '{"v":2,"h":{"desktop":{"s2":{"future":{"v":true,"t":1}}}}}';
    localStorage.setItem(RAIL_OPEN_STORAGE_KEY, future);
    reloadInteractionStateFromStorage();

    useInteractionStateStore.getState().setRailExpanded('a', 'plan', true);
    expect(rail('a')).toBe(true);
    expect(localStorage.getItem(RAIL_OPEN_STORAGE_KEY)).toBe(future);
  });

  it('读取抛错时不写盘；恢复后合并旧数据与本次内存修改', () => {
    localStorage.setItem(RAIL_OPEN_STORAGE_KEY, '{"v":1,"h":{"desktop":{"old":{"plan":{"v":true,"t":1}}}}}');
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    reloadInteractionStateFromStorage();
    useInteractionStateStore.getState().setRailExpanded('new', 'queue', false);
    expect(setItem).not.toHaveBeenCalled();

    getItem.mockRestore();
    useInteractionStateStore.getState().setRailExpanded('new', 'plan', true);
    expect(rail('old')).toBe(true);
    expect(rail('new', 'queue')).toBe(false);
    expect(rail('new', 'plan')).toBe(true);
  });
});
