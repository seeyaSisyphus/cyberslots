/**
 * SessionLinkStore — 跨对话委派记录与环路告警的异步持久化存储。
 *
 * 纪律：
 * - 全异步 I/O + `writeJsonAtomic` 原子写盘（遵循 P1，零 `fs.*Sync`）；
 * - 启动对账：仍在 Outbox 中的排队任务与已完成待摘要落盘的 `completionPending` 任务保活恢复，
 *   其余重启遗留进行态收敛为 `'cancelled'`（`cancelReason: 'restarted'`），防止 UI 卡死；
 * - 保留上限：最近 200 条记录 + 最近 50 条告警。
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { promises as fsp } from 'node:fs';
import { dirname } from 'node:path';
import { redactErrorRaw } from '@shared/errorDetail';
import type {
  SessionLinkDispatchAck,
  SessionLinkLoopAlert,
  SessionLinkLoopReason,
  SessionLinkRecordView,
  SessionLinkStatus,
} from '@shared/sessionLink';
import { cutText, truncateOneLine } from '@shared/text';
import { log } from '../log/logger';
import { retainCorruptCopy, writeJsonAtomic } from '../util/atomicFile';
import { safeSessionLinkError } from './sessionLinkReturnHelpers';

const PERSIST_VERSION = 1;
const MAX_RECORDS = 200;
const MAX_ALERTS = 50;
const MAX_CLIENT_NONCES = 128;
const SAVE_DEBOUNCE_MS = 180;

interface PersistedClientNonceEntry {
  key: string;
  ack: SessionLinkDispatchAck;
  sourceSessionId?: string;
  targetSessionId?: string;
  at: number;
}

interface PersistedSessionLinksFile {
  version: 1;
  records: SessionLinkRecordView[];
  alerts: SessionLinkLoopAlert[];
  clientNonces?: PersistedClientNonceEntry[];
}

function isValidLoopReason(v: unknown): v is SessionLinkLoopReason {
  return (
    v === 'cycle' ||
    v === 'depth' ||
    v === 'pair_rate' ||
    v === 'fanout' ||
    v === 'duplicate' ||
    v === 'user_stopped' ||
    v === 'error_hold' ||
    v === 'untrusted'
  );
}

function isValidStatus(v: unknown): v is SessionLinkStatus {
  return (
    v === 'pending' ||
    v === 'running' ||
    v === 'completed' ||
    v === 'failed' ||
    v === 'cancelled' ||
    v === 'blocked'
  );
}

function sanitizeRecord(raw: unknown): SessionLinkRecordView | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.linkId !== 'string' ||
    typeof r.sourceSessionId !== 'string' ||
    typeof r.targetSessionId !== 'string' ||
    typeof r.depth !== 'number' ||
    !Number.isInteger(r.depth) ||
    r.depth < 1 ||
    !isValidStatus(r.status)
  ) {
    return undefined;
  }
  const now = Date.now();
  return {
    linkId: cutText(r.linkId, 64),
    sourceSessionId: cutText(r.sourceSessionId, 64),
    sourceTitle:
      typeof r.sourceTitle === 'string' && r.sourceTitle
        ? cutText(truncateOneLine(redactErrorRaw(r.sourceTitle), 120), 120)
        : cutText(r.sourceSessionId, 64),
    ...(typeof r.sourceMessageId === 'string' ? { sourceMessageId: cutText(r.sourceMessageId, 64) } : {}),
    targetSessionId: cutText(r.targetSessionId, 64),
    targetTitle:
      typeof r.targetTitle === 'string' && r.targetTitle
        ? cutText(truncateOneLine(redactErrorRaw(r.targetTitle), 120), 120)
        : cutText(r.targetSessionId, 64),
    ...(typeof r.targetEngine === 'string' ? { targetEngine: r.targetEngine as SessionLinkRecordView['targetEngine'] } : {}),
    ...(typeof r.targetMessageId === 'string' ? { targetMessageId: cutText(r.targetMessageId, 64) } : {}),
    mode: 'dispatch',
    awaitReturn: Boolean(r.awaitReturn),
    status: r.status,
    createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : now,
    updatedAt: typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : now,
    ...(typeof r.settledAt === 'number' && Number.isFinite(r.settledAt) ? { settledAt: r.settledAt } : {}),
    ...(typeof r.returnedAt === 'number' && Number.isFinite(r.returnedAt) ? { returnedAt: r.returnedAt } : {}),
    ...(typeof r.returnAcceptedAt === 'number' && Number.isFinite(r.returnAcceptedAt)
      ? { returnAcceptedAt: r.returnAcceptedAt }
      : {}),
    ...(typeof r.parentLinkId === 'string' && r.parentLinkId ? { parentLinkId: cutText(r.parentLinkId, 64) } : {}),
    ...(typeof r.returnMessageId === 'string' && r.returnMessageId ? { returnMessageId: cutText(r.returnMessageId, 64) } : {}),
    ...(typeof r.returnCommandId === 'string' && r.returnCommandId ? { returnCommandId: cutText(r.returnCommandId, 64) } : {}),
    ...(typeof r.returnDispatchedAt === 'number' && Number.isFinite(r.returnDispatchedAt) ? { returnDispatchedAt: r.returnDispatchedAt } : {}),
    ...(typeof r.clientNonce === 'string' && r.clientNonce ? { clientNonce: cutText(r.clientNonce, 64) } : {}),
    ...(typeof r.clientNonceKey === 'string' && r.clientNonceKey
      ? { clientNonceKey: cutText(r.clientNonceKey, 128) }
      : {}),
    depth: r.depth,
    rootSessionId:
      typeof r.rootSessionId === 'string' && r.rootSessionId
        ? cutText(r.rootSessionId, 64)
        : cutText(r.sourceSessionId, 64),
    via: r.via === 'mcp' ? 'mcp' : 'ui',
    ...(isValidLoopReason(r.blockedReason) ? { blockedReason: r.blockedReason } : {}),
    ...(r.completionPending === true ? { completionPending: true } : {}),
    ...(typeof r.settlementTurnId === 'number' && Number.isFinite(r.settlementTurnId)
      ? { settlementTurnId: r.settlementTurnId }
      : {}),
    ...(typeof r.summary === 'string' ? { summary: cutText(redactErrorRaw(r.summary), 4_000) } : {}),
    ...(typeof r.error === 'string' ? { error: cutText(redactErrorRaw(r.error), 400) } : {}),
    ...(typeof r.cancelReason === 'string' ? { cancelReason: cutText(r.cancelReason, 120) } : {}),
  };
}

function sanitizeAlert(raw: unknown): SessionLinkLoopAlert | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.sessionId !== 'string' || typeof r.reason !== 'string') {
    return undefined;
  }
  return {
    id: cutText(r.id, 64),
    sessionId: cutText(r.sessionId, 64),
    ...(typeof r.counterpartSessionId === 'string'
      ? { counterpartSessionId: cutText(r.counterpartSessionId, 64) }
      : {}),
    reason: r.reason as SessionLinkLoopAlert['reason'],
    message: typeof r.message === 'string' ? cutText(redactErrorRaw(r.message), 240) : r.reason,
    createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : Date.now(),
    ...(typeof r.resolved === 'boolean' ? { resolved: r.resolved } : {}),
  };
}

export class SessionLinkStore {
  private records: SessionLinkRecordView[] = [];
  private alerts: SessionLinkLoopAlert[] = [];
  private clientNonces: PersistedClientNonceEntry[] = [];
  private loaded = false;
  private loadFailed = false;
  private loadingPromise: Promise<void> | undefined;
  private dirty = false;
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private writeChain: Promise<void> = Promise.resolve();
  private readonly writeLockCtx = new AsyncLocalStorage<boolean>();

  constructor(private readonly filePathFn: () => string) {}

  isLoaded(): boolean {
    return this.loaded;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    if (!this.loadingPromise) {
      this.loadingPromise = this.loadInner()
        .then(() => {
          this.loaded = true;
          this.loadFailed = false;
        })
        .finally(() => {
          this.loadingPromise = undefined;
        });
    }
    await this.loadingPromise;
  }

  private async loadInner(): Promise<void> {
    const file = this.filePathFn();
    let rawText: string;
    try {
      rawText = await fsp.readFile(file, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        return;
      }
      this.loadFailed = true;
      log.warn('sessionLink', 'failed reading persisted session links', {
        file,
        code,
        error: safeSessionLinkError(err),
      });
      throw err;
    }

    try {
      const parsed = JSON.parse(rawText) as Partial<PersistedSessionLinksFile>;
      const rawRecords = Array.isArray(parsed?.records) ? parsed.records : [];
      const rawAlerts = Array.isArray(parsed?.alerts) ? parsed.alerts : [];

      const records: SessionLinkRecordView[] = [];
      for (const entry of rawRecords) {
        const rec = sanitizeRecord(entry);
        if (rec) records.push(rec);
      }

      const alerts: SessionLinkLoopAlert[] = [];
      for (const entry of rawAlerts) {
        const alert = sanitizeAlert(entry);
        if (alert) alerts.push(alert);
      }

      this.records = this.trimToCap(records);
      this.alerts = alerts.slice(-MAX_ALERTS);
      const rawNonces = Array.isArray(parsed?.clientNonces) ? parsed.clientNonces : [];
      const validNonces = rawNonces.filter(
        (n): n is PersistedClientNonceEntry =>
          Boolean(
            n &&
              typeof n.key === 'string' &&
              n.key &&
              n.ack &&
              typeof n.ack.ok === 'boolean' &&
              typeof n.sourceSessionId === 'string' &&
              n.sourceSessionId.trim().length > 0,
          ),
      );
      if (validNonces.length !== rawNonces.length) {
        this.scheduleSave();
      }
      this.clientNonces = validNonces
        .map((n) => ({
          key: cutText(n.key, 128),
          ack: { ...n.ack },
          sourceSessionId: cutText(n.sourceSessionId!.trim(), 64),
          ...(typeof n.targetSessionId === 'string' && n.targetSessionId
            ? { targetSessionId: cutText(n.targetSessionId, 64) }
            : typeof n.ack.targetSessionId === 'string' && n.ack.targetSessionId
              ? { targetSessionId: cutText(n.ack.targetSessionId, 64) }
              : {}),
          at: typeof n.at === 'number' && Number.isFinite(n.at) ? n.at : Date.now(),
        }))
        .slice(-MAX_CLIENT_NONCES);
    } catch (err) {
      log.warn('sessionLink', 'corrupt session links file; retaining copy', {
        file,
        error: safeSessionLinkError(err),
      });
      retainCorruptCopy(file);
    }
  }

  /** 启动与 Outbox 对账：Outbox 排队任务与 `completionPending` 已完成任务保活恢复；其余遗留进行态收口为 restarted。 */
  reconcileOnStartup(isStillQueued: (rec: SessionLinkRecordView) => boolean): {
    resumedPending: SessionLinkRecordView[];
    unreturnedCompleted: SessionLinkRecordView[];
    pendingCompletions: SessionLinkRecordView[];
  } {
    const now = Date.now();
    let changed = false;
    const resumedPending: SessionLinkRecordView[] = [];
    const unreturnedCompleted: SessionLinkRecordView[] = [];
    const pendingCompletions: SessionLinkRecordView[] = [];

    for (const rec of this.records) {
      if ((rec.status === 'pending' || rec.status === 'running') && rec.completionPending) {
        pendingCompletions.push({ ...rec });
        continue;
      }
      if ((rec.status === 'pending' || rec.status === 'running') && isStillQueued(rec)) {
        if (rec.status !== 'pending') {
          rec.status = 'pending';
          rec.updatedAt = now;
          changed = true;
        }
        resumedPending.push({ ...rec });
        continue;
      }
      if (rec.status === 'pending' || rec.status === 'running') {
        rec.status = 'cancelled';
        rec.cancelReason = 'restarted';
        rec.updatedAt = now;
        rec.settledAt = now;
        if (rec.clientNonceKey) {
          this.clientNonces = this.clientNonces.filter((n) => n.key !== rec.clientNonceKey);
        }
        changed = true;
        continue;
      }
      if (rec.status === 'completed' && rec.awaitReturn && !rec.returnedAt) {
        unreturnedCompleted.push({ ...rec });
      }
    }

    if (changed) this.scheduleSave();
    return { resumedPending, unreturnedCompleted, pendingCompletions };
  }

  countActiveRecords(): number {
    let n = 0;
    for (const r of this.records) {
      if (r.status === 'pending' || r.status === 'running') n += 1;
    }
    return n;
  }

  private trimToCap(records: SessionLinkRecordView[]): SessionLinkRecordView[] {
    if (records.length <= MAX_RECORDS) return records;
    const out = [...records];
    while (out.length > MAX_RECORDS) {
      const terminalIdx = out.findIndex(
        (r) =>
          r.status !== 'pending' &&
          r.status !== 'running' &&
          !(r.status === 'completed' && r.awaitReturn && !r.returnedAt),
      );
      if (terminalIdx >= 0) {
        out.splice(terminalIdx, 1);
      } else {
        break;
      }
    }
    return out;
  }

  getClientNonceAck(key: string): SessionLinkDispatchAck | undefined {
    const hit = this.clientNonces.find((n) => n.key === key);
    return hit ? { ...hit.ack } : undefined;
  }

  setClientNonceAck(
    key: string,
    ack: SessionLinkDispatchAck,
    meta?: { sourceSessionId?: string; targetSessionId?: string },
  ): void {
    const next = this.clientNonces.filter((n) => n.key !== key);
    const sourceSessionId = meta?.sourceSessionId ? cutText(meta.sourceSessionId, 64) : undefined;
    const rawTarget = meta?.targetSessionId ?? ack.targetSessionId;
    const targetSessionId = rawTarget ? cutText(rawTarget, 64) : undefined;
    next.push({
      key,
      ack: { ...ack },
      ...(sourceSessionId ? { sourceSessionId } : {}),
      ...(targetSessionId ? { targetSessionId } : {}),
      at: Date.now(),
    });
    this.clientNonces = next.slice(-MAX_CLIENT_NONCES);
    this.scheduleSave();
  }

  removeRecord(linkId: string): void {
    const before = this.records.length;
    this.records = this.records.filter((r) => r.linkId !== linkId);
    if (this.records.length !== before) this.scheduleSave();
  }

  listRecords(): SessionLinkRecordView[] {
    return this.records.map((r) => ({ ...r }));
  }

  listAlerts(): SessionLinkLoopAlert[] {
    return this.alerts.map((a) => ({ ...a }));
  }

  getRecord(linkId: string): SessionLinkRecordView | undefined {
    const r = this.records.find((x) => x.linkId === linkId);
    return r ? { ...r } : undefined;
  }

  getRecordByClientNonceKey(nonceKey: string): SessionLinkRecordView | undefined {
    for (let i = this.records.length - 1; i >= 0; i -= 1) {
      const r = this.records[i]!;
      if (r.clientNonceKey === nonceKey) return { ...r };
    }
    return undefined;
  }

  upsertRecord(record: SessionLinkRecordView): void {
    const idx = this.records.findIndex((x) => x.linkId === record.linkId);
    if (idx >= 0) {
      this.records[idx] = { ...record };
    } else {
      this.records.push({ ...record });
      if (this.records.length > MAX_RECORDS) {
        this.records = this.trimToCap(this.records);
      }
    }
    if (
      record.clientNonceKey &&
      (record.status === 'cancelled' || record.status === 'failed' || record.status === 'blocked')
    ) {
      this.clientNonces = this.clientNonces.filter((n) => n.key !== record.clientNonceKey);
    }
    this.scheduleSave();
  }

  addAlert(alert: SessionLinkLoopAlert): void {
    this.alerts.push({ ...alert });
    if (this.alerts.length > MAX_ALERTS) {
      this.alerts = this.alerts.slice(-MAX_ALERTS);
    }
    this.scheduleSave();
  }

  dismissAlerts(sessionId?: string): boolean {
    const before = this.alerts.length;
    if (!sessionId) {
      this.alerts = [];
    } else {
      this.alerts = this.alerts.filter(
        (a) => a.sessionId !== sessionId && a.counterpartSessionId !== sessionId,
      );
    }
    if (this.alerts.length !== before) {
      this.scheduleSave();
      return true;
    }
    return false;
  }

  cancelByDeletedSession(sessionId: string): boolean {
    const now = Date.now();
    let changed = false;
    const cancelledNonceKeys = new Set<string>();
    for (const r of this.records) {
      if (r.sourceSessionId !== sessionId && r.targetSessionId !== sessionId) continue;
      if (r.status === 'pending' || r.status === 'running') {
        r.status = 'cancelled';
        r.cancelReason = 'session_deleted';
        r.updatedAt = now;
        r.settledAt = now;
        changed = true;
      }
      // 无论记录此前处于活跃还是 completed/failed，只要引用已删除会话就必须失效对应幂等 nonce，防删除后复用同 nonce 误回旧 ok:true。
      if (r.clientNonceKey) {
        cancelledNonceKeys.add(r.clientNonceKey);
        delete r.clientNonceKey;
        changed = true;
      }
      if (r.clientNonce) {
        delete r.clientNonce;
        changed = true;
      }
    }
    const prevNonces = this.clientNonces.length;
    this.clientNonces = this.clientNonces.filter(
      (n) =>
        Boolean(n.sourceSessionId) &&
        !cancelledNonceKeys.has(n.key) &&
        n.sourceSessionId !== sessionId &&
        n.targetSessionId !== sessionId &&
        n.ack.targetSessionId !== sessionId,
    );
    if (this.clientNonces.length !== prevNonces) changed = true;
    const prevAlerts = this.alerts.length;
    this.alerts = this.alerts.filter(
      (a) => a.sessionId !== sessionId && a.counterpartSessionId !== sessionId,
    );
    if (this.alerts.length !== prevAlerts) changed = true;
    if (changed) this.scheduleSave();
    return changed;
  }

  private scheduleSave(delayMs = SAVE_DEBOUNCE_MS): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.flush();
    }, delayMs);
    this.saveTimer.unref?.();
  }

  private async runWriteLocked<T>(fn: () => Promise<T>): Promise<T> {
    if (this.writeLockCtx.getStore() === true) {
      return fn();
    }
    const next = this.writeChain.then(() => this.writeLockCtx.run(true, fn));
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async writePayloadOnce(throwOnErr: boolean): Promise<void> {
    await this.runWriteLocked(async () => {
      if (this.saveTimer) {
        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;
      }
      if (this.loadFailed) {
        const guardErr = new Error('Refusing to overwrite SessionLink store after unreadable load failure');
        if (throwOnErr) throw guardErr;
        return;
      }
      if (!this.dirty) return;
      this.dirty = false;
      const payload: PersistedSessionLinksFile = {
        version: PERSIST_VERSION,
        records: this.trimToCap(this.records),
        alerts: this.alerts.slice(-MAX_ALERTS),
        ...(this.clientNonces.length > 0 ? { clientNonces: this.clientNonces.slice(-MAX_CLIENT_NONCES) } : {}),
      };
      const file = this.filePathFn();
      try {
        await fsp.mkdir(dirname(file), { recursive: true });
        await writeJsonAtomic(file, payload);
      } catch (err) {
        this.dirty = true;
        this.scheduleSave(1_000);
        log.warn('sessionLink', 'failed persisting session links', {
          file,
          error: safeSessionLinkError(err),
        });
        if (throwOnErr) throw err;
      }
    });
  }

  /** 原子持久化一条新记录，写盘失败时在同一个串行写锁内立即回滚，防止并发写将其复活。 */
  async persistRecordOrRollback(record: SessionLinkRecordView): Promise<void> {
    await this.runWriteLocked(async () => {
      this.upsertRecord(record);
      try {
        await this.flushOrThrow();
      } catch (err) {
        this.removeRecord(record.linkId);
        throw err;
      }
    });
  }

  async flush(): Promise<void> {
    await this.writePayloadOnce(false);
  }

  async flushOrThrow(): Promise<void> {
    await this.writePayloadOnce(true);
  }
}
