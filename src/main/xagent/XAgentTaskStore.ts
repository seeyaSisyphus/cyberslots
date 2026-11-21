/**
 * XAgentTaskStore — 跨引擎子代理任务账本（版本化信封 + 原子写入 + 损坏留证）。
 */

import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import type { XAgentTaskRecord } from '@shared/xagent';
import { isXAgentActiveStatus } from '@shared/xagentStateMachine';
import { SCHEMA_VERSION } from '../config/schemaVersion';
import { reportPersistError, retainCorruptCopy, writeJsonAtomicSync } from '../util/atomicFile';
import { xlog } from './xlog';

const MAX_PERSISTED_TASKS = 300;
const RETAIN_TERMINAL_MS = 14 * 24 * 60 * 60_000;

export interface XAgentTasksFile {
  schemaVersion: number;
  tasks: XAgentTaskRecord[];
}

export class XAgentTaskStore {
  private readonly tasks = new Map<string, XAgentTaskRecord>();
  private readOnly = false;
  private disposed = false;
  private persistTimer: NodeJS.Timeout | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private flushFailures = 0;
  private dirty = false;
  private lastActivityFlushAt = 0;
  private pendingPruned: XAgentTaskRecord[] = [];
  private pruneHandler?: (tasks: XAgentTaskRecord[]) => void;

  constructor(private readonly filePath: () => string) {}

  setPruneHandler(handler: (tasks: XAgentTaskRecord[]) => void): void {
    this.pruneHandler = handler;
    if (this.pendingPruned.length === 0) return;
    const pending = this.pendingPruned;
    this.pendingPruned = [];
    handler(pending);
  }

  load(now = Date.now()): void {
    const file = this.filePath();
    if (!existsSync(file)) {
      xlog('info', 'store.loaded', { count: 0, interrupted: 0, readOnly: false });
      return;
    }
    try {
      const rawText = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(rawText) as Partial<XAgentTasksFile> | XAgentTaskRecord[];
      let version = 0;
      let rawTasks: XAgentTaskRecord[] = [];
      if (Array.isArray(parsed)) {
        rawTasks = parsed;
      } else if (parsed && typeof parsed === 'object') {
        version = typeof parsed.schemaVersion === 'number' && Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : 0;
        if (version > SCHEMA_VERSION) {
          this.readOnly = true;
          xlog('warn', 'store.corrupt', { reason: 'future_schema_version', version, supported: SCHEMA_VERSION });
          return;
        }
        if (Array.isArray(parsed.tasks)) rawTasks = parsed.tasks;
      }

      const migrated = version < SCHEMA_VERSION;
      if (migrated) {
        try {
          copyFileSync(file, `${file}.v${version}.bak`);
        } catch {
          /* best effort */
        }
      }

      let interrupted = 0;
      for (const item of rawTasks) {
        if (!item || typeof item !== 'object' || typeof item.id !== 'string' || typeof item.parentSessionId !== 'string') continue;
        const copy: XAgentTaskRecord = { ...item };
        if (isXAgentActiveStatus(copy.status)) {
          copy.status = 'failed';
          copy.closeReason = 'failed';
          copy.error = copy.error ?? 'Interrupted by application restart';
          copy.endedAt = copy.endedAt ?? now;
          copy.updatedAt = now;
          copy.pendingApproval = undefined;
          copy.interruptedByRestart = true;
          copy.releasedAt = undefined;
          interrupted += 1;
        }
        this.tasks.set(copy.id, copy);
      }
      this.prune(now);
      xlog('info', 'store.loaded', { count: this.tasks.size, interrupted, readOnly: false, version });
      if (interrupted > 0 || migrated) {
        this.dirty = true;
        this.flushNow();
      }
    } catch (err) {
      retainCorruptCopy(file);
      xlog('warn', 'store.corrupt', { reason: 'parse_failed' }, err);
    }
  }

  get(taskId: string): XAgentTaskRecord | undefined {
    return this.tasks.get(taskId);
  }

  listByParent(parentSessionId: string): XAgentTaskRecord[] {
    const out: XAgentTaskRecord[] = [];
    for (const t of this.tasks.values()) {
      if (t.parentSessionId === parentSessionId) out.push(t);
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  listAll(): XAgentTaskRecord[] {
    return [...this.tasks.values()];
  }

  upsert(task: XAgentTaskRecord): void {
    this.tasks.set(task.id, { ...task });
    this.scheduleFlush();
  }

  update(taskId: string, patch: Partial<XAgentTaskRecord>): XAgentTaskRecord | undefined {
    const cur = this.tasks.get(taskId);
    if (!cur) return undefined;
    const next: XAgentTaskRecord = {
      ...cur,
      ...patch,
      updatedAt: patch.updatedAt ?? Date.now(),
    };
    this.tasks.set(taskId, next);
    this.scheduleFlush();
    return next;
  }

  /**
   * 刷新在途子任务的活跃时间戳（供家族冒泡排序），避免流式高频增量刷盘：
   * 仅当距离上次活跃落盘超出节流窗时才触发定时落盘，终态/析构仍会全量写盘。
   */
  touchActivity(taskId: string, now = Date.now(), minFlushIntervalMs = 5_000): boolean {
    const cur = this.tasks.get(taskId);
    if (!cur || now <= cur.updatedAt) return false;
    this.tasks.set(taskId, { ...cur, updatedAt: now });
    this.dirty = true;
    if (now - this.lastActivityFlushAt >= minFlushIntervalMs) {
      this.lastActivityFlushAt = now;
      this.scheduleFlush();
    }
    return true;
  }

  private prune(now = Date.now()): void {
    const keep = new Set<string>();
    if (this.tasks.size <= MAX_PERSISTED_TASKS) {
      for (const [id, task] of this.tasks) {
        if (isXAgentActiveStatus(task.status) || now - (task.endedAt ?? task.updatedAt) <= RETAIN_TERMINAL_MS) keep.add(id);
      }
    } else {
      const sorted = [...this.tasks.values()].sort((a, b) => b.updatedAt - a.updatedAt);
      for (const task of sorted.slice(0, MAX_PERSISTED_TASKS)) keep.add(task.id);
      for (const task of this.tasks.values()) {
        if (isXAgentActiveStatus(task.status)) keep.add(task.id);
      }
    }
    const removed: XAgentTaskRecord[] = [];
    for (const [id, task] of this.tasks) {
      if (keep.has(id)) continue;
      this.tasks.delete(id);
      removed.push(task);
    }
    if (removed.length === 0) return;
    if (this.pruneHandler) {
      this.pruneHandler(removed);
    } else {
      this.pendingPruned.push(...removed);
    }
  }

  private scheduleFlush(): void {
    this.dirty = true;
    // 退避中（retryTimer 在场）只标 dirty：由退避定时器携带最新快照到点重试，避免新更新把退避打回 200ms。
    if (this.readOnly || this.disposed || this.persistTimer || this.retryTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.flushNow();
    }, 200);
    this.persistTimer.unref?.();
  }

  private clearRetryTimer(): void {
    if (!this.retryTimer) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
  }

  private scheduleRetry(): void {
    if (this.disposed || this.readOnly || this.retryTimer) return;
    const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(Math.max(0, this.flushFailures - 1), 5));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.flushNow();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  flushNow(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.clearRetryTimer();
    if (!this.dirty || this.readOnly) return;
    this.prune();
    try {
      const payload: XAgentTasksFile = {
        schemaVersion: SCHEMA_VERSION,
        tasks: [...this.tasks.values()].sort((a, b) => a.startedAt - b.startedAt),
      };
      writeJsonAtomicSync(this.filePath(), payload);
      this.dirty = false;
      this.flushFailures = 0;
    } catch (err) {
      this.dirty = true;
      this.flushFailures += 1;
      reportPersistError('xagent-tasks', this.filePath(), err);
      this.scheduleRetry();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.flushNow();
    this.clearRetryTimer();
  }
}
