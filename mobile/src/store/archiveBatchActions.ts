/**
 * archiveBatchActions — 归档会话批量删除/批量还原的 store 级单飞执行器（契约 188）。
 *
 * 将运行态与循环托管在 useRemoteStore 而非 ArchivePage 组件闭包内：
 * - 页面卸载重挂载（如离开归档页再返回）时进度、停止态与互斥锁无损延续；
 * - 逐条操作静默（toast: false, refresh: false），收尾统一弹一条汇总提示与对账；
 * - 换主机 / 解绑 / 撤销配对时通过 archiveBatchEpoch 使在途旧循环静默失效。
 */

import { translate } from '../i18n';
import type { SessionSummary } from '../rpc/protocol';

export type ArchiveDeleteFlowKind = 'clearAll' | 'cleanup' | 'manual';

export interface ArchiveDeleteFlowState {
  kind: ArchiveDeleteFlowKind;
  current: number;
  total: number;
  stopRequested: boolean;
}

export interface ArchivedSessionActionOptions {
  /** 是否弹出单条操作结果 Toast（默认 true；批量流程传 false，收尾统一汇总）。 */
  toast?: boolean;
  /** 操作或失败后是否触发列表刷新（默认 true；批量流程传 false，收尾按需统一对账）。 */
  refresh?: boolean;
}

export interface ArchiveBatchDeps {
  getArchivedSessions: () => SessionSummary[];
  getDeleteFlow: () => ArchiveDeleteFlowState | null;
  setDeleteFlow: (flow: ArchiveDeleteFlowState | null) => void;
  isBatchRestoring: () => boolean;
  setBatchRestoring: (restoring: boolean) => void;
  clearActiveSwipe: () => void;
  deleteOne: (sessionId: string, opts?: ArchivedSessionActionOptions) => Promise<boolean>;
  restoreOne: (sessionId: string, opts?: ArchivedSessionActionOptions) => Promise<boolean>;
  refreshSessions: () => Promise<void>;
  refreshArchivedSessions: () => Promise<void>;
  showToast: (message: string) => void;
}

let archiveBatchEpoch = 0;

/** 推进批量任务代次，使任何仍在 await 中的旧主机批量循环安全退出。 */
export function bumpArchiveBatchEpoch(): number {
  return ++archiveBatchEpoch;
}

/** 批量删除唯一执行器（清空全部 / 按天清理 / 多选批量删除共用）。 */
export async function runArchiveDeleteFlowAction(
  deps: ArchiveBatchDeps,
  targets: readonly SessionSummary[],
  kind: ArchiveDeleteFlowKind,
): Promise<void> {
  if (deps.getDeleteFlow() || deps.isBatchRestoring() || targets.length === 0) return;

  const epoch = ++archiveBatchEpoch;
  const total = targets.length;
  deps.clearActiveSwipe();
  deps.setDeleteFlow({ kind, current: 1, total, stopRequested: false });

  let deleted = 0;
  let failed = 0;
  let processed = 0;
  let aborted = false;

  try {
    for (const target of targets) {
      const curFlow = deps.getDeleteFlow();
      if (epoch !== archiveBatchEpoch || !curFlow) return;
      if (curFlow.stopRequested) {
        aborted = true;
        break;
      }

      const live = deps.getArchivedSessions();
      const stillArchived = (Array.isArray(live) ? live : []).some((s) => s.id === target.id);
      if (!stillArchived) {
        // 已在别处还原/删除：跳过，绝不误删
        processed += 1;
        continue;
      }

      deps.setDeleteFlow({
        ...curFlow,
        current: Math.min(processed + 1, total),
      });

      let ok = false;
      try {
        ok = await deps.deleteOne(target.id, { toast: false, refresh: false });
      } catch {
        ok = false;
      }

      if (epoch !== archiveBatchEpoch || !deps.getDeleteFlow()) return;
      if (ok) deleted += 1;
      else failed += 1;
      processed += 1;
    }
    aborted = aborted || deps.getDeleteFlow()?.stopRequested === true;
  } finally {
    const curFlow = deps.getDeleteFlow();
    if (epoch === archiveBatchEpoch && curFlow) {
      const wasAborted = aborted || curFlow.stopRequested;
      deps.setDeleteFlow(null);
      if (wasAborted) {
        deps.showToast(translate('archivedDeleteStoppedToast', { deleted, kept: total - deleted }));
        void deps.refreshArchivedSessions();
      } else if (failed > 0) {
        deps.showToast(translate('archivedCleanupFailedPartial', { deleted, failed }));
        void deps.refreshArchivedSessions();
      } else if (kind === 'clearAll') {
        if (deleted > 0) deps.showToast(translate('archivedClearAllDoneToast'));
      } else {
        deps.showToast(translate('archivedCleanupDoneToast', { n: deleted }));
      }
    }
  }
}

/** 请求中止在途批量删除（当前条自然收尾后在循环边界停止）。 */
export function stopArchiveDeleteFlowAction(
  getDeleteFlow: () => ArchiveDeleteFlowState | null,
  setDeleteFlow: (flow: ArchiveDeleteFlowState | null) => void,
): void {
  const cur = getDeleteFlow();
  if (!cur || cur.stopRequested) return;
  setDeleteFlow({ ...cur, stopRequested: true });
}

/** 批量还原归档会话（静默逐条执行，收尾统一提示并刷新一次列表）。 */
export async function runArchiveBatchRestoreAction(
  deps: ArchiveBatchDeps,
  sessionIds: readonly string[],
): Promise<number> {
  if (deps.getDeleteFlow() || deps.isBatchRestoring() || sessionIds.length === 0) return 0;

  const epoch = ++archiveBatchEpoch;
  deps.clearActiveSwipe();
  deps.setBatchRestoring(true);

  let restored = 0;
  let active = true;

  try {
    for (const id of sessionIds) {
      if (epoch !== archiveBatchEpoch || !deps.isBatchRestoring()) {
        active = false;
        return restored;
      }
      let ok = false;
      try {
        ok = await deps.restoreOne(id, { toast: false, refresh: false });
      } catch {
        ok = false;
      }
      if (epoch !== archiveBatchEpoch || !deps.isBatchRestoring()) {
        active = false;
        return restored;
      }
      if (ok) restored += 1;
    }
    return restored;
  } finally {
    if (active && epoch === archiveBatchEpoch && deps.isBatchRestoring()) {
      deps.setBatchRestoring(false);
      if (restored > 0) {
        deps.showToast(translate('archivedRestoreToast'));
        void deps.refreshSessions();
      } else {
        deps.showToast(translate('archivedRestoreFailed'));
      }
      void deps.refreshArchivedSessions();
    }
  }
}
