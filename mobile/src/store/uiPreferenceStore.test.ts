// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MOBILE_ARCHIVE_COLLAPSED_KEY,
  MOBILE_ARCHIVE_COLLAPSED_V1_KEY,
  MOBILE_ARCHIVE_GROUP_BY_PROJECT_KEY,
  MOBILE_HOME_COLLAPSED_PROJECTS_KEY,
  MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY,
  MOBILE_HOME_GROUP_BY_PROJECT_KEY,
  MOBILE_HOME_GROUP_STEPS_KEY,
  MOBILE_HOME_GROUP_STEPS_V1_KEY,
  MOBILE_HOME_HIDE_EMPTY_GROUPS_KEY,
  MOBILE_HOME_SORT_KEY,
  RACE_BATTLE_REPORT_PREFS_DEFAULT,
  RACE_BATTLE_REPORT_PREFS_KEY,
} from '@shared/uiPreferences';
import {
  getMobileRaceBattleReportPrefsVersion,
  readMobileArchiveCollapsed,
  readMobileArchiveGroupByProject,
  readMobileHomeCollapsed,
  readMobileHomeGroupByProject,
  readMobileHomeGroupSteps,
  readMobileHomeHideEmptyGroups,
  readMobileHomeSort,
  readMobileRaceBattleReportPrefs,
  resetMobileUiPreferencesForTest,
  subscribeMobileRaceBattleReportPrefs,
  writeMobileArchiveCollapsed,
  writeMobileArchiveGroupByProject,
  writeMobileHomeCollapsed,
  writeMobileHomeGroupByProject,
  writeMobileHomeGroupSteps,
  writeMobileHomeHideEmptyGroups,
  writeMobileHomeSort,
  writeMobileRaceBattleReportPrefs,
} from './uiPreferenceStore';

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  resetMobileUiPreferencesForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetMobileUiPreferencesForTest();
  localStorage.clear();
});

describe('移动 uiPreferenceStore 设备级选项', () => {
  it('默认 sort=status、三个分组开关默认开', () => {
    expect(readMobileHomeSort()).toBe('status');
    expect(readMobileHomeGroupByProject()).toBe(true);
    expect(readMobileHomeHideEmptyGroups()).toBe(true);
    expect(readMobileArchiveGroupByProject()).toBe(true);
  });

  it('非法 sort 回落 status；布尔只有 0 关', () => {
    localStorage.setItem(MOBILE_HOME_SORT_KEY, 'title');
    expect(readMobileHomeSort()).toBe('status');
    localStorage.setItem(MOBILE_HOME_SORT_KEY, 'updated');
    expect(readMobileHomeSort()).toBe('updated');

    for (const key of [
      MOBILE_HOME_GROUP_BY_PROJECT_KEY,
      MOBILE_HOME_HIDE_EMPTY_GROUPS_KEY,
      MOBILE_ARCHIVE_GROUP_BY_PROJECT_KEY,
    ]) {
      localStorage.setItem(key, '0');
    }
    expect(readMobileHomeGroupByProject()).toBe(false);
    expect(readMobileHomeHideEmptyGroups()).toBe(false);
    expect(readMobileArchiveGroupByProject()).toBe(false);

    for (const key of [
      MOBILE_HOME_GROUP_BY_PROJECT_KEY,
      MOBILE_HOME_HIDE_EMPTY_GROUPS_KEY,
      MOBILE_ARCHIVE_GROUP_BY_PROJECT_KEY,
    ]) {
      localStorage.setItem(key, 'x');
    }
    expect(readMobileHomeGroupByProject()).toBe(true);
    expect(readMobileHomeHideEmptyGroups()).toBe(true);
    expect(readMobileArchiveGroupByProject()).toBe(true);
  });

  it('写入保持原 key/编码，写失败内存可读回', () => {
    writeMobileHomeSort('created');
    writeMobileHomeGroupByProject(false);
    writeMobileHomeHideEmptyGroups(false);
    writeMobileArchiveGroupByProject(false);
    expect(localStorage.getItem(MOBILE_HOME_SORT_KEY)).toBe('created');
    expect(localStorage.getItem(MOBILE_HOME_GROUP_BY_PROJECT_KEY)).toBe('0');
    expect(localStorage.getItem(MOBILE_HOME_HIDE_EMPTY_GROUPS_KEY)).toBe('0');
    expect(localStorage.getItem(MOBILE_ARCHIVE_GROUP_BY_PROJECT_KEY)).toBe('0');

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    writeMobileHomeSort('updated');
    writeMobileHomeGroupByProject(true);
    expect(readMobileHomeSort()).toBe('updated');
    expect(readMobileHomeGroupByProject()).toBe(true);
    expect(readMobileHomeHideEmptyGroups()).toBe(false);
  });

  it('设备级标量读失败也不被挂载默认值覆盖', () => {
    localStorage.setItem(MOBILE_HOME_SORT_KEY, 'updated');
    let blocked = true;
    const originalGetItem = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      if (blocked) throw new Error('read blocked');
      return originalGetItem.call(localStorage, MOBILE_HOME_SORT_KEY);
    });
    writeMobileHomeSort('status', { preserveOnFailure: false });
    blocked = false;
    expect(readMobileHomeSort()).toBe('updated');

    blocked = true;
    writeMobileHomeSort('created');
    expect(readMobileHomeSort()).toBe('created');
    blocked = false;
    expect(localStorage.getItem(MOBILE_HOME_SORT_KEY)).toBe('updated');
    writeMobileHomeSort('created');
    expect(localStorage.getItem(MOBILE_HOME_SORT_KEY)).toBe('created');
  });
});

describe('移动 uiPreferenceStore host map 回退与隔离', () => {
  it('新 key 缺失时旧 map 归属当前 host；首次写入生成 v1 且旧键冻结', () => {
    localStorage.setItem(MOBILE_HOME_COLLAPSED_PROJECTS_KEY, '{"g1":1,"g2":0}');
    expect(readMobileHomeCollapsed('host-a')).toEqual({ g1: true, g2: false });

    writeMobileHomeCollapsed('host-a', { g1: false, g3: true });
    const persisted = JSON.parse(localStorage.getItem(MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY) ?? 'null');
    expect(persisted).toEqual({ v: 1, h: { 'host-a': { g1: false, g3: true } } });
    expect(localStorage.getItem(MOBILE_HOME_COLLAPSED_PROJECTS_KEY)).toBe('{"g1":1,"g2":0}');
    expect(readMobileHomeCollapsed('host-a')).toEqual({ g1: false, g3: true });
  });

  it('新 key 存在后不再回退旧键，两个 host 互不串', () => {
    localStorage.setItem(MOBILE_HOME_COLLAPSED_PROJECTS_KEY, '{"legacy":1}');
    writeMobileHomeCollapsed('host-a', { a: true });
    expect(readMobileHomeCollapsed('host-b')).toEqual({});

    writeMobileHomeCollapsed('host-b', { b: true });
    expect(readMobileHomeCollapsed('host-a')).toEqual({ a: true });
    expect(readMobileHomeCollapsed('host-b')).toEqual({ b: true });
  });

  it('聊天位置组空串 key 经 envelope 原样回读', () => {
    writeMobileHomeCollapsed('host-a', { '': true, g1: false });
    expect(readMobileHomeCollapsed('host-a')).toEqual({ '': true, g1: false });
  });

  it('空 hostId 写入 unpaired，不污染其它 host', () => {
    writeMobileHomeCollapsed('', { u: true });
    writeMobileHomeCollapsed('host-a', { a: true });
    const persisted = JSON.parse(localStorage.getItem(MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY) ?? 'null');
    expect(persisted.h).toEqual({ unpaired: { u: true }, 'host-a': { a: true } });
    expect(readMobileHomeCollapsed('')).toEqual({ u: true });
    expect(readMobileHomeCollapsed('host-a')).toEqual({ a: true });
  });

  it('损坏 envelope 读空、写时重建 v1；future version 只读', () => {
    localStorage.setItem(MOBILE_HOME_COLLAPSED_PROJECTS_KEY, '{"legacy":1}');
    localStorage.setItem(MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY, '{bad');
    expect(readMobileHomeCollapsed('host-a')).toEqual({});
    writeMobileHomeCollapsed('host-a', { a: true });
    expect(readMobileHomeCollapsed('host-a')).toEqual({ a: true });

    const future = '{"v":2,"h":{"host-a":{"a":false}}}';
    localStorage.setItem(MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY, future);
    expect(readMobileHomeCollapsed('host-a')).toEqual({});
    writeMobileHomeCollapsed('host-a', { a: true });
    expect(localStorage.getItem(MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY)).toBe(future);
    expect(readMobileHomeCollapsed('host-a')).toEqual({ a: true });
  });

  it('写失败 override 按 host 可读，不串另一 host', () => {
    writeMobileHomeCollapsed('host-a', { a: true });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    writeMobileHomeCollapsed('host-b', { b: true });
    expect(readMobileHomeCollapsed('host-b')).toEqual({ b: true });
    expect(readMobileHomeCollapsed('host-a')).toEqual({ a: true });
  });

  it('读失败时挂载恢复写不遮旧 host，用户显式修改保留并可恢复落盘', () => {
    writeMobileHomeCollapsed('host-a', { old: true });
    let blocked = true;
    const originalGetItem = Storage.prototype.getItem;
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      if (blocked) throw new Error('read blocked');
      return originalGetItem.call(localStorage, MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY);
    });
    writeMobileHomeCollapsed('host-a', {}, { preserveOnFailure: false });
    blocked = false;
    expect(readMobileHomeCollapsed('host-a')).toEqual({ old: true });

    blocked = true;
    writeMobileHomeCollapsed('host-a', { fresh: true });
    expect(readMobileHomeCollapsed('host-a')).toEqual({ fresh: true });
    blocked = false;
    expect(readMobileHomeCollapsed('host-a')).toEqual({ fresh: true });
    expect(localStorage.getItem(MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY)).toContain('old');

    writeMobileHomeCollapsed('host-a', { fresh: true });
    expect(localStorage.getItem(MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY)).toContain('fresh');
  });

  it('groupSteps 旧值 clamp、丢非法、保留最后 200，且与折叠 map 分离', () => {
    localStorage.setItem(
      MOBILE_HOME_GROUP_STEPS_KEY,
      '{"a":-2,"b":9,"c":1.9,"d":"2","e":null,"f":2}',
    );
    expect(readMobileHomeGroupSteps('host-a')).toEqual({ a: 0, b: 3, c: 1, f: 2 });

    const many = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`k${i}`, 9]));
    writeMobileHomeGroupSteps('host-a', many);
    const v1Envelope = JSON.parse(localStorage.getItem(MOBILE_HOME_GROUP_STEPS_V1_KEY) ?? 'null');
    expect(v1Envelope).toMatchObject({ v: 1 });
    expect(localStorage.getItem(MOBILE_HOME_GROUP_STEPS_KEY)).toBe(
      '{"a":-2,"b":9,"c":1.9,"d":"2","e":null,"f":2}',
    );
    const steps = readMobileHomeGroupSteps('host-a');
    expect(Object.keys(steps)).toHaveLength(200);
    expect(steps.k4).toBeUndefined();
    expect(steps.k5).toBe(3);
    expect(steps.k204).toBe(3);

    writeMobileHomeCollapsed('host-a', { collapsed: true });
    expect(readMobileHomeCollapsed('host-a')).toEqual({ collapsed: true });
    expect(Object.keys(readMobileHomeGroupSteps('host-a'))).toHaveLength(200);
  });

  it('归档折叠独立 host envelope，不与首页串', () => {
    localStorage.setItem(MOBILE_ARCHIVE_COLLAPSED_KEY, '{"arch":1}');
    expect(readMobileArchiveCollapsed('host-a')).toEqual({ arch: true });
    writeMobileArchiveCollapsed('host-a', { arch: false });
    expect(readMobileArchiveCollapsed('host-a')).toEqual({ arch: false });
    expect(readMobileHomeCollapsed('host-a')).toEqual({});
    expect(localStorage.getItem(MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY)).toBeNull();
    expect(localStorage.getItem(MOBILE_ARCHIVE_COLLAPSED_V1_KEY)).not.toBeNull();
  });

  it('reset 清新旧 key 与 override', () => {
    writeMobileHomeCollapsed('host-a', { a: true });
    writeMobileHomeGroupSteps('host-a', { g: 2 });
    localStorage.setItem(MOBILE_HOME_GROUP_STEPS_KEY, '{"g":2}');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    writeMobileHomeGroupSteps('host-a', { g: 1 });
    expect(readMobileHomeGroupSteps('host-a')).toEqual({ g: 1 });

    resetMobileUiPreferencesForTest();
    expect(localStorage.getItem(MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY)).toBeNull();
    expect(localStorage.getItem(MOBILE_HOME_GROUP_STEPS_V1_KEY)).toBeNull();
    expect(localStorage.getItem(MOBILE_HOME_GROUP_STEPS_KEY)).toBeNull();
    expect(readMobileHomeCollapsed('host-a')).toEqual({});
    expect(readMobileHomeGroupSteps('host-a')).toEqual({});
    expect(readMobileHomeSort()).toBe('status');
  });

  it('赛马战报偏好复用 cs.ui.raceBattleReport.v1，支持订阅通知与写失败内存回读', () => {
    const events: number[] = [];
    const unsub = subscribeMobileRaceBattleReportPrefs(() => {
      events.push(getMobileRaceBattleReportPrefsVersion());
    });
    expect(readMobileRaceBattleReportPrefs()).toEqual(RACE_BATTLE_REPORT_PREFS_DEFAULT);

    const next = {
      ...RACE_BATTLE_REPORT_PREFS_DEFAULT,
      style: 'editorial' as const,
      theme: 'pure-studio' as const,
      hideCost: true,
    };
    writeMobileRaceBattleReportPrefs(next);
    expect(JSON.parse(localStorage.getItem(RACE_BATTLE_REPORT_PREFS_KEY) ?? '{}')).toEqual(next);
    expect(readMobileRaceBattleReportPrefs()).toEqual(next);
    expect(events).toHaveLength(1);

    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    const fallback = { ...next, format: 'markdown' as const };
    writeMobileRaceBattleReportPrefs(fallback);
    expect(readMobileRaceBattleReportPrefs()).toEqual(fallback);
    expect(events).toHaveLength(2);
    setItem.mockRestore();

    const verBeforeReset = getMobileRaceBattleReportPrefsVersion();
    resetMobileUiPreferencesForTest();
    expect(localStorage.getItem(RACE_BATTLE_REPORT_PREFS_KEY)).toBeNull();
    expect(readMobileRaceBattleReportPrefs()).toEqual(RACE_BATTLE_REPORT_PREFS_DEFAULT);
    expect(getMobileRaceBattleReportPrefsVersion()).toBeGreaterThan(verBeforeReset);
    unsub();
  });
});
