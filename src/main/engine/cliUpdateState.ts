/**
 * cliUpdateState —— 引擎 CLI 升级的状态账本（running / stableInfo / queued / flushing / cancel）
 * 与进度/结果监听出口（从 engineCliUpdate.ts 抽出）。
 */
import type {
  AppSettings,
  EngineCliUpdatePhase,
  EngineCliUpdatePlan,
  EngineCliUpdateProgress,
  EngineCliUpdateResult,
  EngineCliVersionInfo,
  EngineId,
  PartialEngineMap,
} from '@shared/types';
import { log } from '../log/logger';
import { createAsyncSemaphore } from '../util/concurrency';
import { blockersForLog } from './cliUpdateBusyGate';
import type { ReleaseAsset } from './engineResumableDownload';
import type { SpawnProbeResult } from './spawnProbe';

export const DEFAULT_SELF_UPDATE_TIMEOUT_MS = 45 * 60_000;
export const SELF_UPDATE_STALL_TIMEOUT_MS = 2 * 60_000;
export const STALE_ARTIFACT_MS = 24 * 60 * 60_000;
/** npm 安装：总上限（45 分钟，覆盖 520MB 平台二进制包在 200KB/s 下的最差情况）
 *  与「停滞超时」并列 —— 实测 opencode 2.4.3 在 npmmirror 440KB/s 时要 ~20 分钟，
 *  原先 5 分钟墙钟会在 4/5 处把正常下载杀掉并触发无谓回滚。 */
export const NPM_INSTALL_TIMEOUT_MS = 45 * 60_000;
/** npm 安装的停滞上限：连续 2 分钟**无输出、且 npm debug 日志字节不增长**才中止。
 *  npm 侧活动真源 = 它自己写的日志（见 `newestNpmDebugLog`）。 */
export const NPM_INSTALL_STALL_TIMEOUT_MS = 2 * 60_000;
export const FAILURE_TAIL_LINES = 12;
export const FAILURE_TAIL_CHARS = 8_000;
export const SELF_ROLLBACK_UNSUPPORTED = 'unsupported';
const PROGRESS_THROTTLE_MS = 200;

export interface PlanInput {
  engine: EngineId;
  settings: AppSettings;
  currentVersion?: string;
  installed?: boolean;
  force: boolean;
  allowUncertified?: boolean;
  /** 升级历史目录（通常为 userData）；传入时推导回退候选与防重踩标记。 */
  historyDir?: string;
  /** 跳过远端 latest 查询与自带更新器 check（回退重算锚定与回退目标时使用，零外网调用）。 */
  skipLatestCheck?: boolean;
}

export interface EngineCliExec {
  method: 'self';
  command: string;
  args: string[];
  shell?: boolean;
  timeoutMs: number;
  stallTimeoutMs: number;
  prependCommandDir?: boolean;
}

export interface EngineCliPlanInternal {
  info: EngineCliVersionInfo;
  plan?: EngineCliUpdatePlan;
  exec?: EngineCliExec;
}

export type NpmUpdatePlan = EngineCliUpdatePlan & {
  method: 'npm';
  package: string;
  prefix: string;
  packageRoot: string;
};

export interface DirectPlan {
  asset: ReleaseAsset;
  targetPath: string;
  partPath: string;
  backupPath: string;
  fromVersion?: string;
}

export interface NpmLogDiag {
  status: 'found' | 'logs-dir-missing' | 'logs-dir-unreadable' | 'no-debug-log';
  cacheDir: string;
  logsDir: string;
  logPath?: string;
  lastBytes?: number;
  errorCode?: string;
}

export interface DirectOutcome {
  ok: boolean;
  code?: EngineCliUpdateErrorCode;
  message?: string;
  resumable?: boolean;
  partialBytes?: number;
  totalBytes?: number;
  /** 实际落盘的备份路径（可能带时间戳后缀）。 */
  backupPath?: string;
  /** 直连安装后校验失败并自动回滚了目标二进制。 */
  rolledBack?: boolean;
  /** 内部诊断：0 字节阶段连接超时（用于编排层决定是否回退厂商更新器）。 */
  connectTimedOut?: boolean;
}

export interface NpmInstallRun {
  /** 流式入口的应答：`stalled` 区分「停滞中止」与「总上限超时」（编排层文案据此分岔）。 */
  res: SpawnProbeResult & { stalled?: boolean };
  executed: boolean;
  logDiag?: NpmLogDiag;
}

export interface RollbackPatch {
  rolledBack?: true;
  rollbackError?: string;
}

export type EngineCliUpdateBlockReason =
  | 'starting'
  | 'running'
  | 'awaiting'
  | 'turn-open'
  | 'dispatching'
  | 'dispatch-abort'
  | 'steer'
  | 'undo'
  | 'goal'
  | 'background';

export interface EngineCliUpdateBlocker {
  sessionId: string;
  status: string;
  archived?: boolean;
  reasons: EngineCliUpdateBlockReason[];
}

export interface EngineCliUpdateGate {
  busySessions: (engine: EngineId) => number;
  blockersDetail?: (engine: EngineId) => EngineCliUpdateBlocker[];
  stopEngine: (engine: EngineId) => Promise<void>;
  externalRunning?: (engine: EngineId) => boolean;
}

export interface EngineCliUpdateOutcome {
  ok: boolean;
  engine: EngineId;
  action?: 'upgrade' | 'rollback';
  from?: string;
  to?: string;
  code?: EngineCliUpdateErrorCode;
  message?: string;
  queued?: boolean;
  blockers?: number;
  resumable?: boolean;
  partialBytes?: number;
  totalBytes?: number;
  rolledBack?: boolean;
  rollbackError?: string;
  reason?: string;
}

export type EngineCliUpdateErrorCode = NonNullable<EngineCliUpdateResult['code']>;
export type EngineCliUpdateQueued = EngineCliUpdateOutcome & { queued: true; blockers: number };

export interface EngineCliUpdateDeps {
  gate: EngineCliUpdateGate;
  markerDir?: string;
  readCurrent: (engine: EngineId) => Promise<string | undefined>;
}

export interface EngineCliUpdateOptions {
  enforceCertification?: boolean;
  allowUncertified?: boolean;
  /** 排队回退目标版本（仅内部入队/出队用）。 */
  rollbackTo?: string;
}

export interface ProgressPatch {
  phase: EngineCliUpdatePhase;
  action?: 'upgrade' | 'rollback';
  via?: 'updater' | 'direct' | 'npm';
  receivedBytes?: number;
  totalBytes?: number;
  bytesPerSec?: number;
  etaMs?: number;
  resumedFrom?: number;
}

// ------------------------------------------------------------- 进度推送

export let onEngineCliUpdateProgress: ((p: EngineCliUpdateProgress) => void) | undefined;
export function setEngineCliUpdateProgressListener(
  fn: ((p: EngineCliUpdateProgress) => void) | undefined,
): void {
  onEngineCliUpdateProgress = fn;
}

const progressStartedAt = new Map<EngineId, number>();
const progressAction = new Map<EngineId, 'upgrade' | 'rollback'>();
export const progressLast = new Map<EngineId, { at: number; phase: EngineCliUpdatePhase }>();

/** 当前在途进度快照（含最新一次 `emitProgress` 的完整载荷）。
 *  设置页关闭期间进度事件丢失，重挂载时直接读这份账本恢复行内进度。 */
const progressCurrent = new Map<EngineId, EngineCliUpdateProgress>();

/** 在途进度快照（随 `engine-cli:versions-get` 一起下发）。 */
export function engineCliUpdateProgressSnapshot(): PartialEngineMap<EngineCliUpdateProgress> {
  return Object.fromEntries(progressCurrent) as PartialEngineMap<EngineCliUpdateProgress>;
}

export function beginProgress(engine: EngineId, action?: 'upgrade' | 'rollback'): void {
  progressStartedAt.set(engine, Date.now());
  if (action) progressAction.set(engine, action);
  else progressAction.delete(engine);
  progressLast.delete(engine);
  progressCurrent.delete(engine);
}

export function endProgress(engine: EngineId): void {
  progressStartedAt.delete(engine);
  progressAction.delete(engine);
  progressLast.delete(engine);
  progressCurrent.delete(engine);
}

export function emitProgress(engine: EngineId, patch: ProgressPatch, force = false): void {
  if (!progressStartedAt.has(engine)) return;
  const now = Date.now();
  const prev = progressLast.get(engine);
  if (!force && prev && prev.phase === patch.phase && now - prev.at < PROGRESS_THROTTLE_MS) return;
  progressLast.set(engine, { at: now, phase: patch.phase });
  const etaMs =
    patch.etaMs ??
    (patch.receivedBytes != null &&
    patch.totalBytes != null &&
    patch.bytesPerSec != null &&
    patch.bytesPerSec > 0 &&
    patch.receivedBytes < patch.totalBytes
      ? Math.round(((patch.totalBytes - patch.receivedBytes) / patch.bytesPerSec) * 1000)
      : undefined);
  const action = patch.action ?? progressAction.get(engine);
  const progress: EngineCliUpdateProgress = {
    engine,
    phase: patch.phase,
    ...(action ? { action } : {}),
    via: patch.via,
    receivedBytes: patch.receivedBytes,
    totalBytes: patch.totalBytes,
    bytesPerSec: patch.bytesPerSec,
    etaMs,
    resumedFrom: patch.resumedFrom,
    startedAt: progressStartedAt.get(engine) ?? now,
    updatedAt: now,
  };
  progressCurrent.set(engine, progress);
  try {
    onEngineCliUpdateProgress?.(progress);
  } catch (err) {
    log.warn('engine.update', 'progress listener threw', { engine }, err);
  }
}

// ------------------------------------------------------------- 运行/稳定/排队账本

export const running = new Set<EngineId>();
export const rollingBack = new Set<EngineId>();
export const stableInfo = new Map<EngineId, EngineCliVersionInfo>();
export const aborters = new Map<EngineId, () => void>();
export const cancelledEngines = new Set<EngineId>();
export const flushing = new Set<EngineId>();

/** 全局引擎 CLI 升级/回退串行信号量（并发上限 1；锁顺序恒为 global -> withNpmPrefixLock）。 */
export const globalCliUpdateSemaphore = createAsyncSemaphore(1);

export class CliUpdateWaitCancelledError extends Error {
  constructor(engine: EngineId) {
    super(`Cancelled while waiting for global CLI update lock: ${engine}`);
    this.name = 'CliUpdateWaitCancelledError';
  }
}

/**
 * 在全局 CLI 升级/回退信号量（limit=1）内执行临界区。
 * 调用前必须已完成 `running` / `beginProgress` / `aborters` 初始化，以便等待期间取消 API 可命中。
 * 取消仅在等待槽位阶段生效；取得槽位后改为协作式取消，绝不提前放行释放槽位。
 */
export async function runWithGlobalCliUpdateLock<T>(
  engine: EngineId,
  fn: () => Promise<T>,
): Promise<T> {
  if (cancelledEngines.has(engine)) {
    throw new CliUpdateWaitCancelledError(engine);
  }
  const waitController = new AbortController();
  const cancelWait = (): void => {
    if (!waitController.signal.aborted) {
      waitController.abort(new CliUpdateWaitCancelledError(engine));
    }
  };
  aborters.set(engine, cancelWait);
  return globalCliUpdateSemaphore.run(async () => {
    // 取得槽位后立刻撤掉排队 abort 回调；此后取消转为临界区协作式检查。
    if (aborters.get(engine) === cancelWait) {
      aborters.set(engine, () => undefined);
    }
    if (cancelledEngines.has(engine)) {
      throw new CliUpdateWaitCancelledError(engine);
    }
    return fn();
  }, waitController.signal);
}
const observedEngineVersions = new Map<EngineId, string>();

/** 记录本进程最新观测到的引擎 CLI 版本（零 spawn 供 FlightRecorder 判定是否高于实测基线）。 */
export function recordObservedEngineVersion(engine: EngineId, version: string | undefined): void {
  const clean = version?.trim();
  if (clean) observedEngineVersions.set(engine, clean);
}

/** 清除陈旧版本读数（例如重新探测确认引擎已卸载或路径变化）。 */
export function clearObservedEngineVersion(engine: EngineId): void {
  observedEngineVersions.delete(engine);
}

/** 同步读取本进程最近观测到的引擎 CLI 版本。 */
export function getObservedEngineVersion(engine: EngineId): string | undefined {
  return observedEngineVersions.get(engine);
}

export function resetObservedEngineVersions(): void {
  observedEngineVersions.clear();
}

export function isAuthoritativeInfo(info: EngineCliVersionInfo): boolean {
  return info.current !== undefined && info.state !== 'unknown' && info.state !== 'not-installed';
}

export function resetEngineCliUpdateStableInfo(): void {
  stableInfo.clear();
}

export function engineFamily(engine: EngineId): EngineId[] {
  return [engine];
}

export function busyForEngine(engine: EngineId, gate: EngineCliUpdateGate): number {
  return engineFamily(engine).reduce((sum, e) => sum + gate.busySessions(e), 0);
}

export async function stopEngineFamily(engine: EngineId, gate: EngineCliUpdateGate): Promise<void> {
  for (const e of engineFamily(engine)) await gate.stopEngine(e);
}

export function engineCliUpdateRunning(): EngineId[] {
  return [...running];
}

export function engineCliUpdateRollingBack(): EngineId[] {
  return [...rollingBack];
}

export function resetEngineCliUpdateRunning(): void {
  running.clear();
  rollingBack.clear();
  progressStartedAt.clear();
  progressAction.clear();
  progressLast.clear();
  progressCurrent.clear();
  terminals.clear();
}

export const queued = new Map<
  EngineId,
  {
    requestedAt: number;
    blockers: number;
    allowUncertified?: boolean;
    enforceCertification?: boolean;
    rollbackTo?: string;
    rechecks?: number;
    lastRecheckAt?: number;
    lastBlockedLogAt?: number;
  }
>();

export function engineCliUpdateQueued(): EngineId[] {
  return [...queued.keys()];
}

export function engineCliUpdateQueuedRollingBack(): EngineId[] {
  const out: EngineId[] = [];
  for (const [engine, entry] of queued) {
    if (entry.rollbackTo) out.push(engine);
  }
  return out;
}

export let onEngineCliUpdateOutcome: ((outcome: EngineCliUpdateOutcome) => void) | undefined;
export function setEngineCliUpdateOutcomeListener(
  fn: ((outcome: EngineCliUpdateOutcome) => void) | undefined,
): void {
  onEngineCliUpdateOutcome = fn;
}

/** 每个引擎最近一次升级/回退终态：设置页关闭期间事件丢失，重挂载靠它补回失败卡
 *  （含 npm 超时、已自动回滚等）。只记最近一条；新操作开始时清除。 */
const terminals = new Map<EngineId, EngineCliUpdateResult & { endedAt: number }>();

export function recordEngineCliTerminal(outcome: EngineCliUpdateResult): void {
  terminals.set(outcome.engine, { ...outcome, endedAt: Date.now() });
}

/** 新操作（含入队）开始时丢弃旧终态，避免上一轮的失败卡盖住本次进行中状态。 */
export function clearEngineCliTerminal(engine: EngineId): void {
  terminals.delete(engine);
}

/** 终态快照（随 `engine-cli:versions-get` 下发）。 */
export function engineCliUpdateTerminals(): PartialEngineMap<EngineCliUpdateResult> {
  return Object.fromEntries(terminals) as PartialEngineMap<EngineCliUpdateResult>;
}

export function emitEngineCliUpdateOutcome(outcome: EngineCliUpdateOutcome): void {
  // busy 是「已有升级在跑」的入口拒绝，不改变任何状态，不覆盖已有终态。
  if (outcome.code === 'busy') return;
  if (!outcome.queued) recordEngineCliTerminal(outcome);
  try {
    onEngineCliUpdateOutcome?.(outcome);
  } catch (err) {
    log.warn('engine.update', 'outcome listener threw', { engine: outcome.engine }, err);
  }
}

export function enqueue(
  engine: EngineId,
  blockers: number,
  options: EngineCliUpdateOptions = {},
  detail?: readonly EngineCliUpdateBlocker[],
): EngineCliUpdateQueued {
  const isRollback = Boolean(options.rollbackTo);
  queued.set(engine, {
    requestedAt: Date.now(),
    blockers,
    ...(options.allowUncertified === true ? { allowUncertified: true } : {}),
    ...(options.enforceCertification === true ? { enforceCertification: true } : {}),
    ...(options.rollbackTo ? { rollbackTo: options.rollbackTo } : {}),
  });
  log.info('engine.update', isRollback ? 'engine CLI rollback queued (engine busy)' : 'engine CLI upgrade queued (engine busy)', {
    engine,
    blockers,
    ...(options.rollbackTo ? { rollbackTo: options.rollbackTo } : {}),
    blockedBy: blockersForLog(detail),
  });
  return {
    ok: false,
    queued: true,
    engine,
    blockers,
    ...(isRollback ? { action: 'rollback' as const, to: options.rollbackTo } : {}),
  };
}

export function cancelQueuedEngineCliUpdate(engine: EngineId): boolean {
  const removed = queued.delete(engine);
  if (removed) log.info('engine.update', 'queued engine CLI upgrade cancelled', { engine });
  return removed;
}

export function resetEngineCliUpdateQueue(): void {
  queued.clear();
}

export function cancelEngineCliUpdate(engine: EngineId): boolean {
  const phase = progressLast.get(engine)?.phase;
  if (phase === 'verifying' || phase === 'installing') {
    log.info('engine.update', 'cancel refused during install phase', { engine, phase });
    return false;
  }
  const abort = aborters.get(engine);
  if (abort) {
    cancelledEngines.add(engine);
    abort();
    log.info('engine.update', 'running engine CLI upgrade cancelled', { engine });
    return true;
  }
  return cancelQueuedEngineCliUpdate(engine);
}
