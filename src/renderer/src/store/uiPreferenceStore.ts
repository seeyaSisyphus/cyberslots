/**
 * uiPreferenceStore — 桌面端 UI 偏好的受限读写入口（localStorage 注入层）。
 *
 * 只负责「原 key / 原编码 / 原默认值」的标量读写，不做窗口宽夹紧、抽屉高度范围
 * 夹紧等视图策略（仍留在调用方）。写失败时仅在本运行内保留 override，不伪装已落盘。
 */

import {
  CHANGES_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_DEFAULT,
  UI_PREFERENCE_KEYS,
  decodeBooleanMap,
  decodeDiffLayout,
  decodeDisabledFlag,
  decodeEnabledFlag,
  decodeInteger,
  decodeNetBuckets,
  decodePositiveNumber,
  decodeRaceBattleReportPrefs,
  encodeBooleanMap,
  encodeFlag,
  encodeNetBuckets,
  encodeNumber,
  encodeRaceBattleReportPrefs,
  type UiPreferenceId,
  type UiPreferenceValues,
} from '@shared/uiPreferences';

/** 写失败的内存回读值；键为偏好 ID，不是 localStorage key。 */
const overrides = new Map<UiPreferenceId, unknown>();
const listeners = new Map<UiPreferenceId, Set<() => void>>();
const versions = new Map<UiPreferenceId, number>();

function notifyUiPreference(id: UiPreferenceId): void {
  versions.set(id, (versions.get(id) ?? 0) + 1);
  const subs = listeners.get(id);
  if (!subs) return;
  for (const fn of subs) fn();
}

export function subscribeUiPreference(id: UiPreferenceId, listener: () => void): () => void {
  let set = listeners.get(id);
  if (!set) {
    set = new Set();
    listeners.set(id, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set && set.size === 0) listeners.delete(id);
  };
}

/** 每次偏好写入/重置/删除单调递增，供 useSyncExternalStore 以原始数值做无撕裂订阅。 */
export function getUiPreferenceVersion(id: UiPreferenceId): number {
  return versions.get(id) ?? 0;
}

function readRaw(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function readRawForWrite(key: string): string | null | undefined {
  try {
    return localStorage.getItem(key);
  } catch {
    return undefined;
  }
}

const decoders: { readonly [K in UiPreferenceId]: () => UiPreferenceValues[K] } = {
  sidebarWidth: () =>
    decodePositiveNumber(readRaw(UI_PREFERENCE_KEYS.sidebarWidth)) ?? SIDEBAR_WIDTH_DEFAULT,
  sidebarCollapsed: () => decodeEnabledFlag(readRaw(UI_PREFERENCE_KEYS.sidebarCollapsed)),
  diffLayout: () => decodeDiffLayout(readRaw(UI_PREFERENCE_KEYS.diffLayout)),
  changesWidthPreview: () =>
    decodeInteger(readRaw(UI_PREFERENCE_KEYS.changesWidthPreview)) ?? CHANGES_WIDTH_DEFAULT,
  webDebugDrawerHeight: () => decodePositiveNumber(readRaw(UI_PREFERENCE_KEYS.webDebugDrawerHeight)),
  webDownloadDrawerHeight: () =>
    decodePositiveNumber(readRaw(UI_PREFERENCE_KEYS.webDownloadDrawerHeight)),
  webDebugTypes: () => decodeNetBuckets(readRaw(UI_PREFERENCE_KEYS.webDebugTypes)),
  webDebugHidePreflight: () =>
    decodeEnabledFlag(readRaw(UI_PREFERENCE_KEYS.webDebugHidePreflight)),
  webDebugPreserve: () => decodeEnabledFlag(readRaw(UI_PREFERENCE_KEYS.webDebugPreserve)),
  // 书签显示默认开：只有显式 '1' 为真（与旧读取逐字一致）。
  webShowBookmarks: () => {
    const raw = readRaw(UI_PREFERENCE_KEYS.webShowBookmarks);
    return raw === null ? true : raw === '1';
  },
  collapsedWorkspaces: () => decodeBooleanMap(readRaw(UI_PREFERENCE_KEYS.collapsedWorkspaces)),
  collapsedProjects: () => decodeBooleanMap(readRaw(UI_PREFERENCE_KEYS.collapsedProjects)),
  wsCollapsed: () => decodeEnabledFlag(readRaw(UI_PREFERENCE_KEYS.wsCollapsed)),
  projCollapsed: () => decodeEnabledFlag(readRaw(UI_PREFERENCE_KEYS.projCollapsed)),
  sidebarHideEmptyGroups: () =>
    decodeDisabledFlag(readRaw(UI_PREFERENCE_KEYS.sidebarHideEmptyGroups)),
  raceBattleReportPrefs: () =>
    decodeRaceBattleReportPrefs(readRaw(UI_PREFERENCE_KEYS.raceBattleReportPrefs)),
};

const encoders: { readonly [K in UiPreferenceId]: (value: UiPreferenceValues[K]) => string | null } = {
  sidebarWidth: (value) => encodeNumber(value),
  sidebarCollapsed: (value) => encodeFlag(value),
  diffLayout: (value) => value,
  changesWidthPreview: (value) => encodeNumber(value),
  webDebugDrawerHeight: (value) => (value === null ? null : encodeNumber(value)),
  webDownloadDrawerHeight: (value) => (value === null ? null : encodeNumber(value)),
  // 空数组 = 不筛：删除 key（与旧 toggle 语义一致），不写 `[]`。
  webDebugTypes: (value) => (value.length === 0 ? null : encodeNetBuckets(value)),
  webDebugHidePreflight: (value) => encodeFlag(value),
  webDebugPreserve: (value) => encodeFlag(value),
  webShowBookmarks: (value) => encodeFlag(value),
  collapsedWorkspaces: (value) => encodeBooleanMap(value),
  collapsedProjects: (value) => encodeBooleanMap(value),
  wsCollapsed: (value) => encodeFlag(value),
  projCollapsed: (value) => encodeFlag(value),
  sidebarHideEmptyGroups: (value) => encodeFlag(value),
  raceBattleReportPrefs: (value) => encodeRaceBattleReportPrefs(value),
};

export function readUiPreference<K extends UiPreferenceId>(id: K): UiPreferenceValues[K] {
  if (overrides.has(id)) return overrides.get(id) as UiPreferenceValues[K];
  return decoders[id]();
}

export function writeUiPreference<K extends UiPreferenceId>(
  id: K,
  value: UiPreferenceValues[K],
  options?: { preserveOnFailure?: boolean },
): void {
  const preserve = options?.preserveOnFailure ?? true;
  const key = UI_PREFERENCE_KEYS[id];
  if (readRawForWrite(key) === undefined) {
    if (preserve) {
      overrides.set(id, value);
      notifyUiPreference(id);
    }
    return;
  }
  const encoded = encoders[id](value);
  try {
    if (encoded === null) localStorage.removeItem(key);
    else localStorage.setItem(key, encoded);
  } catch {
    if (preserve) {
      overrides.set(id, value);
      notifyUiPreference(id);
    }
    return;
  }
  overrides.delete(id);
  notifyUiPreference(id);
}

export function removeUiPreference(id: UiPreferenceId): void {
  overrides.delete(id);
  try {
    localStorage.removeItem(UI_PREFERENCE_KEYS[id]);
  } catch {
    /* 存储不可用时只影响本次运行，内存值已随 override 清除。 */
  }
  notifyUiPreference(id);
}

/** 单测隔离口：清 override 与本端全部受管 key，避免 localStorage.clear 后内存残留。 */
export function resetUiPreferenceStoreForTest(): void {
  overrides.clear();
  const toNotify = new Set<UiPreferenceId>([...versions.keys(), ...listeners.keys()]);
  for (const key of Object.values(UI_PREFERENCE_KEYS)) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* 存储不可用时仅清内存 */
    }
  }
  for (const id of toNotify) notifyUiPreference(id);
}
