/**
 * ShadowGit Observability Layer — 可观测性基础设施
 *
 * 职责：**零侵入**记录影子 git 所有关键事件的完整上下文，支持：
 *   - Trace 链路追踪（traceId 贯穿 snapshot → gc → diff）
 *   - Metrics 指标收集（性能、错误率、容量）
 *   - Structured Logging（JSONL，便于外部查询分析）
 *
 * 架构原则：
 *   1. Core Domain (shadowGit.ts) **只发布事件**，不写日志
 *   2. Observer 层**订阅事件**并路由到不同出口（文件/内存/远程）
 *   3. 高内聚：所有影子 git 相关observability 逻辑集中在此
 *   4. 低耦合：通过 EventEmitter 解耦，可随时替换观察者实现
 */

import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { app } from 'electron';
import type { ShadowRefusal } from '@shared/types';
import { log } from '../log/logger';

// ------------------------------------------------------------ Types

/** Trace ID 生成器（16 字符短 ID，便于日志 grep）。 */
export function generateTraceId(): string {
  return createHash('md5').update(`${Date.now()}-${Math.random()}`).digest('hex').slice(0, 16);
}

/** Event 基类：所有影子 git 事件都从此派生。 */
interface ShadowGitEvent {
  timestamp: number;
  traceId: string;
  root: string;
  scope: 'snapshot' | 'diff' | 'gc' | 'refuse' | 'heal' | 'maintain' | 'ledger' | 'verify' | 'metrics';
  phase: string; // init/ensure/snapshot/diffStat/gc/refuse/heal/ledger/verify/metrics 等
  status: 'start' | 'success' | 'error' | 'warn';
  /** 耗时（毫秒）：各变体共用，故放基类 —— 事件总线要按 phase 统计耗时。 */
  durationMs?: number;
  /** 触发该操作的会话 ID（若调用方能确定），用于故障归因。 */
  sessionId?: string;
  /** 触发该操作的上层调用点标签（如 onTurnStart / worktreeRebind / revert）。 */
  caller?: string;
}

/** Snapshot 事件。 */
interface SnapshotEvent extends ShadowGitEvent {
  scope: 'snapshot';
  phase: 'init' | 'assess' | 'add' | 'writeTree' | 'checkSize';
  hash?: string;
  files?: number;
  bytes?: number;
  error?: string;
}

/** Diff 事件。 */
interface DiffEvent extends ShadowGitEvent {
  scope: 'diff';
  phase: 'diffStat' | 'diffNames' | 'diffRaw' | 'diffNumstat' | 'diffPatch' | 'show' | 'merge3' | 'revert';
  baselineHash?: string;
  paths?: number;
  resultsCount?: number;
  ok?: boolean;
  error?: string;
  durationMs?: number;
}

/** GC 事件。 */
interface GcEvent extends ShadowGitEvent {
  scope: 'gc';
  phase: 'main' | 'projectRefs' | 'createRefs' | 'prune' | 'finish';
  keptRefs?: number;
  beforeBytes?: number;
  afterBytes?: number;
  /** 本轮未保活的 hash 样本（已带原因后缀，形如 `abc12345... (non-existent)`）。 */
  skippedHashes?: string[];
  /** 未保活总数（`skippedHashes` 只带前 N 条样本）。 */
  skippedCount?: number;
  reason?: string;
  freeBytes?: number;
  requiredBytes?: number;
  indexCleared?: boolean;
  skippedUnchanged?: boolean;
  error?: string;
  durationMs?: number;
}

/** Refusal 事件。 */
interface RefuseEvent extends ShadowGitEvent {
  scope: 'refuse';
  phase: 'ensure' | 'assess' | 'add';
  reason: ShadowRefusal['reason'];
  files?: number;
  bytes?: number;
  destroyed?: boolean;
}

/** Heal 事件（baseline 自愈）。 */
interface HealEvent extends ShadowGitEvent {
  scope: 'heal';
  phase: 'detect' | 'reset';
  staleBaseline?: string;
  newBaseline?: string;
  error?: string;
}

/** Maintain 事件（周期性维护）。 */
interface MaintainEvent extends ShadowGitEvent {
  scope: 'maintain';
  phase: 'startup' | 'clean' | 'gc' | 'prune-archived' | 'destroy-repo';
  sessionIdsCount?: number;
  sessionCatalogReady?: boolean;
  orphanRemovalEnabled?: boolean;
  reposProcessed?: number;
  failedRepos?: number;
  skippedLowDiskRepos?: number;
  skippedBusyRepos?: number;
  deadWorktreeRoots?: number;
  removedRepos?: number;
  removedTmpPacks?: number;
  removedRepoNames?: string[];
  freedBytes?: number;
  reason?: 'session-catalog-not-ready' | 'all-repos-failed' | 'partial-gc-failed' | 'skipped-busy';
  error?: string;
  durationMs?: number;
}

/** 台账读写异常事件（解析损坏保留备份 / 原子写失败）。 */
interface LedgerEvent extends ShadowGitEvent {
  scope: 'ledger';
  phase: 'load' | 'persist';
  backup?: string;
  error?: string;
}

/** 回合末 E2 回执链路核验汇总事件。 */
interface VerifyEvent extends ShadowGitEvent {
  scope: 'verify';
  phase: 'turnScan';
  verifiedCount?: number;
  mismatchCount?: number;
  unknownCount?: number;
  unknownByReason?: Record<string, number>;
}

/** 周期性全局指标快照事件（补齐 `<2000ms` 快速 diff 的全局分母）。 */
interface MetricsEvent extends ShadowGitEvent {
  scope: 'metrics';
  phase: 'summary';
  periodMs?: number;
  totalOps?: number;
  okOps?: number;
  errorOps?: number;
  diffTotalOps?: number;
  diffOkOps?: number;
  diffErrorOps?: number;
  diffSlowOps?: number;
  errorsByPhase?: Record<string, number>;
}

/** Union type. */
export type ShadowGitAllEvent =
  | SnapshotEvent
  | DiffEvent
  | GcEvent
  | RefuseEvent
  | HealEvent
  | MaintainEvent
  | LedgerEvent
  | VerifyEvent
  | MetricsEvent;

/** 指标聚合形态。 */
interface ShadowGitMetrics {
  totalOperations: number;
  okOps: number;
  errorOps: number;
  diffTotalOps: number;
  diffOkOps: number;
  diffErrorOps: number;
  diffSlowOps: number;
  errorsByPhase: Map<string, number>;
  durationsByPhase: Map<string, number[]>;
  gcKeptRefsTotal: number;
  refusedRootsCount: number;
  healedBaselinesCount: number;
}

// ------------------------------------------------------------ EventHub

/** 逐 phase 耗时样本上限：长驻进程里无界 push 就是内存泄漏，统计只需近窗分位。 */
const DURATION_SAMPLES_MAX = 200;
/** 高频 `diff` 成功样本的落盘门槛：低于该耗时只进指标不写盘（防日志洪水）。 */
export const SLOW_DIFF_MS = 2000;
/** `skippedHashes` 单行落盘上限：只留前 N 条样本，计数另用 `skippedCount` 表达。 */
const SKIPPED_HASH_SAMPLES_MAX = 20;

/** 全局事件总线：ShadowGit 实例抛出事件到这里，观察者订阅消费。
 *
 * 单例模式：确保同一进程内所有影子 git 操作的事件不丢失。
 */
class EventHub extends EventEmitter {
  private metrics: ShadowGitMetrics = {
    totalOperations: 0,
    okOps: 0,
    errorOps: 0,
    diffTotalOps: 0,
    diffOkOps: 0,
    diffErrorOps: 0,
    diffSlowOps: 0,
    errorsByPhase: new Map(),
    durationsByPhase: new Map(),
    gcKeptRefsTotal: 0,
    refusedRootsCount: 0,
    healedBaselinesCount: 0,
  };

  private watermark = {
    at: Date.now(),
    okOps: 0,
    errorOps: 0,
    diffTotalOps: 0,
    diffOkOps: 0,
    diffErrorOps: 0,
    diffSlowOps: 0,
    errorsByPhase: new Map<string, number>(),
  };

  constructor() {
    super();
    this.setMaxListeners(200); // 影子 git 事件可能很多
  }

  emitEvent(event: ShadowGitAllEvent): void {
    // metrics 快照事件本身不计入操作分母，避免空转期自举写盘。
    if (event.scope === 'metrics') {
      super.emit('shadow-git-event', event);
      return;
    }

    this.metrics.totalOperations++;

    const isError = event.status === 'error' || (event.scope === 'diff' && event.ok === false);
    if (event.status !== 'start') {
      if (isError) {
        this.metrics.errorOps++;
        const count = this.metrics.errorsByPhase.get(event.phase) ?? 0;
        this.metrics.errorsByPhase.set(event.phase, count + 1);
      } else if (event.status === 'success') {
        this.metrics.okOps++;
      }

      if (event.scope === 'diff') {
        this.metrics.diffTotalOps++;
        if (isError) this.metrics.diffErrorOps++;
        else this.metrics.diffOkOps++;
        if ((event.durationMs ?? 0) >= SLOW_DIFF_MS) this.metrics.diffSlowOps++;
      }
    }

    // 统计耗时（只保留近窗样本：长驻进程里无界累积即内存泄漏）
    if (event.durationMs !== undefined) {
      const arr = this.metrics.durationsByPhase.get(event.phase) ?? [];
      arr.push(event.durationMs);
      if (arr.length > DURATION_SAMPLES_MAX) arr.splice(0, arr.length - DURATION_SAMPLES_MAX);
      this.metrics.durationsByPhase.set(event.phase, arr);
    }

    // GC 特有统计
    if (event.scope === 'gc' && event.phase === 'finish' && event.keptRefs !== undefined) {
      this.metrics.gcKeptRefsTotal += event.keptRefs;
    }

    // Refusal 统计
    if (event.scope === 'refuse') {
      this.metrics.refusedRootsCount++;
    }

    // Heal 统计
    if (event.scope === 'heal') {
      this.metrics.healedBaselinesCount++;
    }

    // 发布事件（供观察者订阅）
    super.emit('shadow-git-event', event);
  }

  /** 采样上一统计窗以来的操作增量快照；若无操作且未强制，返回 null。 */
  consumeMetricsSnapshot(now = Date.now(), opts?: { force?: boolean }): MetricsEvent | null {
    const okOps = this.metrics.okOps - this.watermark.okOps;
    const errorOps = this.metrics.errorOps - this.watermark.errorOps;
    const diffTotalOps = this.metrics.diffTotalOps - this.watermark.diffTotalOps;
    const diffOkOps = this.metrics.diffOkOps - this.watermark.diffOkOps;
    const diffErrorOps = this.metrics.diffErrorOps - this.watermark.diffErrorOps;
    const diffSlowOps = this.metrics.diffSlowOps - this.watermark.diffSlowOps;
    const totalOps = okOps + errorOps;

    if (totalOps === 0 && diffTotalOps === 0 && !opts?.force) {
      return null;
    }

    const errorsByPhase: Record<string, number> = {};
    for (const [phase, totalCount] of this.metrics.errorsByPhase.entries()) {
      const delta = totalCount - (this.watermark.errorsByPhase.get(phase) ?? 0);
      if (delta > 0) errorsByPhase[phase] = delta;
    }

    const periodMs = Math.max(0, now - this.watermark.at);
    this.watermark = {
      at: now,
      okOps: this.metrics.okOps,
      errorOps: this.metrics.errorOps,
      diffTotalOps: this.metrics.diffTotalOps,
      diffOkOps: this.metrics.diffOkOps,
      diffErrorOps: this.metrics.diffErrorOps,
      diffSlowOps: this.metrics.diffSlowOps,
      errorsByPhase: new Map(this.metrics.errorsByPhase),
    };

    return {
      timestamp: now,
      traceId: generateTraceId(),
      root: '',
      scope: 'metrics',
      phase: 'summary',
      status: errorOps > 0 ? 'warn' : 'success',
      periodMs,
      totalOps,
      okOps,
      errorOps,
      diffTotalOps,
      diffOkOps,
      diffErrorOps,
      diffSlowOps,
      ...(Object.keys(errorsByPhase).length > 0 ? { errorsByPhase } : {}),
    };
  }

  getMetrics(): ShadowGitMetrics {
    return { ...this.metrics };
  }
}

const eventHub = new EventHub();

// ------------------------------------------------------------ Loggers

/** JSONL 行内保留的明细字段白名单。
 *
 *  **为什么必须白名单**：旧实现用 `...(event.hash || event.durationMs || event.error || {})`
 *  展开 —— 字符串被当成字符索引摊平（`{"0":"a","1":"b",…}`）、数字展开成空对象，
 *  于是 `keptRefs` / `skippedHashes` / `durationMs` / `error` 全部丢失且污染行结构，
 *  诊断脚本读到的恒为空。显式白名单让「落盘字段 = 事件变体上真实存在的字段」可核对。 */
const LOG_DETAIL_FIELDS = [
  'durationMs',
  'sessionId',
  'caller',
  'hash',
  'files',
  'bytes',
  'baselineHash',
  'paths',
  'resultsCount',
  'ok',
  'keptRefs',
  'beforeBytes',
  'afterBytes',
  'skippedHashes',
  'skippedCount',
  'freeBytes',
  'requiredBytes',
  'indexCleared',
  'skippedUnchanged',
  'reason',
  'destroyed',
  'staleBaseline',
  'newBaseline',
  'sessionIdsCount',
  'sessionCatalogReady',
  'orphanRemovalEnabled',
  'reposProcessed',
  'failedRepos',
  'skippedLowDiskRepos',
  'skippedBusyRepos',
  'deadWorktreeRoots',
  'removedRepos',
  'removedTmpPacks',
  'removedRepoNames',
  'freedBytes',
  'backup',
  'verifiedCount',
  'mismatchCount',
  'unknownCount',
  'unknownByReason',
  'periodMs',
  'totalOps',
  'okOps',
  'errorOps',
  'diffTotalOps',
  'diffOkOps',
  'diffErrorOps',
  'diffSlowOps',
  'errorsByPhase',
  'error',
] as const;

/** root 只落 basename（日志不暴露用户目录结构）。 */
function rootLabel(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, '');
  if (!trimmed) return '';
  return trimmed.split(/[\\/]/).pop() ?? '';
}

/**
 * JSONL 日志写入器：按天切分文件，结构化输出。
 *
 * 日志路径：userData/logs/shadow-git-YYYY-MM-DD.jsonl
 *
 * **惰性取路径**：模块顶层**不得**触碰 `app.getPath` —— 单测/探针环境里的 electron
 * 替身没有 `app`，构造期取路径会让 `import shadowGitGuard` 直接抛错（整包 suite 变红）；
 * 真实进程里也可能早于 app ready。路径与目录均在首次写盘时解，取不到就**永久降级
 * 为不落盘**：可观测性永不得反过来拖垮影子 git。
 */
class JsonlLogger {
  private logDir: string | null = null;
  private currentFile = '';
  private currentDate = '';
  private disabled = false;

  private rotate(): boolean {
    if (this.disabled) return false;
    if (!this.logDir) {
      try {
        this.logDir = join(app.getPath('userData'), 'logs');
      } catch {
        this.disabled = true;
        return false;
      }
    }
    const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    if (date === this.currentDate) return true;
    this.currentDate = date;
    this.currentFile = join(this.logDir, `shadow-git-${date}.jsonl`);
    // 目录必须**同步**建好：旧实现走 `import('node:fs').then(...)`（异步且不 await），
    // 紧随其后的 appendFile 有机会先跑 → 首日首条日志 ENOENT 静默丢失。
    try {
      mkdirSync(this.logDir, { recursive: true });
    } catch {
      this.disabled = true;
      return false;
    }
    return true;
  }

  async write(event: ShadowGitAllEvent): Promise<void> {
    if (!shouldPersistShadowLog(event)) return;
    if (!this.rotate()) return;
    await appendFile(this.currentFile, JSON.stringify(projectShadowLogLine(event)) + '\n');
  }
}

/** 事件 → 单行对象（ts/traceId/root/scope/phase/status + 白名单明细）。
 *
 *  纯函数、不碰磁盘：落盘格式的唯一真源，单测直接钉住「明细字段不得丢、不得被摊平成字符索引」。 */
export function projectShadowLogLine(event: ShadowGitAllEvent): Record<string, unknown> {
  const line: Record<string, unknown> = {
    ts: event.timestamp,
    traceId: event.traceId,
    root: rootLabel(event.root),
    scope: event.scope,
    phase: event.phase,
    status: event.status,
  };
  const bag = event as unknown as Record<string, unknown>;
  for (const key of LOG_DETAIL_FIELDS) {
    const value = bag[key];
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      if (value.length === 0) continue;
      line[key] = value.slice(0, SKIPPED_HASH_SAMPLES_MAX);
      continue;
    }
    if (typeof value === 'object' && Object.keys(value as Record<string, unknown>).length === 0) {
      continue;
    }
    line[key] = value;
  }
  return line;
}

/** 是否落盘。高频 `diff` 的 start / 快速成功只进指标：全量落盘会把日志写成洪水。 */
export function shouldPersistShadowLog(event: ShadowGitAllEvent): boolean {
  if (event.scope !== 'diff') return true;
  const slow = (event.durationMs ?? 0) >= SLOW_DIFF_MS;
  const suspicious = event.status === 'error' || event.status === 'warn' || (event as DiffEvent).ok === false;
  return slow || suspicious;
}

const jsonlLogger = new JsonlLogger();

/**
 * 性能监控器：收集并定期输出汇总报告。
 */
class PerformanceMonitor {
  private readonly reportIntervalMs = 5 * 60 * 1000; // 每 5 分钟输出一次
  private lastReportAt = Date.now();

  constructor(private readonly eventHub: EventHub) {
    // unref：监控定时器不得单独把主进程钉住（Electron 退出时不留僵尸计时器）。
    setInterval(() => this.report(), this.reportIntervalMs).unref();
  }

  private report(): void {
    const metrics = this.eventHub.getMetrics();
    const now = Date.now();

    log.info('shadow-git', 'performance summary', {
      periodMs: now - this.lastReportAt,
      totalOps: metrics.totalOperations,
      okOps: metrics.okOps,
      errorOps: metrics.errorOps,
      diffTotalOps: metrics.diffTotalOps,
      diffErrorOps: metrics.diffErrorOps,
      errorCount: Array.from(metrics.errorsByPhase.entries()).map(([phase, count]) => `${phase}:${count}`),
      gcKeptRefs: metrics.gcKeptRefsTotal,
      refusedRoots: metrics.refusedRootsCount,
      healedBaselines: metrics.healedBaselinesCount,
    });

    emitShadowMetricsReport(now);
    this.lastReportAt = now;
  }
}

/** 立即输出并广播上一窗口的影子 git 全局操作计数（供周期监控与单测使用）。 */
export function emitShadowMetricsReport(now = Date.now(), opts?: { force?: boolean }): MetricsEvent | null {
  const snapshot = eventHub.consumeMetricsSnapshot(now, opts);
  if (!snapshot) return null;
  shadowEventBus.emitEvent(snapshot);
  return snapshot;
}

// ------------------------------------------------------------ Public API

/** 全局事件总线实例。 */
export const shadowEventBus = eventHub;

/** 获取性能指标。 */
export function getShadowMetrics() {
  return eventHub.getMetrics();
}

/** 已订阅标志（enableObservability 幂等闸）。 */
let enabled = false;

/** 启动可观测性监听：自动写 JSONL + 性能报告。
 *
 * 幂等：重复调用只生效一次 —— 否则同一事件会被订阅两次、写两行重复日志。
 */
export function enableObservability(): void {
  if (enabled) return;
  enabled = true;

  // 订阅 JSONL 日志
  shadowEventBus.on('shadow-git-event', (event) => {
    jsonlLogger.write(event).catch((err) => {
      log.warn('shadow-git', 'failed to write JSONL log', undefined, err);
    });
  });

  // 启动性能监控
  new PerformanceMonitor(shadowEventBus);
}

/** 为给定操作生成 traceId 并包装异步函数（自动记录 start/finish/error）。
 *
 * `fn` 会拿到本次的 `traceId`：包装器内部的**细粒度事件**（如 gc 的
 * projectRefs / createRefs / prune 分段）必须用它，才能与 start/finish 串成一条链。
 * 旧签名不回传 traceId，内部分段只能填 `traceId: ''` —— 看似有链路、实则串不起来。
 */
export function withTracing<T>(
  root: string,
  scope: ShadowGitEvent['scope'],
  phase: string,
  fn: (traceId: string) => Promise<T>,
  ctx?: { sessionId?: string; caller?: string },
): Promise<T> {
  const traceId = generateTraceId();
  const startTime = Date.now();
  const ctxFields = {
    ...(ctx?.sessionId ? { sessionId: ctx.sessionId } : {}),
    ...(ctx?.caller ? { caller: ctx.caller } : {}),
  };

  // withTracing 是通用包装：scope/phase 的合法配对由调用点保证，事件变体的收窄
  // 类型只约束「谁消费」，故这里按总事件类型断言一次（变体消费者仍按收窄类型解析）。
  // 发送 start 事件
  shadowEventBus.emitEvent({
    timestamp: startTime,
    traceId,
    root,
    scope,
    phase,
    status: 'start',
    ...ctxFields,
  } as ShadowGitAllEvent);

  return fn(traceId)
    .then((result) => {
      const duration = Date.now() - startTime;
      shadowEventBus.emitEvent({
        timestamp: Date.now(),
        traceId,
        root,
        scope,
        phase,
        status: 'success',
        durationMs: duration,
        ...ctxFields,
      } as ShadowGitAllEvent);
      return result;
    })
    .catch((error) => {
      shadowEventBus.emitEvent({
        timestamp: Date.now(),
        traceId,
        root,
        scope,
        phase,
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
        durationMs: Date.now() - startTime,
        ...ctxFields,
      } as ShadowGitAllEvent);
      throw error;
    });
}
