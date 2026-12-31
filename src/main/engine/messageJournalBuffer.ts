/**
 * messageJournalBuffer — MessageStore 的 journal 缓冲合并与重置退避辅助（从 messageStore.ts 外拆）。
 *
 * 严格约束（v7.0 Final §B.1.4）：
 *   1. `appendText` 合并**仅**当 `lastIdx >= snapshotWatermark && !last.sealed && last.op === 'appendText' && next.op === 'appendText' && last.id === next.id`；
 *   2. 合并时不递增 `journalOps`，但**必须**递增 `journalBytes`（由调用方用返回值累加）；
 *   3. `flush` 时一次 `chunks.join('')` + `JSON.stringify`，失败回插时强制标 `sealed: true` 防乱序重合并。
 */

import { mkdir, readdir, rm, stat, truncate } from 'node:fs/promises';
import { join } from 'node:path';
import type { MessageOp } from '@shared/messageOps';
import type { UnifiedMessage } from '@shared/types';
import {
  buildMessageMetaIndexEntry,
  type MessageMetaIndexStore,
} from './messageMetaIndex';
import type { SnapshotWriteReason } from './messageSnapshotPolicy';
import { appendJournalFileWithRetry, type MessageLoadReconcile } from './messageStoreRecovery';
import { formatFileStamp, type FileStatStamp } from './sidecarCommon';

export const RESET_JOURNAL_RETRY_DELAYS_MS = [1_000, 3_000, 10_000, 30_000] as const;
export const RESET_JOURNAL_UNLINK_RETRY_DELAYS_MS = [60, 180, 450, 1000] as const;
export const RESET_JOURNAL_MAX_AUTO_RETRIES = 6;
export const SNAPSHOT_QUIET_COMPACT_DELAY_MS = 50_000;

const CLEAN_INDEX_REASONS: ReadonlySet<SnapshotWriteReason> = new Set([
  'evict',
  'turn-end',
  'explicit',
  'reconciled',
  'quiet-compact',
]);

export type PendingJournalEntry =
  | {
      kind: 'appendText';
      id: string;
      chunks: string[];
      sealed: boolean;
    }
  | {
      kind: 'line';
      line: string;
      sealed: boolean;
    };

/** 计算 `resetJournal` 自动重试退避延迟（超出上限返回 `undefined`）。 */
export function resetJournalRetryDelayMs(retryCount: number): number | undefined {
  if (retryCount >= RESET_JOURNAL_MAX_AUTO_RETRIES) return undefined;
  const idx = Math.min(retryCount, RESET_JOURNAL_RETRY_DELAYS_MS.length - 1);
  return RESET_JOURNAL_RETRY_DELAYS_MS[idx]!;
}

/** 将新产出的 `MessageOp[]` 入队 `pendingOps`，仅在快照水位之后且未封口时合并连续同 ID `appendText`。 */
export function pushPendingJournalOps(
  pendingOps: PendingJournalEntry[],
  ops: readonly MessageOp[],
  snapshotWatermark: number,
): { addedOps: number; addedBytes: number } {
  let addedOps = 0;
  let addedBytes = 0;
  for (const op of ops) {
    if (op.op === 'appendText') {
      const lastIdx = pendingOps.length - 1;
      const last = lastIdx >= snapshotWatermark ? pendingOps[lastIdx] : undefined;
      if (last && !last.sealed && last.kind === 'appendText' && last.id === op.id) {
        last.chunks.push(op.text);
        addedBytes += Buffer.byteLength(op.text, 'utf8');
        continue;
      }
      pendingOps.push({ kind: 'appendText', id: op.id, chunks: [op.text], sealed: false });
      addedOps += 1;
      addedBytes += Buffer.byteLength(JSON.stringify(op), 'utf8') + 1;
      continue;
    }
    const line = JSON.stringify(op);
    pendingOps.push({ kind: 'line', line, sealed: false });
    addedOps += 1;
    addedBytes += Buffer.byteLength(line, 'utf8') + 1;
  }
  return { addedOps, addedBytes };
}

/** 序列化一批 `PendingJournalEntry` 为 JSONL 文本（尾部带 `\n`）。 */
export function serializePendingJournalBatch(batch: readonly PendingJournalEntry[]): string {
  const lines = new Array<string>(batch.length);
  for (let i = 0; i < batch.length; i += 1) {
    const entry = batch[i]!;
    if (entry.kind === 'appendText') {
      const op: MessageOp = {
        op: 'appendText',
        id: entry.id,
        text: entry.chunks.length === 1 ? entry.chunks[0]! : entry.chunks.join(''),
      };
      lines[i] = JSON.stringify(op);
    } else {
      lines[i] = entry.line;
    }
  }
  return `${lines.join('\n')}\n`;
}

/** 写入失败回插缓冲头时强制封口，防止后续流式 delta 并入失败批次破坏时序/水位。 */
export function sealPendingJournalEntries(batch: readonly PendingJournalEntry[]): PendingJournalEntry[] {
  for (const entry of batch) {
    entry.sealed = true;
  }
  return batch as PendingJournalEntry[];
}

export interface JournalTimerState {
  flushTimer?: ReturnType<typeof setTimeout>;
  autoSnapTimer?: ReturnType<typeof setTimeout>;
  autoSnapDeadlineAt?: number;
  deferredCompactPending: boolean;
  legacyOffloadTimer?: ReturnType<typeof setTimeout>;
  quietCompactTimer?: ReturnType<typeof setTimeout>;
  resetJournalRetryTimer?: ReturnType<typeof setTimeout>;
}

export function clearTimerHandle(timer: ReturnType<typeof setTimeout> | undefined): undefined {
  if (timer) clearTimeout(timer);
  return undefined;
}

export function clearAllSnapshotTimers(st: JournalTimerState): void {
  st.flushTimer = clearTimerHandle(st.flushTimer);
  st.autoSnapTimer = clearTimerHandle(st.autoSnapTimer);
  st.autoSnapDeadlineAt = undefined;
  st.deferredCompactPending = false;
  st.legacyOffloadTimer = clearTimerHandle(st.legacyOffloadTimer);
  st.quietCompactTimer = clearTimerHandle(st.quietCompactTimer);
  st.resetJournalRetryTimer = clearTimerHandle(st.resetJournalRetryTimer);
}

/** `resetJournal`：Windows `EPERM/EACCES/EBUSY` 退避重试 + `truncate(jrnFile, 0)` 兜底。 */
export async function resetJournalFileWithRetry(jrnFile: string): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rm(jrnFile, { force: true });
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException).code;
      const retriable =
        process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY');
      if (!retriable || attempt >= RESET_JOURNAL_UNLINK_RETRY_DELAYS_MS.length) break;
      await new Promise<void>((resolve) => setTimeout(resolve, RESET_JOURNAL_UNLINK_RETRY_DELAYS_MS[attempt]!));
    }
  }
  const code = (lastErr as NodeJS.ErrnoException | undefined)?.code;
  if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
    try {
      await truncate(jrnFile, 0);
      return;
    } catch {
      /* fallback failed, surface original error */
    }
  }
  throw lastErr;
}

/** 冷恢复核确认快照干净且无 journal/reconcile/赛马卡时回填伴生索引（从 messageStore.ts 外拆）。 */
export function backfillMetaIndexIfClean(opts: {
  metaIndex: MessageMetaIndexStore | undefined;
  sessionId: string;
  rec: {
    messages: UnifiedMessage[];
    snapshotCorrupt: boolean;
    badTail: boolean;
    replayedJournal: boolean;
    reconciled: boolean;
    reconciledClean?: boolean;
    degraded?: boolean;
    snapStamp?: string;
    jrnStamp?: string;
  };
}): void {
  const { metaIndex, sessionId, rec } = opts;
  if (
    !metaIndex ||
    rec.reconciledClean !== true ||
    rec.degraded ||
    rec.snapshotCorrupt ||
    rec.badTail ||
    rec.replayedJournal ||
    rec.reconciled ||
    !rec.snapStamp ||
    (rec.jrnStamp !== undefined && rec.jrnStamp !== '0') ||
    rec.messages.some((m) => m.kind === 'user' && Boolean(m.raceResult))
  ) {
    return;
  }
  metaIndex.set(
    sessionId,
    buildMessageMetaIndexEntry(rec.messages, {
      diskFullStamp: rec.snapStamp,
      snapshotStamp: rec.snapStamp,
      reconciledClean: true,
    }),
  );
}

/** 判定 `reconciledClean` 时避免 `.slice()` 破坏原数组引用相等性。 */
export function updateMetaIndexAfterSnapshotExact(opts: {
  metaIndex: MessageMetaIndexStore | undefined;
  sessionId: string;
  messages: UnifiedMessage[];
  reason: SnapshotWriteReason;
  snapStat: FileStatStamp | null | undefined;
  reconcile?: MessageLoadReconcile;
}): void {
  if (!opts.metaIndex) return;
  if (!opts.snapStat) {
    opts.metaIndex.invalidate(opts.sessionId);
    return;
  }
  const newSnapStamp = formatFileStamp(opts.snapStat);
  const hasRaceResultCard = opts.messages.some((m) => m.kind === 'user' && Boolean(m.raceResult));
  let reconciledClean = false;
  if (CLEAN_INDEX_REASONS.has(opts.reason) && !hasRaceResultCard) {
    try {
      reconciledClean = !opts.reconcile || opts.reconcile(opts.messages, opts.sessionId) === opts.messages;
    } catch {
      reconciledClean = false;
    }
  }
  opts.metaIndex.set(
    opts.sessionId,
    buildMessageMetaIndexEntry(opts.messages, {
      diskFullStamp: newSnapStamp,
      snapshotStamp: newSnapStamp,
      reconciledClean,
    }),
  );
}

export interface FlushJournalRunnerState extends JournalTimerState {
  rev: number;
  lastSnapshotRev: number;
  replaceAllRev: number;
  reconciledPending?: boolean;
  dirty: boolean;
  pendingOps: PendingJournalEntry[];
  journalResetPending: boolean;
  resetJournalRetryCount: number;
  journalFlushInFlight: boolean;
  flushRequestedWhileInFlight: boolean;
  snapInFlight: boolean;
}

/** 执行一次 `flushJournalNow` 串行链任务（归属校验 → resetJournal → 空缓冲清理 → 链内弹批追加 → finally 单次跟进）。 */
export async function executeJournalFlushTask(deps: {
  sessionId: string;
  st: FlushJournalRunnerState;
  dir: string;
  journalFile: string;
  isDeleting: () => boolean;
  isOwned: () => boolean;
  isInStates: () => boolean;
  armResetRetry: () => void;
  followUpFlush: () => void;
}): Promise<void> {
  const { st } = deps;
  let succeeded = false;
  try {
    if (deps.isDeleting() || !deps.isOwned()) return;
    if (st.journalResetPending) {
      try {
        await resetJournalFileWithRetry(deps.journalFile);
        st.journalResetPending = false;
        st.resetJournalRetryCount = 0;
        st.resetJournalRetryTimer = clearTimerHandle(st.resetJournalRetryTimer);
      } catch (err) {
        st.dirty = true;
        deps.armResetRetry();
        throw err;
      }
    }
    if (st.pendingOps.length === 0) {
      if (
        st.rev === st.lastSnapshotRev &&
        !st.reconciledPending &&
        st.replaceAllRev <= st.lastSnapshotRev
      ) {
        st.dirty = false;
      }
      succeeded = true;
      return;
    }
    if (deps.isDeleting()) return;
    const batch = st.pendingOps;
    st.pendingOps = [];
    const lines = serializePendingJournalBatch(batch);
    await mkdir(deps.dir, { recursive: true });
    try {
      await appendJournalFileWithRetry(deps.journalFile, lines);
    } catch (err) {
      st.pendingOps = [...sealPendingJournalEntries(batch), ...st.pendingOps];
      st.dirty = true;
      throw err;
    }
    succeeded = true;
  } finally {
    st.journalFlushInFlight = false;
    const retryNow = st.flushRequestedWhileInFlight;
    st.flushRequestedWhileInFlight = false;
    if (
      succeeded &&
      retryNow &&
      !st.snapInFlight &&
      !st.journalResetPending &&
      st.pendingOps.length > 0 &&
      !deps.isDeleting() &&
      deps.isInStates()
    ) {
      deps.followUpFlush();
    }
  }
}

export function canFlushJournalNow(st: FlushJournalRunnerState, isEphemeral = false): boolean {
  if (isEphemeral) return false;
  return (st.pendingOps.length > 0 || st.journalResetPending) && !st.snapInFlight;
}

export function canEvictCleanly(
  st: {
    dirty: boolean;
    snapInFlight: boolean;
    journalFlushInFlight: boolean;
    activeWrites: number;
  },
  isEphemeral = false,
): boolean {
  if (isEphemeral) return true;
  return !st.dirty && !st.snapInFlight && !st.journalFlushInFlight && st.activeWrites === 0;
}

export function shouldQueueJournalOps(ops: readonly unknown[], isEphemeral = false): boolean {
  return !isEphemeral && ops.length > 0;
}

export function invalidateMetaIndexIfPersistent(
  metaIndex: MessageMetaIndexStore | undefined,
  sessionId: string,
  isEphemeral = false,
): void {
  if (!isEphemeral && metaIndex) metaIndex.invalidate(sessionId);
}

export function shouldArmJournalFlushTimer(
  st: {
    flushTimer?: ReturnType<typeof setTimeout> | undefined;
    journalResetPending: boolean;
  },
  isEphemeral = false,
): boolean {
  if (isEphemeral) return false;
  return !st.flushTimer && !st.journalResetPending;
}

export function isSessionUnsettled(st: {
  pendingOps: readonly unknown[];
  activeWrites: number;
  snapInFlight: boolean;
  journalResetPending: boolean;
  replaceAllRev: number;
  lastSnapshotRev: number;
}): boolean {
  return (
    st.pendingOps.length > 0 ||
    st.activeWrites > 0 ||
    st.snapInFlight ||
    st.journalResetPending ||
    st.replaceAllRev > st.lastSnapshotRev
  );
}

export const UNDO_BACKUP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** 启动期低优先级清扫超 7 天或孤儿 `.undo-bak.json` 备份文件。 */
export async function sweepStaleUndoBackups(
  messagesDir: string,
  liveSessionIds: ReadonlySet<string>,
  now = Date.now(),
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(messagesDir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith('.undo-bak.json')) continue;
    const sessionId = name.slice(0, -'.undo-bak.json'.length);
    const fullPath = join(messagesDir, name);
    try {
      const isOrphan = !liveSessionIds.has(sessionId);
      const isExpired = isOrphan ? true : now - (await stat(fullPath)).mtimeMs > UNDO_BACKUP_MAX_AGE_MS;
      if (!isExpired) continue;
      await rm(fullPath, { force: true });
      removed += 1;
    } catch {
      /* ignore transient stat/unlink error */
    }
  }
  return removed;
}

export function clearStateForDelete(st: FlushJournalRunnerState): void {
  st.journalResetPending = false;
  st.resetJournalRetryCount = 0;
  st.pendingOps = [];
  st.dirty = false;
  clearAllSnapshotTimers(st);
}

/** 判定恢复态降级标志与是否仅因 journal 坏尾/锚点异常所致（快照完好且无 IO 读错）。 */
export function classifyRecoveryDegradation(opts: {
  badTail: boolean;
  snapshotCorrupt: boolean;
  ioErr?: boolean;
  degraded?: boolean;
}): { degraded: boolean; badTailOnly: boolean } {
  const snapshotOrIo = Boolean(opts.ioErr) || opts.snapshotCorrupt;
  const degraded = Boolean(opts.degraded) || snapshotOrIo || opts.badTail;
  return { degraded, badTailOnly: degraded && opts.badTail && !snapshotOrIo };
}

export function degradedStateFields(
  degraded: boolean,
  badTailOnly: boolean,
): { degraded?: true; degradedFromBadTailOnly?: true } {
  return {
    ...(degraded ? { degraded: true as const } : {}),
    ...(degraded && badTailOnly ? { degradedFromBadTailOnly: true as const } : {}),
  };
}

export function shouldMarkInitialDirty(
  rec: { reconciled: boolean; replayedJournal: boolean },
  degraded: boolean,
  badTailOnly: boolean,
): boolean {
  return rec.reconciled || rec.replayedJournal || (degraded && badTailOnly);
}

export function clearDegradedAfterReset(st: {
  degraded?: boolean;
  degradedFromBadTailOnly?: boolean;
}): void {
  if (st.degradedFromBadTailOnly) {
    st.degraded = undefined;
    st.degradedFromBadTailOnly = undefined;
  }
}

/** 仅针对 badTail 恢复态在下一微任务补一次静默压缩快照（避开 replaceAll 同拍双写，零残留定时器句柄）。 */
export function scheduleBadTailHealTask(
  enabled: boolean,
  canRunNow: () => boolean,
  run: () => void,
): void {
  if (!enabled || !canRunNow()) return;
  queueMicrotask(() => {
    if (!canRunNow()) return;
    run();
  });
}
