import { describe, expect, it } from 'vitest';

import {
  CHANGES_WIDTH_DEFAULT,
  MOBILE_ARCHIVE_COLLAPSED_KEY,
  MOBILE_ARCHIVE_COLLAPSED_V1_KEY,
  MOBILE_HOME_COLLAPSED_PROJECTS_KEY,
  MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY,
  MOBILE_HOME_GROUP_STEPS_KEY,
  MOBILE_HOME_GROUP_STEPS_V1_KEY,
  RACE_BATTLE_REPORT_PREFS_DEFAULT,
  RACE_BATTLE_REPORT_PREFS_KEY,
  RACE_BATTLE_REPORT_THEMES,
  SIDEBAR_WIDTH_DEFAULT,
  UI_PREFERENCE_DEFAULTS,
  UI_PREFERENCE_KEYS,
  decodeBooleanMap,
  decodeDiffLayout,
  decodeDisabledFlag,
  decodeEnabledFlag,
  decodeGroupSteps,
  decodeHomeSort,
  decodeInteger,
  decodeNetBuckets,
  decodePositiveNumber,
  decodeRaceBattleReportPrefs,
  emptyHostMapEnvelope,
  encodeBooleanMap,
  encodeFlag,
  encodeNetBuckets,
  encodeRaceBattleReportPrefs,
  hostKeyOf,
  normalizeBooleanMap,
  normalizeGroupSteps,
  normalizeRaceBattleReportPrefs,
  parseHostMapEnvelope,
  readHostMap,
  serializeHostMapEnvelope,
  writeHostMap,
} from './uiPreferences';
import { BATTLE_REPORT_THEME_IDS } from './raceBattleReportTheme';

describe('uiPreferences key 注册表', () => {
  it('全部受管 key 都是唯一的 cs.* 字面量', () => {
    const keys = Object.values(UI_PREFERENCE_KEYS);
    expect(keys).toHaveLength(16);
    expect(new Set(keys).size).toBe(16);
    for (const key of keys) expect(key.startsWith('cs.')).toBe(true);
    expect(UI_PREFERENCE_KEYS.sidebarHideEmptyGroups).toBe('cs.sidebar.hideEmptyGroups');
    expect(UI_PREFERENCE_KEYS.raceBattleReportPrefs).toBe(RACE_BATTLE_REPORT_PREFS_KEY);
    expect(RACE_BATTLE_REPORT_PREFS_KEY).toBe('cs.ui.raceBattleReport.v1');
    expect(RACE_BATTLE_REPORT_THEMES).toEqual(BATTLE_REPORT_THEME_IDS);
    expect(MOBILE_HOME_GROUP_STEPS_V1_KEY).toBe('cs.ui.mobile.home.groupSteps.v1');
    expect(MOBILE_ARCHIVE_COLLAPSED_V1_KEY).toBe('cs.ui.mobile.archive.collapsed.v1');
    expect(MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY).toBe('cs.ui.mobile.home.collapsedProjects.v1');
    for (const legacy of [
      MOBILE_HOME_COLLAPSED_PROJECTS_KEY,
      MOBILE_HOME_GROUP_STEPS_KEY,
      MOBILE_ARCHIVE_COLLAPSED_KEY,
    ]) {
      expect(legacy.startsWith('cs.mobile.')).toBe(true);
      expect(legacy.includes('.v1')).toBe(false);
    }
  });

  it('桌面默认值保持旧口径（抽屉高度默认由组件传入）', () => {
    expect(SIDEBAR_WIDTH_DEFAULT).toBe(256);
    expect(CHANGES_WIDTH_DEFAULT).toBe(240);
    expect(UI_PREFERENCE_DEFAULTS).toEqual({
      sidebarWidth: 256,
      sidebarCollapsed: false,
      diffLayout: 'inline',
      changesWidthPreview: 240,
      webDebugDrawerHeight: null,
      webDownloadDrawerHeight: null,
      webDebugTypes: [],
      webDebugHidePreflight: false,
      webDebugPreserve: false,
      webShowBookmarks: true,
      collapsedWorkspaces: {},
      collapsedProjects: {},
      wsCollapsed: false,
      projCollapsed: false,
      sidebarHideEmptyGroups: true,
      raceBattleReportPrefs: RACE_BATTLE_REPORT_PREFS_DEFAULT,
    });
  });
});

describe('uiPreferences 赛马战报偏好', () => {
  it('往返序列化合法配置，并逐字段回退非法/缺失/未知枚举', () => {
    expect(decodeRaceBattleReportPrefs(null)).toEqual(RACE_BATTLE_REPORT_PREFS_DEFAULT);
    expect(decodeRaceBattleReportPrefs('{bad')).toEqual(RACE_BATTLE_REPORT_PREFS_DEFAULT);
    expect(decodeRaceBattleReportPrefs('[]')).toEqual(RACE_BATTLE_REPORT_PREFS_DEFAULT);

    const custom = {
      format: 'markdown' as const,
      style: 'editorial' as const,
      theme: 'pure-studio' as const,
      lang: 'en' as const,
      currency: 'cny' as const,
      redactPaths: false,
      hideAuditDetails: true,
      hideCost: true,
      showQr: true,
    };
    const encoded = encodeRaceBattleReportPrefs(custom);
    expect(decodeRaceBattleReportPrefs(encoded)).toEqual(custom);

    const partial: unknown = JSON.parse(
      '{"format":"pdf","style":"editorial","theme":"neon","lang":"fr","currency":"cny","redactPaths":"yes","hideAuditDetails":true,"hideCost":false,"showQr":1,"__proto__":{"polluted":true}}',
    );
    expect(normalizeRaceBattleReportPrefs(partial)).toEqual({
      format: 'image',
      style: 'editorial',
      theme: 'onyx-gold',
      lang: null,
      currency: 'cny',
      redactPaths: true,
      hideAuditDetails: true,
      hideCost: false,
      showQr: false,
    });
  });
});

describe('uiPreferences 标量编解码', () => {
  it('两族布尔：opt-in 只认 1，opt-out 只认 0', () => {
    expect(decodeEnabledFlag('1')).toBe(true);
    for (const raw of [null, '0', 'true', '', 'x']) expect(decodeEnabledFlag(raw)).toBe(false);
    expect(decodeDisabledFlag('0')).toBe(false);
    for (const raw of [null, '1', 'false', '', 'x']) expect(decodeDisabledFlag(raw)).toBe(true);
    expect(encodeFlag(true)).toBe('1');
    expect(encodeFlag(false)).toBe('0');
  });

  it('正数与整数：缺省/非法回落 null，整数保留 parseInt 口径', () => {
    expect(decodePositiveNumber('256.5')).toBe(256.5);
    for (const raw of [null, '', ' ', '0', '-1', '-0.5', 'abc', '12px']) {
      expect(decodePositiveNumber(raw)).toBeNull();
    }
    expect(decodeInteger('240.7')).toBe(240);
    expect(decodeInteger('-40')).toBe(-40);
    expect(decodeInteger('abc')).toBeNull();
    expect(decodeInteger(null)).toBeNull();
  });

  it('Diff 布局与首页排序只接受白名单', () => {
    expect(decodeDiffLayout('side')).toBe('side');
    expect(decodeDiffLayout('stack')).toBe('stack');
    expect(decodeDiffLayout('inline')).toBe('inline');
    for (const raw of [null, '', 'split', 'SIDE']) expect(decodeDiffLayout(raw)).toBe('inline');
    expect(decodeHomeSort('updated')).toBe('updated');
    expect(decodeHomeSort('created')).toBe('created');
    expect(decodeHomeSort('status')).toBe('status');
    for (const raw of [null, '', 'archivedAt', 'title']) expect(decodeHomeSort(raw)).toBe('status');
  });
});

describe('uiPreferences 网络类型白名单', () => {
  it('未知桶忽略、损坏回落空数组，序列化去重', () => {
    expect(decodeNetBuckets(null)).toEqual([]);
    expect(decodeNetBuckets('{bad')).toEqual([]);
    expect(decodeNetBuckets('{"a":1}')).toEqual([]);
    expect(decodeNetBuckets('["xhr","nope","xhr","ws",1,null]')).toEqual(['xhr', 'ws']);
    expect(encodeNetBuckets(['css', 'css', 'other'])).toBe('["css","other"]');
  });
});

describe('uiPreferences boolean map', () => {
  it('旧非 boolean 值按 truthiness 归一，非法输入回落空表', () => {
    expect(normalizeBooleanMap({ a: 1, b: 0, c: 'x', d: '', e: null, f: true })).toEqual({
      a: true,
      b: false,
      c: true,
      d: false,
      e: false,
      f: true,
    });
    for (const raw of [null, '{bad', '[]', '"x"']) expect(decodeBooleanMap(raw)).toEqual({});
    expect(decodeBooleanMap('{"w":1,"p":0}')).toEqual({ w: true, p: false });
    // 移动端「聊天」位置组的 key 是 ''：折叠态必须原样保留。
    expect(decodeBooleanMap('{"":1,"proj":0}')).toEqual({ '': true, proj: false });
    expect(encodeBooleanMap({ a: false })).toBe('{"a":false}');
    const polluted: unknown = JSON.parse('{"__proto__":{"x":1},"ok":1}');
    expect(normalizeBooleanMap(polluted)).toEqual({ ok: true });
  });
});

describe('uiPreferences groupSteps', () => {
  it('逐项钳到 [0,3]、丢非法值', () => {
    expect(normalizeGroupSteps({ a: -2, b: 9, c: 1.9, d: '2', e: null, f: Number.NaN })).toEqual({
      a: 0,
      b: 3,
      c: 1,
    });
    for (const raw of [null, '{bad', '[]', '1']) expect(decodeGroupSteps(raw)).toEqual({});
    expect(decodeGroupSteps('{"g":2}')).toEqual({ g: 2 });
    expect(decodeGroupSteps('{"":2,"g":1}')).toEqual({ '': 2, g: 1 });
  });

  it('最多保留最后 200 个组', () => {
    const many = Object.fromEntries(Array.from({ length: 205 }, (_, i) => [`k${i}`, 1]));
    const normalized = normalizeGroupSteps(many);
    expect(Object.keys(normalized)).toHaveLength(200);
    expect(normalized.k4).toBeUndefined();
    expect(normalized.k5).toBe(1);
    expect(normalized.k204).toBe(1);
  });
});

describe('uiPreferences host envelope', () => {
  it('区分 empty/corrupt/future-version，过滤非法 host 与非平面 map', () => {
    expect(parseHostMapEnvelope(null).status).toBe('empty');
    expect(parseHostMapEnvelope('{bad').status).toBe('corrupt');
    expect(parseHostMapEnvelope('{"v":1,"h":[]}').status).toBe('corrupt');
    expect(parseHostMapEnvelope('{"h":{}}').status).toBe('corrupt');
    expect(parseHostMapEnvelope('{"v":2,"h":{}}').status).toBe('future-version');
    const parsed = parseHostMapEnvelope('{"v":1,"h":{"h1":{"a":1},"bad":[],"__proto__":{"x":1}}}');
    expect(parsed.status).toBe('ok');
    if (parsed.status !== 'ok') throw new Error('unreachable');
    expect(parsed.envelope.h.h1).toEqual({ a: 1 });
    expect(Object.keys(parsed.envelope.h)).toEqual(['h1']);
  });

  it('读当前 host、写保留其它 host，空 hostId 归入 unpaired', () => {
    expect(hostKeyOf('')).toBe('unpaired');
    expect(hostKeyOf('h1')).toBe('h1');

    let envelope = emptyHostMapEnvelope();
    envelope = writeHostMap(envelope, 'h1', { a: true });
    envelope = writeHostMap(envelope, 'h2', { b: false });
    expect(readHostMap(envelope, 'h1')).toEqual({ a: true });
    expect(readHostMap(envelope, 'h2')).toEqual({ b: false });
    expect(readHostMap(envelope, 'ghost')).toEqual({});

    envelope = writeHostMap(envelope, '', { u: true });
    expect(readHostMap(envelope, '')).toEqual({ u: true });
    expect(envelope.h.unpaired).toEqual({ u: true });

    const roundTrip = parseHostMapEnvelope(serializeHostMapEnvelope(envelope));
    expect(roundTrip.status).toBe('ok');
    if (roundTrip.status !== 'ok') throw new Error('unreachable');
    expect(roundTrip.envelope).toEqual(envelope);
  });
});
