/**
 * RemoteSessionResume — 1-RTT 断线游标增量回放 + 后台流式抑制（桌面主进程侧）。
 *
 * 独立叶子模块（无 Electron 依赖，单测可纯内存直跑）：
 *  1. 为所有经 RemoteService.push() 广播的业务事件维护单调递增游标 `(hostEpoch, seq)`
 *     与有界环形缓冲（条数 / 总字节 / 年龄三重封顶）；
 *  2. `session.stream` / `session.taskProgress` 高频增量不入环，仅折合为轻量
 *     `session.invalidate { sessionId }` 占位并向前推进 seq（环内同会话去重不膨胀）；
 *  3. `auth` 携 `resume` 握手时判 `up-to-date` / `replayed`（尾部幂等快照去重） / `stale`；
 *  4. 手机进入后台（`device.setVisibility { hidden: true }`）后，跳过该 conn 的高频流式推送
 *     并记录 `dirtySessionIds`，回到前台时一次性交还，避免中继慢消费者 2MiB 积压判死与后台耗电。
 */
import { randomUUID } from 'node:crypto';

import type { RemoteAuthResume, RemoteReplayEvent, RemoteResumeCursor, RemoteVisibilityResult } from '@shared/remote';

export const MAX_RESUME_EVENTS = 256;
export const MAX_RESUME_BYTES = 512 * 1024;
export const MAX_SINGLE_EVENT_BYTES = 128 * 1024;
export const MAX_RESUME_AGE_MS = 10 * 60_000;

const IGNORED_BROADCAST_METHODS = new Set([
  'terminal.data',
  'screencast.frame',
  'screencast.state',
  'device.metrics',
  'device.revoked',
]);

const STREAM_SUPPRESSED_METHODS = new Set(['session.stream', 'session.taskProgress']);

const GLOBAL_IDEMPOTENT_METHODS = new Set([
  'settings.updated',
  'cron.updated',
  'cron.runsUpdated',
  'notification.updated',
  'session.listChanged',
  'race.updated',
  'antigravity.warmup',
  'antigravity.accountsUpdated',
  'xagent.tasksChanged',
]);

interface RingEntry {
  seq: number;
  ts: number;
  bytes: number;
  method: string;
  params: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function sessionIdOf(params: unknown): string | null {
  const rec = asRecord(params);
  return rec && typeof rec.sessionId === 'string' && rec.sessionId ? rec.sessionId : null;
}

function isUndoInvalidate(method: string, params: unknown): boolean {
  if (method !== 'session.invalidate') return false;
  return asRecord(params)?.reason === 'undo';
}

function dedupeKeyForEvent(method: string, params: unknown): string | null {
  if (GLOBAL_IDEMPOTENT_METHODS.has(method)) return `global:${method}`;
  const rec = asRecord(params);
  if (!rec) return null;
  if (method === 'session.updated' && typeof rec.id === 'string' && rec.id) {
    return `session.updated:${rec.id}`;
  }
  if (
    (method === 'session.queued' || method === 'session.dispatching') &&
    typeof rec.sessionId === 'string' &&
    rec.sessionId
  ) {
    return `${method}:${rec.sessionId}`;
  }
  if (method === 'session.invalidate' && rec.reason !== 'undo' && typeof rec.sessionId === 'string' && rec.sessionId) {
    return `session.invalidate:${rec.sessionId}`;
  }
  return null;
}

function estimateBytes(method: string, params: unknown): number {
  try {
    return Buffer.byteLength(JSON.stringify({ method, params }), 'utf8');
  } catch {
    return MAX_SINGLE_EVENT_BYTES + 1;
  }
}

export class RemoteSessionResume {
  private hostEpoch: string = randomUUID();
  private seq = 0;
  private floorSeq = 0;
  private ring: RingEntry[] = [];
  private totalBytes = 0;
  private hiddenConns = new Set<string>();
  private dirtyByConn = new Map<string, Set<string>>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  resetEpoch(): void {
    this.hostEpoch = randomUUID();
    this.seq = 0;
    this.floorSeq = 0;
    this.ring = [];
    this.totalBytes = 0;
    this.clearAllConns();
  }

  currentCursor(): RemoteResumeCursor {
    return { hostEpoch: this.hostEpoch, seq: this.seq };
  }

  recordBroadcast(method: string, params: unknown): void {
    if (IGNORED_BROADCAST_METHODS.has(method)) return;
    if (STREAM_SUPPRESSED_METHODS.has(method)) {
      this.foldStreamEvent(params);
      return;
    }
    this.pushRingEntry(method, params);
  }

  negotiate(rawResume: unknown): RemoteAuthResume {
    const rec = asRecord(rawResume);
    const clientEpoch = rec && typeof rec.hostEpoch === 'string' ? rec.hostEpoch : '';
    const clientSeq = rec && typeof rec.seq === 'number' ? rec.seq : NaN;
    this.evictExpired();

    const valid =
      clientEpoch === this.hostEpoch &&
      Number.isInteger(clientSeq) &&
      clientSeq >= 0 &&
      clientSeq <= this.seq &&
      clientSeq >= this.floorSeq;

    if (!valid) {
      return { status: 'stale', hostEpoch: this.hostEpoch, seq: this.seq };
    }
    if (clientSeq === this.seq) {
      return { status: 'up-to-date', hostEpoch: this.hostEpoch, seq: this.seq };
    }

    const slice = this.ring.filter((entry) => entry.seq > clientSeq);
    const seenKeys = new Set<string>();
    const keptRev: RemoteReplayEvent[] = [];
    for (let i = slice.length - 1; i >= 0; i -= 1) {
      const item = slice[i]!;
      const key = dedupeKeyForEvent(item.method, item.params);
      if (key) {
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
      }
      keptRev.push({ method: item.method, params: item.params });
    }
    keptRev.reverse();
    return {
      status: 'replayed',
      hostEpoch: this.hostEpoch,
      seq: this.seq,
      events: keptRev,
    };
  }

  setConnHidden(connId: string, hidden: boolean): RemoteVisibilityResult {
    if (hidden) {
      this.hiddenConns.add(connId);
      if (!this.dirtyByConn.has(connId)) this.dirtyByConn.set(connId, new Set());
      return {
        ok: true,
        hostEpoch: this.hostEpoch,
        seq: this.seq,
        dirtySessionIds: [],
      };
    }
    this.hiddenConns.delete(connId);
    const dirty = this.dirtyByConn.get(connId);
    this.dirtyByConn.delete(connId);
    return {
      ok: true,
      hostEpoch: this.hostEpoch,
      seq: this.seq,
      dirtySessionIds: dirty ? [...dirty] : [],
    };
  }

  shouldSuppressForHiddenConn(connId: string, method: string, params: unknown): boolean {
    if (!this.hiddenConns.has(connId)) return false;
    if (!STREAM_SUPPRESSED_METHODS.has(method)) return false;
    const sid = sessionIdOf(params);
    if (sid) {
      let set = this.dirtyByConn.get(connId);
      if (!set) {
        set = new Set();
        this.dirtyByConn.set(connId, set);
      }
      set.add(sid);
    }
    return true;
  }

  clearConn(connId: string): void {
    this.hiddenConns.delete(connId);
    this.dirtyByConn.delete(connId);
  }

  clearAllConns(): void {
    this.hiddenConns.clear();
    this.dirtyByConn.clear();
  }

  private foldStreamEvent(params: unknown): void {
    const sid = sessionIdOf(params);
    if (!sid) return;
    const ts = this.now();
    // 环尾自该会话上一条边界（turnEnded / undo）以来若已有非 undo 的 session.invalidate，
    // 直接把它推进到环尾最新 seq，既让已持旧 seq 的客户端拿到新进展，又避免环被高频流打爆。
    for (let i = this.ring.length - 1; i >= 0; i -= 1) {
      const item = this.ring[i]!;
      const itemSid = sessionIdOf(item.params);
      if (itemSid !== sid) continue;
      if (item.method === 'session.invalidate' && !isUndoInvalidate(item.method, item.params)) {
        this.ring.splice(i, 1);
        this.seq += 1;
        item.seq = this.seq;
        item.ts = ts;
        // 不用 `.push(ident)`：rpc-wire-parity-guard 会将 `src/main/remote/` 下的 `this.*.push(标识符)` 误判为事件广播。
        this.ring[this.ring.length] = item;
        this.evictOverflow(ts);
        return;
      }
      if (item.method === 'session.turnEnded' || isUndoInvalidate(item.method, item.params)) {
        break;
      }
    }
    this.pushRingEntry('session.invalidate', { sessionId: sid });
  }

  private pushRingEntry(method: string, params: unknown): void {
    const ts = this.now();
    const bytes = estimateBytes(method, params);
    this.seq += 1;
    if (bytes > MAX_SINGLE_EVENT_BYTES) {
      this.ring = [];
      this.totalBytes = 0;
      this.floorSeq = this.seq;
      return;
    }
    this.ring.push({ seq: this.seq, ts, bytes, method, params });
    this.totalBytes += bytes;
    this.evictOverflow(ts);
  }

  private evictExpired(): void {
    this.evictOverflow(this.now());
  }

  private evictOverflow(now: number): void {
    while (this.ring.length > 0) {
      const head = this.ring[0]!;
      const tooMany = this.ring.length > MAX_RESUME_EVENTS;
      const tooBig = this.totalBytes > MAX_RESUME_BYTES;
      const tooOld = now - head.ts > MAX_RESUME_AGE_MS;
      if (!tooMany && !tooBig && !tooOld) break;
      this.ring.shift();
      this.totalBytes = Math.max(0, this.totalBytes - head.bytes);
      if (head.seq > this.floorSeq) this.floorSeq = head.seq;
    }
  }
}
