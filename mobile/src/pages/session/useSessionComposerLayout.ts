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
  MOBILE_COMPOSER_BAR_METRICS,
  composerSwarmKind,
  isComposerPermissionActive,
  resolveComposerBarLayout,
  resolveComposerMenuActions,
  resolveComposerMobileActiveShortcuts,
  resolveComposerModelProviderMode,
  resolveComposerPlacement,
  resolveComposerShowModelProvider,
  resolveComposerShowProviderHost,
  type ComposerActionId,
  type ComposerBarLayoutResult,
  type ComposerLayout,
  type ComposerPlacement,
} from '@shared/composerLayout';
import { effortLabel } from '@shared/format';
import { normalizeEngineId } from '@shared/domain/engine';
import { permissionModesFor } from '@shared/permissionModes';

import { useI18nStore, useT } from '../../i18n';
import type { SessionRuntimeView } from '../../rpc/protocol';
import { useRemoteStore } from '../../store/remoteStore';
import { resolveMobileSessionModelPresentation } from '../../components/SessionToolbar';

export { MOBILE_COMPOSER_BAR_METRICS } from '@shared/composerLayout';

/** 首帧宽度兜底（与常见手机卡片宽度同量级）：避免求解器在 0 宽下先把右侧控件藏一帧。 */
export const MOBILE_DEFAULT_CARD_WIDTH = 390;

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
  sessionLinkCapable?: boolean;
  sessionLinkActive?: boolean;
  promptsSupported?: boolean;
  sttEnabled: boolean;
  sttActive: boolean;
  isOverThreeLines: boolean;
  showExpandedInput: boolean;
}

export interface SessionComposerLayoutView {
  hide: Record<ComposerActionId, boolean>;
  hideEffort: boolean;
  hideContextRing: boolean;
  hideModelProvider: boolean;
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
  /** 语音输入是否可用（由设置开启或在录音中决定，非可配置项）。 */
  voiceCapable: boolean;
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
  const [widthMeasured, setWidthMeasured] = useState(false);
  const prevRef = useRef<ComposerBarLayoutResult | null>(null);

  useLayoutEffect(() => {
    const el = input.cardRef.current;
    if (!el || el.clientWidth <= 0) return;
    setCardWidth(el.clientWidth);
    setWidthMeasured(true);
  }, [input.cardRef]);

  useEffect(() => {
    const el = input.cardRef.current;
    if (!el) return;
    const updateWidth = (): void => {
      if (el.clientWidth > 0) {
        setCardWidth(el.clientWidth);
        setWidthMeasured(true);
      }
    };
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, [input.cardRef]);

  const { runtime, isPlan } = input;
  const engine = normalizeEngineId(input.engine);
  const showModelProvider = resolveComposerShowModelProvider(layout, 'mobile');
  const modelProviderMode = resolveComposerModelProviderMode(layout, 'mobile');
  const showProviderHost = resolveComposerShowProviderHost(layout, 'mobile');
  const modelPresentation = resolveMobileSessionModelPresentation({
    runtime,
    engine,
    locale,
    langAutoLabel: t('langAuto'),
    showModelProvider,
    modelProviderMode,
    showProviderHost,
    customFallbackLabel: t('composerSettingsProviderCustomFallback'),
  });
  const modelLabel = modelPresentation.activeShortParts.model;
  const modelProviderLabel = widthMeasured ? modelPresentation.providerLabelForLayout : '';

  const effortAvailable = runtime?.thinking?.available.filter(Boolean) ?? [];
  const currentEffort = runtime?.thinking?.current ?? '';
  /** 单档也带后缀（与桌面底栏同口径）：值域非空即视为有思考深度面。 */
  const hasEffort = effortAvailable.length >= 1;
  const effortFollowDefault = !currentEffort || !effortAvailable.includes(currentEffort);
  const effortName = hasEffort
    ? effortFollowDefault
      ? t('engineDefaultFollow')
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
  const sessionLinkCapable = input.sessionLinkCapable !== false;
  const goalCapable = input.goalCapable || !!runtime?.goal;
  const voiceCapable = input.sttEnabled || input.sttActive;

  const supported = {
    plan: input.planCapable || isPlan,
    prompts: input.promptsSupported !== false,
    permission: permissionCapable,
    swarm: swarmCapable,
    tower: input.towerCapable,
    race: true,
    xagent: xagentCapable,
    sessionLink: sessionLinkCapable,
    goal: goalCapable,
    files: true,
    photos: true,
    expand: true,
  };
  const active: Partial<Record<ComposerActionId, boolean>> = {
    plan: isPlan,
    prompts: false,
    permission:
      settingsLoaded && isComposerPermissionActive(engine, permissionCurrent, defaultPermissionMode),
    swarm: swarmActive,
    tower: input.towerActive,
    race: input.raceActive,
    xagent: input.xagentActive,
    sessionLink: input.sessionLinkActive,
    goal: input.goalMode || !!runtime?.goal,
    files: false,
    photos: false,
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
    hasVoice: voiceCapable,
    showCornerToggle: input.isOverThreeLines || input.showExpandedInput,
    modelProviderLabel,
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
      hideModelProvider: next.hideModelProvider,
      hideVoice: next.hideVoice,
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

  const menuActive = menuActions.some((action) =>
    action === 'expand' ? hide.expand && active.expand === true : active[action] === true,
  );

  return {
    hide,
    hideEffort: next.hideEffort,
    hideContextRing: next.hideContextRing,
    hideModelProvider: next.hideModelProvider,
    menuActions,
    menuActive,
    placements,
    supported,
    active,
    mobileActiveShortcuts,
    orderedActions: next.orderedActions,
    swarmCapable,
    voiceCapable,
    expandVisible,
    cardWidth,
  };
}
