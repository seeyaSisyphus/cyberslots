/**
 * mobile uiPreferenceStore — 手机端 UI 偏好读写入口。
 *
 * 设备级选项保持原 key/原编码；三个需要 host 维度的折叠/阶梯 map 使用
 * `cs.ui.*.v1` 的 `{v:1,h:{hostId:map}}`：新 key 存在时只读 envelope 当前 host，
 * 缺失时才把旧无 host key 当作当前 host 回退；首次写入生成 v1，旧键永不删除。
 * 写失败仅本运行内 override，future-version 一律只读。
 */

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
  RACE_BATTLE_REPORT_PREFS_KEY,
  decodeBooleanMap,
  decodeDisabledFlag,
  decodeGroupSteps,
  decodeHomeSort,
  decodeRaceBattleReportPrefs,
  emptyHostMapEnvelope,
  encodeFlag,
  encodeRaceBattleReportPrefs,
  hostKeyOf,
  normalizeBooleanMap,
  normalizeGroupSteps,
  parseHostMapEnvelope,
  readHostMap as readEnvelopeHostMap,
  serializeHostMapEnvelope,
  writeHostMap as writeEnvelopeHostMap,
  type BooleanMap,
  type GroupStepMap,
  type HomeSort,
  type RaceBattleReportPrefs,
} from '@shared/uiPreferences';

/** 写失败的内存回读值；scalar 用 `scalar:<id>`，host map 用 `<kind>:<host>`。 */
const overrides = new Map<string, unknown>();
const battleReportPrefListeners = new Set<() => void>();
let battleReportPrefVersion = 0;

function notifyBattleReportPrefs(): void {
  battleReportPrefVersion += 1;
  for (const fn of battleReportPrefListeners) fn();
}

/** `null` = key 不存在，`undefined` = 存储读失败（不得当缺失去做旧键回退）。 */
function readRaw(key: string): string | null | undefined {
  try {
    return localStorage.getItem(key);
  } catch {
    return undefined;
  }
}

/* ────────────────────────────── 设备级标量 ────────────────────────────── */

function readScalar<T>(slot: string, key: string, decode: (raw: string | null) => T): T {
  if (overrides.has(slot)) return overrides.get(slot) as T;
  return decode(readRaw(key) ?? null);
}

function writeScalar(slot: string, key: string, decoded: unknown, encoded: string, preserveOnFailure: boolean): void {
  if (readRaw(key) === undefined) {
    if (preserveOnFailure) overrides.set(slot, decoded);
    return;
  }
  try {
    localStorage.setItem(key, encoded);
    overrides.delete(slot);
  } catch {
    if (preserveOnFailure) overrides.set(slot, decoded);
  }
}

const HOME_SORT_SLOT = 'scalar:homeSort';
const HOME_GROUP_SLOT = 'scalar:homeGroupByProject';
const HOME_HIDE_EMPTY_SLOT = 'scalar:homeHideEmptyGroups';
const ARCHIVE_GROUP_SLOT = 'scalar:archiveGroupByProject';

export function readMobileHomeSort(): HomeSort {
  return readScalar(HOME_SORT_SLOT, MOBILE_HOME_SORT_KEY, decodeHomeSort);
}

export function writeMobileHomeSort(value: HomeSort, options?: { preserveOnFailure?: boolean }): void {
  writeScalar(HOME_SORT_SLOT, MOBILE_HOME_SORT_KEY, value, value, options?.preserveOnFailure ?? true);
}

export function readMobileHomeGroupByProject(): boolean {
  return readScalar(HOME_GROUP_SLOT, MOBILE_HOME_GROUP_BY_PROJECT_KEY, decodeDisabledFlag);
}

export function writeMobileHomeGroupByProject(value: boolean, options?: { preserveOnFailure?: boolean }): void {
  writeScalar(HOME_GROUP_SLOT, MOBILE_HOME_GROUP_BY_PROJECT_KEY, value, encodeFlag(value), options?.preserveOnFailure ?? true);
}

export function readMobileHomeHideEmptyGroups(): boolean {
  return readScalar(HOME_HIDE_EMPTY_SLOT, MOBILE_HOME_HIDE_EMPTY_GROUPS_KEY, decodeDisabledFlag);
}

export function writeMobileHomeHideEmptyGroups(value: boolean, options?: { preserveOnFailure?: boolean }): void {
  writeScalar(HOME_HIDE_EMPTY_SLOT, MOBILE_HOME_HIDE_EMPTY_GROUPS_KEY, value, encodeFlag(value), options?.preserveOnFailure ?? true);
}

export function readMobileArchiveGroupByProject(): boolean {
  return readScalar(ARCHIVE_GROUP_SLOT, MOBILE_ARCHIVE_GROUP_BY_PROJECT_KEY, decodeDisabledFlag);
}

export function writeMobileArchiveGroupByProject(value: boolean, options?: { preserveOnFailure?: boolean }): void {
  writeScalar(ARCHIVE_GROUP_SLOT, MOBILE_ARCHIVE_GROUP_BY_PROJECT_KEY, value, encodeFlag(value), options?.preserveOnFailure ?? true);
}

const RACE_BATTLE_REPORT_SLOT = 'scalar:raceBattleReportPrefs';

export function subscribeMobileRaceBattleReportPrefs(listener: () => void): () => void {
  battleReportPrefListeners.add(listener);
  return () => {
    battleReportPrefListeners.delete(listener);
  };
}

/** 单调递增版本号，供 useSyncExternalStore 以原始数值做无撕裂订阅。 */
export function getMobileRaceBattleReportPrefsVersion(): number {
  return battleReportPrefVersion;
}

export function readMobileRaceBattleReportPrefs(): RaceBattleReportPrefs {
  return readScalar(RACE_BATTLE_REPORT_SLOT, RACE_BATTLE_REPORT_PREFS_KEY, decodeRaceBattleReportPrefs);
}

export function writeMobileRaceBattleReportPrefs(
  value: RaceBattleReportPrefs,
  options?: { preserveOnFailure?: boolean },
): void {
  const preserve = options?.preserveOnFailure ?? true;
  if (readRaw(RACE_BATTLE_REPORT_PREFS_KEY) === undefined) {
    if (preserve) {
      overrides.set(RACE_BATTLE_REPORT_SLOT, value);
      notifyBattleReportPrefs();
    }
    return;
  }
  const encoded = encodeRaceBattleReportPrefs(value);
  try {
    localStorage.setItem(RACE_BATTLE_REPORT_PREFS_KEY, encoded);
    overrides.delete(RACE_BATTLE_REPORT_SLOT);
  } catch {
    if (preserve) {
      overrides.set(RACE_BATTLE_REPORT_SLOT, value);
      notifyBattleReportPrefs();
    }
    return;
  }
  notifyBattleReportPrefs();
}

/* ────────────────────────────── Host map ────────────────────────────── */

interface HostMapCodec<T> {
  readonly kind: string;
  readonly newKey: string;
  readonly legacyKey: string;
  readonly empty: () => T;
  readonly decodeLegacy: (raw: string | null) => T;
  readonly fromEnvelope: (map: Record<string, unknown>) => T;
  readonly encode: (map: T) => Record<string, unknown>;
}

const HOME_COLLAPSED_CODEC: HostMapCodec<BooleanMap> = {
  kind: 'homeCollapsed',
  newKey: MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY,
  legacyKey: MOBILE_HOME_COLLAPSED_PROJECTS_KEY,
  empty: () => ({}),
  decodeLegacy: decodeBooleanMap,
  fromEnvelope: normalizeBooleanMap,
  encode: (map) => normalizeBooleanMap(map),
};

const HOME_GROUP_STEPS_CODEC: HostMapCodec<GroupStepMap> = {
  kind: 'homeGroupSteps',
  newKey: MOBILE_HOME_GROUP_STEPS_V1_KEY,
  legacyKey: MOBILE_HOME_GROUP_STEPS_KEY,
  empty: () => ({}),
  decodeLegacy: decodeGroupSteps,
  fromEnvelope: normalizeGroupSteps,
  encode: (map) => normalizeGroupSteps(map),
};

const ARCHIVE_COLLAPSED_CODEC: HostMapCodec<BooleanMap> = {
  kind: 'archiveCollapsed',
  newKey: MOBILE_ARCHIVE_COLLAPSED_V1_KEY,
  legacyKey: MOBILE_ARCHIVE_COLLAPSED_KEY,
  empty: () => ({}),
  decodeLegacy: decodeBooleanMap,
  fromEnvelope: normalizeBooleanMap,
  encode: (map) => normalizeBooleanMap(map),
};

function mapSlot<T>(codec: HostMapCodec<T>, hostId: string): string {
  return `${codec.kind}:${hostKeyOf(hostId)}`;
}

function readHostMapValue<T>(codec: HostMapCodec<T>, hostId: string): T {
  const slot = mapSlot(codec, hostId);
  if (overrides.has(slot)) return overrides.get(slot) as T;
  const raw = readRaw(codec.newKey);
  if (raw === undefined) return codec.empty();
  if (raw !== null) {
    const parsed = parseHostMapEnvelope(raw);
    return parsed.status === 'ok'
      ? codec.fromEnvelope(readEnvelopeHostMap(parsed.envelope, hostId))
      : codec.empty();
  }
  const legacy = readRaw(codec.legacyKey);
  if (legacy === undefined || legacy === null) return codec.empty();
  return codec.decodeLegacy(legacy);
}

function writeHostMapValue<T>(codec: HostMapCodec<T>, hostId: string, map: T, preserveOnFailure: boolean): void {
  const slot = mapSlot(codec, hostId);
  const raw = readRaw(codec.newKey);
  if (raw === undefined) {
    if (preserveOnFailure) overrides.set(slot, codec.fromEnvelope(codec.encode(map)));
    return;
  }

  let envelope = emptyHostMapEnvelope();
  if (raw !== null) {
    const parsed = parseHostMapEnvelope(raw);
    if (parsed.status === 'future-version') {
      overrides.set(slot, codec.fromEnvelope(codec.encode(map)));
      return;
    }
    if (parsed.status === 'ok') envelope = parsed.envelope;
  }

  const normalized = codec.encode(map);
  const next = writeEnvelopeHostMap(envelope, hostId, normalized);
  try {
    localStorage.setItem(codec.newKey, serializeHostMapEnvelope(next));
  } catch {
    if (preserveOnFailure) overrides.set(slot, codec.fromEnvelope(normalized));
    return;
  }
  overrides.delete(slot);
}

export function readMobileHomeCollapsed(hostId: string): BooleanMap {
  return readHostMapValue(HOME_COLLAPSED_CODEC, hostId);
}

export function writeMobileHomeCollapsed(hostId: string, map: BooleanMap, options?: { preserveOnFailure?: boolean }): void {
  writeHostMapValue(HOME_COLLAPSED_CODEC, hostId, map, options?.preserveOnFailure ?? true);
}

export function readMobileHomeGroupSteps(hostId: string): GroupStepMap {
  return readHostMapValue(HOME_GROUP_STEPS_CODEC, hostId);
}

export function writeMobileHomeGroupSteps(hostId: string, map: GroupStepMap, options?: { preserveOnFailure?: boolean }): void {
  writeHostMapValue(HOME_GROUP_STEPS_CODEC, hostId, map, options?.preserveOnFailure ?? true);
}

export function readMobileArchiveCollapsed(hostId: string): BooleanMap {
  return readHostMapValue(ARCHIVE_COLLAPSED_CODEC, hostId);
}

export function writeMobileArchiveCollapsed(hostId: string, map: BooleanMap, options?: { preserveOnFailure?: boolean }): void {
  writeHostMapValue(ARCHIVE_COLLAPSED_CODEC, hostId, map, options?.preserveOnFailure ?? true);
}

/** 单测 / 登出隔离口：清新旧 map key、设备级 key 与全部 override。 */
export function resetMobileUiPreferencesForTest(): void {
  overrides.clear();
  const keys = [
    MOBILE_HOME_SORT_KEY,
    MOBILE_HOME_GROUP_BY_PROJECT_KEY,
    MOBILE_HOME_HIDE_EMPTY_GROUPS_KEY,
    MOBILE_ARCHIVE_GROUP_BY_PROJECT_KEY,
    MOBILE_HOME_COLLAPSED_PROJECTS_KEY,
    MOBILE_HOME_GROUP_STEPS_KEY,
    MOBILE_ARCHIVE_COLLAPSED_KEY,
    MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY,
    MOBILE_HOME_GROUP_STEPS_V1_KEY,
    MOBILE_ARCHIVE_COLLAPSED_V1_KEY,
    RACE_BATTLE_REPORT_PREFS_KEY,
  ];
  for (const key of keys) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* 存储不可用时仅清内存 */
    }
  }
  notifyBattleReportPrefs();
}
