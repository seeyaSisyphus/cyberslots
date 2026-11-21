/**
 * Cross-end sync integration harness.
 *
 * Bridges real host `RemoteSessionResume` + `RemoteSyncVersionTracker` + real mobile
 * `attachRpcSync` / `SyncRequestGate` / `useRemoteStore` so tests can reproduce arbitrary
 * message reordering, delayed pull resolution, dropped pushes, epoch restarts, and legacy hosts.
 */
import type {
  CronRun,
  PendingApproval,
  PublicSettings,
  RemoteCronTask,
  RemoteNotificationItem,
  RemoteQueuedItem,
  RemoteToolActivity,
  RemoteToolActivitySnapshot,
  SessionSummary,
} from '@shared/remote';
import type { RemoteEventMap, RemoteEventMethod } from '@shared/remoteEventContracts';
import type { RemoteSyncEnvelopeMeta, RemoteSyncLane } from '@shared/remoteSync';
import type { XAgentTaskPublicView } from '@shared/xagent';
import { RemoteSessionResume } from '../../src/main/remote/remoteSessionResume';
import { RemoteSyncVersionTracker } from '../../src/main/remote/remoteSyncVersions';
import { attachRpcSync, type RpcClient } from '../../mobile/src/rpc/client';

export interface BufferedWirePush<M extends RemoteEventMethod = RemoteEventMethod> {
  method: M;
  params: RemoteEventMap[M];
  sync?: RemoteSyncEnvelopeMeta;
}

export interface StampedPull<T> {
  data: T;
  sync?: RemoteSyncEnvelopeMeta;
  asMockCall(): Promise<T>;
}

export function setFakeResumeEpoch(client: RpcClient | undefined, hostEpoch: string, seq = 0): void {
  if (!client) return;
  const internal = client as unknown as { captureResumeCursor?: (raw: unknown) => boolean };
  internal.captureResumeCursor?.({ hostEpoch, seq });
}

export class SimulatedSyncHost {
  legacyMode = false;
  readonly resume = new RemoteSessionResume();
  readonly syncVersions = new RemoteSyncVersionTracker(() => this.resume.currentCursor().hostEpoch);

  readonly approvals = new Map<string, PendingApproval>();
  readonly sessions = new Map<string, SessionSummary>();
  crons: RemoteCronTask[] = [];
  cronRuns: CronRun[] = [];
  notifications: RemoteNotificationItem[] = [];
  readonly queued = new Map<string, RemoteQueuedItem[]>();
  readonly xagentTasks = new Map<string, XAgentTaskPublicView[]>();
  readonly toolActivities = new Map<string, RemoteToolActivity>();
  settings: PublicSettings = { engineOrder: ['codex', 'claude'] } as unknown as PublicSettings;

  currentCursor() {
    return this.resume.currentCursor();
  }

  restartEpoch(): string {
    this.resume.resetEpoch();
    this.syncVersions.reset();
    return this.resume.currentCursor().hostEpoch;
  }

  push<M extends RemoteEventMethod>(method: M, params: RemoteEventMap[M]): BufferedWirePush<M> {
    const sync = this.legacyMode ? undefined : this.syncVersions.stampEvent(method, params);
    this.resume.recordBroadcast(method, params, sync);
    return { method, params, ...(sync ? { sync } : {}) };
  }

  negotiateResume(rawResume: unknown) {
    return this.resume.negotiate(rawResume);
  }

  private stampPull(lane: RemoteSyncLane, key = '*', authoritative = true): RemoteSyncEnvelopeMeta | undefined {
    if (this.legacyMode) return undefined;
    return this.syncVersions.stampAuthoritative(lane, key, authoritative);
  }

  private wrapPull<T>(data: T, sync: RemoteSyncEnvelopeMeta | undefined): StampedPull<T> {
    return {
      data,
      sync,
      asMockCall: () => attachRpcSync(Promise.resolve(data), sync),
    };
  }

  pullApprovals(): StampedPull<PendingApproval[]> {
    const sync = this.stampPull('approvals', '*', true);
    return this.wrapPull([...this.approvals.values()], sync);
  }

  pullSessions(): StampedPull<SessionSummary[]> {
    const sync = this.stampPull('sessions', '*', true);
    return this.wrapPull([...this.sessions.values()], sync);
  }

  pullQueued(sessionId: string): StampedPull<{ sessionId: string; items: RemoteQueuedItem[] }> {
    const sync = this.stampPull('queues', sessionId, false);
    return this.wrapPull({ sessionId, items: [...(this.queued.get(sessionId) ?? [])] }, sync);
  }

  pullCronRuns(taskId?: string): StampedPull<{ runs: CronRun[] }> {
    const sync = this.stampPull('cronRuns', taskId ?? '*', !taskId);
    const runs = taskId ? this.cronRuns.filter((r) => r.taskId === taskId) : [...this.cronRuns];
    return this.wrapPull({ runs }, sync);
  }

  pullCrons(): StampedPull<RemoteCronTask[]> {
    const sync = this.stampPull('crons', '*', true);
    return this.wrapPull([...this.crons], sync);
  }

  pullSettings(): StampedPull<PublicSettings> {
    const sync = this.stampPull('settings', '*', true);
    return this.wrapPull({ ...this.settings }, sync);
  }

  pullXAgentTasks(sessionId: string): StampedPull<{ tasks: XAgentTaskPublicView[] }> {
    const sync = this.stampPull('xagent', sessionId, false);
    return this.wrapPull({ tasks: [...(this.xagentTasks.get(sessionId) ?? [])] }, sync);
  }

  pullToolActivity(sessionId: string): StampedPull<RemoteToolActivitySnapshot> {
    const sync = this.stampPull('toolActivity', sessionId, false);
    const activities: RemoteToolActivity[] = [];
    for (const act of this.toolActivities.values()) {
      if (act.sessionId === sessionId && act.running > 0) activities.push({ ...act });
    }
    return this.wrapPull({ sessionId, activities }, sync);
  }
}
