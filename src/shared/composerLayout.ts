/**
 * composerLayout — 双端输入框（Composer）功能动作的位置偏好、稀疏持久化与宽度退避真源。
 *
 * 纯规则层：不读 store / DOM / React；桌面与移动端只负责把真实会话能力、激活态与
 * 卡片宽度传进来，再按 `hide` / `hideEffort` / `hideContextRing` 接线。
 */

import { ENGINE_IDS } from './engines';
import { planModeEngineSupported, normalizeEngineId, type EngineId } from './domain/engine';
import { capabilityOf, engineSupportsAgentPreset } from './engineCapabilities';
import { hasPermissionAxis } from './permissionModes';

export type ComposerPlatform = 'desktop' | 'mobile';

/** 可自定义位置的动作。浏览器控制、电脑控制、账号切换固定入口，不在本模型内。 */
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
  | 'voice'
  | 'expand';

export type ComposerPlacement = 'inline' | 'menu' | 'auto';

export const COMPOSER_PLATFORMS: readonly ComposerPlatform[] = ['desktop', 'mobile'];

export const COMPOSER_ACTION_IDS: readonly ComposerActionId[] = [
  'plan',
  'permission',
  'swarm',
  'tower',
  'race',
  'xagent',
  'goal',
  'files',
  'photos',
  'voice',
  'expand',
];

/** 单设备可用的动作集合：swarm 仅桌面；photos / voice 仅移动。 */
export const COMPOSER_PLATFORM_ACTIONS: Readonly<Record<ComposerPlatform, readonly ComposerActionId[]>> = {
  desktop: ['plan', 'permission', 'swarm', 'tower', 'race', 'xagent', 'goal', 'files', 'expand'],
  mobile: ['plan', 'permission', 'tower', 'race', 'xagent', 'goal', 'files', 'photos', 'voice', 'expand'],
};

/** 宽度退避优先级（越靠前越晚收起）；前七项冻结桌面既有顺序。 */
export const COMPOSER_ACTION_PRIORITY: readonly ComposerActionId[] = COMPOSER_ACTION_IDS;

export const COMPOSER_AUTO_PLACEMENT_ACTIONS: readonly ComposerActionId[] = ['expand'];

export function composerPlacementOptions(action: ComposerActionId): readonly ComposerPlacement[] {
  return COMPOSER_AUTO_PLACEMENT_ACTIONS.includes(action) ? ['auto', 'inline', 'menu'] : ['inline', 'menu'];
}

export const COMPOSER_DEFAULT_PLACEMENTS: Readonly<
  Record<ComposerPlatform, Readonly<Partial<Record<ComposerActionId, ComposerPlacement>>>>
> = {
  desktop: {
    plan: 'inline',
    permission: 'inline',
    swarm: 'inline',
    tower: 'inline',
    race: 'inline',
    xagent: 'inline',
    goal: 'inline',
    files: 'menu',
    expand: 'auto',
  },
  mobile: {
    plan: 'menu',
    permission: 'menu',
    tower: 'menu',
    race: 'menu',
    xagent: 'menu',
    goal: 'menu',
    files: 'menu',
    photos: 'menu',
    voice: 'inline',
    expand: 'auto',
  },
};

/** 移动端 activeShortcuts 是设置级布尔，默认开启。 */
export const MOBILE_ACTIVE_SHORTCUTS_DEFAULT = true;

export const COMPOSER_BAR_HYSTERESIS_PX = 6;

export type ComposerActionPlacements = Partial<Record<ComposerActionId, ComposerPlacement | null>>;
export type ComposerEngineLayout = Partial<Record<EngineId, ComposerActionPlacements>>;
export type ComposerLayout = Partial<Record<ComposerPlatform, ComposerEngineLayout>> & {
  mobileActiveShortcuts?: boolean;
};

/** 合并补丁：引擎值 null = 清空该引擎覆盖，动作值 null = 只清该动作。 */
export type ComposerEnginePatch = Partial<Record<EngineId, ComposerActionPlacements | null>>;
export type ComposerLayoutPatch = Partial<Record<ComposerPlatform, ComposerEnginePatch>> & {
  mobileActiveShortcuts?: boolean | null;
};

export interface ComposerActionAvailabilityInput {
  platform: ComposerPlatform;
  /** 当前会话/引擎能力：只需给出 false；缺省视为平台内支持。 */
  supported?: Readonly<Partial<Record<ComposerActionId, boolean>>>;
}

export interface ComposerBarMetrics {
  baseFixedPx: number;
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

/** 桌面既有像素口径（迁移自 renderer/composerBarLayout.ts，默认结果必须逐位一致）。 */
export const DESKTOP_COMPOSER_BAR_METRICS: Readonly<ComposerBarMetrics> = {
  baseFixedPx: 140,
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

export interface ComposerBarLayoutInput {
  platform: ComposerPlatform;
  engine?: EngineId;
  cardWidth: number;
  layout?: ComposerLayout;
  /** 当前会话/引擎能力：只需给出 false；缺省视为平台内支持。false 的动作不占槽位也不进菜单。 */
  supported?: Readonly<Partial<Record<ComposerActionId, boolean>>>;
  active?: Readonly<Partial<Record<ComposerActionId, boolean>>>;
  /** 移动端「激活模式显示快捷图标」：缺省取 `resolveComposerMobileActiveShortcuts(layout)`（默认开启）。
   *  仅 plan/goal/xagent 在 placement=menu 且 active 时可作为额外内联候选；菜单条目始终保留。 */
  mobileActiveShortcuts?: boolean;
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
}

export interface ComposerMenuActionsInput {
  platform: ComposerPlatform;
  engine?: EngineId;
  layout?: ComposerLayout;
  supported?: Readonly<Partial<Record<ComposerActionId, boolean>>>;
  hide?: Readonly<Partial<Record<ComposerActionId, boolean>>>;
}

/** 激活后可临时提升为内联快捷入口的动作（仅移动端；placement=menu 时菜单仍保留）。 */
export const MOBILE_ACTIVE_SHORTCUT_ACTIONS: readonly ComposerActionId[] = ['plan', 'goal', 'xagent'];

const MOBILE_ACTIVE_SHORTCUT_SET: ReadonlySet<ComposerActionId> = new Set(MOBILE_ACTIVE_SHORTCUT_ACTIONS);

const ACTION_ID_SET: ReadonlySet<string> = new Set(COMPOSER_ACTION_IDS);

const PLATFORM_ACTION_SETS: Readonly<Record<ComposerPlatform, ReadonlySet<ComposerActionId>>> = {
  desktop: new Set(COMPOSER_PLATFORM_ACTIONS.desktop),
  mobile: new Set(COMPOSER_PLATFORM_ACTIONS.mobile),
};

const ACTION_PRIORITY_INDEX: ReadonlyMap<ComposerActionId, number> = new Map(
  COMPOSER_ACTION_PRIORITY.map((id, index) => [id, index]),
);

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
    voice: value,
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

function isPlacementAllowedForAction(action: ComposerActionId, placement: ComposerPlacement): boolean {
  return placement !== 'auto' || action === 'expand';
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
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

/**
 * 设置页的动作可用性：available = 可配置；conditional = 依赖会话模式/preset，
 * 仍展示但标注「随会话模式可用」；unsupported = 不展示。
 *
 * 引擎能力判定全部走共享真源，消费端（桌面设置页、后续移动端）不得再写引擎名单：
 *   · plan → `planModeEngineSupported`（dsh 等 preset 引擎标 conditional，不隐藏）；
 *   · permission → `hasPermissionAxis`（Pi 无审批轴）；
 *   · goal / swarm / tower → `capabilityOf(...).state === 'native'`（emulated/unsupported 不外露）；
 *   · 其余动作只受平台动作面约束（files / photos / voice / expand / race / xagent）。
 *
 * 真实会话的动态能力（adapter 实况、dsh 具体 preset）仍由 Composer 侧最终裁决，
 * 本函数只决定设置项是否值得展示。
 */
export type ComposerSettingsActionState = 'available' | 'conditional' | 'unsupported';

export function resolveComposerSettingsActionState(
  platform: ComposerPlatform,
  engine: EngineId,
  action: ComposerActionId,
): ComposerSettingsActionState {
  if (!isComposerActionSupportedOnPlatform(platform, action)) return 'unsupported';

  switch (action) {
    case 'plan':
      if (!planModeEngineSupported(engine)) return 'unsupported';
      return engineSupportsAgentPreset(engine) ? 'conditional' : 'available';
    case 'permission':
      return hasPermissionAxis(engine) ? 'available' : 'unsupported';
    case 'goal':
    case 'swarm':
    case 'tower':
      return capabilityOf(engine, action)?.state === 'native' ? 'available' : 'unsupported';
    default:
      return 'available';
  }
}

/** 清洗持久化配置：未知平台/引擎/动作、非法 placement 与非 expand 的 auto 一律剔除。 */
export function sanitizeComposerLayout(raw: unknown): ComposerLayout;
export function sanitizeComposerLayout(raw: unknown, forPatch: true): ComposerLayoutPatch;
export function sanitizeComposerLayout(raw: unknown, forPatch = false): ComposerLayoutPatch {
  const out: ComposerLayoutPatch = {};
  if (!isPlainObject(raw)) return out;

  for (const platform of COMPOSER_PLATFORMS) {
    const rawDevice = raw[platform];
    if (!isPlainObject(rawDevice)) continue;

    const device: ComposerEnginePatch = {};
    for (const [rawEngine, rawActions] of Object.entries(rawDevice)) {
      const engine = normalizeEngineId(rawEngine);
      if (!engine) continue;
      if (rawActions === null && forPatch) {
        device[engine] = null;
        continue;
      }
      if (!isPlainObject(rawActions)) continue;

      const existing = device[engine];
      const actions: ComposerActionPlacements = existing ?? {};
      for (const [rawAction, rawPlacement] of Object.entries(rawActions)) {
        if (!isComposerActionId(rawAction)) continue;
        if (!isComposerActionSupportedOnPlatform(platform, rawAction)) continue;
        if (rawPlacement === null) {
          actions[rawAction] = null;
          continue;
        }
        if (!isPlacement(rawPlacement) || !isPlacementAllowedForAction(rawAction, rawPlacement)) continue;
        actions[rawAction] = rawPlacement;
      }
      if (Object.keys(actions).length > 0) device[engine] = actions;
    }
    if (Object.keys(device).length > 0) out[platform] = device;
  }
  if (typeof raw.mobileActiveShortcuts === 'boolean' || (forPatch && raw.mobileActiveShortcuts === null)) {
    out.mobileActiveShortcuts = raw.mobileActiveShortcuts;
  }

  return out;
}

export function sanitizeComposerLayoutPatch(raw: unknown): ComposerLayoutPatch {
  return sanitizeComposerLayout(raw, true);
}

/** 按设备/引擎/动作增量合并；未出现在补丁里的层级原样保留且不与输入共享引用。 */
export function mergeComposerLayout(
  base: ComposerLayout | undefined,
  patch: ComposerLayoutPatch | undefined,
): ComposerLayout {
  const out = sanitizeComposerLayout(base);
  if (!isPlainObject(patch)) return out;

  for (const platform of COMPOSER_PLATFORMS) {
    const rawDevice = patch[platform];
    if (!isPlainObject(rawDevice)) continue;

    for (const [rawEngine, rawEnginePatch] of Object.entries(rawDevice)) {
      const engine = normalizeEngineId(rawEngine);
      if (!engine) continue;

      if (rawEnginePatch === null) {
        const device = out[platform];
        if (!device || !(engine in device)) continue;
        delete device[engine];
        if (Object.keys(device).length === 0) delete out[platform];
        continue;
      }
      if (!isPlainObject(rawEnginePatch)) continue;

      const device = out[platform] ?? {};
      const actions: ComposerActionPlacements = device[engine] ?? {};
      let changed = false;

      for (const [rawAction, rawPlacement] of Object.entries(rawEnginePatch)) {
        if (!isComposerActionId(rawAction)) continue;
        if (!isComposerActionSupportedOnPlatform(platform, rawAction)) continue;

        if (rawPlacement === null) {
          if (rawAction in actions) {
            delete actions[rawAction];
            changed = true;
          }
          continue;
        }
        if (!isPlacement(rawPlacement) || !isPlacementAllowedForAction(rawAction, rawPlacement)) continue;
        actions[rawAction] = rawPlacement;
        changed = true;
      }

      if (!changed) continue;
      if (Object.keys(actions).length > 0) device[engine] = actions;
      else delete device[engine];
      if (Object.keys(device).length > 0) out[platform] = device;
      else delete out[platform];
    }
  }

  if (patch.mobileActiveShortcuts === null) delete out.mobileActiveShortcuts;
  else if (typeof patch.mobileActiveShortcuts === 'boolean') out.mobileActiveShortcuts = patch.mobileActiveShortcuts;
  return out;
}

export function resolveComposerMobileActiveShortcuts(layout: ComposerLayout | undefined): boolean {
  return layout?.mobileActiveShortcuts ?? MOBILE_ACTIVE_SHORTCUTS_DEFAULT;
}

/** 查询某设备×引擎×动作的有效位置；非法/未知值回退设备默认，平台不支持的动作返回 null。 */
export function resolveComposerPlacement(
  layout: ComposerLayout | undefined,
  platform: ComposerPlatform,
  engine: EngineId | undefined,
  action: ComposerActionId,
): ComposerPlacement | null {
  if (!isComposerActionSupportedOnPlatform(platform, action)) return null;

  const stored = engine ? layout?.[platform]?.[engine]?.[action] : undefined;
  if (stored === 'inline' || stored === 'menu' || stored === 'auto') {
    if (isPlacementAllowedForAction(action, stored)) return stored;
  }
  return getComposerDefaultPlacement(platform, action);
}

/**
 * 生成「把 from 设备档案复制到 to」的增量补丁：
 * 对每个已知引擎逐动作比较源有效位置与目标默认值 —— 不同则覆盖，相同则写 null 清除；
 * 目标平台独有动作（源端没有）不写入，保留目标已有偏好。返回的对象不与源 layout 共享引用。
 */
export function buildComposerDeviceCopyPatch(
  layout: ComposerLayout | undefined,
  from: ComposerPlatform,
  to: ComposerPlatform,
): ComposerLayoutPatch {
  const source = sanitizeComposerLayout(layout);
  const devicePatch: ComposerEnginePatch = {};

  for (const engine of ENGINE_IDS) {
    const actions: ComposerActionPlacements = {};
    for (const action of COMPOSER_PLATFORM_ACTIONS[to]) {
      if (!isComposerActionSupportedOnPlatform(from, action)) continue;
      const targetDefault = getComposerDefaultPlacement(to, action);
      const sourcePlacement = resolveComposerPlacement(source, from, engine, action);
      if (targetDefault === null) continue;
      actions[action] = sourcePlacement === targetDefault ? null : sourcePlacement;
    }
    devicePatch[engine] = actions;
  }

  return { [to]: devicePatch };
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
 * 纯函数：按卡片宽度、可用动作及其 placement 计算内联显隐。
 * 只有 placement=inline 的动作参与退避；menu 动作永不因宽度或 active 被提升为内联。
 */
export function resolveComposerBarLayout(input: ComposerBarLayoutInput): ComposerBarLayoutResult {
  const {
    platform,
    engine,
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

  const metrics: ComposerBarMetrics = { ...DESKTOP_COMPOSER_BAR_METRICS, ...metricOverrides };
  const availability = resolveComposerActionAvailability({ platform, supported });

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
    ? resolveComposerPlacement(layout, platform, engine, 'expand')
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
    resolveComposerPlacement(layout, platform, engine, action) === 'menu';

  const candidateIds = COMPOSER_ACTION_PRIORITY.filter((action) => {
    if (!availability[action]) return false;
    const placement = resolveComposerPlacement(layout, platform, engine, action);
    return placement === 'inline' || isActiveShortcut(action);
  });

  candidateIds.sort((a, b) => {
    const activeDelta = (active[b] ? 1 : 0) - (active[a] ? 1 : 0);
    if (activeDelta !== 0) return activeDelta;
    return (ACTION_PRIORITY_INDEX.get(a) ?? 0) - (ACTION_PRIORITY_INDEX.get(b) ?? 0);
  });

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

  const rightAvailPx = cardWidth - metrics.baseFixedPx - fixedExpandSlotPx - keptSlotPx;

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

  return { hide, hideEffort, hideContextRing };
}

/**
 * 菜单归属：menu 项必在；inline 项仅在 hide 标记为收纳后进入；
 * 不支持项不占位；expand=auto 即使临时内联也始终保留菜单入口。
 */
export function resolveComposerMenuActions(input: ComposerMenuActionsInput): ComposerActionId[] {
  const availability = resolveComposerActionAvailability({
    platform: input.platform,
    supported: input.supported,
  });
  const out: ComposerActionId[] = [];

  for (const action of COMPOSER_ACTION_PRIORITY) {
    if (!availability[action]) continue;
    const placement = resolveComposerPlacement(input.layout, input.platform, input.engine, action);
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
