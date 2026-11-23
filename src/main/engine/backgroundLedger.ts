/**
 * backgroundLedger (v2) — 跨引擎共享后台任务挂起账本内核驱动（K1）。
 *
 * 所有状态转移均委托纯归约器 `reduceBackgroundKernel`，支持：
 *  - 键控去重与有界 tombstone（`keyed` / `retiredMax`）；
 *  - 按 kind 豁免（`exemptTaskKinds`，如 `['task']`）；
 *  - 逐作业到期上限（`perJobCeilingMs`）与待接续保鲜 TTL（`pendingTtlMs`）；
 *  - 时钟与定时器可注入（`now` / `setTimeout` / `clearTimeout`）；
 *  - 影子双跑挂接（`shadowComparator`）。
 *
 * 硬规则 R3：本模块绝不出现任何引擎 id 字面量，策略差异全部由 `BackgroundKernelProfile` 表达。
 */

import {
  createInitialBackgroundState,
  reduceBackgroundKernel,
  type BackgroundCeilingExpiredInfo,
  type BackgroundKernelState,
  type BackgroundSnapshotItem,
  type BackgroundStatusChange,
  type ExtendedBackgroundEvidence,
} from './ir/backgroundKernel';
import type { BackgroundEvidence } from './ir/evidenceTypes';
import type { BackgroundKernelProfile } from './ir/protocolProfile';
import type { ShadowDualRunComparator } from './ir/shadowComparator';

export type { BackgroundStatusChange, BackgroundSnapshotItem, BackgroundCeilingExpiredInfo };

export interface BackgroundStatusSnapshot {
  change: BackgroundStatusChange;
  alive: number;
  pending: number;
  title?: string;
  expectContinuation?: false;
}

export interface BackgroundLedgerHost {
  emit(status: BackgroundStatusSnapshot): void;
  log?(message: string, fields?: Record<string, unknown>): void;
  onCeilingExpired?(expired: readonly BackgroundCeilingExpiredInfo[]): void;
}

export interface BackgroundLedgerClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface BackgroundLedgerOpts {
  keyed?: boolean;
  pendingChannel?: boolean;
  pendingTtlMs?: number;
  retiredMax?: number;
  underflowPolicy?: 'compensate' | 'ignore';
  exemptTaskKinds?: readonly string[];
  perJobCeilingMs?: number;
  survivableAcrossTurnKinds?: readonly string[];
  /** 可选直接注入整份 Profile.background。 */
  profile?: BackgroundKernelProfile;
  clock?: BackgroundLedgerClock;
  shadowComparator?: ShadowDualRunComparator;
}

const DEFAULT_RETIRED_MAX = 64;

const DEFAULT_CLOCK: BackgroundLedgerClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function resolveOptsToProfile(opts: BackgroundLedgerOpts): BackgroundKernelProfile {
  const base = opts.profile;
  return {
    keyed: opts.keyed ?? base?.keyed ?? true,
    pendingChannel: opts.pendingChannel ?? base?.pendingChannel ?? false,
    pendingTtlMs: opts.pendingTtlMs ?? base?.pendingTtlMs ?? 0,
    retiredMax: opts.retiredMax ?? base?.retiredMax ?? DEFAULT_RETIRED_MAX,
    underflowPolicy: opts.underflowPolicy ?? base?.underflowPolicy ?? 'ignore',
    exemptTaskKinds: opts.exemptTaskKinds ?? base?.exemptTaskKinds ?? [],
    ...(opts.perJobCeilingMs !== undefined
      ? { perJobCeilingMs: opts.perJobCeilingMs }
      : base?.perJobCeilingMs !== undefined
        ? { perJobCeilingMs: base.perJobCeilingMs }
        : {}),
    survivableAcrossTurnKinds: opts.survivableAcrossTurnKinds ?? base?.survivableAcrossTurnKinds ?? [],
  };
}

export class BackgroundLedger {
  private readonly profile: BackgroundKernelProfile;
  private readonly clock: BackgroundLedgerClock;
  private readonly shadow: ShadowDualRunComparator | undefined;
  private state: BackgroundKernelState = createInitialBackgroundState();
  private deadlineTimer: unknown | undefined;

  constructor(
    private readonly host: BackgroundLedgerHost,
    opts: BackgroundLedgerOpts = {},
  ) {
    this.profile = resolveOptsToProfile(opts);
    this.clock = opts.clock ?? DEFAULT_CLOCK;
    this.shadow = opts.shadowComparator;
  }

  get alive(): number {
    return this.state.aliveCount;
  }

  get pending(): number {
    return this.state.pendingCount;
  }

  hasPending(): boolean {
    return this.state.aliveCount > 0 || this.state.pendingCount > 0;
  }

  isAlive(key: string): boolean {
    return this.state.live.has(key);
  }

  isKindExempt(taskKind: string | undefined): boolean {
    return taskKind !== undefined && this.profile.exemptTaskKinds.includes(taskKind);
  }
  activeKeys(): string[] {
    return [...this.state.live.keys()];
  }

  suspendPendingTtl(): void {
    this.clearTimer();
  }

  register(
    key?: string,
    opts?: { title?: string; taskKind?: string; ceilingMs?: number },
  ): boolean {
    const hadKey = key !== undefined && this.profile.keyed;
    if (hadKey && (this.state.live.has(key) || (this.profile.retiredMax > 0 && this.state.retired.includes(key)))) {
      this.host.log?.('background ledger: duplicate register ignored', {
        key,
        retired: this.state.retired.includes(key),
      });
      return false;
    }
    if (opts?.taskKind !== undefined && this.profile.exemptTaskKinds.includes(opts.taskKind)) {
      return false;
    }
    const res = this.dispatch({
      kind: 'bg.evidence.ext',
      op: 'dispatched-with-opts',
      ...(key !== undefined ? { key } : {}),
      ...(opts?.title !== undefined ? { title: opts.title } : {}),
      ...(opts?.taskKind !== undefined ? { taskKind: opts.taskKind } : {}),
      ...(opts?.ceilingMs !== undefined ? { ceilingMs: opts.ceilingMs } : {}),
    });
    return res.events.length > 0;
  }

  revoke(key: string): boolean {
    const res = this.dispatch({ kind: 'bg.evidence', action: 'revoked', key });
    if (res.events.length > 0) {
      this.host.log?.('background ledger: dispatch rolled back', { key });
      return true;
    }
    return false;
  }

  settle(opts: {
    key?: string;
    title?: string;
    taskKind?: string;
    onUnderflow: 'compensate' | 'ignore';
    expectContinuation?: boolean;
  }): boolean {
    const res = this.dispatch({
      kind: 'bg.evidence',
      action: 'completed',
      ...(opts.key !== undefined ? { key: opts.key } : {}),
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      ...(opts.taskKind !== undefined ? { taskKind: opts.taskKind } : {}),
      underflowPolicy: opts.onUnderflow,
      ...(opts.expectContinuation !== undefined ? { expectContinuation: opts.expectContinuation } : {}),
    });
    return res.events.length > 0;
  }

  settleMatching(
    predicate: (key: string, taskKind?: string) => boolean,
    opts?: { title?: string },
  ): void {
    for (const [key, entry] of [...this.state.live]) {
      if (!predicate(key, entry.taskKind)) continue;
      this.settle({
        key,
        ...(opts?.title !== undefined ? { title: opts.title } : {}),
        ...(entry.taskKind !== undefined ? { taskKind: entry.taskKind } : {}),
        onUnderflow: 'ignore',
      });
    }
  }

  reconcileSnapshot(items: readonly BackgroundSnapshotItem[]): void {
    this.dispatch({ kind: 'bg.evidence.ext', op: 'snapshot-reconcile', items });
  }

  settleOnContinuation(): void {
    const prevAlive = this.state.aliveCount;
    const prevPending = this.state.pendingCount;
    const res = this.dispatch({ kind: 'bg.evidence.ext', op: 'settle-on-continuation' });
    if (prevPending === 0 && prevAlive > 0 && res.events.length > 0) {
      this.host.log?.('background ledger settled by injected turn', { cleared: prevAlive });
    }
  }

  claimPending(): void {
    this.dispatch({ kind: 'bg.evidence', action: 'continuation-claimed' });
  }

  drain(opts?: { keepKeys?: ReadonlySet<string>; exceptTaskKinds?: readonly string[] }): void {
    const prevAlive = this.state.aliveCount;
    const res = this.dispatch({
      kind: 'bg.evidence.ext',
      op: 'drain',
      ...(opts?.keepKeys ? { keepKeys: opts.keepKeys } : {}),
      ...(opts?.exceptTaskKinds ? { exceptTaskKinds: opts.exceptTaskKinds } : {}),
    });
    if (res.events.length > 0) {
      this.host.log?.('background ledger drained at turn start', { cleared: prevAlive - this.state.aliveCount });
    }
  }

  rollback(): void {
    const had = this.hasPending();
    this.dispatch({ kind: 'bg.evidence', action: 'epoch-reset' });
    if (had) this.host.log?.('background ledger rolled back', {});
  }

  quietReset(): void {
    this.dispatch({ kind: 'bg.evidence.ext', op: 'quiet-reset' });
  }

  applyEvidence(evidence: BackgroundEvidence): void {
    this.dispatch(evidence);
  }

  /** 手动推进时钟到期检查（用于注入时钟测试或外层驱动）。 */
  sweepExpired(atMs?: number): void {
    this.dispatch({
      kind: 'bg.evidence',
      action: 'ttl-sweep',
      ...(atMs !== undefined ? { atMs } : {}),
    });
  }

  private dispatch(evidence: ExtendedBackgroundEvidence) {
    const nowMs = this.clock.now();
    const res = reduceBackgroundKernel(this.state, evidence, this.profile, nowMs);
    this.state = res.state;
    if (res.nextDeadlineMs !== undefined) {
      this.syncTimer(res.nextDeadlineMs, nowMs);
    }
    if (res.expiredKeys.length > 0) {
      this.host.log?.('background job ceiling reached — settled overdue keys', {
        count: res.expiredKeys.length,
      });
      this.host.onCeilingExpired?.(res.expiredKeys);
    }
    for (const ev of res.events) {
      const snap: BackgroundStatusSnapshot = {
        change: ev.change,
        alive: ev.alive,
        pending: ev.pending,
        ...(ev.title !== undefined ? { title: ev.title } : {}),
        ...(ev.expectContinuation === false ? { expectContinuation: false } : {}),
      };
      this.shadow?.recordKernel({ type: 'background.status', ...snap });
      this.host.emit(snap);
    }
    return res;
  }

  private syncTimer(deadlineMs: number | null, nowMs: number): void {
    this.clearTimer();
    if (deadlineMs === null) return;
    const delayMs = Math.max(0, deadlineMs - nowMs);
    this.deadlineTimer = this.clock.setTimeout(() => {
      this.deadlineTimer = undefined;
      const prevPending = this.state.pendingCount;
      const res = this.dispatch({ kind: 'bg.evidence', action: 'ttl-sweep' });
      if (prevPending > 0 && this.state.pendingCount === 0 && res.events.length > 0) {
        this.host.log?.('background continuation never started — pending count reset', { pending: prevPending });
      }
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.deadlineTimer === undefined) return;
    this.clock.clearTimeout(this.deadlineTimer);
    this.deadlineTimer = undefined;
  }
}
