/**
 * composerBarLayout — 桌面端输入框（Composer）底栏宽度自适应与渐进式退避算法。
 *
 * 设计原则：
 * 1. 核心认知资产死守：引擎图标、+ 菜单、模型名胶囊、发送/停止主按钮永不隐藏；
 * 2. 内容感知预算（Content-Aware Overflow）：按当前引擎实际渲染的开关集合与当前
 *    模型名/思考深度真實字符宽度动态计算剩余预算，告别脱离内容的死板魔法像素阈值；
 * 3. 活跃态优先留存（Active-State Pinning）：未开启（OFF）的低频开关优先收入 + 菜单，
 *    已开启（ON / 运行中 / Yolo）的模式开关获得留存加成，留在底栏直到空间极限；
 * 4. 两段式右侧瘦身：左侧可收开关退尽或仅剩激活项时，若宽度继续收窄则先收起胶囊内的
 *    「｜思考深度」文字以保全模型全名，极窄时再退避上下文环（ContextRing）；
 * 5. 迟滞防抖（Hysteresis ±6px）：收起态重新展开需额外 6px 缓冲，根除拖拽分栏临界点闪烁。
 */

import { useEffect, useRef, useState, type RefObject } from 'react';

import { modelDisplayLabel } from '@shared/engineModelCatalog';
import { resolveEffectiveEffort } from '../effort';
import { useLang, useT, type MsgKey } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { hiddenModelSlugs, modelPickerFallback } from './modelPickerFallback';
import { usePermissionModes } from './permissionModes';
import { racesForComposer } from './race/RaceStatusPill';

export type ComposerBarItemId = 'plan' | 'permission' | 'swarm' | 'tower' | 'race' | 'xagent' | 'goal';

/** 基础留存优先级（从高到低：越靠前越晚收起，越靠后越早进 + 菜单，对齐契约 240）。 */
export const COMPOSER_BAR_BASE_PRIORITY: readonly ComposerBarItemId[] = [
  'plan',
  'permission',
  'swarm',
  'tower',
  'race',
  'xagent',
  'goal',
];

/** 迟滞回差（px）：已收起项重新展开需多留 6px 缓冲，防止拖拽分栏边缘时反复跳动。 */
export const COMPOSER_BAR_HYSTERESIS_PX = 6;

/** 底栏固定锚点基础占用（左右内边距 17 + 引擎 35 + 加号 34 + 中间最小留白 16 + 发送钮 38）。 */
const BASE_FIXED_PX = 140;
/** 单个左侧模式开关槽位宽（32~34px 胶囊 + 6px flex gap）。 */
const ITEM_SLOT_PX = 39;
/** 长文收放按钮（Maximize2/Minimize2）槽位宽。 */
const CORNER_EXPAND_SLOT_PX = 38;
/** 右侧上下文环（ContextRing）槽位宽（28px 按钮 + 6px gap）。 */
const CONTEXT_RING_SLOT_PX = 34;

export interface ComposerBarLayoutInput {
  /** 输入框卡片当前宽度（px）。 */
  cardWidth: number;
  /** 各左侧模式开关是否由当前引擎/会话支持（false = 不渲染，不占槽位也不进 + 菜单）。 */
  present: Readonly<Partial<Record<ComposerBarItemId, boolean>>>;
  /** 各左侧模式开关当前是否处于激活态（激活项优先保留在底栏）。 */
  active?: Partial<Record<ComposerBarItemId, boolean>>;
  /** 长文收放按钮当前是否在底栏内联显示。 */
  showCornerToggle?: boolean;
  /** 右侧模型短显示名（如 "DeepSeek V4.1 Flash"）。 */
  modelLabel?: string;
  /** 右侧思考深度显示文案（如 "Max"）；无思考档位时传空串或 undefined。 */
  effortLabel?: string;
  /** 右侧上下文环当前是否具备有效数据（usage.size > 0）。 */
  hasContextRing?: boolean;
  /** 上一帧的计算结果（用于提供 ±6px 迟滞防抖）。 */
  prev?: ComposerBarLayoutResult | null;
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
  /** 底栏 AnimatedBarItem 实际显隐（已合取 capability/usage 存在性，彻底消除空壳 6px 幽灵间距）。 */
  barPermission: boolean;
  barPlan: boolean;
  barSwarm: boolean;
  barTower: boolean;
  barRace: boolean;
  barXAgent: boolean;
  barGoal: boolean;
  barContextRing: boolean;
}

const HIDE_KEY_BY_ID: Record<
  ComposerBarItemId,
  'hidePlan' | 'hidePermission' | 'hideSwarm' | 'hideTower' | 'hideRace' | 'hideXAgent' | 'hideGoal'
> = {
  plan: 'hidePlan',
  permission: 'hidePermission',
  swarm: 'hideSwarm',
  tower: 'hideTower',
  race: 'hideRace',
  xagent: 'hideXAgent',
  goal: 'hideGoal',
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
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
 * 纯函数：根据卡片宽度、当前引擎可用开关、激活状态及右侧模型/思考文案计算底栏各项显隐。
 */
export function resolveComposerBarLayout(input: ComposerBarLayoutInput): ComposerBarLayoutResult {
  const {
    cardWidth,
    present,
    active = {},
    showCornerToggle = false,
    modelLabel = '',
    effortLabel = '',
    hasContextRing = false,
    prev = null,
  } = input;

  const modelTextPx = modelLabel ? estimateBarTextWidthPx(modelLabel) : 96;
  const naturalModelOnlyPx = clamp(24 + modelTextPx, 92, 240);
  const effortSuffixPx = effortLabel ? 17 + estimateBarTextWidthPx(effortLabel) : 0;
  const naturalFullPillPx = effortLabel
    ? clamp(naturalModelOnlyPx + effortSuffixPx, 120, 280)
    : naturalModelOnlyPx;

  const cornerPx = showCornerToggle ? CORNER_EXPAND_SLOT_PX : 0;
  const ringPx = hasContextRing ? CONTEXT_RING_SLOT_PX : 0;

  // 仅对当前引擎实际存在的左侧开关分配槽位；激活项（ON）排在未激活项（OFF）之前优先留存。
  const presentIds = COMPOSER_BAR_BASE_PRIORITY.filter((id) => present[id]);
  const sortedIds = [...presentIds].sort((a, b) => {
    const aOn = active[a] ? 1 : 0;
    const bOn = active[b] ? 1 : 0;
    if (aOn !== bOn) return bOn - aOn;
    return COMPOSER_BAR_BASE_PRIORITY.indexOf(a) - COMPOSER_BAR_BASE_PRIORITY.indexOf(b);
  });

  const hiddenMap: Record<ComposerBarItemId, boolean> = {
    plan: false,
    permission: false,
    swarm: false,
    tower: false,
    race: false,
    xagent: false,
    goal: false,
  };

  let keptCount = 0;
  for (const id of sortedIds) {
    const isItemActive = !!active[id];
    // 未激活项在挤压模型全名+思考深度之前就主动让位；
    // 已激活项允许右侧先收起思考深度或适度紧凑（保底 148px）再退入 + 菜单。
    const reservedPillPx = isItemActive
      ? Math.min(naturalModelOnlyPx, 148)
      : Math.min(naturalFullPillPx, 210);
    const wasHidden = prev ? prev[HIDE_KEY_BY_ID[id]] : false;
    const hysteresis = wasHidden ? COMPOSER_BAR_HYSTERESIS_PX : 0;
    const requiredWidth =
      BASE_FIXED_PX + cornerPx + (keptCount + 1) * ITEM_SLOT_PX + ringPx + reservedPillPx + hysteresis;

    if (cardWidth >= requiredWidth) {
      hiddenMap[id] = false;
      keptCount++;
    } else {
      hiddenMap[id] = true;
    }
  }

  // 右侧可用净宽（扣除固定项与已保留的左侧开关）
  const rightAvailPx = cardWidth - BASE_FIXED_PX - cornerPx - keptCount * ITEM_SLOT_PX;

  // 上下文环退避判据：当右侧空间不足以同时容纳保底模型名（96px）与上下文环（34px）时退避
  const ringWasHidden = prev?.hideContextRing ?? false;
  const ringHysteresis = ringWasHidden ? COMPOSER_BAR_HYSTERESIS_PX : 0;
  const hideContextRing =
    hasContextRing && (rightAvailPx < 96 + CONTEXT_RING_SLOT_PX + ringHysteresis || cardWidth < 320 + ringHysteresis);

  const effectiveRingPx = hasContextRing && !hideContextRing ? CONTEXT_RING_SLOT_PX : 0;
  const pillAvailPx = rightAvailPx - effectiveRingPx;

  // 思考深度退避判据：当胶囊可用宽度不足以完整展示「模型名 + ｜思考深度」时，先隐去思考深度以保全模型全名
  const effortWasHidden = prev?.hideEffort ?? false;
  const effortHysteresis = effortWasHidden ? COMPOSER_BAR_HYSTERESIS_PX : 0;
  const effortKeepFloorPx = Math.min(naturalFullPillPx, 220);
  const hideEffort =
    !!effortLabel && (pillAvailPx < effortKeepFloorPx + effortHysteresis || cardWidth < 285 + effortHysteresis);

  return {
    hideGoal: hiddenMap.goal,
    hideXAgent: hiddenMap.xagent,
    hideRace: hiddenMap.race,
    hideTower: hiddenMap.tower,
    hideSwarm: hiddenMap.swarm,
    hidePermission: hiddenMap.permission,
    hidePlan: hiddenMap.plan,
    hideEffort,
    hideContextRing,
    barPermission: present.permission === true && !hiddenMap.permission,
    barPlan: present.plan === true && !hiddenMap.plan,
    barSwarm: present.swarm === true && !hiddenMap.swarm,
    barTower: present.tower === true && !hiddenMap.tower,
    barRace: present.race === true && !hiddenMap.race,
    barXAgent: present.xagent === true && !hiddenMap.xagent,
    barGoal: present.goal === true && !hiddenMap.goal,
    barContextRing: hasContextRing && !hideContextRing,
  };
}

export interface AddMenuCollapsedInput {
  hidePlan: boolean;
  planEngineSupported: boolean;
  isPlan: boolean;
  hidePermission: boolean;
  permVisible: boolean;
  permActive: boolean;
  hideSwarm: boolean;
  swarmCapable: boolean;
  swarmOn: boolean;
  hideRace: boolean;
  raceActive: boolean;
  hideXAgent?: boolean;
  xagentCapable?: boolean;
  xagentActive?: boolean;
  hideGoal: boolean;
  goalCapable: boolean;
  goalOn: boolean;
}

export interface AddMenuCollapsedState {
  planVisible: boolean;
  permCollapsedVisible: boolean;
  swarmCollapsedVisible: boolean;
  raceCollapsedVisible: boolean;
  xagentCollapsedVisible: boolean;
  goalCollapsedVisible: boolean;
  hasAnyCollapsed: boolean;
  hasActiveCollapsed: boolean;
}

/**
 * 纯函数：统一推导 `+` 菜单内折叠收纳区的各项可见性、分割线门禁与金色活跃微标状态。
 * 严格按「hideX && xCapable」合取，杜绝引擎不支持某能力时在 `+` 菜单末尾留下孤立空分割线。
 */
export function resolveAddMenuCollapsedState(input: AddMenuCollapsedInput): AddMenuCollapsedState {
  const planVisible = input.hidePlan && input.planEngineSupported;
  const permCollapsedVisible = input.hidePermission && input.permVisible;
  const swarmCollapsedVisible = input.hideSwarm && input.swarmCapable;
  const raceCollapsedVisible = input.hideRace;
  const xagentCollapsedVisible = input.hideXAgent === true && input.xagentCapable === true;
  const goalCollapsedVisible = input.hideGoal && input.goalCapable;

  const hasAnyCollapsed =
    planVisible || permCollapsedVisible || swarmCollapsedVisible || raceCollapsedVisible || xagentCollapsedVisible || goalCollapsedVisible;

  const hasActiveCollapsed =
    (planVisible && input.isPlan) ||
    (permCollapsedVisible && input.permActive) ||
    (swarmCollapsedVisible && input.swarmOn) ||
    (raceCollapsedVisible && input.raceActive) ||
    (xagentCollapsedVisible && input.xagentActive) ||
    (goalCollapsedVisible && input.goalOn);

  return {
    planVisible,
    permCollapsedVisible,
    swarmCollapsedVisible,
    raceCollapsedVisible,
    xagentCollapsedVisible,
    goalCollapsedVisible,
    hasAnyCollapsed,
    hasActiveCollapsed,
  };
}

const EFFORT_KEYS: Record<string, MsgKey> = {
  low: 'effortLow',
  medium: 'effortMedium',
  high: 'effortHigh',
  xhigh: 'effortXhigh',
  max: 'effortMax',
  off: 'effortOff',
  auto: 'effortAuto',
};

/**
 * 响应式底栏布局 Hook：监听输入框卡片 ResizeObserver 并结合当前会话模型/思考/模式状态实时计算退避。
 */
export function useComposerBarLayout(
  sessionId: string,
  cardRef: RefObject<HTMLDivElement | null>,
  opts: {
    isPlan: boolean;
    planEngineSupported: boolean;
    permissionVisible: boolean;
    showGoal: boolean;
    goalMode: boolean;
    goalActive: boolean;
    xagentCapable?: boolean;
    xagentActive?: boolean;
    showCornerToggle: boolean;
  },
): ComposerBarLayoutResult {
  const t = useT();
  const lang = useLang();
  const [cardWidth, setCardWidth] = useState(800);
  const prevRef = useRef<ComposerBarLayoutResult | null>(null);

  useEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const updateWidth = (): void => {
      if (el.clientWidth > 0) setCardWidth(el.clientWidth);
    };
    updateWidth();
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, [cardRef]);

  const meta = useChatStore((s) => s.sessions.find((m) => m.id === sessionId));
  const ui = useChatStore((s) => s.ui[sessionId]);
  const settings = useChatStore((s) => s.settings);
  const catalog = useChatStore((s) => s.codexCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const antigravityModels = useChatStore((s) => s.antigravityModels);
  const kimiModels = useChatStore((s) => s.kimiModels);
  const claudeLabels = useChatStore((s) => s.claudeModelLabels);
  const overrideEffort = useChatStore((s) => s.efforts[sessionId]);
  const cfgDefaultEffort = useChatStore((s) => s.codexDefaultEffort);

  const perm = usePermissionModes(sessionId);
  const races = useRaceStore((s) => s.races);
  const raceActive = racesForComposer(Object.values(races), sessionId).some((r) => r.stage !== 'done');

  const { current, available } = modelPickerFallback({
    engine: meta?.engine,
    current: ui?.models?.current || meta?.modelId || '',
    runtimeAvailable: ui?.models?.available ?? [],
    codexSlugs: catalog.map((c) => c.slug),
    ompCatalog,
    opencodeCatalog: ocCatalog,
    piModels,
    antigravityModels,
    hidden: hiddenModelSlugs(settings, meta?.engine),
  });
  const activeModelId = current || available[0] || '';
  const modelLabel = activeModelId
    ? modelDisplayLabel(meta?.engine, activeModelId, {
        codexCatalog: catalog,
        ompCatalog,
        opencodeCatalog: ocCatalog,
        dshCatalog,
        piModels,
        kimiCatalog: ui?.models?.catalog,
        kimiModels,
        claudeLabels,
        lang,
        short: true,
      })
    : '';

  const resolvedEffort = resolveEffectiveEffort({
    engine: meta?.engine,
    override: overrideEffort,
    activeModel: activeModelId,
    kimiModels,
    kimiCatalog: ui?.models?.catalog,
    codexCatalog: catalog,
    codexDefaultEffort: cfgDefaultEffort,
    opencodeCatalog: ocCatalog,
    ompCatalog,
    dshCatalog,
    piModels,
    antigravityModels,
    ompThinking: ui?.thinking,
  });
  const effortLabel = resolvedEffort
    ? !resolvedEffort.explicit
      ? t('effortFollowDefault')
      : EFFORT_KEYS[resolvedEffort.value]
        ? t(EFFORT_KEYS[resolvedEffort.value]!)
        : resolvedEffort.value
    : '';

  const swarmCapable = !!meta?.capabilities?.swarm;
  const towerCapable = !!meta?.capabilities?.tower;
  const swarmOn = !!ui?.swarm;
  const towerOn = ui?.tower === true;
  const usage = ui?.usage;
  const hasContextRing = !!usage && usage.size > 0;

  const next = resolveComposerBarLayout({
    cardWidth,
    present: {
      plan: opts.planEngineSupported,
      permission: opts.permissionVisible,
      swarm: swarmCapable,
      tower: towerCapable,
      race: true,
      xagent: opts.xagentCapable,
      goal: opts.showGoal,
    },
    active: {
      plan: opts.isPlan,
      permission: perm.current === 'yolo',
      swarm: swarmOn,
      tower: towerOn,
      race: raceActive,
      xagent: opts.xagentActive,
      goal: opts.goalMode || opts.goalActive,
    },
    showCornerToggle: opts.showCornerToggle,
    modelLabel,
    effortLabel,
    hasContextRing,
    prev: prevRef.current,
  });
  prevRef.current = next;
  return next;
}
