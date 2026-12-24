/**
 * messageSnapshotPolicy — 消息库快照阈值、冷却与延后调度的纯标量策略。
 *
 * 严格约束：
 * - 零依赖 `messageStore.ts`、零 `Map` / `SessionState` / 定时器句柄 / I/O；
 * - 所有状态生命周期（`messages`/`rev`/`pendingLines`/`snapshotWatermark`/`chain`/
 *   定时器句柄/淘汰/删除/`awaitFresh` 状态身份核验）全部留在 `messageStore.ts`。
 */

/** 快照触发基线阈值：小历史（<=4 MiB）沿用 2000 ops / 1 MiB；大历史按当前快照体量自适应放大，
 *  避免 56 MB 历史每攒 1 MB journal 就触发 ~56 倍写放大。 */
export const SNAPSHOT_OPS_THRESHOLD = 2000;
export const SNAPSHOT_OPS_MAX_THRESHOLD = 10_000;
export const SNAPSHOT_BYTES_THRESHOLD = 1 * 1024 * 1024;
export const SNAPSHOT_ADAPTIVE_RATIO = 0.25;
export const SNAPSHOT_BYTES_MAX_THRESHOLD = 16 * 1024 * 1024;
/** 大历史自动压缩快照冷却（仅在已有快照 >=4 MiB 时生效；显式 awaitFresh/evict/legacy-offload 不受限）。 */
export const LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES = 4 * 1024 * 1024;
export const AUTO_SNAPSHOT_COOLDOWN_MS = 15_000;
export const AUTO_SNAPSHOT_HARD_BYTES_MULTIPLIER = 2;
/** 延后快照定时器的最小唤醒延迟（避免时钟抖动造成 0ms 忙等）。 */
export const AUTO_SNAPSHOT_MIN_DELAY_MS = 50;

export type SnapshotWriteReason =
  | 'explicit'
  | 'auto'
  | 'evict'
  | 'replaceAll'
  | 'reconciled'
  | 'legacy-offload';

export interface SnapshotCooldownInput {
  now: number;
  lastSnapshotAt: number;
  snapshotBytes: number;
  cooldownMs: number;
  largeSnapshotBytes: number;
}

export interface SnapshotScheduleFacts {
  /** `'request'` = `snapshot()` 调用路径；`'auto'` = `maybeScheduleAutoSnapshot()` 阈值自动压缩路径。 */
  mode: 'request' | 'auto';
  now: number;
  historyBytes: number;
  journalOps: number;
  journalBytes: number;
  dirty: boolean;
  lastSnapshotAt: number;
  snapInFlight: boolean;
  deferredCompactPending: boolean;
  autoSnapDeadlineAt: number | undefined;
  reason: SnapshotWriteReason;
  awaitFresh: boolean;
  shuttingDown: boolean;
}

export type SnapshotScheduleDecision =
  | {
      action: 'skip';
      flushJournal: false;
      clearTimer: false;
      deferredCompactPending: boolean;
    }
  | {
      action: 'defer';
      flushJournal: boolean;
      clearTimer: false;
      deadlineAt: number;
      deferredCompactPending: boolean;
    }
  | {
      action: 'run';
      flushJournal: false;
      clearTimer: true;
      deferredCompactPending: false;
    };

/** 按当前快照体量计算自适应 ops / bytes 压缩阈值。 */
export function computeSnapshotThresholds(snapshotBytes: number): { ops: number; bytes: number } {
  const bytes = Math.min(
    SNAPSHOT_BYTES_MAX_THRESHOLD,
    Math.max(SNAPSHOT_BYTES_THRESHOLD, Math.round(snapshotBytes * SNAPSHOT_ADAPTIVE_RATIO)),
  );
  const scale = bytes / SNAPSHOT_BYTES_THRESHOLD;
  const ops = Math.min(
    SNAPSHOT_OPS_MAX_THRESHOLD,
    Math.max(SNAPSHOT_OPS_THRESHOLD, Math.round(SNAPSHOT_OPS_THRESHOLD * scale)),
  );
  return { ops, bytes };
}

/** 判定大历史快照冷却窗是否已过（小历史或无历史快照时刻一律视为已过）。 */
export function snapshotCooldownElapsed(args: SnapshotCooldownInput): boolean {
  if (args.snapshotBytes < args.largeSnapshotBytes || args.lastSnapshotAt <= 0) return true;
  return args.now - args.lastSnapshotAt >= args.cooldownMs;
}

/** 合并两个可选截止时间戳，永远取更早者（任一缺失则沿用另一方）。 */
export function mergeEarliestDeadline(
  a: number | undefined,
  b: number | undefined,
): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return Math.min(a, b);
}

/**
 * 纯标量快照调度决策：
 * - `'auto'`：`shuttingDown || snapInFlight` 直接跳过；`journalOps <= opsLimit && journalBytes <= bytesLimit`
 *   不触发；大历史冷却窗内且 `journalBytes <= 2 * bytesLimit` 时延后，合并截止时间并保留既有 `deferredCompactPending`。
 * - `'request'`：不因 `snapInFlight` 跳过（调用方自持在飞链等待与 `awaitFresh` 状态身份核验）；
 *   `awaitFresh` 与 `legacy-offload` 绕过 `!dirty` 与冷却；`reconciled` 在脏态下一次性绕过冷却；
 *   其余大历史请求在冷却窗内且 `journalBytes <= 2 * bytesLimit` 时先冲 journal 并置 `deferredCompactPending: true`。
 */
export function decideSnapshotSchedule(facts: SnapshotScheduleFacts): SnapshotScheduleDecision {
  if (facts.mode === 'auto') {
    if (facts.shuttingDown || facts.snapInFlight) {
      return {
        action: 'skip',
        flushJournal: false,
        clearTimer: false,
        deferredCompactPending: facts.deferredCompactPending,
      };
    }
    const { ops: opsLimit, bytes: bytesLimit } = computeSnapshotThresholds(facts.historyBytes);
    if (facts.journalOps <= opsLimit && facts.journalBytes <= bytesLimit) {
      return {
        action: 'skip',
        flushJournal: false,
        clearTimer: false,
        deferredCompactPending: facts.deferredCompactPending,
      };
    }
    const hardBytesLimit = bytesLimit * AUTO_SNAPSHOT_HARD_BYTES_MULTIPLIER;
    const cooled = snapshotCooldownElapsed({
      now: facts.now,
      lastSnapshotAt: facts.lastSnapshotAt,
      snapshotBytes: facts.historyBytes,
      cooldownMs: AUTO_SNAPSHOT_COOLDOWN_MS,
      largeSnapshotBytes: LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES,
    });
    if (!cooled && facts.journalBytes <= hardBytesLimit) {
      const deadlineAt = mergeEarliestDeadline(
        facts.autoSnapDeadlineAt,
        facts.lastSnapshotAt + AUTO_SNAPSHOT_COOLDOWN_MS,
      )!;
      return {
        action: 'defer',
        flushJournal: false,
        clearTimer: false,
        deadlineAt,
        deferredCompactPending: facts.deferredCompactPending,
      };
    }
    return {
      action: 'run',
      flushJournal: false,
      clearTimer: true,
      deferredCompactPending: false,
    };
  }

  const isLegacyOffload = facts.reason === 'legacy-offload';
  if (
    !facts.awaitFresh &&
    !isLegacyOffload &&
    facts.historyBytes >= LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES &&
    facts.lastSnapshotAt > 0
  ) {
    if (!facts.dirty) {
      return {
        action: 'skip',
        flushJournal: false,
        clearTimer: false,
        deferredCompactPending: facts.deferredCompactPending,
      };
    }
    if (facts.reason !== 'reconciled') {
      const { bytes: bytesLimit } = computeSnapshotThresholds(facts.historyBytes);
      const hardBytesLimit = bytesLimit * AUTO_SNAPSHOT_HARD_BYTES_MULTIPLIER;
      const cooled = snapshotCooldownElapsed({
        now: facts.now,
        lastSnapshotAt: facts.lastSnapshotAt,
        snapshotBytes: facts.historyBytes,
        cooldownMs: AUTO_SNAPSHOT_COOLDOWN_MS,
        largeSnapshotBytes: LARGE_SNAPSHOT_COOLDOWN_MIN_BYTES,
      });
      if (!cooled && facts.journalBytes <= hardBytesLimit) {
        const deadlineAt = mergeEarliestDeadline(
          facts.autoSnapDeadlineAt,
          facts.lastSnapshotAt + AUTO_SNAPSHOT_COOLDOWN_MS,
        )!;
        return {
          action: 'defer',
          flushJournal: true,
          clearTimer: false,
          deadlineAt,
          deferredCompactPending: true,
        };
      }
    }
  }
  return {
    action: 'run',
    flushJournal: false,
    clearTimer: true,
    deferredCompactPending: false,
  };
}
