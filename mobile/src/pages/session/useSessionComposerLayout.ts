/**
 * useSessionComposerLayout — 移动端 Composer 底栏的响应式接线与设置读取。
 *
 * 规则真源在 `@shared/composerLayout`：本 hook 只负责把真实会话能力、激活态、
 * 模型/思考/上下文状态与移动端像素口径喂给共享求解器，再把 `hide` / 菜单归属
 * 交给 `SessionComposerFooter`。这里不复制 placement、优先级或宽度算法。
 */

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import {
  COMPOSER_PLATFORM_ACTIONS,
  composerSwarmKind,
  isComposerPermissionActive,
  resolveComposerBarLayout,
  resolveComposerMenuActions,
  resolveComposerMobileActiveShortcuts,
  resolveComposerPlacement,
  type ComposerActionId,
  type ComposerBarLayoutResult,
  type ComposerBarMetrics,
  type ComposerLayout,
  type ComposerPlacement,
} from '@shared/composerLayout';
import { usesClaudeModelLabels } from '@shared/claudeModelLabels';
import { engineStripsModelPrefix } from '@shared/engineModelCatalog';
import { effortLabel } from '@shared/format';
import { modelDisplayLabel } from '@shared/modelCatalog';
import { normalizeEngineId } from '@shared/domain/engine';
import { permissionModesFor } from '@shared/permissionModes';

import { useI18nStore, useT } from '../../i18n';
import type { SessionRuntimeView } from '../../rpc/protocol';
import { useRemoteStore } from '../../store/remoteStore';

/** 首帧宽度兜底（与常见手机卡片宽度同量级）：避免求解器在 0 宽下先把右侧控件藏一帧。 */
export const MOBILE_DEFAULT_CARD_WIDTH = 390;

/**
 * 移动端像素口径（共享求解器的 device metrics 注入口）。
 *
 * 与桌面不同：触控圆钮 30px、卡片左右内边距更窄，且语音按钮也参与宽度收纳。
 * 口径目标是「常见 360–390pt 手机在默认档案下模型/思考/上下文/语音全部可见」，
 * 自定义项内联后先挤掉思考深度，再挤上下文环。
 */
export const MOBILE_COMPOSER_BAR_METRICS: Readonly<ComposerBarMetrics> = {
  baseFixedPx: 114,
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

export interface SessionComposerLayoutInput {
  /** Composer 卡片 DOM（`data-composer-card`）；宽度由 ResizeObserver 持续回写。 */
  cardRef: RefObject<HTMLElement | null>;
  engine: string;
  runtime: SessionRuntimeView | undefined;
  isPlan: boolean;
  planCapable: boolean;
  goalCapable: boolean;
  goalMode: boolean;
  swarmMode?: boolean;
  towerCapable: boolean;
  towerActive: boolean;
  raceActive: boolean;
  xagentCapable: boolean;
  xagentActive: boolean;
  sttEnabled: boolean;
  sttActive: boolean;
  isOverThreeLines: boolean;
  showExpandedInput: boolean;
}

export interface SessionComposerLayoutView {
  hide: Record<ComposerActionId, boolean>;
  hideEffort: boolean;
  hideContextRing: boolean;
  /** 当前应出现在加号菜单里的动作（共享归属；auto expand 常驻）。 */
  menuActions: ComposerActionId[];
  /** 菜单内是否有激活项 → 加号高亮。 */
  menuActive: boolean;
  /** 每个动作的有效 placement（null = 当前平台不支持）。 */
  placements: Partial<Record<ComposerActionId, ComposerPlacement | null>>;
  supported: Readonly<Partial<Record<ComposerActionId, boolean>>>;
  active: Readonly<Partial<Record<ComposerActionId, boolean>>>;
  mobileActiveShortcuts: boolean;
  /** 动作从左到右的排列顺序（同步控制底栏与加号菜单排序）。 */
  orderedActions: ComposerActionId[];
  /** 当前会话是否支持 ⚡ Swarm（Kimi KAP 或 Antigravity /swarm 前缀）。 */
  swarmCapable: boolean;
  /** 长文展开按钮是否内联显示（auto = 长文/已展开；inline = 直显；menu = 仅菜单）。 */
  expandVisible: boolean;
  cardWidth: number;
}

/** 旧宿主缺键为 undefined；新宿主空档案 `{}` 保持可编辑；异常载荷不进入布局。 */
export function readMobileComposerLayout(
  settings: { composerLayout?: unknown } | null | undefined,
): ComposerLayout | undefined {
  const raw = settings?.composerLayout;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  return raw as ComposerLayout;
}

export function useSessionComposerLayout(input: SessionComposerLayoutInput): SessionComposerLayoutView {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const settingsLoaded = useRemoteStore((s) => s.settings !== null);
  const layout = useRemoteStore((s) => s.settings?.composerLayout);
  const defaultPermissionMode = useRemoteStore((s) => s.settings?.defaultPermissionMode);
  const [cardWidth, setCardWidth] = useState(MOBILE_DEFAULT_CARD_WIDTH);
  const prevRef = useRef<ComposerBarLayoutResult | null>(null);

  useEffect(() => {
    const el = input.cardRef.current;
    if (!el) return;
    const updateWidth = (): void => {
      if (el.clientWidth > 0) setCardWidth(el.clientWidth);
    };
    updateWidth();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, [input.cardRef]);

  const { runtime, isPlan } = input;
  const engine = normalizeEngineId(input.engine);
  const modelId = runtime?.models?.current ?? '';
  const modelLabel = modelId
    ? modelDisplayLabel(
        modelId,
        {
          labels: runtime?.models?.labels,
          claudeAliases: usesClaudeModelLabels(engine) ? (runtime?.models?.labels ?? {}) : undefined,
          stripPrefix: engineStripsModelPrefix(engine),
          lang: locale,
        },
        { short: true },
      )
    : t('langAuto');

  const effortAvailable = runtime?.thinking?.available.filter(Boolean) ?? [];
  const currentEffort = runtime?.thinking?.current ?? '';
  const hasEffort = effortAvailable.length >= 2;
  const effortFollowDefault = !currentEffort || !effortAvailable.includes(currentEffort);
  const effortName = hasEffort
    ? effortFollowDefault
      ? t('langAuto')
      : effortLabel(currentEffort)
    : '';

  const permissionModes = runtime?.modes?.available?.length
    ? runtime.modes.available
    : engine
      ? [...permissionModesFor(engine)]
      : [];
  const permissionCurrent = runtime?.modes?.current ?? 'default';
  const permissionCapable = permissionModes.length > 1;
  const swarmKind = composerSwarmKind(engine, runtime?.capabilities);
  const swarmCapable = swarmKind !== null;
  const swarmActive =
    swarmKind === 'session-toggle'
      ? !!runtime?.swarm
      : swarmKind === 'slash-prefix'
        ? !!input.swarmMode
        : false;
  const xagentCapable = input.xagentCapable || input.xagentActive;
  const goalCapable = input.goalCapable || !!runtime?.goal;
  const voiceCapable = input.sttEnabled || input.sttActive;

  const supported = {
    plan: input.planCapable || isPlan,
    permission: permissionCapable,
    swarm: swarmCapable,
    tower: input.towerCapable,
    race: true,
    xagent: xagentCapable,
    goal: goalCapable,
    files: true,
    photos: true,
    voice: voiceCapable,
    expand: true,
  };
  const active: Partial<Record<ComposerActionId, boolean>> = {
    plan: isPlan,
    permission:
      settingsLoaded && isComposerPermissionActive(engine, permissionCurrent, defaultPermissionMode),
    swarm: swarmActive,
    tower: input.towerActive,
    race: input.raceActive,
    xagent: input.xagentActive,
    goal: input.goalMode,
    files: false,
    photos: false,
    voice: input.sttActive,
    expand: input.showExpandedInput,
  };
  const hasContextRing = !!runtime?.usage && runtime.usage.size > 0;
  const mobileActiveShortcuts = resolveComposerMobileActiveShortcuts(layout);
  const metrics = MOBILE_COMPOSER_BAR_METRICS;

  const next = resolveComposerBarLayout({
    platform: 'mobile',
    engine,
    cardWidth,
    layout,
    supported,
    active,
    mobileActiveShortcuts,
    showCornerToggle: input.isOverThreeLines || input.showExpandedInput,
    modelLabel,
    effortLabel: effortName,
    hasContextRing,
    metrics,
    prev: prevRef.current,
  });
  useLayoutEffect(() => {
    prevRef.current = {
      hide: next.hide,
      hideEffort: next.hideEffort,
      hideContextRing: next.hideContextRing,
      orderedActions: next.orderedActions,
    };
  }, [next]);

  const placements: Partial<Record<ComposerActionId, ComposerPlacement | null>> = {};
  for (const action of COMPOSER_PLATFORM_ACTIONS.mobile) {
    placements[action] = resolveComposerPlacement(layout, 'mobile', action);
  }

  const hide = next.hide;
  const expandPlacement = placements.expand ?? null;
  const menuActions = resolveComposerMenuActions({
    platform: 'mobile',
    layout,
    supported,
    hide,
  });

  const expandVisible = expandPlacement !== 'menu' && !hide.expand;

  return {
    hide,
    hideEffort: next.hideEffort,
    hideContextRing: next.hideContextRing,
    menuActions,
    menuActive: menuActions.some((action) => active[action] === true),
    placements,
    supported,
    active,
    mobileActiveShortcuts,
    orderedActions: next.orderedActions,
    swarmCapable,
    expandVisible,
    cardWidth,
  };
}
