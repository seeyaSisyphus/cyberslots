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
} from '@shared/types';
import { log } from '../log/logger';
import { blockersForLog } from './cliUpdateBusyGate';
import type { ReleaseAsset } from './engineResumableDownload';
import type { SpawnProbeResult } from './spawnProbe';

export const DEFAULT_SELF_UPDATE_TIMEOUT_MS = 45 * 60_000;
export const SELF_UPDATE_STALL_TIMEOUT_MS = 2 * 60_000;
export const STALE_ARTIFACT_MS = 24 * 60 * 60_000;
export const NPM_INSTALL_TIMEOUT_MS = 5 * 60_000;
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
}

export interface NpmInstallRun {
  res: SpawnProbeResult;
  executed: boolean;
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
  via?: 'updater' | 'direct';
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

export function beginProgress(engine: EngineId, action?: 'upgrade' | 'rollback'): void {
  progressStartedAt.set(engine, Date.now());
  if (action) progressAction.set(engine, action);
  else progressAction.delete(engine);
  progressLast.delete(engine);
}

export function endProgress(engine: EngineId): void {
  progressStartedAt.delete(engine);
  progressAction.delete(engine);
  progressLast.delete(engine);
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

export function emitEngineCliUpdateOutcome(outcome: EngineCliUpdateOutcome): void {
  if (outcome.code === 'busy') return;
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
