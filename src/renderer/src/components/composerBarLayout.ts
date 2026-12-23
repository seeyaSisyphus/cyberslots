/**
 * composerBarLayout — 桌面端输入框（Composer）底栏的响应式接线与旧公共导出面。
 *
 * 宽度退避、placement 与菜单归属的唯一真源是 `@shared/composerLayout`：本文件只做
 * 三件事 —— ① 保留既有七项常量/结果字段的薄兼容映射；② 把会话能力、激活态、
 * 模型/思考/上下文/长文展开状态喂给共享求解器；③ 提供 ResizeObserver 驱动的 Hook。
 * 严禁在此另起第二份像素算法或 placement 规则。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';

import { antigravityAccountPoolSupported, mergeAntigravityCatalogModels } from '@shared/antigravity';
import {
  buildCodexSessionProviderScope,
  engineSupportsSessionProviderSwitch,
  resolveCodexCatalogForSession,
} from '@shared/codexProvider';
import {
  COMPOSER_ACTION_PRIORITY,
  composerSwarmKind,
  isComposerPermissionActive,
  resolveComposerBarLayout as resolveSharedComposerBarLayout,
  resolveComposerMenuActions,
  resolveComposerModelProviderMode,
  resolveComposerShowModelProvider,
  resolveComposerShowProviderHost,
  type ComposerActionId,
  type ComposerBarLayoutResult as SharedComposerBarLayoutResult,
  type ComposerLayout,
} from '@shared/composerLayout';
import type { EngineId } from '@shared/domain/engine';
import { modelDisplayLabel } from '@shared/engineModelCatalog';
import { isDesktopVoiceEnabled } from '@shared/stt';
import { resolveEffectiveEffort } from '../effort';
import { useLang, useT, type MsgKey } from '../i18n';
import { antigravityModelsForSession } from '../store/antigravityCatalogLoader';
import { useChatStore } from '../store/chatStore';
import { useEngineConfigsSnapshot } from '../store/engineConfigsSnapshot';
import { needsPiCatalog } from '../store/piCatalogLoader';
import { useRaceStore } from '../store/raceStore';
import { hiddenModelSlugs, modelPickerFallback } from './modelPickerFallback';
import { resolveSessionModelPresentation } from './composer/modelPickerHelpers';
import { usePermissionModes } from './permissionModes';
import { racesForComposer } from './race/RaceStatusPill';

export { COMPOSER_BAR_HYSTERESIS_PX, estimateBarTextWidthPx } from '@shared/composerLayout';

/** 旧公共 API：底栏七个模式开关（不含 files/expand 等新动作）。 */
export type ComposerBarItemId = 'plan' | 'permission' | 'swarm' | 'tower' | 'race' | 'xagent' | 'goal';

const BAR_ITEM_IDS: readonly ComposerBarItemId[] = [
  'plan',
  'permission',
  'swarm',
  'tower',
  'race',
  'xagent',
  'goal',
];

/** 基础留存优先级（从高到低）直接继承共享优先级的前七项，避免第二份顺序表。 */
export const COMPOSER_BAR_BASE_PRIORITY: readonly ComposerBarItemId[] = COMPOSER_ACTION_PRIORITY.filter(
  (id): id is ComposerBarItemId => (BAR_ITEM_IDS as readonly string[]).includes(id),
);

export interface ComposerBarLayoutInput {
  /** 输入框卡片当前宽度（px）。 */
  cardWidth: number;
  /** 各左侧模式开关是否由当前引擎/会话支持（false = 不渲染，不占槽位也不进 + 菜单）。 */
  present: Readonly<Partial<Record<ComposerBarItemId, boolean>>>;
  /** 各动作当前是否处于激活态（激活项优先保留在底栏）。 */
  active?: Partial<Record<ComposerActionId, boolean>>;
  /** 长文收放按钮当前是否在底栏内联显示（仅 expand=auto 时作为触发信号）。 */
  showCornerToggle?: boolean;
  /** 桌面端语音输入是否已开启。 */
  hasVoice?: boolean;
  /** 桌面端是否正在录音或收尾冲刷中（强制内联保留停止钮）。 */
  voiceActive?: boolean;
  /** 右侧模型短显示名（如 "DeepSeek V4.1 Flash"）。 */
  modelLabel?: string;
  /** 仅在「设置开启 && 实际多 provider && 当前模型有非重复 provider」时传入。 */
  modelProviderLabel?: string;
  /** 右侧思考深度显示文案（如 "Max"）；无思考档位时传空串或 undefined。 */
  effortLabel?: string;
  /** 右侧上下文环当前是否具备有效数据（usage.size > 0）。 */
  hasContextRing?: boolean;
  /** 上一帧的计算结果（用于提供 ±6px 迟滞防抖）。 */
  prev?: ComposerBarLayoutResult | null;
  /** 当前引擎；缺省/未知时不读取任何引擎覆盖，直接使用平台默认位置。 */
  engine?: EngineId;
  /** 设备 × 引擎的位置偏好；缺省 = 共享默认（七项 inline / files menu / expand auto）。 */
  layout?: ComposerLayout;
  /** files/expand 等新动作的会话能力；缺省视为支持。 */
  supported?: Readonly<Partial<Record<ComposerActionId, boolean>>>;
}

export interface ComposerBarLayoutResult {
  hideGoal: boolean;
  hideXAgent: boolean;
  hideRace: boolean;
  hideTower: boolean;
  hideSwarm: boolean;
  hidePermission: boolean;
  hidePlan: boolean;
  hideEffort: boolean;
  hideContextRing: boolean;
  hideModelProvider: boolean;
  /** 底栏 AnimatedBarItem 实际显隐（已合取 capability/usage 存在性，彻底消除空壳 6px 幽灵间距）。 */
  barPermission: boolean;
  barPlan: boolean;
  barSwarm: boolean;
  barTower: boolean;
  barRace: boolean;
  barXAgent: boolean;
  barGoal: boolean;
  barContextRing: boolean;
  /** 共享求解器的完整显隐（含 files/expand），供菜单归属与新增接线使用。 */
  hide: Record<ComposerActionId, boolean>;
  /** 当前应出现在 + 菜单里的动作（共享归属；auto expand 常驻菜单）。 */
  menuActions: ComposerActionId[];
  /** 当前设备的动作顺序（决定底栏左到右顺序）。 */
  orderedActions: ComposerActionId[];
  hideFiles: boolean;
  barFiles: boolean;
  hideExpand: boolean;
  barExpand: boolean;
  hideSessionLink: boolean;
  barSessionLink: boolean;
  hidePrompts: boolean;
  barPrompts: boolean;
  hideVoice: boolean;
  barVoice: boolean;
  voiceMenuVisible: boolean;
}

function supportedFromPresent(
  present: Readonly<Partial<Record<ComposerBarItemId, boolean>>>,
  extra: Readonly<Partial<Record<ComposerActionId, boolean>>> | undefined,
): Partial<Record<ComposerActionId, boolean>> {
  const supported: Partial<Record<ComposerActionId, boolean>> = { ...extra };
  for (const id of BAR_ITEM_IDS) supported[id] = present[id] === true;
  // files/expand/sessionLink 没有会话级能力快照：缺省支持，显式 false 才门禁。
  supported.files = extra?.files ?? true;
  supported.expand = extra?.expand ?? true;
  supported.sessionLink = extra?.sessionLink ?? true;
  supported.prompts = extra?.prompts ?? true;
  return supported;
}

/** 旧结果只带七个 hideX 字段；补全成共享求解器需要的完整 hide 映射。 */
function toSharedPrev(prev: ComposerBarLayoutResult | null | undefined): SharedComposerBarLayoutResult | null {
  if (!prev) return null;
  if (prev.hide) {
    return {
      hide: prev.hide,
      hideEffort: prev.hideEffort,
      hideContextRing: prev.hideContextRing,
      hideModelProvider: prev.hideModelProvider,
      hideVoice: prev.hideVoice,
      orderedActions: prev.orderedActions ?? [...COMPOSER_ACTION_PRIORITY],
    };
  }
  return {
    hide: {
      plan: prev.hidePlan,
      prompts: prev.hidePrompts ?? false,
      permission: prev.hidePermission,
      swarm: prev.hideSwarm,
      tower: prev.hideTower,
      race: prev.hideRace,
      xagent: prev.hideXAgent,
      sessionLink: prev.hideSessionLink ?? true,
      goal: prev.hideGoal,
      files: true,
      photos: true,
      expand: prev.hideExpand ?? true,
    },
    hideEffort: prev.hideEffort,
    hideContextRing: prev.hideContextRing,
    hideModelProvider: prev.hideModelProvider ?? true,
    hideVoice: prev.hideVoice,
    orderedActions: [...COMPOSER_ACTION_PRIORITY],
  };
}

/**
 * 纯函数：薄兼容入口。宽度与 placement 全部委托 `@shared/composerLayout`，
 * 这里只把共享结果映射回旧七项字段，并补充 files/expand 与菜单归属。
 */
export function resolveComposerBarLayout(input: ComposerBarLayoutInput): ComposerBarLayoutResult {
  const {
    cardWidth,
    present,
    active = {},
    showCornerToggle = false,
    hasVoice = false,
    voiceActive = false,
    modelProviderLabel = '',
    modelLabel = '',
    effortLabel = '',
    hasContextRing = false,
    prev = null,
    engine,
    layout,
    supported: extraSupported,
  } = input;

  const supported = supportedFromPresent(present, extraSupported);
  const shared = resolveSharedComposerBarLayout({
    platform: 'desktop',
    engine,
    cardWidth,
    layout,
    supported,
    active,
    hasVoice,
    voiceActive,
    showCornerToggle,
    modelProviderLabel,
    modelLabel,
    effortLabel,
    hasContextRing,
    prev: toSharedPrev(prev),
  });

  const menuActions = resolveComposerMenuActions({
    platform: 'desktop',
    layout,
    supported,
    hide: shared.hide,
  });

  const hide = shared.hide;
  return {
    hideGoal: hide.goal,
    hideXAgent: hide.xagent,
    hideRace: hide.race,
    hideTower: hide.tower,
    hideSwarm: hide.swarm,
    hidePermission: hide.permission,
    hidePlan: hide.plan,
    hideEffort: shared.hideEffort,
    hideContextRing: shared.hideContextRing,
    hideModelProvider: shared.hideModelProvider,
    barPermission: present.permission === true && !hide.permission,
    barPlan: present.plan === true && !hide.plan,
    barSwarm: present.swarm === true && !hide.swarm,
    barTower: present.tower === true && !hide.tower,
    barRace: present.race === true && !hide.race,
    barXAgent: present.xagent === true && !hide.xagent,
    barGoal: present.goal === true && !hide.goal,
    barContextRing: hasContextRing && !shared.hideContextRing,
    hide,
    menuActions,
    orderedActions: shared.orderedActions,
    hideFiles: hide.files,
    barFiles: supported.files === true && !hide.files,
    hideExpand: hide.expand,
    barExpand: supported.expand === true && !hide.expand,
    hideSessionLink: hide.sessionLink,
    barSessionLink: supported.sessionLink === true && !hide.sessionLink,
    hidePrompts: hide.prompts,
    barPrompts: supported.prompts === true && !hide.prompts,
    hideVoice: shared.hideVoice ?? !hasVoice,
    barVoice: hasVoice && !(shared.hideVoice ?? false),
    voiceMenuVisible: hasVoice && (shared.hideVoice ?? false),
  };
}

export interface AddMenuCollapsedInput {
  /** 共享求解器给出的菜单归属：唯一可见性输入。 */
  menuActions: readonly ComposerActionId[];
  isPlan: boolean;
  permActive: boolean;
  swarmOn: boolean;
  towerOn?: boolean;
  raceActive: boolean;
  xagentActive?: boolean;
  sessionLinkActive?: boolean;
  goalOn: boolean;
  voiceMenuVisible?: boolean;
  voiceActive?: boolean;
}

export interface AddMenuCollapsedState {
  planVisible: boolean;
  permCollapsedVisible: boolean;
  swarmCollapsedVisible: boolean;
  towerCollapsedVisible: boolean;
  raceCollapsedVisible: boolean;
  xagentCollapsedVisible: boolean;
  sessionLinkCollapsedVisible: boolean;
  promptsCollapsedVisible: boolean;
  goalCollapsedVisible: boolean;
  filesMenuVisible: boolean;
  expandMenuVisible: boolean;
  voiceMenuVisible: boolean;
  hasAnyCollapsed: boolean;
  hasActiveCollapsed: boolean;
}

/**
 * 纯函数：把共享菜单归属映射为 `+` 菜单各折叠项的可见性与金色活跃微标。
 * 可见性只来自 `menuActions`（共享层已合取能力、placement 与宽度 hide），
 * active 状态只决定微标与分割线是否点亮，不再接收 hideX / capability / layout。
 */
export function resolveAddMenuCollapsedState(input: AddMenuCollapsedInput): AddMenuCollapsedState {
  const inMenu = new Set<ComposerActionId>(input.menuActions);

  const planVisible = inMenu.has('plan');
  const permCollapsedVisible = inMenu.has('permission');
  const swarmCollapsedVisible = inMenu.has('swarm');
  const towerCollapsedVisible = inMenu.has('tower');
  const raceCollapsedVisible = inMenu.has('race');
  const xagentCollapsedVisible = inMenu.has('xagent');
  const sessionLinkCollapsedVisible = inMenu.has('sessionLink');
  const promptsCollapsedVisible = inMenu.has('prompts');
  const goalCollapsedVisible = inMenu.has('goal');
  const voiceMenuVisible = input.voiceMenuVisible === true;

  const hasAnyCollapsed =
    planVisible ||
    permCollapsedVisible ||
    swarmCollapsedVisible ||
    towerCollapsedVisible ||
    raceCollapsedVisible ||
    xagentCollapsedVisible ||
    sessionLinkCollapsedVisible ||
    promptsCollapsedVisible ||
    goalCollapsedVisible ||
    voiceMenuVisible;

  const hasActiveCollapsed =
    (planVisible && input.isPlan) ||
    (permCollapsedVisible && input.permActive) ||
    (swarmCollapsedVisible && input.swarmOn) ||
    (towerCollapsedVisible && input.towerOn === true) ||
    (raceCollapsedVisible && input.raceActive) ||
    (xagentCollapsedVisible && input.xagentActive === true) ||
    (sessionLinkCollapsedVisible && input.sessionLinkActive === true) ||
    (goalCollapsedVisible && input.goalOn) ||
    (voiceMenuVisible && input.voiceActive === true);

  return {
    planVisible,
    permCollapsedVisible,
    swarmCollapsedVisible,
    towerCollapsedVisible,
    raceCollapsedVisible,
    xagentCollapsedVisible,
    sessionLinkCollapsedVisible,
    promptsCollapsedVisible,
    goalCollapsedVisible,
    filesMenuVisible: inMenu.has('files'),
    expandMenuVisible: inMenu.has('expand'),
    voiceMenuVisible,
    hasAnyCollapsed,
    hasActiveCollapsed,
  };
}

export const EFFORT_KEYS: Record<string, MsgKey> = {
  low: 'effortLow',
  medium: 'effortMedium',
  high: 'effortHigh',
  xhigh: 'effortXhigh',
  max: 'effortMax',
  off: 'effortOff',
  auto: 'effortAuto',
};

/** 桌面胶囊思考深度文案单一真源（供主输入框与 SideChatPanel 宽度求解器共用）。 */
export function formatComposerEffortDisplay(
  resolvedEffort: { explicit: boolean; value: string } | null | undefined,
  t: (k: MsgKey) => string,
): string {
  if (!resolvedEffort) return '';
  if (!resolvedEffort.explicit) return t('effortFollowDefault');
  return EFFORT_KEYS[resolvedEffort.value] ? t(EFFORT_KEYS[resolvedEffort.value]!) : resolvedEffort.value;
}

/**
 * 响应式底栏布局 Hook：监听输入框卡片 ResizeObserver 并结合当前会话模型/思考/模式状态实时计算退避。
 * 引擎、settings.composerLayout 与实际能力/激活态原样交给共享求解器。
 */
export function useComposerBarLayout(
  sessionId: string,
  cardRef: RefObject<HTMLDivElement | null>,
  opts: {
    isPlan: boolean;
    planSupported: boolean;
    permissionVisible: boolean;
    showGoal: boolean;
    goalMode: boolean;
    goalActive: boolean;
    xagentCapable?: boolean;
    xagentActive?: boolean;
    sessionLinkCapable?: boolean;
    sessionLinkActive?: boolean;
    swarmMode?: boolean;
    voiceActive?: boolean;
    showCornerToggle: boolean;
    expanded?: boolean;
    allowRace?: boolean;
    allowExpand?: boolean;
  },
): ComposerBarLayoutResult {
  const t = useT();
  const lang = useLang();
  const [cardWidth, setCardWidth] = useState(800);
  const [widthMeasured, setWidthMeasured] = useState(false);
  const prevRef = useRef<ComposerBarLayoutResult | null>(null);

  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    if (el.clientWidth > 0) {
      setCardWidth(el.clientWidth);
      setWidthMeasured(true);
    }
  }, [cardRef]);

  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const updateWidth = (): void => {
      if (el.clientWidth > 0) {
        setCardWidth(el.clientWidth);
        setWidthMeasured(true);
      }
    };
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [cardRef]);

  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const uiModels = useChatStore((s) => s.ui[sessionId]?.models);
  const uiThinking = useChatStore((s) => s.ui[sessionId]?.thinking);
  const uiSwarm = useChatStore((s) => s.ui[sessionId]?.swarm);
  const uiTower = useChatStore((s) => s.ui[sessionId]?.tower);
  const uiUsage = useChatStore((s) => s.ui[sessionId]?.usage);
  const settings = useChatStore((s) => s.settings);
  const catalog = useChatStore((s) => s.codexCatalog);
  const codexProviderCatalogs = useChatStore((s) => s.codexProviderCatalogs);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const agySlot = meta?.antigravityAccountSlot;
  const agyEngine = antigravityAccountPoolSupported(meta?.engine);
  const antigravityModels = useChatStore((s) => antigravityModelsForSession(s, agySlot));
  const antigravityPoolModels = useChatStore((s) => s.antigravityModels);
  const antigravityLabelModels = useMemo(
    () => (agyEngine ? mergeAntigravityCatalogModels(antigravityModels, antigravityPoolModels) : antigravityModels),
    [agyEngine, antigravityModels, antigravityPoolModels],
  );
  const kimiModels = useChatStore((s) => s.kimiModels);
  const engineSnap = useEngineConfigsSnapshot();
  const kimiProviders = engineSnap?.kimi.providers;
  const claudeLabels = useChatStore((s) => s.claudeModelLabels);
  const overrideEffort = useChatStore((s) => s.efforts[sessionId]);
  const cfgDefaultEffort = useChatStore((s) => s.codexDefaultEffort);
  const codexDefaultModel = useChatStore((s) => s.codexDefaultModel);

  const perm = usePermissionModes(sessionId);
  const races = useRaceStore((s) => s.races);
  const raceActive = racesForComposer(Object.values(races), sessionId).some((r) => r.stage !== 'done');

  const sessionCodex = resolveCodexCatalogForSession({
    engine: meta?.engine,
    sessionProviderId: meta?.codexProviderId,
    codexSnap: engineSnap?.codex,
    codexProviderCatalogs,
    globalCatalog: catalog,
    globalDefaultEffort: cfgDefaultEffort,
    globalDefaultModel: codexDefaultModel,
  });

  const { current, available, active: fallbackActive } = modelPickerFallback({
    engine: meta?.engine,
    current: uiModels?.current || meta?.modelId || '',
    runtimeAvailable: uiModels?.available ?? [],
    codexSlugs: sessionCodex.catalog.map((c) => c.slug),
    codexCatalog: sessionCodex.catalog,
    codexDefaultModel: sessionCodex.defaultModel || sessionCodex.catalog.find((c) => c.isDefault)?.slug,
    ompCatalog,
    opencodeCatalog: ocCatalog,
    piModels,
    antigravityModels,
    hidden: hiddenModelSlugs(settings, meta?.engine),
    settings,
    dshCatalog,
  });
  const activeModelId = current || fallbackActive || available[0] || '';
  const showModelProvider = resolveComposerShowModelProvider(settings?.composerLayout, 'desktop');
  const modelProviderMode = resolveComposerModelProviderMode(settings?.composerLayout, 'desktop');
  const showProviderHost = resolveComposerShowProviderHost(settings?.composerLayout, 'desktop');
  const codexProviderScope = engineSupportsSessionProviderSwitch(meta?.engine)
    ? buildCodexSessionProviderScope({
        snapshot: engineSnap?.codex,
        sessionProviderId: meta?.codexProviderId,
      })
    : undefined;
  const labelFor = (id: string, short?: boolean): string =>
    modelDisplayLabel(meta?.engine, id, {
      codexCatalog: sessionCodex.catalog,
      ompCatalog,
      opencodeCatalog: ocCatalog,
      dshCatalog,
      piModels,
      antigravityModels: antigravityLabelModels,
      kimiCatalog: uiModels?.catalog,
      kimiModels,
      claudeLabels,
      lang,
      short,
    });
  const modelPresentation = resolveSessionModelPresentation({
    engine: meta?.engine,
    available,
    piCatalogEngine: needsPiCatalog(meta?.engine),
    codexCatalog: sessionCodex.catalog,
    ompCatalog,
    opencodeCatalog: ocCatalog,
    dshCatalog,
    piModels,
    kimiCatalog: uiModels?.catalog,
    kimiProviders,
    providerScope: codexProviderScope,
    activeId: activeModelId,
    showModelProvider,
    modelProviderMode,
    showProviderHost,
    claudeCustomBaseUrl: engineSnap?.claude.customBaseUrl,
    customFallbackLabel: t('composerSettingsProviderCustomFallback'),
    labelFor: (slug) => labelFor(slug),
    shortLabelFor: (slug) => labelFor(slug, true),
  });
  const modelLabel = modelPresentation.activeShortParts.model;
  const modelProviderLabel = modelPresentation.providerLabelForLayout;

  const resolvedEffort = resolveEffectiveEffort({
    engine: meta?.engine,
    override: overrideEffort,
    activeModel: activeModelId,
    kimiModels,
    kimiCatalog: uiModels?.catalog,
    codexCatalog: sessionCodex.catalog,
    codexDefaultEffort: sessionCodex.defaultEffort,
    codexCatalogReady: sessionCodex.catalogReady,
    opencodeCatalog: ocCatalog,
    ompCatalog,
    dshCatalog,
    piModels,
    antigravityModels,
    ompThinking: uiThinking,
  });
  const effortLabel = formatComposerEffortDisplay(resolvedEffort, t);

  const swarmKind = composerSwarmKind(meta?.engine, meta?.capabilities);
  const swarmCapable = swarmKind !== null;
  const towerCapable = !!meta?.capabilities?.tower;
  const swarmOn =
    swarmKind === 'session-toggle'
      ? !!uiSwarm
      : swarmKind === 'slash-prefix'
        ? !!opts.swarmMode
        : false;
  const towerOn = uiTower === true;
  const usage = uiUsage;
  const hasContextRing = !!usage && usage.size > 0;

  const next = resolveComposerBarLayout({
    cardWidth,
    present: {
      plan: opts.planSupported,
      permission: opts.permissionVisible,
      swarm: swarmCapable,
      tower: towerCapable,
      race: opts.allowRace !== false,
      xagent: opts.xagentCapable,
      goal: opts.showGoal,
    },
    active: {
      plan: opts.isPlan,
      permission:
        settings !== null &&
        isComposerPermissionActive(meta?.engine, perm.current, settings.defaultPermissionMode),
      swarm: swarmOn,
      tower: towerOn,
      race: raceActive,
      xagent: opts.xagentActive,
      sessionLink: opts.sessionLinkActive,
      goal: opts.goalMode || opts.goalActive,
      expand: opts.expanded,
    },
    showCornerToggle: opts.showCornerToggle,
    hasVoice: isDesktopVoiceEnabled(settings?.stt),
    voiceActive: opts.voiceActive === true,
    modelProviderLabel: widthMeasured ? modelProviderLabel : '',
    modelLabel,
    effortLabel,
    hasContextRing,
    prev: prevRef.current,
    engine: meta?.engine,
    layout: settings?.composerLayout,
    supported:
      opts.allowExpand === false || opts.sessionLinkCapable === false
        ? {
            ...(opts.allowExpand === false ? { expand: false } : {}),
            ...(opts.sessionLinkCapable === false ? { sessionLink: false } : {}),
          }
        : undefined,
  });
  useLayoutEffect(() => {
    prevRef.current = next;
  }, [next]);
  return next;
}
