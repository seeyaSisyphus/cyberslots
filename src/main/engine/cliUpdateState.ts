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
}

export interface ProgressPatch {
  phase: EngineCliUpdatePhase;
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
export const progressLast = new Map<EngineId, { at: number; phase: EngineCliUpdatePhase }>();

export function beginProgress(engine: EngineId): void {
  progressStartedAt.set(engine, Date.now());
  progressLast.delete(engine);
}

export function endProgress(engine: EngineId): void {
  progressStartedAt.delete(engine);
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
  const progress: EngineCliUpdateProgress = {
    engine,
    phase: patch.phase,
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
export const stableInfo = new Map<EngineId, EngineCliVersionInfo>();
export const aborters = new Map<EngineId, () => void>();
export const cancelledEngines = new Set<EngineId>();
export const flushing = new Set<EngineId>();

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

export function resetEngineCliUpdateRunning(): void {
  running.clear();
  progressStartedAt.clear();
  progressLast.clear();
}

export const queued = new Map<
  EngineId,
  {
    requestedAt: number;
    blockers: number;
    allowUncertified?: boolean;
    enforceCertification?: boolean;
    rechecks?: number;
    lastRecheckAt?: number;
    lastBlockedLogAt?: number;
  }
>();

export function engineCliUpdateQueued(): EngineId[] {
  return [...queued.keys()];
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
  queued.set(engine, {
    requestedAt: Date.now(),
    blockers,
    ...(options.allowUncertified === true ? { allowUncertified: true } : {}),
    ...(options.enforceCertification === true ? { enforceCertification: true } : {}),
  });
  log.info('engine.update', 'engine CLI upgrade queued (engine busy)', {
    engine,
    blockers,
    blockedBy: blockersForLog(detail),
  });
  return { ok: false, queued: true, engine, blockers };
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
