/**
 * useWorktreeMergePrecheck — worktree 合流预检的共享查询薄封装。
 *
 * 将会话级触发参数（`status` busy→idle 边沿、`dirtyNonce`、`worktree` 结构键、`enabled`）
 * 留在领域封装层，不污染通用 `createSharedKeyedQuery`。同会话的 `WorktreeMergeBar`、
 * `WorktreeBranchChip` 与 `WorktreeMergePanel` 共用同一有界 LRU 缓存与在途请求。
 */

import { useEffect } from 'react';

import type { WorktreeMergePrecheck } from '@shared/ipc';
import type { SessionWorktree } from '@shared/types';
import { BoundedLruCache } from '@shared/boundedCache';
import { useChatStore } from '../store/chatStore';
import { rlog } from '../log/logger';
import {
  createSharedKeyedQuery,
  type SharedKeyedQueryRefreshOptions,
  type SharedKeyedQuerySnapshot,
} from './createSharedKeyedQuery';

export const BUSY_STATUSES = new Set(['running', 'awaiting', 'starting']);

interface TurnEpochState {
  lastStatus: string | undefined;
  epoch: number;
}

const MAX_PRECHECK_ENTRIES = 8;

const turnEpochs = new BoundedLruCache<string, TurnEpochState>({
  maxEntries: MAX_PRECHECK_ENTRIES,
  maxBytes: MAX_PRECHECK_ENTRIES,
  sizeOf: () => 1,
});

function serializeWorktreeKey(worktree: SessionWorktree | undefined): string {
  if (!worktree) return '';
  return `${worktree.branch}|${worktree.entries.map((e) => `${e.sourceRepo}|${e.branch}|${e.path}`).join(';')}`;
}

function advanceTurnEpoch(sessionId: string, status: string | undefined): number {
  const prev = turnEpochs.get(sessionId);
  if (!prev) {
    turnEpochs.set(sessionId, { lastStatus: status, epoch: 0 });
    return 0;
  }
  const wasBusy = !!(prev.lastStatus && BUSY_STATUSES.has(prev.lastStatus));
  const nowBusy = !!(status && BUSY_STATUSES.has(status));
  prev.lastStatus = status;
  if (wasBusy && !nowBusy) prev.epoch += 1;
  return prev.epoch;
}

function peekTurnEpoch(sessionId: string): number {
  return turnEpochs.peek(sessionId)?.epoch ?? 0;
}

function buildRevisionKey(dirtyNonce: number, turnEpoch: number, worktreeKey: string): string {
  return `${dirtyNonce}|${turnEpoch}|${worktreeKey}`;
}

export function getWorktreeMergePrecheckRevisionKey(
  sessionId: string,
  opts?: { readonly advanceStatus?: boolean },
): string {
  const state = useChatStore.getState();
  const meta = state.sessions.find((m) => m.id === sessionId);
  const epoch = opts?.advanceStatus ? advanceTurnEpoch(sessionId, meta?.status) : peekTurnEpoch(sessionId);
  return buildRevisionKey(state.worktreeDirtyNonce, epoch, serializeWorktreeKey(meta?.worktree));
}

export const worktreeMergePrecheckQuery = createSharedKeyedQuery<WorktreeMergePrecheck | null>({
  maxEntries: MAX_PRECHECK_ENTRIES,
  fetcher: (sessionId) => window.cyberslots.worktreeMergePrecheck(sessionId),
  onError: (sessionId, err) => {
    rlog.error('chat', 'worktreeMergePrecheck ipc failed', { sessionId }, err);
  },
  onEvict: (sessionId) => {
    // 与查询缓存同寿命淘汰，防止 turnEpochs 与预检缓存 LRU 热度分叉漏刷 busy→idle。
    turnEpochs.delete(sessionId);
  },
});

export interface UseWorktreeMergePrecheckOptions {
  readonly enabled?: boolean;
  readonly status?: string;
  readonly dirtyNonce?: number;
  readonly worktree?: SessionWorktree;
}

export function useWorktreeMergePrecheck(
  sessionId: string | null | undefined,
  opts?: UseWorktreeMergePrecheckOptions,
): SharedKeyedQuerySnapshot<WorktreeMergePrecheck | null> {
  const enabled = opts?.enabled ?? true;
  const dirtyNonce = opts?.dirtyNonce ?? 0;
  const status = opts?.status;
  const worktreeKey = serializeWorktreeKey(opts?.worktree);
  const turnEpoch = sessionId ? peekTurnEpoch(sessionId) : 0;
  const revisionKey = buildRevisionKey(dirtyNonce, turnEpoch, worktreeKey);

  // 通过 useSyncExternalStore 订阅共享快照；拉取触发放在下方 effect 内推进共享
  // turnEpoch，确保 Bar / Chip / Panel 对同一次 busy→idle 边沿合并为单次 IPC。
  const snapshot = worktreeMergePrecheckQuery.use(sessionId, { enabled: false, revisionKey });

  useEffect(() => {
    if (!enabled || !sessionId) return;
    const nextEpoch = advanceTurnEpoch(sessionId, status);
    const nextRevisionKey = buildRevisionKey(dirtyNonce, nextEpoch, worktreeKey);
    const current = worktreeMergePrecheckQuery.peek(sessionId);
    if (current.settledRevision === nextRevisionKey) return;
    void worktreeMergePrecheckQuery
      .refresh(sessionId, { revisionKey: nextRevisionKey })
      .catch(() => undefined);
  }, [sessionId, enabled, status, dirtyNonce, worktreeKey]);

  return snapshot;
}

export function refreshWorktreeMergePrecheck(
  sessionId: string,
  opts?: SharedKeyedQueryRefreshOptions,
): Promise<WorktreeMergePrecheck | null> {
  const revisionKey =
    opts?.revisionKey ?? getWorktreeMergePrecheckRevisionKey(sessionId, { advanceStatus: true });
  return worktreeMergePrecheckQuery.refresh(sessionId, {
    ...opts,
    revisionKey,
  });
}

export function invalidateWorktreeMergePrecheck(sessionId: string): void {
  worktreeMergePrecheckQuery.invalidate(sessionId);
}

export function resetWorktreeMergePrecheckCacheForTest(): void {
  worktreeMergePrecheckQuery.resetForTest();
  turnEpochs.clear();
}
