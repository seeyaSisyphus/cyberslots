import { isActiveBackgroundTask, type BackgroundTaskView } from '@shared/backgroundTask';
import {
  ENGINE_PROCESS_OWNERSHIP,
  type EngineEvent,
  type EngineProcessOwnership,
} from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import type { LiveSession } from './sessionTypes';

export { ENGINE_PROCESS_OWNERSHIP, type EngineProcessOwnership };

export interface BackgroundReconcileCallbacks {
  readonly forward: (sessionId: string, event: EngineEvent) => void;
  readonly isHandovering?: (sessionId: string) => boolean;
  readonly onBackgroundCleared?: (sessionId: string) => void;
}

export interface BackgroundSweepOptions extends BackgroundReconcileCallbacks {
  /** local-child 无活跃 adapter 时清理孤儿后台任务的连续巡检容忍次数（默认 2 拍 ≈ 30~60s）。 */
  readonly deadLocalGraceSweeps?: number;
}

function listEngineTasks(s: LiveSession): {
  totalEngineTasks: number;
  activeAll: BackgroundTaskView[];
} {
  const tasks = s.bgTasks?.snapshot().tasks ?? [];
  let totalEngineTasks = 0;
  const activeAll: BackgroundTaskView[] = [];
  for (const t of tasks) {
    if (t.owner === 'host') continue;
    totalEngineTasks += 1;
    if (!isActiveBackgroundTask(t)) continue;
    activeAll.push(t);
  }
  return { totalEngineTasks, activeAll };
}

function clearLocalOrphanState(
  s: LiveSession,
  logEvent: 'reconcile.EngineExitedOrphanCleared' | 'reconcile.DeadLocalOrphanCleared',
  cb: BackgroundReconcileCallbacks,
): void {
  const sessionId = s.meta.id;
  const { activeAll } = listEngineTasks(s);
  const hadCounters = s.bgAlive > 0 || s.bgPending > 0;
  const hadTasks = activeAll.length > 0;
  s.bgTasks?.markLost(L('引擎已退出，任务结果未知', 'Engine exited before the task reported a result'));
  if (!hadCounters && !hadTasks) return;

  const prevAlive = s.bgAlive;
  const prevPending = s.bgPending;
  if (hadCounters) {
    s.bgAlive = 0;
    s.bgPending = 0;
    cb.forward(sessionId, { type: 'background.status', alive: 0, pending: 0, change: 'reset' });
  }
  log.warn('session', logEvent, {
    sessionId,
    engine: s.meta.engine,
    prevAlive,
    prevPending,
    lostTaskIds: activeAll.map((t) => t.id),
  });
  compatAudit.record(s.meta.engine, 'protocol-mismatch', logEvent, {
    sessionId,
    prevAlive,
    prevPending,
    lostCount: activeAll.length,
  });
  cb.onBackgroundCleared?.(sessionId);
}

/** 引擎子进程退出时的后台任务与计数核销：local-child 只结算非 host 任务并清孤儿计数；shared-server 只审计告警不误杀。 */
export function reconcileEngineExited(s: LiveSession, cb: BackgroundReconcileCallbacks): void {
  const ownership = ENGINE_PROCESS_OWNERSHIP[s.meta.engine];
  if (ownership === 'local-child') {
    clearLocalOrphanState(s, 'reconcile.EngineExitedOrphanCleared', cb);
    return;
  }
  const { activeAll } = listEngineTasks(s);
  if (activeAll.length > 0 || s.bgAlive > 0 || s.bgPending > 0) {
    log.warn('session', 'reconcile.SharedServerDisconnect', {
      sessionId: s.meta.id,
      engine: s.meta.engine,
      bgAlive: s.bgAlive,
      bgPending: s.bgPending,
      activeTasks: activeAll.length,
    });
  }
}

/** 周期性（默认 30s）后台存活核销器：
 *  1. 对已无 adapter 且超容忍窗的 local-child 清理孤儿后台任务与计数；
 *  2. 对存活 adapter 或 shared-server 连续两拍出现任务明细与计数背离时只读告警（不强改台账）。 */
export class BackgroundLivenessReconciler {
  private readonly deadLocalStreak = new Map<string, number>();
  private readonly mismatchStreak = new Map<string, number>();
  private readonly mismatchWarned = new Set<string>();

  reconcilePeriodicSweep(sessions: Iterable<LiveSession>, opts: BackgroundSweepOptions): void {
    const graceSweeps = Math.max(1, opts.deadLocalGraceSweeps ?? 2);
    const liveIds = new Set<string>();

    for (const s of sessions) {
      const id = s.meta.id;
      liveIds.add(id);
      const ownership = ENGINE_PROCESS_OWNERSHIP[s.meta.engine];
      const hasLiveLocalRuntime = Boolean(s.adapter) || Boolean(s.starting);
      const handingOver = opts.isHandovering?.(id) === true;

      if (ownership === 'local-child' && !hasLiveLocalRuntime && !handingOver) {
        this.mismatchStreak.delete(id);
        this.mismatchWarned.delete(id);
        const { activeAll } = listEngineTasks(s);
        const hasOrphan = activeAll.length > 0 || s.bgAlive > 0 || s.bgPending > 0;
        if (!hasOrphan) {
          this.deadLocalStreak.delete(id);
          continue;
        }
        const streak = (this.deadLocalStreak.get(id) ?? 0) + 1;
        if (streak < graceSweeps) {
          this.deadLocalStreak.set(id, streak);
          continue;
        }
        this.deadLocalStreak.delete(id);
        clearLocalOrphanState(s, 'reconcile.DeadLocalOrphanCleared', opts);
        continue;
      }

      this.deadLocalStreak.delete(id);
      const { totalEngineTasks, activeAll } = listEngineTasks(s);
      // 契约 423：活跃 monitor 仍计入 s.bgAlive，计数背离判定必须与 activeAll（含 monitor）对齐。
      const mismatch =
        totalEngineTasks > 0 &&
        (activeAll.length > s.bgAlive || (activeAll.length === 0 && s.bgAlive > 0));
      if (!mismatch) {
        this.mismatchStreak.delete(id);
        this.mismatchWarned.delete(id);
        continue;
      }
      const mStreak = (this.mismatchStreak.get(id) ?? 0) + 1;
      this.mismatchStreak.set(id, mStreak);
      if (mStreak >= 2 && !this.mismatchWarned.has(id)) {
        this.mismatchWarned.add(id);
        log.warn('session', 'reconcile.CounterMismatch', {
          sessionId: id,
          engine: s.meta.engine,
          bgAlive: s.bgAlive,
          activeEngineTasks: activeAll.length,
        });
        compatAudit.record(s.meta.engine, 'protocol-mismatch', 'reconcile.CounterMismatch', {
          sessionId: id,
          bgAlive: s.bgAlive,
          activeEngineTasks: activeAll.length,
        });
      }
    }

    for (const id of [...this.deadLocalStreak.keys()]) {
      if (!liveIds.has(id)) this.deadLocalStreak.delete(id);
    }
    for (const id of [...this.mismatchStreak.keys()]) {
      if (!liveIds.has(id)) {
        this.mismatchStreak.delete(id);
        this.mismatchWarned.delete(id);
      }
    }
  }
}
