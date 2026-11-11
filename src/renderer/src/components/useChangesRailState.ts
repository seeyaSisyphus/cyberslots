/**
 * useChangesRailState — 输入框上方「N 个文件改动」行条的桌面状态 hook（唯一真源）。
 *
 * 与 mergeBar / cronRail / tower / ctxOverflow 等其余 rail 的 state hook 同构：
 * Composer 的 changes 槽位与 ChangesBar 共用本 hook，组件只接线渲染，不再
 * 各自派生编辑活动串（此前 Composer 与 ChangesBar 各算一遍、两种写法）。
 * 规则层（签名/活动/关闭键）在 @shared/changesVisibility；取数在
 * ./workspace/useChangedFiles（模块级缓存全实例共享）。
 */

import { useMemo } from 'react';

import type { SessionChangeEntry } from '@shared/ipc';
import { changesDismissKey, changesEditActivity, resolveVisibleChanges } from '@shared/changesVisibility';
import { useChatStore } from '../store/chatStore';
import { useChangedFiles } from './workspace/useChangedFiles';

export interface ChangesRailState {
  /** 按隐藏记忆判定后应展示的清单；null = 行条不渲染（= 台账全量，无条目过滤）。 */
  visible: SessionChangeEntry[] | null;
  /** 关闭键（清单签名@编辑活动）——隐藏按钮直接用它落库。 */
  dismissKey: string;
}

export function useChangesRailState(sessionId: string): ChangesRailState {
  const { entries } = useChangedFiles(sessionId);
  const changesDismissed = useChatStore((s) => s.dismissedChanges[sessionId]);
  const activity = useChatStore((s) => changesEditActivity(s.ui[sessionId]?.messages ?? []));
  const visible = useMemo(() => resolveVisibleChanges(entries, changesDismissed, activity), [entries, changesDismissed, activity]);
  const dismissKey = useMemo(() => changesDismissKey(entries, activity), [entries, activity]);
  return { visible, dismissKey };
}
