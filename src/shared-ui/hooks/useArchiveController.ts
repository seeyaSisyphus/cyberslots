/**
 * useArchiveController — 归档管理双端共享无头控制器。
 *
 * 统一桌面 `ArchivedView` 与手机 `ArchivePage` 的：
 *  - 按天清理状态（`cleanupDays`、`preview`、`cutoff`、`cleanupMatches`、`matchCount`）
 *  - 批量勾选集合（`batchMode`、`selectedIds`、`toggleSelectOne`、`selectMultiple`、
 *    `toggleSelectAll`、`clearSelection`、`exitBatchMode`、`triStateOf`）
 * 全量复算下沉 `@shared/archiveModel`（唯一真源）。
 */

import { useCallback, useMemo, useState } from 'react';

import {
  computeArchiveCleanupCutoff,
  DEFAULT_ARCHIVE_CLEANUP_DAYS,
  deriveTriSelectionState,
  filterExpiredArchivedSessions,
  toggleScopeSelection,
  type TriSelectionState,
} from '@shared/archiveModel';

export interface ArchiveSessionLike {
  readonly id: string;
  readonly updatedAt: number;
}

export interface UseArchiveControllerOptions<TSession extends ArchiveSessionLike> {
  readonly sessions: readonly TSession[];
  readonly preserveOutsideScope?: boolean;
  readonly defaultCleanupDays?: number;
}

export function useArchiveController<TSession extends ArchiveSessionLike>({
  sessions,
  preserveOutsideScope = false,
  defaultCleanupDays = DEFAULT_ARCHIVE_CLEANUP_DAYS,
}: UseArchiveControllerOptions<TSession>) {
  const [cleanupDays, setCleanupDays] = useState(defaultCleanupDays);
  const [preview, setPreview] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  const cutoff = useMemo(() => computeArchiveCleanupCutoff(cleanupDays), [cleanupDays]);
  const cleanupMatches = useMemo(
    () => filterExpiredArchivedSessions(sessions, cutoff),
    [sessions, cutoff],
  );
  const matchCount = cleanupMatches.length;

  const toggleSelectOne = useCallback((id: string): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const selectMultiple = useCallback((ids: readonly string[], select: boolean): void => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of ids) {
        if (select) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  }, []);

  const toggleSelectAll = useCallback(
    (scopeIds: readonly string[]): void => {
      setSelectedIds((prev) =>
        toggleScopeSelection(prev, scopeIds, { preserveOutsideScope }),
      );
    },
    [preserveOutsideScope],
  );

  const clearSelection = useCallback((): void => {
    setSelectedIds(new Set());
  }, []);

  const exitBatchMode = useCallback((): void => {
    setBatchMode(false);
    setSelectedIds(new Set());
  }, []);

  const triStateOf = useCallback(
    (scopeIds: readonly string[]): TriSelectionState =>
      deriveTriSelectionState(scopeIds, selectedIds),
    [selectedIds],
  );

  return {
    cleanupDays,
    setCleanupDays,
    preview,
    setPreview,
    cutoff,
    cleanupMatches,
    matchCount,
    batchMode,
    setBatchMode,
    selectedIds,
    setSelectedIds,
    toggleSelectOne,
    selectMultiple,
    toggleSelectAll,
    clearSelection,
    exitBatchMode,
    triStateOf,
  };
}
