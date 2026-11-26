/**
 * composerLayout — 双端输入框（Composer）功能动作的统一配置、排序、能力注解与宽度退避真源。
 *
 * 纯规则层：不读 store / DOM / React；不再区分引擎，仅按设备（desktop / mobile）保存
 * `{ placements, order }` 与移动端 `mobileActiveShortcuts`。不支持当前会话的能力仍由
 * 双端 Composer 依据真实会话能力动态隐藏，设置页仅给出派生出的短能力标注。
 */

import { ENGINE_IDS } from './engines';
import {
  engineDisplayLabel,
  normalizeEngineId,
  planModeEngineSupported,
  type EngineId,
} from './domain/engine';
import { capabilityOf, engineSupportsAgentPreset } from './engineCapabilities';
import { hasPermissionAxis, normalizePermissionMode } from './permissionModes';
import type { PermissionMode, SessionCapabilities } from './types';

export type ComposerPlatform = 'desktop' | 'mobile';

/** 可自定义位置与顺序的动作。浏览器控制、电脑控制、账号切换固定在加号菜单内，不在本模型内。 */
export type ComposerActionId =
  | 'plan'
  | 'permission'
  | 'swarm'
  | 'tower'
  | 'race'
  | 'xagent'
  | 'goal'
  | 'files'
  | 'photos'
  | 'expand';

export type ComposerPlacement = 'inline' | 'menu' | 'auto';

export type ComposerSwarmKind = 'session-toggle' | 'slash-prefix';

export const COMPOSER_PLATFORMS: readonly ComposerPlatform[] = ['desktop', 'mobile'];

/** 全动作规范清单（即出厂默认顺序：照片/文件/放大在前，模式与协作动作在后）。 */
export const COMPOSER_ACTION_IDS: readonly ComposerActionId[] = [
  'photos',
  'files',
  'expand',
  'permission',
  'plan',
  'goal',
  'swarm',
  'tower',
  'race',
  'xagent',
];

/** 单设备可用的动作集合兼出厂默认顺序：photos 仅移动；其余双端共享。 */
export const COMPOSER_PLATFORM_ACTIONS: Readonly<Record<ComposerPlatform, readonly ComposerActionId[]>> = {
  desktop: ['files', 'expand', 'permission', 'plan', 'goal', 'swarm', 'tower', 'race', 'xagent'],
  mobile: ['photos', 'files', 'expand', 'permission', 'plan', 'goal', 'swarm', 'tower', 'race', 'xagent'],
};

/** 默认退避优先级（越靠前越晚收起；用户重排 `order` 时按用户顺序覆写）。 */
export const COMPOSER_ACTION_PRIORITY: readonly ComposerActionId[] = COMPOSER_ACTION_IDS;

export const COMPOSER_AUTO_PLACEMENT_ACTIONS: readonly ComposerActionId[] = ['expand'];

export function composerPlacementOptions(
  action: ComposerActionId,
  platform: ComposerPlatform = 'desktop',
): readonly ComposerPlacement[] {
  if (platform === 'mobile') {
    return COMPOSER_AUTO_PLACEMENT_ACTIONS.includes(action) ? ['auto', 'menu'] : ['menu'];
  }
  return COMPOSER_AUTO_PLACEMENT_ACTIONS.includes(action) ? ['auto', 'inline', 'menu'] : ['inline', 'menu'];
}

export const COMPOSER_DEFAULT_PLACEMENTS: Readonly<
  Record<ComposerPlatform, Readonly<Partial<Record<ComposerActionId, ComposerPlacement>>>>
> = {
  desktop: {
    files: 'menu',
    expand: 'auto',
    permission: 'inline',
    plan: 'inline',
    goal: 'inline',
    swarm: 'inline',
    tower: 'inline',
    race: 'inline',
    xagent: 'inline',
  },
  mobile: {
    photos: 'menu',
    files: 'menu',
    expand: 'auto',
    permission: 'menu',
    plan: 'menu',
    goal: 'menu',
    swarm: 'menu',
    tower: 'menu',
    race: 'menu',
    xagent: 'menu',
  },
};

/** 移动端 activeShortcuts 是设置级布尔，默认开启。 */
export const MOBILE_ACTIVE_SHORTCUTS_DEFAULT = true;

export const COMPOSER_BAR_HYSTERESIS_PX = 6;

/** 设置页宽度预览的典型卡片宽（桌面 / 主流紧凑手机 375px 视口扣除左右边距）。 */
export const DESKTOP_PREVIEW_CARD_WIDTH = 640;
export const MOBILE_PREVIEW_CARD_WIDTH = 347;

export type ComposerFixedMenuItemId = 'browser' | 'computer';

/** `+` 菜单底部固定参考项（不可排序/不可移入底栏，顺序固定）。 */
export const COMPOSER_FIXED_MENU_ITEMS: readonly ComposerFixedMenuItemId[] = ['browser', 'computer'];

export function composerPreviewCardWidth(platform: ComposerPlatform): number {
  return platform === 'mobile' ? MOBILE_PREVIEW_CARD_WIDTH : DESKTOP_PREVIEW_CARD_WIDTH;
}

export type ComposerActionPlacements = Partial<Record<ComposerActionId, ComposerPlacement | null>>;

export interface ComposerDeviceLayout {
  placements?: Partial<Record<ComposerActionId, ComposerPlacement>>;
  order?: ComposerActionId[];
}

export interface ComposerLayout {
  desktop?: ComposerDeviceLayout;
  mobile?: ComposerDeviceLayout;
  mobileActiveShortcuts?: boolean;
}

/** 合并补丁：设备 null = 恢复整端默认；placements/order null = 复位对应子项；单动作 null = 删覆盖。 */
export interface ComposerDeviceLayoutPatch {
  placements?: ComposerActionPlacements | null;
  order?: ComposerActionId[] | null;
}

export interface ComposerLayoutPatch {
  desktop?: ComposerDeviceLayoutPatch | null;
  mobile?: ComposerDeviceLayoutPatch | null;
  mobileActiveShortcuts?: boolean | null;
}

export interface ComposerActionAvailabilityInput {
  platform: ComposerPlatform;
  /** 当前会话/引擎能力：只需给出 false；缺省视为平台内支持。 */
  supported?: Readonly<Partial<Record<ComposerActionId, boolean>>>;
}

export interface ComposerBarMetrics {
  baseFixedPx: number;
  voiceSlotPx?: number;
  itemSlotPx: number;
  expandSlotPx: number;
  contextRingSlotPx: number;
  modelFallbackPx: number;
  modelPillPaddingPx: number;
  modelMinPx: number;
  modelMaxPx: number;
  effortSuffixPaddingPx: number;
  fullPillMinPx: number;
  fullPillMaxPx: number;
  activeReservedMaxPx: number;
  inactiveReservedMaxPx: number;
  ringModelFloorPx: number;
  ringMinCardWidthPx: number;
  effortReservedMaxPx: number;
  effortMinCardWidthPx: number;
}

/** 桌面既有像素口径（默认值保留，确保窄宽退避一致）。 */
export const DESKTOP_COMPOSER_BAR_METRICS: Readonly<ComposerBarMetrics> = {
  baseFixedPx: 140,
  voiceSlotPx: 0,
  itemSlotPx: 39,
  expandSlotPx: 38,
  contextRingSlotPx: 34,
  modelFallbackPx: 96,
  modelPillPaddingPx: 24,
  modelMinPx: 92,
  modelMaxPx: 240,
  effortSuffixPaddingPx: 17,
  fullPillMinPx: 120,
  fullPillMaxPx: 280,
  activeReservedMaxPx: 148,
  inactiveReservedMaxPx: 210,
  ringModelFloorPx: 96,
  ringMinCardWidthPx: 320,
  effortReservedMaxPx: 220,
  effortMinCardWidthPx: 285,
};

/** 移动端像素口径：触控圆钮 30px、内边距更窄，且内联语音按钮也参与宽度收纳。 */
export const MOBILE_COMPOSER_BAR_METRICS: Readonly<ComposerBarMetrics> = {
  baseFixedPx: 114,
  voiceSlotPx: 30,
  itemSlotPx: 30,
  expandSlotPx: 30,
  contextRingSlotPx: 24,
  modelFallbackPx: 72,
  modelPillPaddingPx: 16,
  modelMinPx: 64,
  modelMaxPx: 170,
  effortSuffixPaddingPx: 15,
  fullPillMinPx: 96,
  fullPillMaxPx: 200,
  activeReservedMaxPx: 130,
  inactiveReservedMaxPx: 170,
  ringModelFloorPx: 72,
  ringMinCardWidthPx: 280,
  effortReservedMaxPx: 184,
  effortMinCardWidthPx: 280,
};

export interface ComposerBarLayoutInput {
  platform: ComposerPlatform;
  engine?: EngineId;
  cardWidth: number;
  layout?: ComposerLayout;
  /** 当前会话/引擎能力：只需给出 false；缺省视为平台内支持。false 的动作不占槽位也不进菜单。 */
  supported?: Readonly<Partial<Record<ComposerActionId, boolean>>>;
  active?: Readonly<Partial<Record<ComposerActionId, boolean>>>;
  /** 移动端「激活模式显示快捷图标」：缺省取 `resolveComposerMobileActiveShortcuts(layout)`（默认开启）。
   *  plan/goal/swarm/tower/race/xagent 在 placement=menu 且 active 时可作为额外内联快捷图标；菜单条目始终保留。 */
  mobileActiveShortcuts?: boolean;
  /** 移动端语音开关开启时在发送钮左侧预留非配置型麦克风槽位。 */
  hasVoice?: boolean;
  /** 长文内容触发的展开按钮（仅 expand=auto 时生效）。 */
  showCornerToggle?: boolean;
  modelLabel?: string;
  effortLabel?: string;
  hasContextRing?: boolean;
  metrics?: Partial<ComposerBarMetrics>;
  prev?: ComposerBarLayoutResult | null;
}

export interface ComposerBarLayoutResult {
  /** true = 不内联显示（菜单项、被宽度收纳项与不支持项都为 true）。 */
  hide: Record<ComposerActionId, boolean>;
  hideEffort: boolean;
  hideContextRing: boolean;
  /** 当前设备解析后的动作展示顺序（同时决定底栏顺序与窄屏保留优先级）。 */
  orderedActions: ComposerActionId[];
}

export interface ComposerMenuActionsInput {
  platform: ComposerPlatform;
  layout?: ComposerLayout;
  supported?: Readonly<Partial<Record<ComposerActionId, boolean>>>;
  hide?: Readonly<Partial<Record<ComposerActionId, boolean>>>;
}

/** 激活后可临时提升为内联快捷入口的动作（仅移动端 Option B；placement=menu 时菜单仍保留）。 */
export const MOBILE_ACTIVE_SHORTCUT_ACTIONS: readonly ComposerActionId[] = [
  'plan',
  'goal',
  'swarm',
  'tower',
  'race',
  'xagent',
];

const MOBILE_ACTIVE_SHORTCUT_SET: ReadonlySet<ComposerActionId> = new Set(MOBILE_ACTIVE_SHORTCUT_ACTIONS);

const ACTION_ID_SET: ReadonlySet<string> = new Set(COMPOSER_ACTION_IDS);

const PLATFORM_ACTION_SETS: Readonly<Record<ComposerPlatform, ReadonlySet<ComposerActionId>>> = {
  desktop: new Set(COMPOSER_PLATFORM_ACTIONS.desktop),
  mobile: new Set(COMPOSER_PLATFORM_ACTIONS.mobile),
};

const SWARM_SLASH_PREFIX_RE = /^\/swarm(?=\s|$)/i;

function actionMap<T>(value: T): Record<ComposerActionId, T> {
  return {
    plan: value,
    permission: value,
    swarm: value,
    tower: value,
    race: value,
    xagent: value,
    goal: value,
    files: value,
    photos: value,
    expand: value,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isComposerActionId(value: string): value is ComposerActionId {
  return ACTION_ID_SET.has(value);
}

function isPlacement(value: unknown): value is ComposerPlacement {
  return value === 'inline' || value === 'menu' || value === 'auto';
}

export function isComposerPlacementAllowed(
  platform: ComposerPlatform,
  action: ComposerActionId,
  placement: ComposerPlacement,
): boolean {
  if (!isComposerActionSupportedOnPlatform(platform, action)) return false;
  return composerPlacementOptions(action, platform).includes(placement);
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function arraysEqual(a: readonly ComposerActionId[], b: readonly ComposerActionId[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

export function isComposerActionSupportedOnPlatform(
  platform: ComposerPlatform,
  action: ComposerActionId,
): boolean {
  return PLATFORM_ACTION_SETS[platform].has(action);
}

export function getComposerDefaultPlacement(
  platform: ComposerPlatform,
  action: ComposerActionId,
): ComposerPlacement | null {
  if (!isComposerActionSupportedOnPlatform(platform, action)) return null;
  return COMPOSER_DEFAULT_PLACEMENTS[platform][action] ?? null;
}

/**
 * 规范化单个设备的动作顺序：保留平台允许且去重后的用户排序，缺失项按出厂默认顺序补齐。
 */
export function normalizeComposerActionOrder(
  platform: ComposerPlatform,
  rawOrder: unknown,
): ComposerActionId[] {
  const defaults = COMPOSER_PLATFORM_ACTIONS[platform];
  const out: ComposerActionId[] = [];
  const seen = new Set<ComposerActionId>();
  if (Array.isArray(rawOrder)) {
    for (const item of rawOrder) {
      if (typeof item !== 'string' || !isComposerActionId(item)) continue;
      if (!isComposerActionSupportedOnPlatform(platform, item) || seen.has(item)) continue;
      seen.add(item);
      out.push(item);
    }
  }
  for (const def of defaults) {
    if (!seen.has(def)) {
      seen.add(def);
      out.push(def);
    }
  }
  return out;
}

/** 查询设备当前有效的完整动作顺序（缺省 = 出厂默认，通用在前、受限在后）。 */
export function resolveComposerOrderedActions(
  layout: ComposerLayout | undefined,
  platform: ComposerPlatform,
): ComposerActionId[] {
  return normalizeComposerActionOrder(platform, layout?.[platform]?.order);
}

/** 在顺序表中把下标 fromIndex 的项移动到 toIndex，返回新数组。 */
export function moveComposerActionInOrder(
  order: readonly ComposerActionId[],
  fromIndex: number,
  toIndex: number,
): ComposerActionId[] {
  if (
    fromIndex < 0 ||
    toIndex < 0 ||
    fromIndex >= order.length ||
    toIndex >= order.length ||
    fromIndex === toIndex
  ) {
    return [...order];
  }
  const next = [...order];
  const [moved] = next.splice(fromIndex, 1);
  if (moved !== undefined) next.splice(toIndex, 0, moved);
  return next;
}

/**
 * 判断会话级 ⚡ Swarm 入口的模式与支持性（单一真源）：
 * - Kimi KAP (`capabilities.swarm === true`) → `'session-toggle'`（会话级 `swarm_mode` RPC）；
 * - Antigravity → `'slash-prefix'`（原生 `/swarm` 斜杠指令激活开关，发下一条时自动加 `/swarm ` 前缀）；
 * - 其余引擎（以及降级到 ACP 的 Kimi）→ `null`（隐藏控件，交由模型自主决定）。
 */
export function composerSwarmKind(
  engine: EngineId | string | undefined,
  capabilities?: Pick<SessionCapabilities, 'swarm'> | null,
): ComposerSwarmKind | null {
  const id = normalizeEngineId(engine);
  if (!id) return null;
  if (capabilities?.swarm === true) return 'session-toggle';
  if (id === 'antigravity') return 'slash-prefix';
  return null;
}

/** 为开启 Composer Swarm 开关的 Antigravity 发送文本规范化 `/swarm` 前缀（已带则幂等保留）。 */
export function applySwarmSlashPrefix(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '/swarm';
  if (SWARM_SLASH_PREFIX_RE.test(trimmed)) return trimmed;
  return `/swarm ${trimmed}`;
}

export interface ComposerActionEngineSupport {
  /** 是否全部引擎可用且无条件限制（true 时设置页不显示角标）。 */
  universal: boolean;
  supportedEngines: EngineId[];
  unsupportedEngines: EngineId[];
  /** 按会话模式条件支持的引擎（如 DSH minimal 不含 Plan）。 */
  conditionalEngines: EngineId[];
  summaryKind: 'all' | 'only-supported' | 'except-unsupported';
  /** 与 summaryKind 搭配的较短引擎清单（已剔除仅条件性说明重复项）。 */
  listEngines: EngineId[];
}

function isEngineListedForSettingsAction(engine: EngineId, action: ComposerActionId): boolean {
  switch (action) {
    case 'plan':
      return planModeEngineSupported(engine);
    case 'permission':
      return hasPermissionAxis(engine);
    case 'goal':
    case 'tower':
      return capabilityOf(engine, action)?.state === 'native';
    case 'swarm':
      return capabilityOf(engine, 'swarm')?.state === 'native' || composerSwarmKind(engine) !== null;
    default:
      return true;
  }
}

/** 从共享引擎能力表实时派生该动作的支持分布与较短标注列表，避免手写两份。 */
export function resolveComposerActionEngineSupport(action: ComposerActionId): ComposerActionEngineSupport {
  const supportedEngines: EngineId[] = [];
  const unsupportedEngines: EngineId[] = [];
  const conditionalEngines: EngineId[] = [];

  for (const engine of ENGINE_IDS) {
    if (isEngineListedForSettingsAction(engine, action)) {
      supportedEngines.push(engine);
      if (action === 'plan' && engineSupportsAgentPreset(engine)) {
        conditionalEngines.push(engine);
      }
    } else {
      unsupportedEngines.push(engine);
    }
  }

  if (unsupportedEngines.length === 0 && conditionalEngines.length === 0) {
    return {
      universal: true,
      supportedEngines,
      unsupportedEngines,
      conditionalEngines,
      summaryKind: 'all',
      listEngines: [],
    };
  }

  const useOnlySupported =
    supportedEngines.length > 0 && supportedEngines.length <= unsupportedEngines.length;
  return {
    universal: false,
    supportedEngines,
    unsupportedEngines,
    conditionalEngines,
    summaryKind: useOnlySupported ? 'only-supported' : 'except-unsupported',
    listEngines: useOnlySupported ? supportedEngines : unsupportedEngines,
  };
}

/** 把引擎支持分布格式化成设置行紧凑短标注；全引擎通用返回 `undefined`。 */
export function formatComposerActionEngineNote(
  support: ComposerActionEngineSupport,
  labels: {
    only: (engines: string) => string;
    unsupported: (engines: string) => string;
    dshMode: string;
  },
): string | undefined {
  if (support.universal) return undefined;
  const parts: string[] = [];
  if (support.listEngines.length > 0) {
    const joined = support.listEngines.map((id) => engineDisplayLabel(id, { short: true })).join(' / ');
    parts.push(
      support.summaryKind === 'only-supported'
        ? labels.only(joined)
        : labels.unsupported(joined),
    );
  }
  if (support.conditionalEngines.length > 0) {
    parts.push(labels.dshMode);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** 平台与当前会话能力求交；结果只表达「是否渲染」，不掺 placement。 */
export function resolveComposerActionAvailability(
  input: ComposerActionAvailabilityInput,
): Record<ComposerActionId, boolean> {
  const out = actionMap(false);
  for (const action of COMPOSER_PLATFORM_ACTIONS[input.platform]) {
    out[action] = input.supported?.[action] !== false;
  }
  return out;
}

function sanitizePlacementsObject(
  platform: ComposerPlatform,
  rawPlacements: Record<string, unknown>,
  forPatch: boolean,
): ComposerActionPlacements {
  const out: ComposerActionPlacements = {};
  for (const [rawAction, rawPlacement] of Object.entries(rawPlacements)) {
    if (!isComposerActionId(rawAction)) continue;
    if (!isComposerActionSupportedOnPlatform(platform, rawAction)) continue;
    if (rawPlacement === null) {
      if (forPatch) out[rawAction] = null;
      continue;
    }
    if (!isPlacement(rawPlacement) || !isComposerPlacementAllowed(platform, rawAction, rawPlacement)) continue;
    out[rawAction] = rawPlacement;
  }
  return out;
}

/** 清洗持久化配置：非法平台、不支持动作、非法 placement 与非 expand 的 auto 一律剔除；默认顺序省略落盘。 */
export function sanitizeComposerLayout(raw: unknown): ComposerLayout;
export function sanitizeComposerLayout(raw: unknown, forPatch: true): ComposerLayoutPatch;
export function sanitizeComposerLayout(raw: unknown, forPatch = false): ComposerLayoutPatch {
  const out: ComposerLayoutPatch = {};
  if (!isPlainObject(raw)) return out;

  for (const platform of COMPOSER_PLATFORMS) {
    const rawDevice = raw[platform];
    if (rawDevice === null) {
      if (forPatch) out[platform] = null;
      continue;
    }
    if (!isPlainObject(rawDevice)) continue;

    const devicePatch: ComposerDeviceLayoutPatch = {};
    let hasDeviceField = false;

    if (rawDevice.placements === null) {
      if (forPatch) {
        devicePatch.placements = null;
        hasDeviceField = true;
      }
    } else if (isPlainObject(rawDevice.placements)) {
      const cleanedPlacements = sanitizePlacementsObject(platform, rawDevice.placements, forPatch);
      if (Object.keys(cleanedPlacements).length > 0) {
        devicePatch.placements = cleanedPlacements;
        hasDeviceField = true;
      }
    }

    if (rawDevice.order === null) {
      if (forPatch) {
        devicePatch.order = null;
        hasDeviceField = true;
      }
    } else if (Array.isArray(rawDevice.order)) {
      const normalized = normalizeComposerActionOrder(platform, rawDevice.order);
      if (forPatch) {
        devicePatch.order = normalized;
        hasDeviceField = true;
      } else if (!arraysEqual(normalized, COMPOSER_PLATFORM_ACTIONS[platform])) {
        devicePatch.order = normalized;
        hasDeviceField = true;
      }
    }

    if (hasDeviceField) out[platform] = devicePatch;
  }

  if (typeof raw.mobileActiveShortcuts === 'boolean' || (forPatch && raw.mobileActiveShortcuts === null)) {
    out.mobileActiveShortcuts = raw.mobileActiveShortcuts;
  }

  return out;
}

export function sanitizeComposerLayoutPatch(raw: unknown): ComposerLayoutPatch {
  return sanitizeComposerLayout(raw, true);
}

/**
 * 把 v1 旧版「设备 × 引擎 × 动作」布局转换为新版按设备统一 `{ placements }` 结构。
 * 优先级按用户 `engineOrder`（先列优先），未包含的引擎按 `ENGINE_IDS` 补齐；若原本已为新版则原样清洗。
 */
export function migrateLegacyComposerLayout(
  raw: unknown,
  rawEngineOrder?: unknown,
): ComposerLayout | undefined {
  if (!isPlainObject(raw)) return undefined;

  const isLegacyDevice = (dev: unknown): boolean => {
    if (!isPlainObject(dev)) return false;
    return Object.keys(dev).some(
      (k) => k !== 'placements' && k !== 'order' && normalizeEngineId(k) !== undefined,
    );
  };

  if (!isLegacyDevice(raw.desktop) && !isLegacyDevice(raw.mobile)) {
    const already = sanitizeComposerLayout(raw);
    return Object.keys(already).length > 0 ? already : undefined;
  }

  const orderedEngines: EngineId[] = [];
  if (Array.isArray(rawEngineOrder)) {
    for (const item of rawEngineOrder) {
      const id = normalizeEngineId(item);
      if (id && !orderedEngines.includes(id)) orderedEngines.push(id);
    }
  }
  for (const id of ENGINE_IDS) {
    if (!orderedEngines.includes(id)) orderedEngines.push(id);
  }

  const out: ComposerLayout = {};
  for (const platform of COMPOSER_PLATFORMS) {
    const rawDev = raw[platform];
    if (!isPlainObject(rawDev)) continue;

    if (!isLegacyDevice(rawDev)) {
      const sanitizedDev = sanitizeComposerLayout({ [platform]: rawDev })[platform];
      if (sanitizedDev) out[platform] = sanitizedDev;
      continue;
    }

    // 把历史多引擎键按规范名归一化，同归属后按优先级折叠，主用引擎偏好优先生效。
    const byEngine = new Map<EngineId, Record<string, unknown>>();
    for (const [rawEngine, rawActs] of Object.entries(rawDev)) {
      const eid = normalizeEngineId(rawEngine);
      if (!eid || !isPlainObject(rawActs)) continue;
      // 保留优先见到或非 omp-rpc 覆盖
      const prev = byEngine.get(eid);
      byEngine.set(eid, prev ? { ...rawActs, ...prev } : rawActs);
    }

    const placements: Partial<Record<ComposerActionId, ComposerPlacement>> = {};
    // 逆序扫描使靠前（更常用）的引擎覆盖靠后引擎；若显式异于默认也保留。
    for (let i = orderedEngines.length - 1; i >= 0; i--) {
      const eid = orderedEngines[i]!;
      const rawActs = byEngine.get(eid);
      if (!rawActs) continue;
      const cleaned = sanitizePlacementsObject(platform, rawActs, false);
      for (const [act, pl] of Object.entries(cleaned) as Array<[ComposerActionId, ComposerPlacement]>) {
        if (pl) placements[act] = pl;
      }
    }

    // 若高优引擎未设置但其他引擎显式改过非默认 placement，已由循环采集；去除与默认一致的多余项。
    for (const act of Object.keys(placements) as ComposerActionId[]) {
      if (placements[act] === getComposerDefaultPlacement(platform, act)) {
        delete placements[act];
      }
    }

    if (Object.keys(placements).length > 0) {
      out[platform] = { placements };
    }
  }

  if (typeof raw.mobileActiveShortcuts === 'boolean') {
    out.mobileActiveShortcuts = raw.mobileActiveShortcuts;
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

/** 按设备增量合并 `placements` / `order` 与 `mobileActiveShortcuts`，不与输入共享引用。 */
export function mergeComposerLayout(
  base: ComposerLayout | undefined,
  patch: ComposerLayoutPatch | undefined,
): ComposerLayout {
  const out = sanitizeComposerLayout(base);
  if (!isPlainObject(patch)) return out;

  for (const platform of COMPOSER_PLATFORMS) {
    const rawPatch = patch[platform];
    if (rawPatch === null) {
      delete out[platform];
      continue;
    }
    if (!isPlainObject(rawPatch)) continue;

    const currentDevice: ComposerDeviceLayout = {
      ...(out[platform]?.placements ? { placements: { ...out[platform]!.placements } } : {}),
      ...(out[platform]?.order ? { order: [...out[platform]!.order!] } : {}),
    };

    if (rawPatch.placements === null) {
      delete currentDevice.placements;
    } else if (isPlainObject(rawPatch.placements)) {
      const nextPlacements = { ...(currentDevice.placements ?? {}) };
      for (const [rawAction, rawPlacement] of Object.entries(rawPatch.placements)) {
        if (!isComposerActionId(rawAction)) continue;
        if (!isComposerActionSupportedOnPlatform(platform, rawAction)) continue;
        if (rawPlacement === null) {
          delete nextPlacements[rawAction];
          continue;
        }
        if (!isPlacement(rawPlacement) || !isComposerPlacementAllowed(platform, rawAction, rawPlacement)) continue;
        if (rawPlacement === getComposerDefaultPlacement(platform, rawAction)) {
          delete nextPlacements[rawAction];
        } else {
          nextPlacements[rawAction] = rawPlacement;
        }
      }
      if (Object.keys(nextPlacements).length > 0) currentDevice.placements = nextPlacements;
      else delete currentDevice.placements;
    }

    if (rawPatch.order === null) {
      delete currentDevice.order;
    } else if (Array.isArray(rawPatch.order)) {
      const normalized = normalizeComposerActionOrder(platform, rawPatch.order);
      if (arraysEqual(normalized, COMPOSER_PLATFORM_ACTIONS[platform])) {
        delete currentDevice.order;
      } else {
        currentDevice.order = normalized;
      }
    }

    if (currentDevice.placements || currentDevice.order) out[platform] = currentDevice;
    else delete out[platform];
  }

  if (patch.mobileActiveShortcuts === null) delete out.mobileActiveShortcuts;
  else if (typeof patch.mobileActiveShortcuts === 'boolean') out.mobileActiveShortcuts = patch.mobileActiveShortcuts;

  return out;
}

export function resolveComposerMobileActiveShortcuts(layout: ComposerLayout | undefined): boolean {
  return layout?.mobileActiveShortcuts ?? MOBILE_ACTIVE_SHORTCUTS_DEFAULT;
}

/**
 * 权限档是否「偏离默认」而视为激活（用于 `+` 菜单高亮与窄宽优先留存）。
 * 只有当前档位不同于该引擎下经过值域收敛的全局默认权限档时才返回 true。
 */
export function isComposerPermissionActive(
  engine: EngineId | string | undefined,
  currentMode: PermissionMode | undefined,
  defaultMode: PermissionMode | undefined,
): boolean {
  const engineId = normalizeEngineId(engine);
  const effectiveDefault = engineId
    ? normalizePermissionMode(engineId, defaultMode)
    : (defaultMode ?? 'default');
  const effectiveCurrent = engineId
    ? normalizePermissionMode(engineId, currentMode)
    : (currentMode ?? 'default');
  return effectiveCurrent !== effectiveDefault;
}

/** 查询某设备×动作的有效位置；缺省/未知回退设备默认，平台不支持的动作返回 null。 */
export function resolveComposerPlacement(
  layout: ComposerLayout | undefined,
  platform: ComposerPlatform,
  action: ComposerActionId,
): ComposerPlacement | null {
  if (!isComposerActionSupportedOnPlatform(platform, action)) return null;

  const stored = layout?.[platform]?.placements?.[action];
  if (stored === 'inline' || stored === 'menu' || stored === 'auto') {
    if (isComposerPlacementAllowed(platform, action, stored)) return stored;
  }
  return getComposerDefaultPlacement(platform, action);
}

export type ComposerWysiwygZone = 'menu' | 'inline';

export interface ComposerWysiwygZones {
  menu: ComposerActionId[];
  inline: ComposerActionId[];
}

/** 按当前设备有效落位拆分「+ 菜单」与「输入框底栏」两组有序条目。 */
export function resolveComposerWysiwygZones(
  layout: ComposerLayout | undefined,
  platform: ComposerPlatform,
): ComposerWysiwygZones {
  const ordered = resolveComposerOrderedActions(layout, platform);
  const menu: ComposerActionId[] = [];
  const inline: ComposerActionId[] = [];
  for (const action of ordered) {
    const placement = resolveComposerPlacement(layout, platform, action);
    if (placement === 'inline') inline.push(action);
    else if (placement !== null) menu.push(action);
  }
  return { menu, inline };
}

/**
 * 根据光标相对目标元素中线的先后方位（`before` / `after`）换算传给 `buildComposerWysiwygDropPatch` 的 `targetIndex`。
 * 同区向前/向后拖放统一按「插在目标前 / 后」结算，避免索引偏移反转。
 */
export function resolveComposerWysiwygDropIndex(input: {
  zoneItems: readonly ComposerActionId[];
  dragging: ComposerActionId;
  hoverAction: ComposerActionId;
  edge: 'before' | 'after';
}): number | null {
  if (input.dragging === input.hoverAction) return null;
  const hoverIdx = input.zoneItems.indexOf(input.hoverAction);
  if (hoverIdx < 0) return null;
  const rawInsert = input.edge === 'after' ? hoverIdx + 1 : hoverIdx;
  const fromIdx = input.zoneItems.indexOf(input.dragging);
  return fromIdx >= 0 && fromIdx < rawInsert ? rawInsert - 1 : rawInsert;
}

/**
 * 快捷按钮在 `+ 菜单` 与 `输入框底栏` 间切换位置（保持既有 `order` 不变，只更新 `placements`）。
 */
export function buildComposerZoneTogglePatch(
  layout: ComposerLayout | undefined,
  platform: ComposerPlatform,
  action: ComposerActionId,
  targetZone: ComposerWysiwygZone,
): ComposerLayoutPatch | null {
  if (!isComposerActionSupportedOnPlatform(platform, action)) return null;
  const options = composerPlacementOptions(action, platform);
  const nextPlacement: ComposerPlacement =
    targetZone === 'inline'
      ? 'inline'
      : options.includes('auto')
        ? 'auto'
        : 'menu';
  if (!isComposerPlacementAllowed(platform, action, nextPlacement)) return null;

  const currentPlacement = resolveComposerPlacement(layout, platform, action);
  if (currentPlacement === nextPlacement) return null;

  const def = getComposerDefaultPlacement(platform, action);
  return { [platform]: { placements: { [action]: nextPlacement === def ? null : nextPlacement } } };
}

/**
 * 计算 WYSIWYG 拖拽 / 跨区或区内移位后的最小稀疏补丁：
 * - `desktop` 支持在 `menu` 与 `inline` 内排序及跨区拖放（`expand` 拖入底栏设为 `inline`，拖回 `+` 菜单恢复 `auto`）；
 * - `mobile` 仅允许在 `menu` 内重排（Option B 禁止将动作常驻放到输入框底栏）。
 */
export function buildComposerWysiwygDropPatch(input: {
  layout: ComposerLayout | undefined;
  platform: ComposerPlatform;
  action: ComposerActionId;
  targetZone: ComposerWysiwygZone;
  targetIndex?: number;
}): ComposerLayoutPatch | null {
  const { layout, platform, action, targetZone } = input;
  if (!isComposerActionSupportedOnPlatform(platform, action)) return null;
  if (platform === 'mobile' && targetZone !== 'menu') return null;

  const currentPlacement = resolveComposerPlacement(layout, platform, action);
  if (!currentPlacement) return null;

  const zones = resolveComposerWysiwygZones(layout, platform);
  const currentZone: ComposerWysiwygZone = currentPlacement === 'inline' ? 'inline' : 'menu';
  const targetList = zones[targetZone].filter((id) => id !== action);
  const insertAt = clamp(input.targetIndex ?? targetList.length, 0, targetList.length);
  // 同区落回自身原位：不得因跨区元素穿插而静默改写全局 order。
  if (currentZone === targetZone && zones[targetZone].indexOf(action) === insertAt) {
    return null;
  }
  const anchorAction = targetList[insertAt];

  const orderedWithout = resolveComposerOrderedActions(layout, platform).filter((id) => id !== action);
  let globalIndex = orderedWithout.length;
  if (anchorAction) {
    const idx = orderedWithout.indexOf(anchorAction);
    if (idx >= 0) globalIndex = idx;
  } else if (targetList.length > 0) {
    const prevInZone = targetList[targetList.length - 1]!;
    const idx = orderedWithout.indexOf(prevInZone);
    if (idx >= 0) globalIndex = idx + 1;
  }
  const nextOrder = [...orderedWithout];
  nextOrder.splice(globalIndex, 0, action);

  let nextPlacement: ComposerPlacement = currentPlacement;
  if (platform === 'desktop') {
    if (targetZone === 'inline') {
      nextPlacement = 'inline';
    } else if (currentPlacement === 'inline') {
      nextPlacement = composerPlacementOptions(action, platform).includes('auto') ? 'auto' : 'menu';
    }
  }

  const prevOrder = resolveComposerOrderedActions(layout, platform);
  const orderChanged = !arraysEqual(nextOrder, prevOrder);
  const placementChanged = nextPlacement !== currentPlacement;
  if (!orderChanged && !placementChanged) return null;

  const devicePatch: ComposerDeviceLayoutPatch = {};
  if (placementChanged) {
    const def = getComposerDefaultPlacement(platform, action);
    devicePatch.placements = { [action]: nextPlacement === def ? null : nextPlacement };
  }
  if (orderChanged) {
    devicePatch.order = arraysEqual(nextOrder, COMPOSER_PLATFORM_ACTIONS[platform]) ? null : nextOrder;
  }
  return { [platform]: devicePatch };
}

/** 估算 13px font-medium UI 文本的像素宽度（区分 CJK 全角、窄标点与常规拉丁字符）。 */
export function estimateBarTextWidthPx(text: string): number {
  let width = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code > 0x2e7f) {
      width += 13;
    } else if (' |·.,:;!iIl1'.includes(text[i]!)) {
      width += 4.5;
    } else {
      width += 7.4;
    }
  }
  return Math.ceil(width);
}

/**
 * 纯函数：按卡片宽度、可用动作、用户顺序及 placement 计算内联显隐。
 * 只有 placement=inline 的动作参与常规内联；用户顺序越靠前越晚退避，激活项优先保留。
 */
export function resolveComposerBarLayout(input: ComposerBarLayoutInput): ComposerBarLayoutResult {
  const {
    platform,
    cardWidth,
    layout,
    supported,
    active = {},
    showCornerToggle = false,
    modelLabel = '',
    effortLabel = '',
    hasContextRing = false,
    metrics: metricOverrides,
    prev = null,
  } = input;

  const defaultMetrics =
    platform === 'mobile' ? MOBILE_COMPOSER_BAR_METRICS : DESKTOP_COMPOSER_BAR_METRICS;
  const metrics: ComposerBarMetrics = { ...defaultMetrics, ...metricOverrides };
  const availability = resolveComposerActionAvailability({ platform, supported });
  const orderedActions = resolveComposerOrderedActions(layout, platform);
  const orderIndex = new Map<ComposerActionId, number>(orderedActions.map((id, i) => [id, i]));

  const modelTextPx = modelLabel ? estimateBarTextWidthPx(modelLabel) : metrics.modelFallbackPx;
  const naturalModelOnlyPx = clamp(
    metrics.modelPillPaddingPx + modelTextPx,
    metrics.modelMinPx,
    metrics.modelMaxPx,
  );
  const effortSuffixPx = effortLabel ? metrics.effortSuffixPaddingPx + estimateBarTextWidthPx(effortLabel) : 0;
  const naturalFullPillPx = effortLabel
    ? clamp(naturalModelOnlyPx + effortSuffixPx, metrics.fullPillMinPx, metrics.fullPillMaxPx)
    : naturalModelOnlyPx;

  const hide = actionMap(true);
  const expandPlacement = availability.expand
    ? resolveComposerPlacement(layout, platform, 'expand')
    : null;
  const expandAutoInline = expandPlacement === 'auto' && showCornerToggle === true;
  const expandPreferenceInline = expandPlacement === 'inline';
  hide.expand = !(expandAutoInline || expandPreferenceInline);

  const mobileShortcuts =
    platform === 'mobile'
      ? (input.mobileActiveShortcuts ?? resolveComposerMobileActiveShortcuts(layout))
      : false;
  const isActiveShortcut = (action: ComposerActionId): boolean =>
    mobileShortcuts &&
    availability[action] &&
    active[action] === true &&
    MOBILE_ACTIVE_SHORTCUT_SET.has(action) &&
    resolveComposerPlacement(layout, platform, action) === 'menu';

  const candidateIds = orderedActions.filter((action) => {
    if (!availability[action]) return false;
    const placement = resolveComposerPlacement(layout, platform, action);
    return placement === 'inline' || isActiveShortcut(action);
  });

  candidateIds.sort((a, b) => {
    const activeDelta = (active[b] ? 1 : 0) - (active[a] ? 1 : 0);
    if (activeDelta !== 0) return activeDelta;
    return (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0);
  });

  const voiceSlotPx = input.hasVoice ? (metrics.voiceSlotPx ?? 0) : 0;
  const fixedExpandSlotPx = expandAutoInline ? metrics.expandSlotPx : 0;
  const ringSlotPx = hasContextRing ? metrics.contextRingSlotPx : 0;
  let keptSlotPx = 0;

  for (const action of candidateIds) {
    const slotPx = action === 'expand' ? metrics.expandSlotPx : metrics.itemSlotPx;
    const isActive = active[action] === true;
    const reservedPillPx = isActive
      ? Math.min(naturalModelOnlyPx, metrics.activeReservedMaxPx)
      : Math.min(naturalFullPillPx, metrics.inactiveReservedMaxPx);
    const hysteresis = prev?.hide[action] === true ? COMPOSER_BAR_HYSTERESIS_PX : 0;
    const requiredWidth =
      metrics.baseFixedPx +
      voiceSlotPx +
      fixedExpandSlotPx +
      keptSlotPx +
      slotPx +
      ringSlotPx +
      reservedPillPx +
      hysteresis;

    if (cardWidth >= requiredWidth) {
      hide[action] = false;
      keptSlotPx += slotPx;
    } else {
      hide[action] = true;
    }
  }

  const rightAvailPx = cardWidth - metrics.baseFixedPx - voiceSlotPx - fixedExpandSlotPx - keptSlotPx;

  const ringWasHidden = prev?.hideContextRing ?? false;
  const ringHysteresis = ringWasHidden ? COMPOSER_BAR_HYSTERESIS_PX : 0;
  const hideContextRing =
    hasContextRing &&
    (rightAvailPx < metrics.ringModelFloorPx + metrics.contextRingSlotPx + ringHysteresis ||
      cardWidth < metrics.ringMinCardWidthPx + ringHysteresis);

  const effectiveRingPx = hasContextRing && !hideContextRing ? metrics.contextRingSlotPx : 0;
  const pillAvailPx = rightAvailPx - effectiveRingPx;

  const effortWasHidden = prev?.hideEffort ?? false;
  const effortHysteresis = effortWasHidden ? COMPOSER_BAR_HYSTERESIS_PX : 0;
  const effortKeepFloorPx = Math.min(naturalFullPillPx, metrics.effortReservedMaxPx);
  const hideEffort =
    !!effortLabel &&
    (pillAvailPx < effortKeepFloorPx + effortHysteresis ||
      cardWidth < metrics.effortMinCardWidthPx + effortHysteresis);

  return { hide, hideEffort, hideContextRing, orderedActions };
}

/**
 * 菜单归属（严格按用户排序）：menu 项必在；inline 项仅在 hide 标记为收纳后进入；
 * 不支持项不占位；expand=auto 即使临时内联也始终保留菜单入口。
 */
export function resolveComposerMenuActions(input: ComposerMenuActionsInput): ComposerActionId[] {
  const availability = resolveComposerActionAvailability({
    platform: input.platform,
    supported: input.supported,
  });
  const ordered = resolveComposerOrderedActions(input.layout, input.platform);
  const out: ComposerActionId[] = [];

  for (const action of ordered) {
    if (!availability[action]) continue;
    const placement = resolveComposerPlacement(input.layout, input.platform, action);
    if (placement === null) continue;

    if (action === 'expand') {
      if (placement !== 'inline' || input.hide?.expand === true) out.push(action);
      continue;
    }
    if (placement === 'menu' || (placement === 'inline' && input.hide?.[action] === true)) {
      out.push(action);
    }
  }

  return out;
}
