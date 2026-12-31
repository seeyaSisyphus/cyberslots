// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CHANGES_WIDTH_DEFAULT,
  NET_BUCKETS,
  RACE_BATTLE_REPORT_PREFS_DEFAULT,
  UI_PREFERENCE_KEYS,
} from '@shared/uiPreferences';
import { NET_BUCKETS as WEB_DEBUG_NET_BUCKETS } from '../components/webDebugNetFilter';
import { CHANGES_MINI_DEF } from '../components/workspace/panelPaneWidths';
import {
  getUiPreferenceVersion,
  readUiPreference,
  removeUiPreference,
  resetUiPreferenceStoreForTest,
  subscribeUiPreference,
  writeUiPreference,
} from './uiPreferenceStore';

const K = UI_PREFERENCE_KEYS;

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetUiPreferenceStoreForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetUiPreferenceStoreForTest();
  localStorage.clear();
});

describe('桌面 uiPreferenceStore 默认值', () => {
  it('空存储返回原默认（抽屉高度默认留给组件）', () => {
    expect(NET_BUCKETS).toEqual(WEB_DEBUG_NET_BUCKETS);
    expect(CHANGES_WIDTH_DEFAULT).toBe(CHANGES_MINI_DEF);
    expect(readUiPreference('sidebarWidth')).toBe(256);
    expect(readUiPreference('sidebarCollapsed')).toBe(false);
    expect(readUiPreference('diffLayout')).toBe('inline');
    expect(readUiPreference('changesWidthPreview')).toBe(240);
    expect(readUiPreference('webDebugDrawerHeight')).toBeNull();
    expect(readUiPreference('webDownloadDrawerHeight')).toBeNull();
    expect(readUiPreference('webDebugTypes')).toEqual([]);
    expect(readUiPreference('webDebugHidePreflight')).toBe(false);
    expect(readUiPreference('webDebugPreserve')).toBe(false);
    expect(readUiPreference('webShowBookmarks')).toBe(true);
    expect(readUiPreference('collapsedWorkspaces')).toEqual({});
    expect(readUiPreference('collapsedProjects')).toEqual({});
    expect(readUiPreference('wsCollapsed')).toBe(false);
    expect(readUiPreference('projCollapsed')).toBe(false);
    expect(readUiPreference('sidebarHideEmptyGroups')).toBe(true);
    expect(readUiPreference('raceBattleReportPrefs')).toEqual(RACE_BATTLE_REPORT_PREFS_DEFAULT);
  });
});

describe('桌面 uiPreferenceStore 解析保持旧口径', () => {
  it('侧栏宽度只认正有限数，不做窗口夹紧', () => {
    localStorage.setItem(K.sidebarWidth, '321');
    expect(readUiPreference('sidebarWidth')).toBe(321);
    for (const raw of ['0', '-4', 'abc', '']) {
      localStorage.setItem(K.sidebarWidth, raw);
      expect(readUiPreference('sidebarWidth')).toBe(256);
    }
  });

  it('侧栏折叠/工作区折叠/调试开关只有 1 为真', () => {
    for (const key of ['sidebarCollapsed', 'wsCollapsed', 'projCollapsed'] as const) {
      localStorage.setItem(K[key], '1');
      expect(readUiPreference(key)).toBe(true);
      for (const raw of ['0', 'true', '']) {
        localStorage.setItem(K[key], raw);
        expect(readUiPreference(key)).toBe(false);
      }
    }
    localStorage.setItem(K.webDebugHidePreflight, '1');
    expect(readUiPreference('webDebugHidePreflight')).toBe(true);
    localStorage.setItem(K.webDebugPreserve, '1');
    expect(readUiPreference('webDebugPreserve')).toBe(true);
  });

  it('隐藏空组默认开、只有 0 关；书签默认开、只有 1 开', () => {
    localStorage.setItem(K.sidebarHideEmptyGroups, '0');
    expect(readUiPreference('sidebarHideEmptyGroups')).toBe(false);
    for (const raw of ['1', 'x', '']) {
      localStorage.setItem(K.sidebarHideEmptyGroups, raw);
      expect(readUiPreference('sidebarHideEmptyGroups')).toBe(true);
    }
    for (const raw of [null, '1']) {
      if (raw === null) localStorage.removeItem(K.webShowBookmarks);
      else localStorage.setItem(K.webShowBookmarks, raw);
      expect(readUiPreference('webShowBookmarks')).toBe(true);
    }
    for (const raw of ['0', 'x']) {
      localStorage.setItem(K.webShowBookmarks, raw);
      expect(readUiPreference('webShowBookmarks')).toBe(false);
    }
  });

  it('Diff 布局与变更列表宽度保持旧解析', () => {
    localStorage.setItem(K.diffLayout, 'stack');
    expect(readUiPreference('diffLayout')).toBe('stack');
    localStorage.setItem(K.diffLayout, 'side');
    expect(readUiPreference('diffLayout')).toBe('side');
    localStorage.setItem(K.diffLayout, 'split');
    expect(readUiPreference('diffLayout')).toBe('inline');

    localStorage.setItem(K.changesWidthPreview, '240.9');
    expect(readUiPreference('changesWidthPreview')).toBe(240);
    localStorage.setItem(K.changesWidthPreview, '300');
    expect(readUiPreference('changesWidthPreview')).toBe(300);
    localStorage.setItem(K.changesWidthPreview, 'oops');
    expect(readUiPreference('changesWidthPreview')).toBe(240);
  });

  it('抽屉高度存数字、非法回落 null', () => {
    localStorage.setItem(K.webDebugDrawerHeight, '320');
    localStorage.setItem(K.webDownloadDrawerHeight, '240');
    expect(readUiPreference('webDebugDrawerHeight')).toBe(320);
    expect(readUiPreference('webDownloadDrawerHeight')).toBe(240);
    localStorage.setItem(K.webDebugDrawerHeight, 'abc');
    localStorage.setItem(K.webDownloadDrawerHeight, '');
    expect(readUiPreference('webDebugDrawerHeight')).toBeNull();
    expect(readUiPreference('webDownloadDrawerHeight')).toBeNull();
  });

  it('网络类型只认白名单、损坏回落空集', () => {
    localStorage.setItem(K.webDebugTypes, '[["xhr","xhr","nope","ws"]]');
    expect(readUiPreference('webDebugTypes')).toEqual([]);
    localStorage.setItem(K.webDebugTypes, '["xhr","xhr","nope","ws",3]');
    expect(readUiPreference('webDebugTypes')).toEqual(['xhr', 'ws']);
    localStorage.setItem(K.webDebugTypes, '{bad');
    expect(readUiPreference('webDebugTypes')).toEqual([]);
  });

  it('折叠 map 按 truthiness 归一，损坏/非对象回落空表', () => {
    localStorage.setItem(K.collapsedWorkspaces, '{"a":1,"b":0}');
    expect(readUiPreference('collapsedWorkspaces')).toEqual({ a: true, b: false });
    localStorage.setItem(K.collapsedProjects, '{"p":1}');
    expect(readUiPreference('collapsedProjects')).toEqual({ p: true });
    localStorage.setItem(K.collapsedProjects, '[]');
    expect(readUiPreference('collapsedProjects')).toEqual({});
    localStorage.setItem(K.collapsedWorkspaces, '{bad');
    expect(readUiPreference('collapsedWorkspaces')).toEqual({});
  });
});

describe('桌面 uiPreferenceStore 写入编码', () => {
  it('标量按旧编码落盘', () => {
    writeUiPreference('sidebarWidth', 300);
    writeUiPreference('sidebarCollapsed', true);
    writeUiPreference('sidebarCollapsed', false);
    writeUiPreference('diffLayout', 'stack');
    writeUiPreference('changesWidthPreview', 350);
    writeUiPreference('webDebugDrawerHeight', 360);
    writeUiPreference('webDebugHidePreflight', true);
    writeUiPreference('webShowBookmarks', false);
    writeUiPreference('wsCollapsed', true);
    writeUiPreference('sidebarHideEmptyGroups', false);

    expect(localStorage.getItem(K.sidebarWidth)).toBe('300');
    expect(localStorage.getItem(K.sidebarCollapsed)).toBe('0');
    expect(localStorage.getItem(K.diffLayout)).toBe('stack');
    expect(localStorage.getItem(K.changesWidthPreview)).toBe('350');
    expect(localStorage.getItem(K.webDebugDrawerHeight)).toBe('360');
    expect(localStorage.getItem(K.webDebugHidePreflight)).toBe('1');
    expect(localStorage.getItem(K.webShowBookmarks)).toBe('0');
    expect(localStorage.getItem(K.wsCollapsed)).toBe('1');
    expect(localStorage.getItem(K.sidebarHideEmptyGroups)).toBe('0');
  });

  it('map 与网络类型按 JSON 落盘，空类型数组删 key', () => {
    writeUiPreference('collapsedWorkspaces', { a: true, b: false });
    expect(localStorage.getItem(K.collapsedWorkspaces)).toBe('{"a":true,"b":false}');

    writeUiPreference('webDebugTypes', ['xhr', 'ws']);
    expect(localStorage.getItem(K.webDebugTypes)).toBe('["xhr","ws"]');
    writeUiPreference('webDebugTypes', []);
    expect(localStorage.getItem(K.webDebugTypes)).toBeNull();
    expect(readUiPreference('webDebugTypes')).toEqual([]);
  });

  it('写失败保留内存可读值，reset 后回到默认', () => {
    localStorage.setItem(K.sidebarCollapsed, '0');
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    writeUiPreference('sidebarCollapsed', true);
    writeUiPreference('collapsedProjects', { p: true });
    expect(readUiPreference('sidebarCollapsed')).toBe(true);
    expect(readUiPreference('collapsedProjects')).toEqual({ p: true });
    setItem.mockRestore();
    expect(localStorage.getItem(K.sidebarCollapsed)).toBe('0');
    expect(localStorage.getItem(K.collapsedProjects)).toBeNull();

    resetUiPreferenceStoreForTest();
    expect(readUiPreference('sidebarCollapsed')).toBe(false);
    expect(readUiPreference('collapsedProjects')).toEqual({});
  });

  it('读失败时挂载恢复写不遮旧值，用户显式修改保留并可恢复落盘', () => {
    localStorage.setItem(K.diffLayout, 'side');
    let blocked = true;
    const originalGetItem = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      if (blocked) throw new Error('read blocked');
      return originalGetItem.call(localStorage, K.diffLayout);
    });
    writeUiPreference('diffLayout', 'inline', { preserveOnFailure: false });
    blocked = false;
    expect(readUiPreference('diffLayout')).toBe('side');

    blocked = true;
    writeUiPreference('diffLayout', 'stack');
    expect(readUiPreference('diffLayout')).toBe('stack');
    blocked = false;
    expect(localStorage.getItem(K.diffLayout)).toBe('side');

    writeUiPreference('diffLayout', 'stack');
    expect(localStorage.getItem(K.diffLayout)).toBe('stack');
    expect(readUiPreference('diffLayout')).toBe('stack');
  });

  it('remove 清 key 与 override，之后回默认', () => {
    writeUiPreference('diffLayout', 'side');
    removeUiPreference('diffLayout');
    expect(localStorage.getItem(K.diffLayout)).toBeNull();
    expect(readUiPreference('diffLayout')).toBe('inline');
  });

  it('赛马战报偏好持久化与订阅通知（含写失败内存回读与重置递增）', () => {
    const events: number[] = [];
    const unsub = subscribeUiPreference('raceBattleReportPrefs', () => {
      events.push(getUiPreferenceVersion('raceBattleReportPrefs'));
    });
    const next = {
      ...RACE_BATTLE_REPORT_PREFS_DEFAULT,
      style: 'editorial' as const,
      theme: 'editorial-light' as const,
      currency: 'cny' as const,
      hideCost: true,
      showQr: true,
    };
    writeUiPreference('raceBattleReportPrefs', next);
    expect(JSON.parse(localStorage.getItem(K.raceBattleReportPrefs) ?? '{}')).toEqual(next);
    expect(readUiPreference('raceBattleReportPrefs')).toEqual(next);
    expect(events).toHaveLength(1);

    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    const fallback = { ...next, format: 'markdown' as const };
    writeUiPreference('raceBattleReportPrefs', fallback);
    expect(readUiPreference('raceBattleReportPrefs')).toEqual(fallback);
    expect(events).toHaveLength(2);
    setItem.mockRestore();

    removeUiPreference('raceBattleReportPrefs');
    expect(readUiPreference('raceBattleReportPrefs')).toEqual(RACE_BATTLE_REPORT_PREFS_DEFAULT);
    expect(events).toHaveLength(3);

    const verBeforeReset = getUiPreferenceVersion('raceBattleReportPrefs');
    resetUiPreferenceStoreForTest();
    expect(getUiPreferenceVersion('raceBattleReportPrefs')).toBeGreaterThan(verBeforeReset);
    unsub();
  });
});
