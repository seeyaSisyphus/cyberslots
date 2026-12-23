/**
 * sessionCreateTransaction — 派生会话严格原子提交与四产物磁盘回滚原语。
 *
 * 提交顺序（消除 200ms 防抖刷盘泄漏半成品子会话与 usageRowCache 2s 污染）：
 *   1. saveMessages（含合并后的初始系统公告，skipUsageCache: true，此时 childId 尚未入 sessions）；
 *   2. sessions.set(childId, liveSession)；
 *   3. await persistMetasOrThrow()（唯一落盘与广播点，不重复 notifyMetasChanged）。
 * 失败回滚：
 *   - 内存删除 + dropUsageRowCacheEntry + removeSeedFile + deleteMessages；
 *   - 已入表时强制 await persistMetasOrThrow() 撤回 sessions.json 与冲刷 seed 删除链；
 *   - cleanupWithReport 校验检出/分支清理结果，有残留时记 error、发桌面通知并随 WorktreeError 上抛。
 */

import type { SessionWorktree, UnifiedMessage } from '@shared/types';
import {
  formatWorktreeResidueLine,
  WORKTREE_RESIDUES_MARKER,
  type WorktreeCleanupResidue,
} from '@shared/worktreeIsolate';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import type { NotifyOptions } from '../../notify';
import type { WorktreeError } from '../../worktree/gitRunner';
import type { LiveSession } from './sessionTypes';

export interface DerivedSessionTransactionHost {
  readonly sessions: Map<string, LiveSession>;
  saveMessages: (
    sessionId: string,
    messages: UnifiedMessage[],
    opts?: { copyTranscriptsFrom?: string; skipUsageCache?: boolean },
  ) => Promise<void>;
  deleteMessages?: (sessionId: string) => Promise<void>;
  dropUsageRowCacheEntry?: (sessionId: string) => void;
  removeSeedFile?: (sessionId: string) => void;
  persistMetas: () => void;
  persistMetasOrThrow?: () => Promise<void>;
  notifyMetasChanged?: () => void;
  cleanupWithReport: (wt: SessionWorktree) => Promise<{ residues: WorktreeCleanupResidue[] }>;
  createWorktreeError: (
    code: WorktreeError['code'],
    message: string,
    residues?: readonly WorktreeCleanupResidue[],
  ) => Error;
  notify?: (opts: NotifyOptions) => void;
}

export interface CommitDerivedSessionInput {
  readonly childId: string;
  readonly liveSession: LiveSession;
  readonly messages: UnifiedMessage[];
  readonly copyTranscriptsFrom?: string;
  readonly worktree: SessionWorktree;
}

export function notifyCleanupResidues(
  notify: ((opts: NotifyOptions) => void) | undefined,
  sessionId: string,
  residues: readonly WorktreeCleanupResidue[],
): void {
  if (residues.length === 0) return;
  const summary = residues.map(formatWorktreeResidueLine).join('\n');
  log.error('worktree', 'rollback left cleanup residues', {
    sessionId,
    count: residues.length,
    residues: residues.map((r) => ({ path: r.path, branch: r.branch, stage: r.stage, error: r.error })),
  });
  notify?.({
    kind: 'error',
    title: L('隔离区回滚存在残留', 'Worktree rollback left residue'),
    body: L(
      `以下隔离区残留未能自动清理，请前往「设置 → Worktree 隔离」处理：\n${summary}`,
      `The following isolated checkout residue could not be cleaned up automatically. Remove it in Settings → Worktree isolation:\n${summary}`,
    ),
  });
}

export async function cleanupWorktreeAndReport(
  host: Pick<DerivedSessionTransactionHost, 'cleanupWithReport' | 'notify'>,
  sessionId: string,
  worktree: SessionWorktree,
): Promise<WorktreeCleanupResidue[]> {
  let residues: WorktreeCleanupResidue[] = [];
  try {
    const report = await host.cleanupWithReport(worktree);
    residues = report.residues;
  } catch (cleanupErr) {
    const first = worktree.entries[0];
    residues = [
      {
        repoRoot: first?.repoRoot ?? '',
        path: first?.path ?? '',
        branch: first?.branch ?? worktree.branch,
        stage: 'remove-checkout',
        error: cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
      },
    ];
  }
  if (residues.length > 0) {
    notifyCleanupResidues(host.notify, sessionId, residues);
  }
  return residues;
}

function mergeUniqueResidues(
  existing: readonly WorktreeCleanupResidue[] | undefined,
  incoming: readonly WorktreeCleanupResidue[],
): WorktreeCleanupResidue[] {
  const out: WorktreeCleanupResidue[] = [];
  const seen = new Set<string>();
  const add = (r: WorktreeCleanupResidue): void => {
    const key = `${r.repoRoot}\0${r.path}\0${r.branch}\0${r.stage}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(r);
  };
  for (const r of existing ?? []) add(r);
  for (const r of incoming) add(r);
  return out;
}

export function attachResiduesToError(
  err: unknown,
  residues: readonly WorktreeCleanupResidue[],
  createWorktreeError: DerivedSessionTransactionHost['createWorktreeError'],
): Error {
  if (residues.length === 0) {
    return err instanceof Error ? err : new Error(String(err));
  }
  const rawMsg = err instanceof Error ? err.message : String(err);
  const markerIdx = rawMsg.indexOf(WORKTREE_RESIDUES_MARKER);
  const strippedMsg = (markerIdx >= 0 ? rawMsg.slice(0, markerIdx) : rawMsg).trim();
  const prevResidues =
    err && typeof err === 'object' && Array.isArray((err as { residues?: unknown }).residues)
      ? ((err as { residues: WorktreeCleanupResidue[] }).residues)
      : undefined;
  const merged = mergeUniqueResidues(prevResidues, residues);
  const wtMatch = /^WORKTREE_([A-Z_]+):\s*([\s\S]*)$/.exec(strippedMsg);
  if (err instanceof Error && err.name === 'WorktreeError' && wtMatch) {
    return createWorktreeError(wtMatch[1] as WorktreeError['code'], wtMatch[2] ?? '', merged);
  }
  return createWorktreeError('CREATE_FAILED', strippedMsg || rawMsg, merged);
}

export async function commitDerivedSession(
  host: DerivedSessionTransactionHost,
  input: CommitDerivedSessionInput,
): Promise<void> {
  let messagesTouched = false;
  let inserted = false;
  try {
    messagesTouched = true;
    await host.saveMessages(input.childId, input.messages, {
      ...(input.copyTranscriptsFrom ? { copyTranscriptsFrom: input.copyTranscriptsFrom } : {}),
      skipUsageCache: true,
    });

    host.sessions.set(input.childId, input.liveSession);
    inserted = true;

    if (host.persistMetasOrThrow) {
      await host.persistMetasOrThrow();
    } else {
      host.persistMetas();
      host.notifyMetasChanged?.();
    }
  } catch (err) {
    if (inserted) {
      host.sessions.delete(input.childId);
      host.dropUsageRowCacheEntry?.(input.childId);
      host.removeSeedFile?.(input.childId);
    }
    if (messagesTouched) {
      host.dropUsageRowCacheEntry?.(input.childId);
      await host.deleteMessages?.(input.childId).catch(() => undefined);
    }
    if (inserted) {
      if (host.persistMetasOrThrow) {
        await host.persistMetasOrThrow().catch((rollbackErr) => {
          log.error(
            'session',
            'failed to roll back sessions.json after aborted isolate branch',
            { childSessionId: input.childId },
            rollbackErr instanceof Error ? rollbackErr : undefined,
          );
          host.notify?.({
            kind: 'error',
            title: L('派生会话回滚写盘失败', 'Failed to roll back branched session metadata'),
            body: L(
              `未能撤回 sessions.json 中的未完成会话（${input.childId}），重启后请检查会话列表。`,
              `Could not remove incomplete session (${input.childId}) from sessions.json. Check the session list after restart.`,
            ),
          });
        });
      } else {
        host.persistMetas();
      }
    }
    const residues = await cleanupWorktreeAndReport(host, input.childId, input.worktree);
    if (residues.length > 0) {
      throw attachResiduesToError(err, residues, host.createWorktreeError);
    }
    throw err;
  }
}
