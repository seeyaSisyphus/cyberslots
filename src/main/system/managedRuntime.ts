import type { ChildProcess } from 'node:child_process';

import { PERF_BUDGETS, PERF_THROTTLE_MS, perfLoggingEnabled } from '@shared/perfBudgets';
import { log } from '../log/logger';

export type ManagedChildScope = 'global' | 'workspace' | 'session';

export interface ManagedIntervalOptions {
  readonly reason?: string;
}

export interface ManagedIntervalHandle {
  readonly owner: string;
  readonly intervalMs: number;
  readonly active: boolean;
  stop(): void;
}

export interface ManagedChildOptions {
  readonly scopeId?: string;
  readonly softQuota?: number;
}

interface IntervalRecord {
  readonly owner: string;
  readonly timer: ReturnType<typeof setInterval>;
  active: boolean;
}

interface ChildRecord {
  readonly owner: string;
  readonly scope: ManagedChildScope;
  readonly scopeId?: string;
  readonly child: ChildProcess;
}

export class ManagedRuntime {
  private readonly intervals = new Map<number, IntervalRecord>();
  private readonly children = new Map<number, ChildRecord>();
  private nextIntervalId = 1;
  private lastQuotaWarnAt = 0;

  registerInterval(owner: string, intervalMs: number, fn: () => void | Promise<void>, opts: ManagedIntervalOptions = {}): ManagedIntervalHandle {
    if (!owner.trim()) throw new TypeError('managed interval owner is required');
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError('managed interval must be positive');
    if (intervalMs < 1000 && !opts.reason?.trim()) {
      throw new RangeError('managed intervals below 1000ms require an explicit reason');
    }
    let inFlight = false;
    const id = this.nextIntervalId++;
    const tick = async (): Promise<void> => {
      if (inFlight) return;
      inFlight = true;
      try {
        await fn();
      } catch (error) {
        log.warn('perf.main', 'managed interval failed', { owner, intervalMs }, error instanceof Error ? error : undefined);
      } finally {
        inFlight = false;
      }
    };
    const timer = setInterval(() => void tick(), intervalMs);
    timer.unref();
    const record: IntervalRecord = { owner, timer, active: true };
    this.intervals.set(id, record);
    return {
      owner,
      intervalMs,
      get active() { return record.active; },
      stop: () => {
        if (!record.active) return;
        record.active = false;
        clearInterval(timer);
        this.intervals.delete(id);
      },
    };
  }

  registerChild(owner: string, scope: ManagedChildScope, child: ChildProcess, opts: ManagedChildOptions = {}): () => void {
    if (!owner.trim()) throw new TypeError('managed child owner is required');
    const pid = child.pid;
    if (!pid) throw new TypeError('managed child must have a pid');
    if (this.children.has(pid)) throw new Error(`child pid ${pid} is already managed`);
    const record: ChildRecord = { owner, scope, scopeId: opts.scopeId, child };
    this.children.set(pid, record);
    const release = (): void => {
      if (this.children.get(pid) === record) this.children.delete(pid);
    };
    child.once('exit', release);
    const sameOwner = [...this.children.values()].filter(
      (entry) => entry.owner === owner && entry.scope === scope && (scope === 'global' || entry.scopeId === opts.scopeId),
    );
    const softQuota = opts.softQuota ?? (scope === 'session' ? 2 : scope === 'workspace' ? 4 : 8);
    const now = Date.now();
    if (sameOwner.length > softQuota && now - this.lastQuotaWarnAt >= PERF_THROTTLE_MS.mainPressure && perfLoggingEnabled()) {
      this.lastQuotaWarnAt = now;
      log.warn('perf.main', 'managed child soft quota exceeded', {
        owner,
        scope,
        scopeId: opts.scopeId,
        count: sameOwner.length,
        softQuota,
        processBudget: PERF_BUDGETS['main.processCount'].warnCount,
      });
    }
    return release;
  }

  disposeChildren(scope?: ManagedChildScope, scopeId?: string): void {
    for (const [pid, record] of [...this.children]) {
      if (scope && (record.scope !== scope || (scopeId !== undefined && record.scopeId !== scopeId))) continue;
      this.children.delete(pid);
      try {
        record.child.kill();
      } catch (error) {
        log.warn('perf.main', 'managed child cleanup failed', { owner: record.owner, scope: record.scope, pid }, error instanceof Error ? error : undefined);
      }
    }
  }

  dispose(): void {
    for (const record of this.intervals.values()) {
      if (record.active) {
        record.active = false;
        clearInterval(record.timer);
      }
    }
    this.intervals.clear();
    this.disposeChildren();
  }

  stats(): {
    intervals: number;
    intervalsByOwner: Record<string, number>;
    childProcesses: number;
    childrenByOwner: Record<string, number>;
  } {
    const intervalsByOwner: Record<string, number> = {};
    const childrenByOwner: Record<string, number> = {};
    for (const record of this.intervals.values()) {
      if (record.active) intervalsByOwner[record.owner] = (intervalsByOwner[record.owner] ?? 0) + 1;
    }
    for (const record of this.children.values()) {
      childrenByOwner[`${record.scope}:${record.owner}`] = (childrenByOwner[`${record.scope}:${record.owner}`] ?? 0) + 1;
    }
    return {
      intervals: this.intervals.size,
      intervalsByOwner,
      childProcesses: this.children.size,
      childrenByOwner,
    };
  }
}

export const managedRuntime = new ManagedRuntime();

export function registerManagedInterval(
  owner: string,
  intervalMs: number,
  fn: () => void | Promise<void>,
  opts: ManagedIntervalOptions = {},
): ManagedIntervalHandle {
  return managedRuntime.registerInterval(owner, intervalMs, fn, opts);
}

export function registerManagedChildProcess(
  owner: string,
  scope: ManagedChildScope,
  child: ChildProcess,
  opts: ManagedChildOptions = {},
): () => void {
  return managedRuntime.registerChild(owner, scope, child, opts);
}

export function managedRuntimeStats(): ReturnType<ManagedRuntime['stats']> {
  return managedRuntime.stats();
}

export function disposeManagedRuntime(): void {
  managedRuntime.dispose();
}
