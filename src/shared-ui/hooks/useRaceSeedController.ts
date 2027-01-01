/**
 * useRaceSeedController — 赛马「携带宿主对话摘录」的跨端无头状态机。
 *
 * 统一桌面 `RaceSetup` 与手机 `RaceFireSheet` 的：
 *  - 打开重置（尊重用户手动 touched 状态）
 *  - 首开建表 vs 打开期间增量 merge（每次均执行纯函数 `applyDefaultTurnIsolation` 并清理过期 id）
 *  - `reclassifySeedItems` 仅消费用户手写前缀 `userAuthoredPrompt`（不受程序化写入误触发）
 *  - 助手素材消失时把 `'conversation'` 自动退回 `'user-only'`
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { RaceAssistantPolicy } from '@shared/raceContext';
import { raceFlowSpec, type RaceWorkflowMode } from '@shared/raceFlow';
import {
  buildSeedItems,
  editSeedItemText,
  hasSeedAssistantContext,
  mergeSeedItems,
  reclassifySeedItems,
  setAllSeedItemsChecked,
  toggleSeedItem,
  toggleSeedItemAssistant,
  type RaceSeedItem,
  type RaceSeedMode,
  type SeedLang,
  type SeedSourceMessage,
} from '@shared/raceSeed';

/**
 * 纯函数：按工作流策略为每轮助手分析施加默认隔离标记（保留用户手动 `assistantTouched` 选择）。
 * 在每次 `buildSeedItems` 与 `mergeSeedItems` 后统一执行。
 */
export function applyDefaultTurnIsolation(
  items: readonly RaceSeedItem[],
  workflowMode: RaceWorkflowMode | undefined,
  assistantTouched: ReadonlySet<string>,
): RaceSeedItem[] {
  const isolateByDefault = raceFlowSpec(workflowMode).defaultSeedPolicy === 'staged-auto';
  let changed = false;
  const next = items.map((it) => {
    if (!it.assistantText) return it;
    if (assistantTouched.has(it.id)) return it;
    // 分阶段模式仅默认隔离带真实写盘/修改工具的实施汇报轮；纯讨论轮默认保留协商正文防指代悬空。
    if (isolateByDefault && it.hasWriteTools) {
      if (it.includeAssistant === false && it.assistantIsolationSource === 'default') return it;
      changed = true;
      return { ...it, includeAssistant: false, assistantIsolationSource: 'default' as const };
    }
    // 切回规划模式或非写盘讨论轮时仅恢复系统默认隔离的条目，绝不覆盖用户手动隔离
    if (it.assistantIsolationSource === 'default') {
      changed = true;
      const { assistantIsolationSource: _src, ...rest } = it;
      return { ...rest, includeAssistant: true };
    }
    return it;
  });
  return changed ? next : (items as RaceSeedItem[]);
}

export interface UseRaceSeedControllerOptions {
  readonly open: boolean;
  /** 宿主会话 id：切换宿主时强制重置手动勾选痕迹与首开标志，防跨会话串台。 */
  readonly hostSessionId?: string;
  readonly sourceMessages: readonly SeedSourceMessage[];
  readonly gapIndex?: number;
  /** 可选：由服务端权威提取的全会话预构建候选条目（如手机端经 `race.seedCandidates` 拉取）；
   *  存在时直接作为新鲜条目来源，绕开局部消息窗口分页裁剪。 */
  readonly prebuiltItems?: readonly RaceSeedItem[];
  readonly lang: SeedLang;
  readonly prompt: string;
  /** 仅用户手写前缀（缺省回落 `prompt`，确保程序化提炼/撤销不误触发重分类）。 */
  readonly userAuthoredPrompt?: string;
  /** 当前赛马工作流模式（用于默认隔离策略 `planning-user-only` / `staged-auto`）。 */
  readonly workflowMode?: RaceWorkflowMode;
  /** 通道 0 已带定稿方案：默认关闭主对话历史，避免方案与历史双注。 */
  readonly hasSourcePlan?: boolean;
}

export function useRaceSeedController({
  open,
  hostSessionId,
  sourceMessages,
  gapIndex,
  prebuiltItems,
  lang,
  prompt,
  userAuthoredPrompt,
  workflowMode = 'full',
  hasSourcePlan = false,
}: UseRaceSeedControllerOptions) {
  const [withContext, setWithContextState] = useState(true);
  const [seedItems, setSeedItems] = useState<RaceSeedItem[]>([]);
  const [seedMode, setSeedModeState] = useState<RaceSeedMode>('user-only');
  const seedTouched = useRef<Set<string>>(new Set());
  const assistantTouched = useRef<Set<string>>(new Set());
  const enabledTouched = useRef(false);
  const modeTouched = useRef(false);
  const seedOpened = useRef(false);
  const effectivePrompt = userAuthoredPrompt ?? prompt;
  const promptRef = useRef('');
  promptRef.current = effectivePrompt;
  const workflowModeRef = useRef<RaceWorkflowMode>(workflowMode);
  workflowModeRef.current = workflowMode;

  // 每次打开面板或切换宿主会话时重置开关与手动痕迹。
  useEffect(() => {
    if (!open) return;
    setWithContextState(!hasSourcePlan);
    setSeedModeState('user-only');
    seedTouched.current = new Set();
    assistantTouched.current = new Set();
    enabledTouched.current = false;
    modeTouched.current = false;
    seedOpened.current = false;
  }, [open, hostSessionId]);

  // 方案有无变化只调整系统默认值；用户手动切过的上下文开关不被覆写。
  useEffect(() => {
    if (!open || enabledTouched.current) return;
    setWithContextState(!hasSourcePlan);
  }, [open, hasSourcePlan]);

  // 首次打开重建摘录；打开期间宿主对话推送更新时增量合并并清理过期 id。
  useEffect(() => {
    if (!open) {
      seedOpened.current = false;
      return;
    }
    const shouldMerge = seedOpened.current;
    const fresh = prebuiltItems ?? buildSeedItems(sourceMessages, '', lang, gapIndex);
    const liveIds = new Set(fresh.map((it) => it.id));
    for (const id of [...seedTouched.current]) {
      if (!liveIds.has(id)) seedTouched.current.delete(id);
    }
    for (const id of [...assistantTouched.current]) {
      if (!liveIds.has(id)) assistantTouched.current.delete(id);
    }
    const mergedBase = shouldMerge ? mergeSeedItems(seedItemsRef.current, fresh) : fresh;
    const isolated = applyDefaultTurnIsolation(mergedBase, workflowModeRef.current, assistantTouched.current);
    const classified = reclassifySeedItems(isolated, promptRef.current, seedTouched.current);
    seedItemsRef.current = classified;
    setSeedItems(classified);
    if (!modeTouched.current) {
      const stagedAuto = raceFlowSpec(workflowModeRef.current).defaultSeedPolicy === 'staged-auto';
      setSeedModeState(stagedAuto && hasSeedAssistantContext(classified) ? 'conversation' : 'user-only');
    }
    seedOpened.current = true;
  }, [open, prebuiltItems, sourceMessages, gapIndex, lang]);

  // 切换工作流模式时对未手动碰过的轮次重算默认隔离（保留 manual 选择）；未手动切档时对齐模式默认。
  useEffect(() => {
    if (!open) return;
    const isolated = applyDefaultTurnIsolation(seedItemsRef.current, workflowMode, assistantTouched.current);
    seedItemsRef.current = isolated;
    setSeedItems((prev) => applyDefaultTurnIsolation(prev, workflowMode, assistantTouched.current));
    if (!modeTouched.current) {
      const stagedAuto = raceFlowSpec(workflowMode).defaultSeedPolicy === 'staged-auto';
      setSeedModeState(stagedAuto && hasSeedAssistantContext(isolated) ? 'conversation' : 'user-only');
    }
  }, [open, workflowMode]);

  // 助手产出消失（窗口回退）时退回仅我的要求。
  useEffect(() => {
    if (!open) return;
    if (seedMode === 'conversation' && !hasSeedAssistantContext(seedItems)) {
      setSeedModeState('user-only');
    }
  }, [open, seedMode, seedItems]);

  // 仅当用户手写前缀变化时重分类尚未手动碰过的条目。
  useEffect(() => {
    if (!open) return;
    setSeedItems((prev) => reclassifySeedItems(prev, effectivePrompt, seedTouched.current));
  }, [open, effectivePrompt]);

  const setWithContext = useCallback((next: boolean | ((prev: boolean) => boolean)): void => {
    enabledTouched.current = true;
    setWithContextState(next);
  }, []);

  const setSeedMode = useCallback((next: RaceSeedMode | ((prev: RaceSeedMode) => RaceSeedMode)): void => {
    modeTouched.current = true;
    setSeedModeState(next);
  }, []);

  const onToggleSeedItem = useCallback((id: string): void => {
    seedTouched.current.add(id);
    setSeedItems((prev) => toggleSeedItem(prev, id));
  }, []);

  const onEditSeedItem = useCallback((id: string, text: string): void => {
    seedTouched.current.add(id);
    setSeedItems((prev) => editSeedItemText(prev, id, text));
  }, []);

  const seedItemsRef = useRef<RaceSeedItem[]>([]);
  seedItemsRef.current = seedItems;

  const onToggleAllSeedItems = useCallback((checked: boolean): void => {
    seedTouched.current = new Set(seedItemsRef.current.map((it) => it.id));
    setSeedItems((prev) => setAllSeedItemsChecked(prev, checked));
  }, []);

  const onToggleSeedAssistant = useCallback((id: string): void => {
    assistantTouched.current.add(id);
    setSeedItems((prev) => toggleSeedItemAssistant(prev, id));
  }, []);

  const onIncludeAllAssistant = useCallback((): void => {
    const targetIds = seedItemsRef.current
      .filter((it) => it.assistantText && it.includeAssistant === false && it.assistantIsolationSource === 'default')
      .map((it) => it.id);
    if (targetIds.length === 0) return;
    for (const id of targetIds) assistantTouched.current.add(id);
    const idSet = new Set(targetIds);
    setSeedItems((prev) =>
      prev.map((it) =>
        idSet.has(it.id) ? { ...it, includeAssistant: true, assistantIsolationSource: 'manual' as const } : it,
      ),
    );
  }, []);

  const defaultIsolatedCount = useMemo(
    () =>
      seedMode === 'conversation'
        ? seedItems.filter(
            (it) =>
              it.checked &&
              Boolean(it.assistantText) &&
              it.includeAssistant === false &&
              it.assistantIsolationSource === 'default',
          ).length
        : 0,
    [seedItems, seedMode],
  );

  const isolateByDefault = raceFlowSpec(workflowMode).defaultSeedPolicy === 'staged-auto';
  const assistantPolicy: RaceAssistantPolicy | undefined = !withContext
    ? undefined
    : seedMode === 'user-only'
      ? 'exclude-all'
      : isolateByDefault
        ? defaultIsolatedCount > 0
          ? 'default-isolated'
          : 'include-all'
        : undefined;

  const checkedTurnIds = useMemo(
    () => (withContext ? seedItems.filter((it) => it.checked).map((it) => it.id) : []),
    [seedItems, withContext],
  );

  return {
    withContext,
    setWithContext,
    seedItems,
    seedMode,
    setSeedMode,
    assistantPolicy,
    defaultIsolatedCount,
    checkedTurnIds,
    enabledTouchedRef: enabledTouched,
    modeTouchedRef: modeTouched,
    assistantTouchedRef: assistantTouched,
    onToggleSeedItem,
    onEditSeedItem,
    onToggleAllSeedItems,
    onToggleSeedAssistant,
    onIncludeAllAssistant,
  };
}
