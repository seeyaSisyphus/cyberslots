/**
 * uiPreferences — 设备本地「UI 偏好」的纯编解码真源（不碰 DOM / storage）。
 *
 * 这里只登记受管 localStorage key、默认值、类型与解析/序列化纯函数；端内 store
 * 负责注入 localStorage 与写失败的内存 override。桌面既有 key/编码零迁移；
 * 移动端只有三个需要 host 维度的 map 换成 `{v:1,h:{hostId:map}}` 新 key，
 * 旧无 host key 仅在新 key 缺失时作为当前 host 回退，且永不删除。
 */

import { GROUP_VISIBLE_ALL_STEP } from './groupExpand';
import { isPlainRecord } from './jsonNarrow';

/* ────────────────────────────── 桌面 key（编码不变） ────────────────────────────── */

export const SIDEBAR_WIDTH_KEY = 'cs.sidebarWidth';
export const SIDEBAR_COLLAPSED_KEY = 'cs.sidebarCollapsed';
export const DIFF_LAYOUT_KEY = 'cs.diffLayout';
export const CHANGES_WIDTH_PREVIEW_KEY = 'cs.changesWidthPreview';
export const WEB_DEBUG_DRAWER_HEIGHT_KEY = 'cs.webDebugDrawerHeight';
export const WEB_DOWNLOAD_DRAWER_HEIGHT_KEY = 'cs.webDownloadDrawerHeight';
export const WEB_DEBUG_TYPES_KEY = 'cs.webDebugTypes';
export const WEB_DEBUG_HIDE_PREFLIGHT_KEY = 'cs.webDebugHidePreflight';
export const WEB_DEBUG_PRESERVE_KEY = 'cs.webDebugPreserve';
export const WEB_SHOW_BOOKMARKS_KEY = 'cs.webShowBookmarks';
export const COLLAPSED_WORKSPACES_KEY = 'cs.collapsedWorkspaces';
export const COLLAPSED_PROJECTS_KEY = 'cs.collapsedProjects';
export const WS_COLLAPSED_KEY = 'cs.wsCollapsed';
export const PROJ_COLLAPSED_KEY = 'cs.projCollapsed';
export const SIDEBAR_HIDE_EMPTY_GROUPS_KEY = 'cs.sidebar.hideEmptyGroups';
export const RACE_BATTLE_REPORT_PREFS_KEY = 'cs.ui.raceBattleReport.v1';
/** 对话正文宽度的 sessionStorage 首帧恢复键；不进入 localStorage 偏好表。 */
export const CHAT_CONTENT_WIDTH_KEY = 'cs.chatContentWidth';

/* ────────────────────────────── 移动设备级 key（编码不变） ────────────────────────────── */

export const MOBILE_HOME_SORT_KEY = 'cs.mobile.home.sort';
export const MOBILE_HOME_GROUP_BY_PROJECT_KEY = 'cs.mobile.home.groupByProject';
export const MOBILE_HOME_HIDE_EMPTY_GROUPS_KEY = 'cs.mobile.home.hideEmptyGroups';
export const MOBILE_ARCHIVE_GROUP_BY_PROJECT_KEY = 'cs.mobile.archive.groupByProject';

/* ────────────────────────────── 移动 host map：旧回退 / 新 v1 ────────────────────────────── */

export const MOBILE_HOME_COLLAPSED_PROJECTS_KEY = 'cs.mobile.home.collapsedProjects';
export const MOBILE_HOME_GROUP_STEPS_KEY = 'cs.mobile.home.groupSteps';
export const MOBILE_ARCHIVE_COLLAPSED_KEY = 'cs.mobile.archive.collapsed';

export const MOBILE_HOME_COLLAPSED_PROJECTS_V1_KEY = 'cs.ui.mobile.home.collapsedProjects.v1';
export const MOBILE_HOME_GROUP_STEPS_V1_KEY = 'cs.ui.mobile.home.groupSteps.v1';
export const MOBILE_ARCHIVE_COLLAPSED_V1_KEY = 'cs.ui.mobile.archive.collapsed.v1';

/* ────────────────────────────── 默认值与上限 ────────────────────────────── */

/** 侧栏宽度默认值（钳制区间仍由调用方按窗口宽计算）。 */
export const SIDEBAR_WIDTH_DEFAULT = 256;
/** 变更列表收窄宽度默认值（区间夹紧仍由调用方负责）。 */
export const CHANGES_WIDTH_DEFAULT = 240;
/** 大组阶梯展开上限（`[0, GROUP_STEPS_MAX_STEP]`，与 groupExpand 单一真源对齐）。 */
export const GROUP_STEPS_MAX_STEP = GROUP_VISIBLE_ALL_STEP;
/** 阶梯表最多保留最近 200 个组，旧键不因超限而整体失效。 */
export const GROUP_STEPS_MAX_KEYS = 200;
/** host map 新编码版本；更高版本只读。 */
export const HOST_MAP_SCHEMA_VERSION = 1 as const;
/** 空 hostId 统一计入未配对桶，避免设备未连接时丢折叠状态。 */
export const UNPAIRED_HOST_ID = 'unpaired';

/* ────────────────────────────── 类型 ────────────────────────────── */

export const DIFF_LAYOUTS = ['side', 'stack', 'inline'] as const;
export type DiffLayout = (typeof DIFF_LAYOUTS)[number];
export const DIFF_LAYOUT_DEFAULT: DiffLayout = 'inline';

export const HOME_SORTS = ['status', 'updated', 'created'] as const;
export type HomeSort = (typeof HOME_SORTS)[number];
export const HOME_SORT_DEFAULT: HomeSort = 'status';

/** 与 webDebugNetFilter 同口径的网络类型白名单（shared 不反向依赖渲染层）。 */
export const NET_BUCKETS = ['xhr', 'doc', 'css', 'js', 'font', 'img', 'media', 'ws', 'sse', 'other'] as const;
export type NetBucket = (typeof NET_BUCKETS)[number];

/** 赛马战报持久化偏好白名单（与 raceBattleReport 同口径，避免启动偏好中心反向引入赛马重模块）。 */
export const RACE_BATTLE_REPORT_FORMATS = ['image', 'markdown'] as const;
export type RaceBattleReportFormatPref = (typeof RACE_BATTLE_REPORT_FORMATS)[number];

export const RACE_BATTLE_REPORT_STYLES = ['broadcast', 'editorial'] as const;
export type RaceBattleReportStylePref = (typeof RACE_BATTLE_REPORT_STYLES)[number];

export const RACE_BATTLE_REPORT_THEMES = ['editorial-light', 'pure-studio', 'onyx-gold'] as const;
export type RaceBattleReportThemePref = (typeof RACE_BATTLE_REPORT_THEMES)[number];

export const RACE_BATTLE_REPORT_LANGS = ['zh', 'en'] as const;
export type RaceBattleReportLangPref = (typeof RACE_BATTLE_REPORT_LANGS)[number];

export const RACE_BATTLE_REPORT_CURRENCIES = ['usd', 'cny'] as const;
export type RaceBattleReportCurrencyPref = (typeof RACE_BATTLE_REPORT_CURRENCIES)[number];

export interface RaceBattleReportPrefs {
  format: RaceBattleReportFormatPref;
  style: RaceBattleReportStylePref;
  theme: RaceBattleReportThemePref;
  /** null = 跟随应用语言设置；非 null = 用户在战报内显式覆写过。 */
  lang: RaceBattleReportLangPref | null;
  /** null = 跟随应用币种设置；非 null = 用户在战报内显式覆写过。 */
  currency: RaceBattleReportCurrencyPref | null;
  redactPaths: boolean;
  hideAuditDetails: boolean;
  hideCost: boolean;
  showQr: boolean;
}

export const RACE_BATTLE_REPORT_PREFS_DEFAULT: RaceBattleReportPrefs = {
  format: 'image',
  style: 'broadcast',
  theme: 'onyx-gold',
  lang: null,
  currency: null,
  redactPaths: true,
  hideAuditDetails: false,
  hideCost: false,
  showQr: false,
};

export type BooleanMap = Record<string, boolean>;
export type GroupStepMap = Record<string, number>;

/** `{v:1,h:{hostId:map}}`：host map 的唯一落盘形状。 */
export interface HostMapEnvelope {
  v: typeof HOST_MAP_SCHEMA_VERSION;
  h: Record<string, Record<string, unknown>>;
}

export type HostMapParseStatus = 'empty' | 'ok' | 'corrupt' | 'future-version';

export type HostMapParseResult =
  | { status: 'empty' }
  | { status: 'ok'; envelope: HostMapEnvelope }
  | { status: 'corrupt' }
  | { status: 'future-version' };

const FORBIDDEN_KEYS: readonly string[] = ['__proto__', 'constructor', 'prototype'];

/** map 的 key 允许空串：移动端「聊天」位置组的 key 就是 ''，旧 JSON 原样可存。 */
function validKey(key: string): boolean {
  return !FORBIDDEN_KEYS.includes(key);
}

/* ────────────────────────────── 基础标量编解码 ────────────────────────────── */

/** opt-in 布尔族：只有字面 '1' 为真（侧栏折叠、ws/proj 折叠、调试开关）。 */
export function decodeEnabledFlag(raw: string | null): boolean {
  return raw === '1';
}

/** opt-out 布尔族：显式 '0' 才为假（隐藏空组、移动分组/归档分组选项）。 */
export function decodeDisabledFlag(raw: string | null): boolean {
  return raw !== '0';
}

export function encodeFlag(value: boolean): string {
  return value ? '1' : '0';
}

/** 缺省/非法/非正 → null（调用方决定默认值，store 不做窗口宽夹紧）。 */
export function decodePositiveNumber(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 整数解析保持旧 `parseInt` 口径（`'240.7'` → 240），失败 → null。 */
export function decodeInteger(raw: string | null): number | null {
  if (raw === null) return null;
  const n = parseInt(raw, 10);
  return Number.isNaN(n) ? null : n;
}

export function encodeNumber(value: number): string {
  return String(value);
}

/* ────────────────────────────── Enum 编解码 ────────────────────────────── */

export function decodeDiffLayout(raw: string | null): DiffLayout {
  return raw === 'side' || raw === 'stack' ? raw : DIFF_LAYOUT_DEFAULT;
}

export function decodeHomeSort(raw: string | null): HomeSort {
  return raw === 'updated' || raw === 'created' ? raw : HOME_SORT_DEFAULT;
}

/* ────────────────────────────── 网络类型白名单 ────────────────────────────── */

export function isNetBucket(value: unknown): value is NetBucket {
  return typeof value === 'string' && (NET_BUCKETS as readonly string[]).includes(value);
}

/** 未知桶忽略；非数组/损坏 → 空数组（空数组 = 不筛）。 */
export function decodeNetBuckets(raw: string | null): NetBucket[] {
  if (raw === null) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<NetBucket>();
  for (const value of parsed) if (isNetBucket(value)) seen.add(value);
  return [...seen];
}

export function encodeNetBuckets(buckets: readonly NetBucket[]): string {
  return JSON.stringify([...new Set(buckets.filter(isNetBucket))]);
}

/* ────────────────────────────── 赛马战报偏好编解码 ────────────────────────────── */

function pickEnum<T extends string>(raw: unknown, allowed: readonly T[], fallback: T): T {
  return typeof raw === 'string' && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
}

function pickNullableEnum<T extends string>(raw: unknown, allowed: readonly T[]): T | null {
  return typeof raw === 'string' && (allowed as readonly string[]).includes(raw) ? (raw as T) : null;
}

function pickBool(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback;
}

/** 逐字段白名单校验，损坏或未知枚举仅回退单字段默认值，保留其它合法偏好。 */
export function normalizeRaceBattleReportPrefs(value: unknown): RaceBattleReportPrefs {
  if (!isPlainRecord(value)) return { ...RACE_BATTLE_REPORT_PREFS_DEFAULT };
  return {
    format: pickEnum(value.format, RACE_BATTLE_REPORT_FORMATS, RACE_BATTLE_REPORT_PREFS_DEFAULT.format),
    style: pickEnum(value.style, RACE_BATTLE_REPORT_STYLES, RACE_BATTLE_REPORT_PREFS_DEFAULT.style),
    theme: pickEnum(value.theme, RACE_BATTLE_REPORT_THEMES, RACE_BATTLE_REPORT_PREFS_DEFAULT.theme),
    lang: pickNullableEnum(value.lang, RACE_BATTLE_REPORT_LANGS),
    currency: pickNullableEnum(value.currency, RACE_BATTLE_REPORT_CURRENCIES),
    redactPaths: pickBool(value.redactPaths, RACE_BATTLE_REPORT_PREFS_DEFAULT.redactPaths),
    hideAuditDetails: pickBool(value.hideAuditDetails, RACE_BATTLE_REPORT_PREFS_DEFAULT.hideAuditDetails),
    hideCost: pickBool(value.hideCost, RACE_BATTLE_REPORT_PREFS_DEFAULT.hideCost),
    showQr: pickBool(value.showQr, RACE_BATTLE_REPORT_PREFS_DEFAULT.showQr),
  };
}

export function decodeRaceBattleReportPrefs(raw: string | null): RaceBattleReportPrefs {
  if (raw === null) return { ...RACE_BATTLE_REPORT_PREFS_DEFAULT };
  try {
    return normalizeRaceBattleReportPrefs(JSON.parse(raw));
  } catch {
    return { ...RACE_BATTLE_REPORT_PREFS_DEFAULT };
  }
}

export function encodeRaceBattleReportPrefs(prefs: RaceBattleReportPrefs): string {
  return JSON.stringify(normalizeRaceBattleReportPrefs(prefs));
}

/* ────────────────────────────── Boolean map 编解码 ────────────────────────────── */

/** 旧值可能是 0/1、字符串等：一律按 truthiness 归一为 boolean，原型污染键丢弃。 */
export function normalizeBooleanMap(value: unknown): BooleanMap {
  if (!isPlainRecord(value)) return {};
  const out: BooleanMap = {};
  for (const [key, raw] of Object.entries(value)) {
    if (validKey(key)) out[key] = Boolean(raw);
  }
  return out;
}

export function decodeBooleanMap(raw: string | null): BooleanMap {
  if (raw === null) return {};
  try {
    return normalizeBooleanMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function encodeBooleanMap(map: BooleanMap): string {
  return JSON.stringify(normalizeBooleanMap(map));
}

/* ────────────────────────────── groupSteps 编解码 ────────────────────────────── */

/** 逐项钳到 `[0, 3]` 并取整；非有限数字丢弃；只保留最后 200 个组。 */
export function normalizeGroupSteps(value: unknown): GroupStepMap {
  if (!isPlainRecord(value)) return {};
  const entries: Array<[string, number]> = [];
  for (const [key, raw] of Object.entries(value)) {
    if (!validKey(key) || typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    entries.push([key, Math.max(0, Math.min(GROUP_STEPS_MAX_STEP, Math.floor(raw)))]);
  }
  return Object.fromEntries(entries.slice(-GROUP_STEPS_MAX_KEYS));
}

export function decodeGroupSteps(raw: string | null): GroupStepMap {
  if (raw === null) return {};
  try {
    return normalizeGroupSteps(JSON.parse(raw));
  } catch {
    return {};
  }
}

/* ────────────────────────────── Host envelope 编解码 ────────────────────────────── */

export function hostKeyOf(hostId: string): string {
  return hostId || UNPAIRED_HOST_ID;
}

export function emptyHostMapEnvelope(): HostMapEnvelope {
  return { v: HOST_MAP_SCHEMA_VERSION, h: {} };
}

/** 解析 `{v,h}`：future-version 由端侧 store 转为只读，绝不回写覆盖。 */
export function parseHostMapEnvelope(raw: string | null): HostMapParseResult {
  if (raw === null) return { status: 'empty' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'corrupt' };
  }
  if (!isPlainRecord(parsed)) return { status: 'corrupt' };
  const hostsRaw = parsed.h;
  if (!isPlainRecord(hostsRaw)) return { status: 'corrupt' };
  const version = parsed.v;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return { status: 'corrupt' };
  if (version > HOST_MAP_SCHEMA_VERSION) return { status: 'future-version' };
  const hosts: Record<string, Record<string, unknown>> = {};
  for (const [host, map] of Object.entries(hostsRaw)) {
    if (!validKey(host) || !isPlainRecord(map)) continue;
    hosts[host] = { ...map };
  }
  return { status: 'ok', envelope: { v: HOST_MAP_SCHEMA_VERSION, h: hosts } };
}

export function serializeHostMapEnvelope(envelope: HostMapEnvelope): string {
  return JSON.stringify(envelope);
}

/** 当前 host 的 map 副本（缺失 → 空对象）。 */
export function readHostMap(envelope: HostMapEnvelope, hostId: string): Record<string, unknown> {
  return { ...(envelope.h[hostKeyOf(hostId)] ?? {}) };
}

/** 只替换当前 host 的 map，其它 host 与未知字段原样保留。 */
export function writeHostMap(
  envelope: HostMapEnvelope,
  hostId: string,
  map: Record<string, unknown>,
): HostMapEnvelope {
  const host = hostKeyOf(hostId);
  return { v: HOST_MAP_SCHEMA_VERSION, h: { ...envelope.h, [host]: { ...map } } };
}

/* ────────────────────────────── 桌面偏好表 ────────────────────────────── */

export interface UiPreferenceValues {
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  diffLayout: DiffLayout;
  changesWidthPreview: number;
  /** null = 未记忆；默认高度（260/240）由组件传入。 */
  webDebugDrawerHeight: number | null;
  webDownloadDrawerHeight: number | null;
  webDebugTypes: NetBucket[];
  webDebugHidePreflight: boolean;
  webDebugPreserve: boolean;
  webShowBookmarks: boolean;
  collapsedWorkspaces: BooleanMap;
  collapsedProjects: BooleanMap;
  wsCollapsed: boolean;
  projCollapsed: boolean;
  sidebarHideEmptyGroups: boolean;
  raceBattleReportPrefs: RaceBattleReportPrefs;
}

export type UiPreferenceId = keyof UiPreferenceValues;

export const UI_PREFERENCE_KEYS: { readonly [K in UiPreferenceId]: string } = {
  sidebarWidth: SIDEBAR_WIDTH_KEY,
  sidebarCollapsed: SIDEBAR_COLLAPSED_KEY,
  diffLayout: DIFF_LAYOUT_KEY,
  changesWidthPreview: CHANGES_WIDTH_PREVIEW_KEY,
  webDebugDrawerHeight: WEB_DEBUG_DRAWER_HEIGHT_KEY,
  webDownloadDrawerHeight: WEB_DOWNLOAD_DRAWER_HEIGHT_KEY,
  webDebugTypes: WEB_DEBUG_TYPES_KEY,
  webDebugHidePreflight: WEB_DEBUG_HIDE_PREFLIGHT_KEY,
  webDebugPreserve: WEB_DEBUG_PRESERVE_KEY,
  webShowBookmarks: WEB_SHOW_BOOKMARKS_KEY,
  collapsedWorkspaces: COLLAPSED_WORKSPACES_KEY,
  collapsedProjects: COLLAPSED_PROJECTS_KEY,
  wsCollapsed: WS_COLLAPSED_KEY,
  projCollapsed: PROJ_COLLAPSED_KEY,
  sidebarHideEmptyGroups: SIDEBAR_HIDE_EMPTY_GROUPS_KEY,
  raceBattleReportPrefs: RACE_BATTLE_REPORT_PREFS_KEY,
};

export const UI_PREFERENCE_DEFAULTS: UiPreferenceValues = {
  sidebarWidth: SIDEBAR_WIDTH_DEFAULT,
  sidebarCollapsed: false,
  diffLayout: DIFF_LAYOUT_DEFAULT,
  changesWidthPreview: CHANGES_WIDTH_DEFAULT,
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
  raceBattleReportPrefs: { ...RACE_BATTLE_REPORT_PREFS_DEFAULT },
};
