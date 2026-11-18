/**
 * useRaceSeedController — 赛马「携带宿主对话摘录」的跨端无头状态机。
 *
 * 统一桌面 `RaceSetup` 与手机 `RaceFireSheet` 的：
 *  - 打开重置（`withContext = true`、`seedMode = 'user-only'`、`seedTouched` 清空）
 *  - 首开建表 vs 打开期间增量 merge（保留用户已编辑文案、勾选态与助手开关）
 *  - 任务书输入变更时重分类未手动碰过的条目
 *  - 助手素材消失时把 `'conversation'` 自动退回 `'user-only'`
 */

import { useCallback, useEffect, useRef, useState } from 'react';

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

export interface UseRaceSeedControllerOptions {
  readonly open: boolean;
  readonly sourceMessages: readonly SeedSourceMessage[];
  readonly gapIndex?: number;
  readonly lang: SeedLang;
  readonly prompt: string;
}

export function useRaceSeedController({
  open,
  sourceMessages,
  gapIndex,
  lang,
  prompt,
}: UseRaceSeedControllerOptions) {
  const [withContext, setWithContext] = useState(true);
  const [seedItems, setSeedItems] = useState<RaceSeedItem[]>([]);
  const [seedMode, setSeedMode] = useState<RaceSeedMode>('user-only');
  const seedTouched = useRef<Set<string>>(new Set());
  const seedOpened = useRef(false);
  const promptRef = useRef('');
  promptRef.current = prompt;

  // 每次打开面板重置开关与手动痕迹。
  useEffect(() => {
    if (!open) return;
    setWithContext(true);
    setSeedMode('user-only');
    seedTouched.current = new Set();
  }, [open]);

  // 首次打开重建摘录；打开期间宿主对话推送更新时增量合并。
  useEffect(() => {
    if (!open) {
      seedOpened.current = false;
      return;
    }
    const shouldMerge = seedOpened.current;
    const fresh = buildSeedItems(sourceMessages, '', lang, gapIndex);
    setSeedItems((prev) => {
      const merged = shouldMerge ? mergeSeedItems(prev, fresh) : fresh;
      return reclassifySeedItems(merged, promptRef.current, seedTouched.current);
    });
    seedOpened.current = true;
  }, [open, sourceMessages, gapIndex, lang]);

  // 助手产出消失（窗口回退）时退回仅我的要求。
  useEffect(() => {
    if (!open) return;
    if (seedMode === 'conversation' && !hasSeedAssistantContext(seedItems)) {
      setSeedMode('user-only');
    }
  }, [open, seedMode, seedItems]);

  // 任务书变化时重分类尚未手动碰过的条目。
  useEffect(() => {
    if (!open) return;
    setSeedItems((prev) => reclassifySeedItems(prev, prompt, seedTouched.current));
  }, [open, prompt]);

  const onToggleSeedItem = useCallback((id: string): void => {
    seedTouched.current.add(id);
    setSeedItems((prev) => toggleSeedItem(prev, id));
  }, []);

  const onEditSeedItem = useCallback((id: string, text: string): void => {
    seedTouched.current.add(id);
    setSeedItems((prev) => editSeedItemText(prev, id, text));
  }, []);

  const onToggleAllSeedItems = useCallback((checked: boolean): void => {
    setSeedItems((prev) => {
      seedTouched.current = new Set(prev.map((it) => it.id));
      return setAllSeedItemsChecked(prev, checked);
    });
  }, []);

  const onToggleSeedAssistant = useCallback((id: string): void => {
    setSeedItems((prev) => toggleSeedItemAssistant(prev, id));
  }, []);

  return {
    withContext,
    setWithContext,
    seedItems,
    seedMode,
    setSeedMode,
    onToggleSeedItem,
    onEditSeedItem,
    onToggleAllSeedItems,
    onToggleSeedAssistant,
  };
}
