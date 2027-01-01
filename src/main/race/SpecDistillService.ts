/**
 * SpecDistillService — 通道 A 异步需求提炼服务（同宿主单飞 + L0/L1/L2 隔离 + 单写者原子账本 + 四重防逃逸清扫）。
 *
 * 严格约束（v7 终审）：
 *  - D4 零反向依赖：仅通过 `SpecDistillSessionPort`（import type）交互 `SessionManager`；
 *  - 同宿主单飞：新 `start` 先发射旧 `taskId` 的 `cancelled` 事件并取消销毁旧任务；
 *  - L0 隔离：`derivedKind: 'specDistill'`、`cwd: ''`（仓外空 scratch 目录）、`scheduleAntigravitySlot: true`、
 *    拒止自定义 ACP、无 `parentSessionId`（`parentId` 恒 `undefined`，零家族冒泡）；
 *  - L2 污染检测：订阅 `emitLocal`，观测到任何 `permission.request` 或非 `compact` `tool.upsert` 后，
 *    经 `queueMicrotask` 异步触发 `cancel` 并解除阻塞等待，先对首次临时会话 `snapshotSessionUsage`
 *    落账 `${taskId}:${firstTempSessionId}`（含 `engine`），再 `cancel + delete` 销毁会话并在全新 scratch 目录重试 1 次；
 *  - 崩溃与用量守恒：`userData/spec-distill-state.json` 单写者串行原子写 + 严格 schema 校验；
 *    `usageRecords` 键严格为 `${taskId}:${tempSessionId}`；`sweepStranded` 经公开端口执行四重防路径逃逸校验，
 *    与并发 `start()` 串行门闩 + 差集写回 + 实时归属复核，非法/越界记录拒删并告警保留。
 */

import { randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { isCustomAcpEngine } from '@shared/engines';
import { parseRaceContextRecipe } from '@shared/raceContext';
import type {
  RaceDistillEvent,
  RaceDistillJobSnapshot,
  RaceDistillStartRequest,
} from '@shared/raceDistill';
import {
  buildStagedTranscript,
  formatDistillStreamPreview,
  normalizeDistilledSpec,
  STAGED_CHANNEL_A_MAX,
  stepDownEffort,
} from '@shared/raceRequirementContext';
import type { SeedSourceMessage } from '@shared/raceSeed';
import type { EngineEvent, EngineId, SessionMeta } from '@shared/types';
import type { SpecDistillSessionPort } from '../app/sessionPort';
import { mainLang } from '../i18n';
import { log } from '../log/logger';
import type { DerivedUsageSnapshot } from '../usage/derivedCostRollup';
import { writeJsonAtomicSync } from '../util/atomicFile';
import { buildRaceDistillPrompt } from './raceDistillPrompts';
import { selectInheritedImageOccurrences } from './raceStagedInputSupport';

const SCOPE = 'race.distill';
const STATE_FILENAME = 'spec-distill-state.json';
const SAFE_SCRATCH_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_LATEST_BY_HOST = 64;
const DEFAULT_ATTEMPT_TIMEOUT_MS = 180_000;
/** 流式预览尾部滚动缓冲上限（字符）：O(1) 常数开销，严禁每拍 `textChunks.join('')`。 */
const STREAM_PREVIEW_RAW_TAIL_MAX = 400;
/** 流式预览推送节流窗口（ms，leading + trailing；单常量，弱网/低端机可无架构成本上调）。 */
const STREAM_PREVIEW_THROTTLE_MS = 120;
const UNSAFE_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

interface InflightScratchRecord {
  taskId: string;
  hostSessionId: string;
  tempSessionId: string;
  startedAt: number;
  /** 仅用于识别损坏/旧格式记录并拒绝删除（正常写入不包含绝对路径）。 */
  scratchDir?: string;
}

interface DistillUsageRecord {
  hostSessionId: string;
  taskId: string;
  tempSessionId: string;
  snapshot: DerivedUsageSnapshot;
}

interface SpecDistillStateFile {
  version: 1;
  inflightScratch: InflightScratchRecord[];
  usageRecords: Record<string, DistillUsageRecord>;
}

interface ActiveAttempt {
  tempSessionId?: string;
  engine: EngineId;
  attemptIndex: 0 | 1;
  contaminated: boolean;
  cancelDispatched: boolean;
  errorMessage?: string;
  textChunks: string[];
  /** 流式预览尾部滚动缓冲（≤400 字符，仅用于单行滚尾预览，不参与最终规格拼接）。 */
  rawTail: string;
  /** 流式预览节流定时器（leading + trailing；终态/重试/销毁先 clearTimeout）。 */
  previewTimer?: ReturnType<typeof setTimeout>;
  /** 当前节流窗口内是否已有待发射增量（trailing）。 */
  previewPending: boolean;
  unsubscribe?: () => void;
  resolveDone?: () => void;
  cleanupPromise?: Promise<void>;
}

interface ActiveJob {
  snapshot: RaceDistillJobSnapshot;
  cancelled: boolean;
  hostDeleted: boolean;
  attempt?: ActiveAttempt;
  runner?: Promise<void>;
}

/** 提炼器目标引擎/模型/思考档解析结果。 */
export interface DistillTarget {
  readonly engine: EngineId;
  readonly modelId?: string;
  readonly effort?: string;
}

/** 预留解析器策略：请求覆盖 → 设置项覆盖 → 宿主会话默认（跨引擎不误继承宿主模型/档位）。 */
export type DistillTargetResolver = (
  req: RaceDistillStartRequest,
  hostMeta: SessionMeta,
) => DistillTarget;

export function resolveDefaultDistillTarget(
  req: RaceDistillStartRequest,
  hostMeta: SessionMeta,
): DistillTarget {
  const engine = req.engine ?? hostMeta.engine;
  const sameEngine = engine === hostMeta.engine;
  return {
    engine,
    modelId: req.modelId ?? (sameEngine ? hostMeta.modelId : undefined),
    effort: req.effort ?? (sameEngine ? hostMeta.effort : undefined),
  };
}

export interface SpecDistillServiceOptions {
  sessions: SpecDistillSessionPort;
  userDataDir: () => string;
  onEvent?: (event: RaceDistillEvent) => void;
  getSupportedEfforts?: (
    engine: EngineId,
    modelId: string | undefined,
  ) => readonly string[] | undefined | Promise<readonly string[] | undefined>;
  resolveTarget?: DistillTargetResolver;
  /** 单次尝试超时上限（ms，默认 180s；传 0 禁用，供测试配置）。 */
  attemptTimeoutMs?: number;
  now?: () => number;
  /** 测试可注入自定义 ID 生成器（须满足 SAFE_SCRATCH_ID_RE）。 */
  nextId?: () => string;
}

function emptyState(): SpecDistillStateFile {
  return { version: 1, inflightScratch: [], usageRecords: Object.create(null) as Record<string, DistillUsageRecord> };
}

function isWithinRootDir(candidate: string, root: string): boolean {
  const normCandidate = resolve(candidate);
  const normRoot = resolve(root);
  if (normCandidate === normRoot) return false;
  return dirname(normCandidate) === normRoot && normCandidate.startsWith(`${normRoot}${sep}`);
}

function hasErrorCode(err: unknown, code: string): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === code;
}

function sanitizeIdForLog(raw: unknown): string {
  if (typeof raw !== 'string') return `<${typeof raw}>`;
  const clean = raw.replace(/[\r\n\t\x00-\x1f]/g, '?');
  return clean.length > 64 ? `${clean.slice(0, 64)}…` : clean;
}

function isValidInflightRecord(v: unknown): v is InflightScratchRecord {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.taskId === 'string' &&
    typeof r.hostSessionId === 'string' &&
    typeof r.tempSessionId === 'string' &&
    typeof r.startedAt === 'number' &&
    Number.isFinite(r.startedAt) &&
    (r.scratchDir === undefined || typeof r.scratchDir === 'string')
  );
}

function isValidUsageRecord(v: unknown): v is DistillUsageRecord {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.hostSessionId === 'string' &&
    typeof r.taskId === 'string' &&
    typeof r.tempSessionId === 'string' &&
    Boolean(r.snapshot && typeof r.snapshot === 'object' && !Array.isArray(r.snapshot))
  );
}

export class SpecDistillService {
  private readonly sessions: SpecDistillSessionPort;
  private readonly userDataDir: () => string;
  private readonly onEvent?: (event: RaceDistillEvent) => void;
  private readonly getSupportedEfforts?: SpecDistillServiceOptions['getSupportedEfforts'];
  private readonly resolveTarget: DistillTargetResolver;
  private readonly attemptTimeoutMs: number;
  private readonly now: () => number;
  private readonly nextId: () => string;
  private readonly activeByHost = new Map<string, ActiveJob>();
  private readonly startingByHost = new Set<string>();
  private readonly cancelByHost = new Map<string, string | undefined>();
  private readonly latestByHost = new Map<string, RaceDistillJobSnapshot>();
  private readonly disposers: Array<() => void> = [];
  private readonly ready: Promise<void>;
  private sweepPromise: Promise<void> | null = null;
  private state = emptyState();
  private disposed = false;

  constructor(opts: SpecDistillServiceOptions) {
    this.sessions = opts.sessions;
    this.userDataDir = opts.userDataDir;
    this.onEvent = opts.onEvent;
    this.getSupportedEfforts = opts.getSupportedEfforts;
    this.resolveTarget = opts.resolveTarget ?? resolveDefaultDistillTarget;
    this.attemptTimeoutMs = opts.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
    this.now = opts.now ?? Date.now;
    this.nextId = opts.nextId ?? (() => randomUUID());
    this.ready = this.loadState()
      .then((state) => {
        this.state = state;
      })
      .catch((err) => {
        log.warn(SCOPE, 'load spec-distill-state.json failed; starting with empty state', undefined, err);
        this.state = emptyState();
      });

    // 注意：specDistill 故意不注册 `registerDerivedActiveResolver`——后台提炼不得阻断宿主归档或挂起宿主完成态/未读金点
    this.disposers.push(
      this.sessions.registerDerivedSessionsResolver('specDistill', (hostSessionId) => {
        const job = this.activeByHost.get(hostSessionId);
        const tid = job?.attempt?.tempSessionId;
        return tid ? [tid] : [];
      }),
      this.sessions.registerDerivedUsageResolver('specDistill', (hostSessionId) => {
        const out: DerivedUsageSnapshot[] = [];
        for (const rec of Object.values(this.state.usageRecords)) {
          if (rec && rec.hostSessionId === hostSessionId && rec.snapshot) out.push(rec.snapshot);
        }
        return out;
      }),
      this.sessions.domainEvents.onSessionDeleted((hostSessionId) => {
        void this.handleHostDeleted(hostSessionId);
      }),
      this.sessions.domainEvents.onSessionArchived((hostSessionId) => {
        void this.cancel(hostSessionId);
      }),
      this.sessions.domainEvents.onSessionClosed((hostSessionId) => {
        void this.cancel(hostSessionId);
      }),
    );
  }

  private get stateFile(): string {
    return join(this.userDataDir(), STATE_FILENAME);
  }

  private async loadState(): Promise<SpecDistillStateFile> {
    let raw: string;
    try {
      raw = await readFile(this.stateFile, 'utf8');
    } catch (err) {
      if (hasErrorCode(err, 'ENOENT')) return emptyState();
      throw err;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      log.warn(SCOPE, 'spec-distill-state.json root is not an object; resetting');
      return emptyState();
    }
    const recObj = parsed as Partial<SpecDistillStateFile>;
    const inflightScratch: InflightScratchRecord[] = [];
    if (Array.isArray(recObj.inflightScratch)) {
      let dropped = 0;
      for (const item of recObj.inflightScratch) {
        if (isValidInflightRecord(item)) inflightScratch.push(item);
        else dropped += 1;
      }
      if (dropped > 0) {
        log.warn(SCOPE, 'dropped malformed inflightScratch entries on load', { dropped });
      }
    }
    const usageRecords = Object.create(null) as Record<string, DistillUsageRecord>;
    if (recObj.usageRecords && typeof recObj.usageRecords === 'object' && !Array.isArray(recObj.usageRecords)) {
      let dropped = 0;
      for (const [key, val] of Object.entries(recObj.usageRecords)) {
        if (UNSAFE_OBJ_KEYS.has(key) || !isValidUsageRecord(val)) {
          dropped += 1;
          continue;
        }
        usageRecords[key] = val;
      }
      if (dropped > 0) {
        log.warn(SCOPE, 'dropped malformed usageRecords entries on load', { dropped });
      }
    }
    return { version: 1, inflightScratch, usageRecords };
  }

  private persistState(): void {
    try {
      writeJsonAtomicSync(this.stateFile, this.state);
    } catch (err) {
      log.error(SCOPE, 'persist spec-distill-state.json failed', undefined, err);
    }
  }

  private emit(job: ActiveJob): void {
    const snap: RaceDistillJobSnapshot = { ...job.snapshot };
    if (snap.inheritedImageRefs && snap.inheritedImageRefs.length > 200) {
      snap.inheritedImageRefs = snap.inheritedImageRefs.slice(0, 200);
    }
    let eventPayload = {
      hostSessionId: snap.hostSessionId,
      taskId: snap.taskId,
      launchRunId: snap.launchRunId,
      mode: snap.mode,
      status: snap.status,
      snapshot: snap,
      ts: this.now(),
    };
    // 整帧 128KiB 硬防线：超 112KiB 时优先剥离图片引用表，确保不触发远端回放环整环清空。
    if (Buffer.byteLength(JSON.stringify(eventPayload), 'utf8') > 112 * 1024 && snap.inheritedImageRefs) {
      const { inheritedImageRefs: _dropped, ...slimSnap } = snap;
      eventPayload = { ...eventPayload, snapshot: slimSnap };
    }
    this.latestByHost.delete(snap.hostSessionId);
    this.latestByHost.set(snap.hostSessionId, eventPayload.snapshot);
    if (this.latestByHost.size > MAX_LATEST_BY_HOST) {
      const oldest = this.latestByHost.keys().next().value;
      if (oldest !== undefined) this.latestByHost.delete(oldest);
    }
    this.onEvent?.(eventPayload);
  }

  get(hostSessionId: string, taskId?: string): RaceDistillJobSnapshot | null {
    const active = this.activeByHost.get(hostSessionId);
    if (active) {
      if (taskId && active.snapshot.taskId !== taskId) return null;
      return { ...active.snapshot };
    }
    const latest = this.latestByHost.get(hostSessionId);
    if (!latest) return null;
    if (taskId && latest.taskId !== taskId) return null;
    return { ...latest };
  }

  async start(req: RaceDistillStartRequest): Promise<{ taskId: string }> {
    this.startingByHost.add(req.hostSessionId);
    try {
    await this.ready;
    if (this.sweepPromise) await this.sweepPromise;
    if (this.disposed) throw new Error('race_distill_disposed');
    const hostMeta = this.sessions.metaOf(req.hostSessionId);
    if (!hostMeta || !this.sessions.hasSession(req.hostSessionId) || this.sessions.isArchived(req.hostSessionId)) {
      throw new Error('host_session_unavailable');
    }
    const target = this.resolveTarget(req, hostMeta);
    if (isCustomAcpEngine(target.engine)) {
      throw new Error('spec_distill_unsupported_engine');
    }

    // 同宿主单飞：同步标记旧活跃任务取消并发射旧 taskId 的 cancelled 终态，再分配新 taskId
    const prev = this.activeByHost.get(req.hostSessionId);
    if (prev) {
      prev.cancelled = true;
      // 终态一律先清定时器再剥离 streamPreview（不留迟到定时器复活 running 态）
      this.stripStreamPreview(prev);
      prev.snapshot.status = 'cancelled';
      prev.snapshot.endedAt = this.now();
      this.activeByHost.delete(req.hostSessionId);
      prev.attempt?.resolveDone?.();
      this.emit(prev);
      void this.cleanupAttempt(prev, prev.attempt);
    }

    const taskId = `distill-${this.nextId()}`;
    const job: ActiveJob = {
      snapshot: {
        taskId,
        hostSessionId: req.hostSessionId,
        mode: req.mode,
        launchRunId: req.launchRunId,
        status: 'running',
        startedAt: this.now(),
        // 首帧即带目标元数据（避免图标/模型闪空）；真实档位在 runJob 降档后覆盖
        engine: target.engine,
        ...(target.modelId ? { modelId: target.modelId } : {}),
        ...(target.effort ? { effort: target.effort } : {}),
      },
      cancelled: false,
      hostDeleted: false,
    };
    const pendingCancelTaskId = this.cancelByHost.get(req.hostSessionId);
    if (this.cancelByHost.has(req.hostSessionId) && (!pendingCancelTaskId || pendingCancelTaskId === taskId)) {
      job.cancelled = true;
      job.snapshot.status = 'cancelled';
      job.snapshot.endedAt = this.now();
      this.emit(job);
      return { taskId };
    }
    this.activeByHost.set(req.hostSessionId, job);
    this.emit(job);

    job.runner = this.runJob(job, req, target).catch((err) => {
      if (job.cancelled || this.activeByHost.get(req.hostSessionId) !== job) return;
      this.stripStreamPreview(job);
      job.snapshot.status = 'error';
      job.snapshot.error = err instanceof Error ? err.message : String(err);
      job.snapshot.endedAt = this.now();
      this.activeByHost.delete(req.hostSessionId);
      this.emit(job);
    });

    return { taskId };
    } finally {
      this.startingByHost.delete(req.hostSessionId);
      this.cancelByHost.delete(req.hostSessionId);
    }
  }

  async cancel(hostSessionId: string, taskId?: string): Promise<{ cancelled: boolean }> {
    const starting = this.startingByHost.has(hostSessionId);
    if (!taskId) this.cancelByHost.set(hostSessionId, undefined);
    await this.ready;
    const job = this.activeByHost.get(hostSessionId);
    if (!job) {
      if (starting && !taskId) return { cancelled: true };
      if (taskId) this.cancelByHost.set(hostSessionId, taskId);
      else this.cancelByHost.delete(hostSessionId);
      return { cancelled: false };
    }
    if (taskId && job.snapshot.taskId !== taskId) {
      this.cancelByHost.delete(hostSessionId);
      return { cancelled: false };
    }
    job.cancelled = true;
    this.stripStreamPreview(job);
    job.snapshot.status = 'cancelled';
    job.snapshot.endedAt = this.now();
    this.activeByHost.delete(hostSessionId);
    job.attempt?.resolveDone?.();
    await this.cleanupAttempt(job, job.attempt);
    this.cancelByHost.delete(hostSessionId);
    this.emit(job);
    return { cancelled: true };
  }

  /** 启动期崩溃清扫：串行门闩 + 差集写回 + 四重路径防逃逸校验 + SessionManager 单写者清理历史残留。 */
  async sweepStranded(): Promise<{ removedDirs: number; keptInvalid: number; removedSessions: number }> {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const prevGate = this.sweepPromise;
    this.sweepPromise = prevGate ? prevGate.then(() => gate) : gate;
    try {
      if (prevGate) await prevGate;
      return await this.sweepStrandedImpl();
    } finally {
      release();
      if (this.sweepPromise === gate) this.sweepPromise = null;
    }
  }

  private async sweepStrandedImpl(): Promise<{ removedDirs: number; keptInvalid: number; removedSessions: number }> {
    await this.ready;
    const rootRaw = this.sessions.scratchRoot();
    const rootResolved = resolve(rootRaw);

    // 根目录自身非符号链接核验
    let rootReal: string | undefined;
    try {
      const rootStat = await lstat(rootResolved);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        log.warn(SCOPE, 'sweepStranded aborted: scratchRoot is symlink or non-directory');
        return { removedDirs: 0, keptInvalid: this.state.inflightScratch.length, removedSessions: 0 };
      }
      rootReal = await realpath(rootResolved);
    } catch (err) {
      if (!hasErrorCode(err, 'ENOENT')) {
        log.warn(SCOPE, 'sweepStranded failed to stat scratchRoot', undefined, err);
        return { removedDirs: 0, keptInvalid: this.state.inflightScratch.length, removedSessions: 0 };
      }
    }

    const activeCwds = new Set(
      this.sessions
        .list()
        .filter((m) => !this.isSessionOwnedByActiveJob(m.id) && m.cwd)
        .map((m) => resolve(m.cwd)),
    );
    const snapshotRecords = [...this.state.inflightScratch];
    const resolvedRemoveIds = new Set<string>();

    let removedDirs = 0;
    let keptInvalid = 0;
    for (const rec of snapshotRecords) {
      if (!isValidInflightRecord(rec)) {
        keptInvalid += 1;
        continue;
      }
      if (this.isSessionOwnedByActiveJob(rec.tempSessionId)) {
        continue;
      }
      // 校验 1：安全 ID（禁止路径分隔符 / `..`）
      if (!SAFE_SCRATCH_ID_RE.test(rec.tempSessionId)) {
        log.warn(SCOPE, 'sweepStranded refused invalid tempSessionId (record preserved)', {
          taskId: sanitizeIdForLog(rec.taskId),
          tempSessionId: sanitizeIdForLog(rec.tempSessionId),
        });
        keptInvalid += 1;
        continue;
      }
      // 校验 2：唯一合法目标由公开端口 `scratchDirOf(tempSessionId)` 现场派生，拒绝不一致的遗留路径字段
      const derivedTarget = resolve(this.sessions.scratchDirOf(rec.tempSessionId));
      if (rec.scratchDir !== undefined && resolve(rec.scratchDir) !== derivedTarget) {
        log.warn(SCOPE, 'sweepStranded refused mismatched legacy scratchDir (record preserved)', {
          taskId: sanitizeIdForLog(rec.taskId),
          tempSessionId: sanitizeIdForLog(rec.tempSessionId),
        });
        keptInvalid += 1;
        continue;
      }
      // 校验 3：严格位于 scratchRoot 直接子级，且无活动会话占用
      if (!isWithinRootDir(derivedTarget, rootResolved) || activeCwds.has(derivedTarget)) {
        log.warn(SCOPE, 'sweepStranded refused out-of-bounds or active scratchDir (record preserved)', {
          taskId: sanitizeIdForLog(rec.taskId),
          tempSessionId: sanitizeIdForLog(rec.tempSessionId),
        });
        keptInvalid += 1;
        continue;
      }
      // 校验 4：存在时必须为非符号链接目录且 realpath 严格落在 realpath(scratchRoot) 内
      try {
        let stats;
        try {
          stats = await lstat(derivedTarget);
        } catch (err) {
          if (hasErrorCode(err, 'ENOENT')) {
            resolvedRemoveIds.add(rec.tempSessionId);
            continue;
          }
          throw err;
        }
        if (stats.isSymbolicLink() || !stats.isDirectory()) {
          log.warn(SCOPE, 'sweepStranded refused symlink or non-directory scratch target (record preserved)', {
            taskId: sanitizeIdForLog(rec.taskId),
            tempSessionId: sanitizeIdForLog(rec.tempSessionId),
          });
          keptInvalid += 1;
          continue;
        }
        const realRoot = rootReal ?? (await realpath(rootResolved));
        const realTarget = await realpath(derivedTarget);
        if (!isWithinRootDir(realTarget, realRoot)) {
          log.warn(SCOPE, 'sweepStranded refused realpath escape target (record preserved)', {
            taskId: sanitizeIdForLog(rec.taskId),
            tempSessionId: sanitizeIdForLog(rec.tempSessionId),
          });
          keptInvalid += 1;
          continue;
        }
        // 极短本机用户目录 TOCTOU 边界：rm 前紧邻复核非符号链接与活跃归属
        if (this.isSessionOwnedByActiveJob(rec.tempSessionId)) continue;
        const recheck = await lstat(derivedTarget);
        if (recheck.isSymbolicLink() || !recheck.isDirectory()) {
          log.warn(SCOPE, 'sweepStranded aborted on pre-unlink lstat drift (record preserved)', {
            taskId: sanitizeIdForLog(rec.taskId),
            tempSessionId: sanitizeIdForLog(rec.tempSessionId),
          });
          keptInvalid += 1;
          continue;
        }
        await rm(derivedTarget, { recursive: true, force: true });
        removedDirs += 1;
        resolvedRemoveIds.add(rec.tempSessionId);
      } catch (err) {
        log.warn(SCOPE, 'sweepStranded failed to clean target (record preserved)', {
          taskId: sanitizeIdForLog(rec.taskId),
          tempSessionId: sanitizeIdForLog(rec.tempSessionId),
        }, err);
        keptInvalid += 1;
      }
    }

    // 仅按确认清理的集合做增量差集过滤，绝不覆写并发新增的 inflightScratch 记录
    if (resolvedRemoveIds.size > 0) {
      const before = this.state.inflightScratch.length;
      this.state.inflightScratch = this.state.inflightScratch.filter(
        (r) => !resolvedRemoveIds.has(r.tempSessionId) || this.isSessionOwnedByActiveJob(r.tempSessionId),
      );
      if (this.state.inflightScratch.length !== before) this.persistState();
    }

    // 历史异常落盘的 specDistill 会话经 SessionManager 单写者接口删除（每次删除前实时核验活跃归属）
    let removedSessions = 0;
    for (const meta of this.sessions.list()) {
      if (meta.derivedKind !== 'specDistill' || this.isSessionOwnedByActiveJob(meta.id)) continue;
      try {
        await this.sessions.delete(meta.id);
        removedSessions += 1;
      } catch (err) {
        log.warn(SCOPE, 'sweepStranded failed to delete residual specDistill session', { sessionId: meta.id }, err);
      }
    }

    return { removedDirs, keptInvalid, removedSessions };
  }

  dispose(): void {
    this.disposed = true;
    for (const off of this.disposers) off();
    this.disposers.length = 0;
    for (const job of this.activeByHost.values()) {
      job.cancelled = true;
      this.stripStreamPreview(job);
      job.attempt?.resolveDone?.();
      void this.cleanupAttempt(job, job.attempt);
    }
    this.activeByHost.clear();
  }

  private isSessionOwnedByActiveJob(sessionId: string): boolean {
    for (const job of this.activeByHost.values()) {
      if (job.attempt?.tempSessionId === sessionId) return true;
    }
    return false;
  }

  private async handleHostDeleted(hostSessionId: string): Promise<void> {
    await this.ready;
    const job = this.activeByHost.get(hostSessionId);
    if (job) job.hostDeleted = true;
    await this.cancel(hostSessionId);
    if (job?.runner) {
      await job.runner.catch(() => undefined);
    }
    this.latestByHost.delete(hostSessionId);
    let changed = false;
    for (const [key, rec] of Object.entries(this.state.usageRecords)) {
      if (rec && rec.hostSessionId === hostSessionId) {
        delete this.state.usageRecords[key];
        changed = true;
      }
    }
    if (changed) this.persistState();
  }

  private async buildTranscriptFor(
    req: RaceDistillStartRequest,
    lang: 'zh' | 'en',
  ): Promise<{ block: string; tagName: string; turnCount: number; imageCount: number; imageRefs: Array<{ index: number; sourceTurnId: string }> }> {
    const rawMessages = this.sessions.getMessages(req.hostSessionId) as unknown as readonly SeedSourceMessage[];
    let rawRecipe: unknown = req.contextRecipe;
    if (typeof rawRecipe === 'string') {
      const trimmed = rawRecipe.trim();
      if (!trimmed) {
        rawRecipe = undefined;
      } else {
        try {
          rawRecipe = JSON.parse(trimmed);
        } catch (err) {
          log.warn(SCOPE, 'failed to JSON.parse contextRecipe string', { hostSessionId: req.hostSessionId }, err);
          rawRecipe = undefined;
        }
      }
    }
    const parsedRecipe = rawRecipe ? parseRaceContextRecipe(rawRecipe) : undefined;
    const includedIds = parsedRecipe?.includedIds ?? [];
    if (includedIds.length === 0) {
      return { block: '', tagName: 'transcript-empty', turnCount: 0, imageCount: 0, imageRefs: [] };
    }

    const maxImages =
      req.inheritedImageLimit !== undefined && Number.isFinite(req.inheritedImageLimit)
        ? Math.max(0, Math.floor(req.inheritedImageLimit))
        : undefined;
    const { occurrences, skippedTurnIds } = await selectInheritedImageOccurrences(rawMessages, includedIds, maxImages);
    const imageIndicesByTurn = new Map<string, number[]>();
    const shaToImageIdx = new Map<string, number>();
    for (const occ of occurrences) {
      let idx = shaToImageIdx.get(occ.sha256);
      if (idx === undefined) {
        idx = shaToImageIdx.size + 1;
        shaToImageIdx.set(occ.sha256, idx);
      }
      const list = imageIndicesByTurn.get(occ.sourceTurnId) ?? [];
      if (!list.includes(idx)) list.push(idx);
      imageIndicesByTurn.set(occ.sourceTurnId, list);
    }
    const imageRefs = [...shaToImageIdx.values()].sort((a, b) => a - b).map((index) => ({
      index,
      sourceTurnId: [...imageIndicesByTurn.entries()].find(([, indices]) => indices.includes(index))?.[0] ?? '',
    }));
    if (skippedTurnIds.length > 0) {
      log.warn('race.stagedInput', 'skipped missing inherited images while distilling spec', {
        taskId: req.launchRunId,
        skippedCount: skippedTurnIds.length,
      });
    }

    const assistantPolicy =
      parsedRecipe?.assistantPolicy ?? (parsedRecipe?.mode === 'user-only' ? 'exclude-all' : undefined);
    const built = buildStagedTranscript({
      messages: rawMessages,
      includedIds,
      includeAssistantIds: parsedRecipe?.includeAssistantIds ? new Set(parsedRecipe.includeAssistantIds) : undefined,
      stripAssistantIds: parsedRecipe?.stripAssistantIds ? new Set(parsedRecipe.stripAssistantIds) : undefined,
      defaultStrippedIds: parsedRecipe?.defaultStrippedIds ? new Set(parsedRecipe.defaultStrippedIds) : undefined,
      assistantPolicy,
      editedTexts: parsedRecipe?.editedTexts,
      imageIndicesByTurn: imageIndicesByTurn.size > 0 ? imageIndicesByTurn : undefined,
      channel: 'channel-a',
      maxChars: STAGED_CHANNEL_A_MAX,
      lang,
    });
    if (built.truncated) {
      log.warn('race.distill', 'distill transcript truncated to budget', {
        totalChars: built.totalChars,
        emittedChars: built.block.length,
        keptTurns: built.turnCount,
        droppedTurns: built.droppedTurnCount,
        clippedTurns: built.clippedTurnCount,
      });
    }
    return {
      block: built.block,
      tagName: built.tagName,
      turnCount: built.turnCount,
      imageCount: shaToImageIdx.size,
      imageRefs,
    };
  }

  private recordUsageForAttempt(job: ActiveJob, tempSessionId: string | undefined, engine: EngineId): void {
    if (!tempSessionId) return;
    if (job.hostDeleted || !this.sessions.hasSession(job.snapshot.hostSessionId)) return;
    const raw = this.sessions.snapshotSessionUsage(tempSessionId);
    if (!raw) return;
    const key = `${job.snapshot.taskId}:${tempSessionId}`;
    const snap: DerivedUsageSnapshot = {
      derivedSessionId: tempSessionId,
      snapshotKey: key,
      engine,
      ...(raw.resolvedModel ? { model: raw.resolvedModel } : {}),
      input: raw.usage.inputTokens ?? 0,
      output: raw.usage.outputTokens ?? 0,
      cached: raw.usage.cachedInputTokens ?? 0,
      ...(raw.usage.apiCalls !== undefined ? { calls: raw.usage.apiCalls } : {}),
      ...(raw.usage.byModel ? { byModel: raw.usage.byModel } : {}),
      ...(raw.costUsd !== undefined ? { costUsd: raw.costUsd } : {}),
      ...(raw.genMs !== undefined ? { genMs: raw.genMs } : {}),
      ...(raw.rateMs !== undefined ? { rateMs: raw.rateMs } : {}),
      ...(raw.rateOutput !== undefined ? { rateOutput: raw.rateOutput } : {}),
      ts: this.now(),
    };
    this.state.usageRecords[key] = {
      hostSessionId: job.snapshot.hostSessionId,
      taskId: job.snapshot.taskId,
      tempSessionId,
      snapshot: snap,
    };
    this.persistState();
  }

  private addInflightScratch(job: ActiveJob, tempSessionId: string): void {
    this.state.inflightScratch.push({
      taskId: job.snapshot.taskId,
      hostSessionId: job.snapshot.hostSessionId,
      tempSessionId,
      startedAt: this.now(),
    });
    this.persistState();
  }

  private removeInflightScratch(tempSessionId: string | undefined): void {
    if (!tempSessionId) return;
    const before = this.state.inflightScratch.length;
    this.state.inflightScratch = this.state.inflightScratch.filter((r) => r.tempSessionId !== tempSessionId);
    if (this.state.inflightScratch.length !== before) this.persistState();
  }

  private cleanupAttempt(job: ActiveJob, attempt: ActiveAttempt | undefined): Promise<void> {
    // 先清节流定时器再剥离预览：cleanup 后不允许迟到定时器再发 running 帧
    this.clearStreamPreviewTimer(attempt);
    if (job.snapshot.streamPreview !== undefined) delete job.snapshot.streamPreview;
    if (!attempt) return Promise.resolve();
    if (attempt.cleanupPromise) return attempt.cleanupPromise;
    const run = (async () => {
      await this.ready;
      attempt.unsubscribe?.();
      attempt.unsubscribe = undefined;
      const tid = attempt.tempSessionId;
      if (!tid) return;
      try {
        this.recordUsageForAttempt(job, tid, attempt.engine);
      } catch (err) {
        log.warn(SCOPE, 'record usage before destroy failed', { taskId: job.snapshot.taskId, tempSessionId: tid }, err);
      }
      try {
        attempt.cancelDispatched = true;
        await this.sessions.cancel(tid);
      } catch {
        /* ignore cancel error during teardown */
      }
      try {
        await this.sessions.delete(tid);
      } catch (err) {
        log.warn(SCOPE, 'delete temp specDistill session failed', { taskId: job.snapshot.taskId, tempSessionId: tid }, err);
      }
      attempt.tempSessionId = undefined;
      this.removeInflightScratch(tid);
    })();
    attempt.cleanupPromise = run;
    return run;
  }

  /** 清掉当前 attempt 的流式预览节流定时器（终态 / 重试 / 清理 / dispose 统一入口）。 */
  private clearStreamPreviewTimer(attempt: ActiveAttempt | undefined): void {
    if (!attempt) return;
    if (attempt.previewTimer) {
      clearTimeout(attempt.previewTimer);
      attempt.previewTimer = undefined;
    }
    attempt.previewPending = false;
  }

  /** 终态 / 重试 / 销毁：先 clearTimeout 再剥离 streamPreview。 */
  private stripStreamPreview(job: ActiveJob, attempt: ActiveAttempt | undefined = job.attempt): void {
    this.clearStreamPreviewTimer(attempt);
    if (job.snapshot.streamPreview !== undefined) delete job.snapshot.streamPreview;
  }

  /**
   * 记一拍 `text.delta`：维护 400 字尾部滚动缓冲（O(1) 常数开销）并按 120ms
   * leading + trailing 节流发射预览帧。
   */
  private noteStreamDelta(job: ActiveJob, attempt: ActiveAttempt, text: string): void {
    attempt.rawTail = `${attempt.rawTail}${text}`.slice(-STREAM_PREVIEW_RAW_TAIL_MAX);
    if (attempt.previewTimer) {
      // 窗口内：只标记待发射，由窗口末尾的 trailing 帧统一带走
      attempt.previewPending = true;
      return;
    }
    this.flushStreamPreview(job, attempt);
    const timer = setTimeout(() => {
      attempt.previewTimer = undefined;
      if (!attempt.previewPending) return;
      attempt.previewPending = false;
      this.flushStreamPreview(job, attempt);
    }, STREAM_PREVIEW_THROTTLE_MS);
    timer.unref?.();
    attempt.previewTimer = timer;
  }

  /**
   * 发射一帧预览。守卫：仅在任务仍归属本宿主、未取消、未污染时发射；
   * 清洗为空（围栏 / 分隔线 / 标题前缀）时保留上一帧有效预览，不回退闪烁到等待文案。
   */
  private flushStreamPreview(job: ActiveJob, attempt: ActiveAttempt): void {
    if (job.cancelled || this.activeByHost.get(job.snapshot.hostSessionId) !== job || attempt.contaminated) return;
    const next = formatDistillStreamPreview(attempt.rawTail);
    if (!next) return;
    if (job.snapshot.streamPreview === next) return;
    job.snapshot.streamPreview = next;
    this.emit(job);
  }

  private async runJob(
    job: ActiveJob,
    req: RaceDistillStartRequest,
    target: DistillTarget,
  ): Promise<void> {
    await this.ready;
    const lang = mainLang() === 'en' ? 'en' : 'zh';
    const transcript = await this.buildTranscriptFor(req, lang);
    job.snapshot.sourceTurnCount = transcript.turnCount;
    job.snapshot.inheritedImageCount = transcript.imageCount;
    job.snapshot.inheritedImageRefs = transcript.imageRefs?.slice(0, 200);
    const promptText = buildRaceDistillPrompt({
      mode: req.mode,
      transcriptBlock: transcript.block,
      transcriptTagName: transcript.tagName,
      userPrefix: req.userPrefix,
      previousDraft: req.previousDraft,
      userEdits: req.userEdits,
      lang,
    });
    const { engine, modelId } = target;
    let supported: readonly string[] | undefined;
    if (!req.effort && this.getSupportedEfforts) {
      try {
        supported = await this.getSupportedEfforts(engine, modelId);
      } catch {
        supported = undefined;
      }
    }
    const effort =
      req.effort ??
      (supported && supported.length > 0 ? stepDownEffort(supported, target.effort) : undefined);

    // 降档计算完成后、sessions.create() 之前：把**实际运行档位**写回快照并补发 1 帧 running
    // （异步 getSupportedEfforts 会让初始档位与真实档位存在短暂窗口，这里立即收口）
    if (effort) job.snapshot.effort = effort;
    else delete job.snapshot.effort;
    if (!job.cancelled && this.activeByHost.get(req.hostSessionId) === job) this.emit(job);

    for (const attemptIndex of [0, 1] as const) {
      if (job.cancelled || this.activeByHost.get(req.hostSessionId) !== job) return;
      const attempt: ActiveAttempt = {
        engine,
        attemptIndex,
        contaminated: false,
        cancelDispatched: false,
        textChunks: [],
        rawTail: '',
        previewPending: false,
      };
      job.attempt = attempt;
      const meta = await this.sessions.create({
        engine,
        cwd: '',
        modelId,
        effort,
        permissionMode: 'default',
        planMode: false,
        derivedKind: 'specDistill',
        scheduleAntigravitySlot: true,
        title: `specDistill:${job.snapshot.taskId}:${attemptIndex}`,
      });
      attempt.tempSessionId = meta.id;
      this.addInflightScratch(job, meta.id);

      if (job.cancelled || this.activeByHost.get(req.hostSessionId) !== job) {
        await this.cleanupAttempt(job, attempt);
        return;
      }

      // 创建成功后、发题前：把会话**真实**元数据回填快照并补发一帧 running。
      // 真实创建流程会再次解析模型（缺省回落引擎默认）、回落默认档位并按槽位能力钳位，
      // 预计算值可能与真实值不一致 —— 运行条必须展示会话真实运行值，且后续 prompt 用同一真实档位。
      const actualModelId = typeof meta.modelId === 'string' ? meta.modelId.trim() : '';
      const actualEffort = typeof meta.effort === 'string' ? meta.effort.trim() : '';
      if (meta.engine) job.snapshot.engine = meta.engine;
      if (actualModelId) job.snapshot.modelId = actualModelId;
      else delete job.snapshot.modelId;
      if (actualEffort) job.snapshot.effort = actualEffort;
      else delete job.snapshot.effort;
      this.emit(job);

      const donePromise = new Promise<void>((resolveDone) => {
        attempt.resolveDone = resolveDone;
      });
      const triggerContamination = (reason: string): void => {
        if (attempt.contaminated) return;
        attempt.contaminated = true;
        log.warn(SCOPE, 'L2 contamination detected in specDistill session; aborting attempt', {
          taskId: job.snapshot.taskId,
          tempSessionId: meta.id,
          attemptIndex,
          reason,
        });
        // 严禁在适配器 emitLocal 栈内同步 cancel/delete：经 queueMicrotask 退出状态切换栈并主动 cancel 解除阻塞 prompt
        queueMicrotask(() => {
          if (!attempt.cancelDispatched) {
            attempt.cancelDispatched = true;
            void this.sessions.cancel(meta.id).catch(() => undefined);
          }
          attempt.resolveDone?.();
        });
      };

      attempt.unsubscribe = this.sessions.subscribe(meta.id, (ev: EngineEvent) => {
        if (ev.type === 'permission.request') {
          triggerContamination('permission.request');
          return;
        }
        if (ev.type === 'tool.upsert' && ev.toolKind !== 'compact') {
          triggerContamination(`tool.upsert:${ev.toolKind}`);
          return;
        }
        if (ev.type === 'text.delta' && typeof ev.text === 'string') {
          if (attempt.contaminated) return;
          attempt.textChunks.push(ev.text);
          this.noteStreamDelta(job, attempt, ev.text);
          return;
        }
        if (ev.type === 'error' && typeof ev.message === 'string' && ev.message.trim()) {
          attempt.errorMessage = ev.message.trim();
          return;
        }
        if (ev.type === 'turn.ended') {
          if (ev.stopReason === 'error' && !attempt.errorMessage) {
            attempt.errorMessage = 'distill_turn_failed';
          } else if (ev.stopReason === 'cancelled' && !attempt.contaminated && !job.cancelled && !attempt.errorMessage) {
            attempt.errorMessage = 'distill_turn_cancelled';
          }
          this.recordUsageForAttempt(job, meta.id, engine);
          attempt.resolveDone?.();
        }
      });

      const attemptTimer =
        this.attemptTimeoutMs > 0
          ? setTimeout(() => {
              if (!attempt.contaminated && !job.cancelled && !attempt.errorMessage) {
                attempt.errorMessage = 'distill_attempt_timeout';
              }
              if (!attempt.cancelDispatched) {
                attempt.cancelDispatched = true;
                void this.sessions.cancel(meta.id).catch(() => undefined);
              }
              attempt.resolveDone?.();
            }, this.attemptTimeoutMs)
          : undefined;
      attemptTimer?.unref?.();

      try {
        const promptPromise = this.sessions
          // 用创建后的真实档位发题（与运行条展示同源；无档位时交回会话自身默认）
          .prompt(meta.id, promptText, undefined, actualEffort || undefined)
          .then(() => undefined)
          .catch((err) => {
            if (!attempt.contaminated && !job.cancelled && !attempt.errorMessage) {
              attempt.errorMessage = err instanceof Error ? err.message : String(err);
            }
            attempt.resolveDone?.();
          });
        await Promise.race([donePromise, promptPromise.then(() => donePromise)]);
      } finally {
        if (attemptTimer) clearTimeout(attemptTimer);
        // 先补账再销毁（保障 L2 首次尝试与异常路径用量 100% 守恒）
        const fallbackText =
          !attempt.contaminated && attempt.textChunks.length === 0
            ? this.extractLastAssistantText(meta.id)
            : '';
        if (fallbackText) attempt.textChunks.push(fallbackText);
        await this.cleanupAttempt(job, attempt);
      }

      if (job.cancelled || this.activeByHost.get(req.hostSessionId) !== job) return;
      if (attempt.contaminated) {
        if (attemptIndex === 0) {
          // L2 重试：rawTail / 节流器随新 attempt 重建，旧预览立即清零并补发一帧 running
          this.stripStreamPreview(job, attempt);
          if (!job.cancelled && this.activeByHost.get(req.hostSessionId) === job) this.emit(job);
          continue;
        }
        job.snapshot.status = 'contaminated';
        job.snapshot.warnings = ['contaminated_retry_exhausted'];
        job.snapshot.endedAt = this.now();
        this.activeByHost.delete(req.hostSessionId);
        this.emit(job);
        return;
      }

      if (attempt.errorMessage) {
        job.snapshot.status = 'error';
        job.snapshot.error = attempt.errorMessage;
        job.snapshot.endedAt = this.now();
        this.activeByHost.delete(req.hostSessionId);
        this.emit(job);
        return;
      }

      const raw = attempt.textChunks.join('');
      const norm = normalizeDistilledSpec(raw, lang);
      if (!norm.validHeading || !norm.spec.trim()) {
        job.snapshot.status = 'error';
        job.snapshot.spec = null;
        job.snapshot.error = 'distill_empty_output';
        job.snapshot.endedAt = this.now();
        this.activeByHost.delete(req.hostSessionId);
        this.emit(job);
        return;
      }
      // 字节硬上限：避免单条 `race.distill` done 事件突破远端 128KiB 单事件上限而清空整个回放环。
      const specJsonBytes = Buffer.byteLength(JSON.stringify(norm.spec), 'utf8');
      if (specJsonBytes > 96 * 1024) {
        job.snapshot.status = 'error';
        job.snapshot.spec = null;
        job.snapshot.error = 'distill_output_too_large';
        job.snapshot.endedAt = this.now();
        this.activeByHost.delete(req.hostSessionId);
        this.emit(job);
        return;
      }
      job.snapshot.status = 'done';
      job.snapshot.spec = norm.spec;
      job.snapshot.specHash = norm.specHash;
      job.snapshot.pendingConfirmCount = norm.pendingCount;
      job.snapshot.warnings = norm.warnings.length > 0 ? norm.warnings : undefined;
      job.snapshot.endedAt = this.now();
      this.activeByHost.delete(req.hostSessionId);
      this.emit(job);
      return;
    }
  }

  private extractLastAssistantText(sessionId: string): string {
    const msgs = this.sessions.getMessages(sessionId);
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const m = msgs[i];
      if (m?.kind === 'text' && m.text.trim()) return m.text;
    }
    return '';
  }
}
