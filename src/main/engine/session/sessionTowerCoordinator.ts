/**
 * SessionTowerCoordinator —— 主进程会话级 Tower 快照缓存、单飞重读、分支候选与收件箱只读投影。
 */
import type { EngineEvent, TowerBranchList, TowerInboxView, TowerSnapshot } from '@shared/types';
import { log } from '../../log/logger';
import { readTowerBranches } from '../../tower/towerBranches';
import { readTowerInbox } from '../../tower/towerInbox';
import { readTowerSnapshot } from '../../tower/towerSnapshot';
import { asTowerable } from '../EngineAdapter';
import { towerSnapshotChanged } from './sessionPersistenceHelpers';
import type { LiveSession } from './sessionTypes';

export interface SessionTowerCoordinatorHost {
  readonly sessions: Map<string, LiveSession>;
  forward: (sessionId: string, event: EngineEvent) => void;
}

export class SessionTowerCoordinator {
  private readonly snapshots = new Map<string, TowerSnapshot>();
  /** 在途重读（单飞：塔一次动作可能连发多个 Tower* 结果，避免并发读盘风暴）。 */
  private readonly inFlight = new Map<string, Promise<TowerSnapshot>>();
  /** 在途重读期间到达过「手动刷新」请求 —— 合并到那一次读盘上，但仍要推帧。 */
  private readonly forceSet = new Set<string>();

  constructor(private readonly host: SessionTowerCoordinatorHost) {}

  snapshotFor(sessionId: string): TowerSnapshot | null {
    return this.snapshots.get(sessionId) ?? null;
  }

  runningFor(sessionId: string): number | undefined {
    const rec = this.host.sessions.get(sessionId);
    return asTowerable(rec?.adapter)?.towerRunningCount?.();
  }

  async branchesFor(sessionId: string): Promise<TowerBranchList> {
    const s = this.host.sessions.get(sessionId);
    if (!s) return { ok: false, reason: 'error', current: null, branches: [] };
    return readTowerBranches(s.meta.cwd);
  }

  async inboxFor(sessionId: string): Promise<TowerInboxView> {
    const s = this.host.sessions.get(sessionId);
    if (!s) return { ok: false, reason: 'unreadable', messages: [], omitted: 0 };
    return readTowerInbox(s.meta.cwd, s.meta.engineSessionId || undefined);
  }

  pushMemberCount(sessionId: string): void {
    const running = this.runningFor(sessionId);
    if (running === undefined) return;
    this.host.forward(sessionId, { type: 'tower.members', running, total: running });
  }

  async refresh(sessionId: string, opts?: { force?: boolean }): Promise<TowerSnapshot | null> {
    const s = this.host.sessions.get(sessionId);
    if (!s) return null;
    if (opts?.force) this.forceSet.add(sessionId);
    const existing = this.inFlight.get(sessionId);
    if (existing) return existing;
    const ownerId = s.meta.engineSessionId || undefined;
    const run = readTowerSnapshot(s.meta.cwd, ownerId)
      .catch((err): TowerSnapshot => {
        log.warn('tower', 'snapshot read failed', { sessionId }, err instanceof Error ? err : undefined);
        return {
          status: 'unreadable',
          missions: [],
          roster: [],
          reviewGate: [],
          inboxCount: 0,
          findingsCount: 0,
          readAt: Date.now(),
        };
      })
      .then((snap) => {
        this.inFlight.delete(sessionId);
        const force = this.forceSet.delete(sessionId);
        if (!this.host.sessions.has(sessionId)) return snap;
        const prev = this.snapshots.get(sessionId);
        this.snapshots.set(sessionId, snap);
        if (force || !prev || towerSnapshotChanged(prev, snap)) {
          this.host.forward(sessionId, { type: 'tower.snapshot', snapshot: snap });
        }
        return snap;
      });
    this.inFlight.set(sessionId, run);
    return run;
  }

  drop(sessionId: string): void {
    this.snapshots.delete(sessionId);
    this.inFlight.delete(sessionId);
    this.forceSet.delete(sessionId);
  }

  clearAll(): void {
    this.snapshots.clear();
    this.inFlight.clear();
    this.forceSet.clear();
  }
}
