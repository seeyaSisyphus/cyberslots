// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  emptyRailOpenSnapshot,
  forgetRailOpenSession,
  RAIL_OPEN_STORAGE_KEY,
  readRailOpen,
  serializeRailOpenSnapshot,
  setRailOpen,
} from '@shared/interactionState';
import {
  forgetMobileInteractionSession,
  initMobileInteractionStorageSync,
  reloadMobileInteractionStateFromStorage,
  resetMobileInteractionStateForTest,
  useMobileInteractionStateStore,
} from './interactionStateStore';

let stopSync: (() => void) | null = null;

function rail(hostId: string, sessionId: string, feature = 'plan'): boolean | undefined {
  return readRailOpen(useMobileInteractionStateStore.getState().railSnapshot, hostId, sessionId, feature);
}

beforeEach(() => {
  vi.restoreAllMocks();
  document.cookie = 'cyberlots_remote_v1=; Path=/; Max-Age=0';
  resetMobileInteractionStateForTest();
});

afterEach(() => {
  stopSync?.();
  stopSync = null;
  vi.restoreAllMocks();
  document.cookie = 'cyberlots_remote_v1=; Path=/; Max-Age=0';
  resetMobileInteractionStateForTest();
});

describe('mobile interactionStateStore host 与删除边界', () => {
  it('同一 sessionId 在不同 host 下互不影响，删除只清当前 host', () => {
    const store = useMobileInteractionStateStore.getState();
    store.setRailExpanded('host-a', 's1', 'plan', true);
    store.setRailExpanded('host-b', 's1', 'plan', false);

    expect(rail('host-a', 's1')).toBe(true);
    expect(rail('host-b', 's1')).toBe(false);
    forgetMobileInteractionSession('host-a', 's1');
    expect(rail('host-a', 's1')).toBeUndefined();
    expect(rail('host-b', 's1')).toBe(false);
  });

  it('写交互状态绝不清空 remote 凭据 Cookie（dualStorage P0 回归）', () => {
    document.cookie = 'cyberlots_remote_v1=token-fixture; Path=/; SameSite=Strict';
    const before = document.cookie;
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 's1', 'queue', false);
    expect(document.cookie).toBe(before);
  });

  it('读取异常可重试，恢复后合并旧数据与本次修改', () => {
    localStorage.setItem(RAIL_OPEN_STORAGE_KEY, '{"v":1,"h":{"host-a":{"old":{"plan":{"v":true,"t":1}}}}}');
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    reloadMobileInteractionStateFromStorage();
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 'new', 'queue', false);
    expect(setItem).not.toHaveBeenCalled();

    getItem.mockRestore();
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 'new', 'plan', true);
    expect(rail('host-a', 'old')).toBe(true);
    expect(rail('host-a', 'new', 'queue')).toBe(false);
    expect(rail('host-a', 'new', 'plan')).toBe(true);
  });

  it('未来版本只读，不回写降级数据', () => {
    const future = '{"v":99,"h":{}}';
    localStorage.setItem(RAIL_OPEN_STORAGE_KEY, future);
    reloadMobileInteractionStateFromStorage();
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 's1', 'plan', true);
    expect(localStorage.getItem(RAIL_OPEN_STORAGE_KEY)).toBe(future);
  });
});

describe('mobile interactionStateStore 多标签合并', () => {
  it('另一个标签写入不同会话时，两边条目都保留并回写合并快照', () => {
    stopSync = initMobileInteractionStorageSync();
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 's1', 'plan', true);
    const incoming = setRailOpen(emptyRailOpenSnapshot(), 'host-a', 's2', 'queue', false, Date.now() + 1000);
    const raw = serializeRailOpenSnapshot(incoming);
    localStorage.setItem(RAIL_OPEN_STORAGE_KEY, raw);

    window.dispatchEvent(new StorageEvent('storage', { key: RAIL_OPEN_STORAGE_KEY, newValue: raw }));
    expect(rail('host-a', 's1')).toBe(true);
    expect(rail('host-a', 's2', 'queue')).toBe(false);
    const persisted = localStorage.getItem(RAIL_OPEN_STORAGE_KEY) ?? '';
    expect(persisted).toContain('s1');
    expect(persisted).toContain('s2');
  });

  it('另一标签的删除墓碑不会被本标签旧快照复活；clear 直接权威清空', () => {
    stopSync = initMobileInteractionStorageSync();
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 's1', 'plan', true);
    const current = useMobileInteractionStateStore.getState().railSnapshot;
    const deleted = forgetRailOpenSession(current, 'host-a', 's1', Date.now() + 1000);
    const raw = serializeRailOpenSnapshot(deleted);
    localStorage.setItem(RAIL_OPEN_STORAGE_KEY, raw);
    window.dispatchEvent(new StorageEvent('storage', { key: RAIL_OPEN_STORAGE_KEY, newValue: raw }));
    expect(rail('host-a', 's1')).toBeUndefined();

    window.dispatchEvent(new StorageEvent('storage', { key: RAIL_OPEN_STORAGE_KEY, newValue: serializeRailOpenSnapshot(current) }));
    expect(rail('host-a', 's1')).toBeUndefined();

    window.dispatchEvent(new StorageEvent('storage', { key: RAIL_OPEN_STORAGE_KEY, newValue: null }));
    expect(useMobileInteractionStateStore.getState().railSnapshot.h).toEqual({});
  });

  it('迟到的旧 entry 不覆盖本标签更新', () => {
    stopSync = initMobileInteractionStorageSync();
    const now = vi.spyOn(Date, 'now').mockReturnValue(100);
    useMobileInteractionStateStore.getState().setRailExpanded('host-a', 's1', 'plan', true);
    const stale = setRailOpen(emptyRailOpenSnapshot(), 'host-a', 's1', 'plan', false, 50);
    window.dispatchEvent(new StorageEvent('storage', { key: RAIL_OPEN_STORAGE_KEY, newValue: serializeRailOpenSnapshot(stale) }));

    expect(rail('host-a', 's1')).toBe(true);
    now.mockRestore();
  });
});
