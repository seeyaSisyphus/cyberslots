/**
 * SessionSwarmCoordinator —— 主进程会话级 Antigravity 原生 Swarm 快照缓存、单飞重读与消息板只读投影。
 *
 * 设计约束：
 *   · 严格只读：绝不唤醒引擎进程（不调 `ensureRuntime`），绝不改写引擎磁盘文件或已读游标；
 *   · 能力门控：通过 `@shared/engineCapabilities` 的 `subagentTranscriptFileLayoutOf` 判定，零引擎字面量；
 *   · 单飞与尾随补读合并：在途读盘期间若又有新事件或状态跃迁到达，置 `pendingRerun` 在当次读完后用最新
 *     `meta` 与 `runtimeLive` 再读一趟，杜绝合并窗口吞掉更新后的磁盘写入或进程退出态。
 */
import { subagentTranscriptFileLayoutOf } from '@shared/engineCapabilities';
import {
  SWARM_WORKER_PROFILE,
  isSwarmCoordinator,
  type SwarmBoardView,
  type SwarmSnapshot,
} from '@shared/swarmRail';
import type { EngineEvent } from '@shared/types';

import { log } from '../../log/logger';
import { readSwarmBoard, readSwarmSnapshot } from '../../swarm/swarmSnapshot';
import type { LiveSession } from './sessionTypes';

export interface SessionSwarmCoordinatorHost {
  readonly sessions: Map<string, LiveSession>;
  readonly userDataDir: string;
  forward: (sessionId: string, event: EngineEvent) => void;
}

const SWARM_TOOL_NAMES = new Set(['swarm', 'read_board', 'post_message', 'swarm_wait']);

export function swarmSnapshotChanged(a: SwarmSnapshot, b: SwarmSnapshot): boolean {
  const strip = (s: SwarmSnapshot): string => {
    const { readAt: _ignored, ...rest } = s;
    return JSON.stringify(rest);
  };
  return strip(a) !== strip(b);
}

/** 识别可能引起 Swarm 磁盘状态或进程存活态变化的会话事件，驱动异步单飞重读。 */
export function isSwarmSnapshotTriggerEvent(event: EngineEvent): boolean {
  if (
    event.type === 'turn.started' ||
    event.type === 'turn.ended' ||
    event.type === 'background.status'
  ) {
    return true;
  }
  if (event.type === 'session.meta') {
    return (
      event.patch.engineSessionId !== undefined ||
      event.patch.antigravityAccountSlot !== undefined
    );
  }
  if (event.type === 'session.status') {
    return (
      event.status === 'closed' ||
      event.status === 'idle' ||
      event.status === 'running' ||
      event.detail === 'engine-exited'
    );
  }
  if (event.type === 'tool.upsert') {
    if (event.content?.subagent?.agentType === SWARM_WORKER_PROFILE) return true;
    const rawName = (event.toolName ?? '').trim().toLowerCase();
    if (SWARM_TOOL_NAMES.has(rawName)) return true;
    const title = (event.title ?? '').trim().toLowerCase();
    return (
      title === 'swarm' ||
      title.startsWith('swarm ') ||
      title.startsWith('swarm:') ||
      title === 'read board' ||
      title.startsWith('read board ') ||
      title === 'read swarm board' ||
      title.startsWith('read swarm board ') ||
      title === 'post message' ||
      title.startsWith('post message ') ||
      title === 'post to swarm board' ||
      title.startsWith('post to swarm board ') ||
      title === 'wait board' ||
      title.startsWith('wait board ') ||
      title === 'wait on swarm board' ||
      title.startsWith('wait on swarm board ') ||
      title.startsWith('stop swarm worker ')
    );
  }
  return false;
}

function emptyNotInitializedSnapshot(): SwarmSnapshot {
  return {
    status: 'not-initialized',
    headSeq: 0,
    postCount: 0,
    swarmDone: false,
    members: [],
    recentPosts: [],
    readAt: Date.now(),
  };
}

const SWARM_UNREAD_SUSPEND_GRACE_MS = 60_000;

export class SessionSwarmCoordinator {
  private readonly snapshots = new Map<string, SwarmSnapshot>();
  private readonly snapshotMeta = new Map<string, { engineSessionId?: string; accountSlot?: number }>();
  private readonly inFlight = new Map<string, Promise<SwarmSnapshot>>();
  private readonly forceSet = new Set<string>();
  private readonly pendingRerun = new Set<string>();
  private readonly generations = new Map<string, number>();
  private epoch = 0;

  constructor(private readonly host: SessionSwarmCoordinatorHost) {}

  private bumpGeneration(sessionId: string): void {
    this.generations.set(sessionId, (this.generations.get(sessionId) ?? 0) + 1);
  }

  hasActiveSwarm(sessionId: string): boolean {
    const s = this.host.sessions.get(sessionId);
    if (!s?.adapter || s.meta.status === 'closed') return false;
    const snap = this.snapshots.get(sessionId);
    if (!snap || snap.status !== 'ok' || snap.swarmDone) return false;
    const coord = snap.members.find((m) => isSwarmCoordinator(m));
    const hasUnread = snap.headSeq > (coord?.lastReadSeq ?? 0);
    const hasWorking = snap.members.some((m) => !m.auxiliary && m.state === 'working');
    if (hasWorking) return true;
    return hasUnread && Date.now() - (s.adapterLastUsedAt ?? 0) < SWARM_UNREAD_SUSPEND_GRACE_MS;
  }

  snapshotFor(sessionId: string): SwarmSnapshot | null {
    return this.snapshots.get(sessionId) ?? null;
  }

  async boardFor(sessionId: string): Promise<SwarmBoardView> {
    const s = this.host.sessions.get(sessionId);
    if (!s) return { ok: false, reason: 'unreadable', headSeq: 0, posts: [], omitted: 0 };
    if (subagentTranscriptFileLayoutOf(s.meta.engine) !== 'antigravity-brain') {
      return { ok: false, reason: 'not-initialized', headSeq: 0, posts: [], omitted: 0 };
    }
    return readSwarmBoard({
      engineSessionId: s.meta.engineSessionId || undefined,
      accountSlot: s.meta.antigravityAccountSlot,
      userDataDir: this.host.userDataDir,
    });
  }

  async refresh(sessionId: string, opts?: { force?: boolean }): Promise<SwarmSnapshot | null> {
    const s = this.host.sessions.get(sessionId);
    if (!s) return null;
    if (subagentTranscriptFileLayoutOf(s.meta.engine) !== 'antigravity-brain') {
      return opts?.force ? emptyNotInitializedSnapshot() : null;
    }
    const prevMeta = this.snapshotMeta.get(sessionId);
    if (
      prevMeta &&
      ((s.meta.engineSessionId || undefined) !== prevMeta.engineSessionId ||
        s.meta.antigravityAccountSlot !== prevMeta.accountSlot)
    ) {
      this.onUndo(sessionId);
    }
    if (opts?.force) this.forceSet.add(sessionId);
    const existing = this.inFlight.get(sessionId);
    if (existing) {
      this.pendingRerun.add(sessionId);
      return existing;
    }

    const executeLoop = async (): Promise<SwarmSnapshot> => {
      const loopEpoch = this.epoch;
      let latest = emptyNotInitializedSnapshot();
      do {
        this.pendingRerun.delete(sessionId);
        const genAtStart = this.generations.get(sessionId) ?? 0;
        const cur = this.host.sessions.get(sessionId);
        if (!cur) return latest;
        const startEngineSid = cur.meta.engineSessionId || undefined;
        const startSlot = cur.meta.antigravityAccountSlot;
        const runtimeLive = Boolean(cur.adapter && cur.meta.status !== 'closed');
        latest = await readSwarmSnapshot({
          engineSessionId: startEngineSid,
          accountSlot: startSlot,
          userDataDir: this.host.userDataDir,
          runtimeLive,
        }).catch((err): SwarmSnapshot => {
          log.warn('swarm', 'snapshot read failed', { sessionId }, err instanceof Error ? err : undefined);
          return {
            status: 'unreadable',
            headSeq: 0,
            postCount: 0,
            swarmDone: false,
            members: [],
            recentPosts: [],
            readAt: Date.now(),
          };
        });
        if (loopEpoch !== this.epoch || (this.generations.get(sessionId) ?? 0) !== genAtStart) {
          return latest;
        }
        const after = this.host.sessions.get(sessionId);
        if (!after) return latest;
        if (
          (after.meta.engineSessionId || undefined) !== startEngineSid ||
          after.meta.antigravityAccountSlot !== startSlot ||
          Boolean(after.adapter && after.meta.status !== 'closed') !== runtimeLive
        ) {
          this.pendingRerun.add(sessionId);
          continue;
        }
        const prev = this.snapshots.get(sessionId);
        const force = !this.pendingRerun.has(sessionId) && this.forceSet.delete(sessionId);
        if (latest.status !== 'not-initialized') {
          this.snapshots.set(sessionId, latest);
          this.snapshotMeta.set(sessionId, { engineSessionId: startEngineSid, accountSlot: startSlot });
          if (force || !prev || swarmSnapshotChanged(prev, latest)) {
            this.host.forward(sessionId, { type: 'swarm.snapshot', snapshot: latest });
          }
        } else {
          this.snapshots.delete(sessionId);
          this.snapshotMeta.delete(sessionId);
          if (prev || force) {
            this.host.forward(sessionId, { type: 'swarm.snapshot', snapshot: latest });
          }
        }
      } while (this.pendingRerun.has(sessionId) && this.host.sessions.has(sessionId));
      return latest;
    };

    const run = executeLoop().finally(() => {
      if (this.inFlight.get(sessionId) === run) {
        this.inFlight.delete(sessionId);
      }
    });

    this.inFlight.set(sessionId, run);
    return run;
  }

  /** 回退清空 `engineSessionId` 后同步摘除旧 Swarm 快照并通知消费端收起行条。 */
  onUndo(sessionId: string): void {
    this.bumpGeneration(sessionId);
    const hadSnapshot = this.snapshots.delete(sessionId);
    this.snapshotMeta.delete(sessionId);
    this.inFlight.delete(sessionId);
    this.forceSet.delete(sessionId);
    this.pendingRerun.delete(sessionId);
    if (hadSnapshot && this.host.sessions.has(sessionId)) {
      this.host.forward(sessionId, { type: 'swarm.snapshot', snapshot: emptyNotInitializedSnapshot() });
    }
  }

  drop(sessionId: string): void {
    this.bumpGeneration(sessionId);
    this.snapshots.delete(sessionId);
    this.snapshotMeta.delete(sessionId);
    this.inFlight.delete(sessionId);
    this.forceSet.delete(sessionId);
    this.pendingRerun.delete(sessionId);
  }

  clearAll(): void {
    this.epoch += 1;
    this.generations.clear();
    this.snapshots.clear();
    this.snapshotMeta.clear();
    this.inFlight.clear();
    this.forceSet.clear();
    this.pendingRerun.clear();
  }
}
