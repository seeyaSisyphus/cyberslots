import { app } from 'electron';
import { eventLoopUtilization, monitorEventLoopDelay } from 'node:perf_hooks';
import v8 from 'node:v8';

import {
  mbFromBytes,
  PERF_BUDGETS,
  PERF_MAIN_SAMPLE_MS,
  PERF_THROTTLE_MS,
  PERF_WINDOW_MS,
  perfLoggingEnabled,
} from '@shared/perfBudgets';
import { PerfWindow, perfNow } from '@shared/perfWindow';
import { cutText } from '@shared/text';
import { log } from '../log/logger';
import { managedRuntimeStats, registerManagedInterval, type ManagedIntervalHandle } from './managedRuntime';
import { PROCESS_MEMORY_WARN_MB } from './memoryPressureRelief';

export const STALL_ATTRIBUTION_LAG_MS = 500;
const MAX_ACTIVITY_KEYS = 32;
const MAX_ACTIVITY_TOP = 5;
const MAX_ACTIVITY_LABEL_LEN = 64;

export interface MainActivitySummary {
  total: number;
  other?: number;
  last: string;
  lastAt: number;
  top: Array<{ kind: string; count: number }>;
}

const activityCounts = new Map<string, number>();
let activityOtherCount = 0;
let activityTotalCount = 0;
let lastActivityKind = '';
let lastActivityAt = 0;

/**
 * 极轻量、有界的卡顿归因计数器（热路径命中既有键时零分配；键数封顶 32，溢出并入 other）。
 * 典型标签：`ipc:<channel>`、`cdp:Network`、`cdp:Console`、`git`。
 */
export function noteMainActivity(kind: string, ts = Date.now()): void {
  if (!perfLoggingEnabled() || !kind) return;
  const key = kind.length > MAX_ACTIVITY_LABEL_LEN ? cutText(kind, MAX_ACTIVITY_LABEL_LEN) : kind;
  lastActivityKind = key;
  lastActivityAt = ts;
  activityTotalCount += 1;
  const existing = activityCounts.get(key);
  if (existing !== undefined) {
    activityCounts.set(key, existing + 1);
  } else if (activityCounts.size < MAX_ACTIVITY_KEYS) {
    activityCounts.set(key, 1);
  } else {
    activityOtherCount += 1;
  }
}

export function resetMainActivity(): void {
  activityCounts.clear();
  activityOtherCount = 0;
  activityTotalCount = 0;
  lastActivityKind = '';
  lastActivityAt = 0;
}

function takeActivitySummary(): MainActivitySummary | undefined {
  if (activityTotalCount === 0) return undefined;
  const top = [...activityCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_ACTIVITY_TOP)
    .map(([kind, count]) => ({ kind, count }));
  const summary: MainActivitySummary = {
    total: activityTotalCount,
    ...(activityOtherCount > 0 ? { other: activityOtherCount } : {}),
    last: lastActivityKind,
    lastAt: lastActivityAt,
    top,
  };
  resetMainActivity();
  return summary;
}

export interface AppProcessMetric {
  pid: number;
  type: string;
  cpu?: { percentCPUUsage?: number };
  memory?: { workingSetSize?: number };
}

export interface MainPerfSample {
  heapUsedMb: number;
  oldSpaceMb: number;
  largeObjectMb: number;
  processCount: number;
  processByType: Record<string, number>;
  processCpuPercent: number;
  processMemoryMb: number;
}

export interface EventLoopReading {
  p95Ms: number;
  maxMs: number;
  elu: number;
  /** Electron 主进程以 UV_RUN_NOWAIT 嵌入 libuv 时 eventLoopUtilization() 恒返全 0（未采集有效值）。 */
  eluUnavailable?: boolean;
}

export type PerfPressure = {
  kind: 'memory pressure' | 'process bloat';
  sample: MainPerfSample;
};

interface MainPerfMonitorDeps {
  now?: () => number;
  sample?: () => MainPerfSample;
  eventLoop?: () => EventLoopReading;
  logger?: Pick<typeof log, 'info' | 'warn'>;
  onPressure?: (pressure: PerfPressure) => void;
}

export function collectMainPerfSample(metrics: AppProcessMetric[] = app.getAppMetrics()): MainPerfSample {
  const memory = process.memoryUsage();
  const spaces = v8.getHeapSpaceStatistics();
  const spaceMb = (name: string): number => mbFromBytes(spaces.find((space) => space.space_name === name)?.space_used_size ?? 0);
  const processByType: Record<string, number> = {};
  let processCpuPercent = 0;
  let processMemoryKb = 0;
  for (const metric of metrics) {
    processByType[metric.type] = (processByType[metric.type] ?? 0) + 1;
    processCpuPercent += Math.max(0, metric.cpu?.percentCPUUsage ?? 0);
    processMemoryKb += Math.max(0, metric.memory?.workingSetSize ?? 0);
  }
  return {
    heapUsedMb: mbFromBytes(memory.heapUsed),
    oldSpaceMb: spaceMb('old_space'),
    largeObjectMb: spaceMb('large_object_space'),
    processCount: metrics.length,
    processByType,
    processCpuPercent: Math.round(processCpuPercent * 10) / 10,
    processMemoryMb: Math.round((processMemoryKb / 1024) * 10) / 10,
  };
}

export class MainPerfMonitor {
  private readonly now: () => number;
  private readonly sample: () => MainPerfSample;
  private readonly readEventLoop: () => EventLoopReading;
  private readonly logger: Pick<typeof log, 'info' | 'warn'>;
  private readonly onPressure?: (pressure: PerfPressure) => void;
  private timer?: ManagedIntervalHandle;
  private histogram?: ReturnType<typeof monitorEventLoopDelay>;
  private previousElu?: ReturnType<typeof eventLoopUtilization>;
  private lagP95 = new PerfWindow(0);
  private lagMax = new PerfWindow(0);
  private lastWindowAt?: number;
  private lastEventWarnAt = Number.NEGATIVE_INFINITY;
  private lastMemoryWarnAt = Number.NEGATIVE_INFINITY;
  private lastProcessWarnAt = Number.NEGATIVE_INFINITY;
  private heapHistory: Array<{ at: number; heapUsedMb: number }> = [];
  private lastSampleAt?: number;
  private latestSample?: MainPerfSample;
  private latestEventLoop?: EventLoopReading;

  constructor(deps: MainPerfMonitorDeps = {}) {
    this.now = deps.now ?? perfNow;
    this.sample = deps.sample ?? (() => collectMainPerfSample());
    this.logger = deps.logger ?? log;
    this.onPressure = deps.onPressure;
    if (deps.eventLoop) {
      this.readEventLoop = deps.eventLoop;
    } else {
      this.histogram = monitorEventLoopDelay({ resolution: 20 });
      this.readEventLoop = () => {
        const histogram = this.histogram!;
        const current = eventLoopUtilization();
        const hadPrevious = this.previousElu !== undefined;
        const elu = hadPrevious ? eventLoopUtilization(this.previousElu!) : current;
        this.previousElu = current;
        // 首次同步采样尚无 poll 周期，普通 Node 也会返全 0；须跨过至少一轮间隔再判不可用。
        const eluUnavailable = hadPrevious && current.idle === 0 && current.active === 0 && current.utilization === 0;
        const reading: EventLoopReading = {
          p95Ms: Math.max(0, histogram.percentile(95) / 1e6),
          maxMs: Math.max(0, histogram.max / 1e6),
          elu: Math.max(0, Math.min(1, elu.utilization)),
          ...(eluUnavailable ? { eluUnavailable: true } : {}),
        };
        histogram.reset();
        return reading;
      };
    }
  }

  start(): void {
    if (this.timer || !perfLoggingEnabled()) return;
    this.histogram?.enable();
    this.sampleOnce();
    this.timer = registerManagedInterval('main-perf-monitor', PERF_MAIN_SAMPLE_MS, () => this.sampleOnce());
  }

  stop(): void {
    this.timer?.stop();
    this.timer = undefined;
    this.histogram?.disable();
  }

  sampleOnce(now = this.now()): void {
    if (!perfLoggingEnabled()) return;
    const observationGap = this.lastSampleAt !== undefined &&
      (now < this.lastSampleAt || now - this.lastSampleAt > PERF_MAIN_SAMPLE_MS * 3);
    if (observationGap) {
      this.heapHistory = [];
      this.lagP95 = new PerfWindow(0, PERF_WINDOW_MS, now);
      this.lagMax = new PerfWindow(0, PERF_WINDOW_MS, now);
      this.lastWindowAt = now;
    }
    this.lastSampleAt = now;
    this.lastWindowAt ??= now;
    const sample = this.sample();
    const eventLoop = this.readEventLoop();
    this.latestSample = sample;
    this.latestEventLoop = eventLoop;
    this.lagP95.observe(eventLoop.p95Ms, now);
    this.lagMax.observe(eventLoop.maxMs, now);
    this.heapHistory.push({ at: now, heapUsedMb: sample.heapUsedMb });
    if (this.heapHistory.length > PERF_BUDGETS['main.heapUsed'].growthSamples) this.heapHistory.shift();

    if (!observationGap && (
      eventLoop.maxMs >= PERF_BUDGETS['main.eventLoopLag'].maxWarnMs ||
      eventLoop.p95Ms >= PERF_BUDGETS['main.eventLoopLag'].warnMs ||
      (!eventLoop.eluUnavailable && eventLoop.elu >= PERF_BUDGETS['main.eventLoopLag'].eluWarn)
    )) {
      if (now - this.lastEventWarnAt >= PERF_THROTTLE_MS.mainEventLoop) {
        this.lastEventWarnAt = now;
        const activity = eventLoop.maxMs >= STALL_ATTRIBUTION_LAG_MS ? takeActivitySummary() : undefined;
        this.logger.warn('perf.main', 'event loop stall', {
          maxLagMs: round(eventLoop.maxMs),
          p95LagMs: round(eventLoop.p95Ms),
          elu: round(eventLoop.elu),
          ...(eventLoop.eluUnavailable ? { eluUnavailable: true } : {}),
          ...(activity ? { activity } : {}),
        });
      }
    }
    if (activityTotalCount > 0) resetMainActivity();

    const heapBudget = PERF_BUDGETS['main.heapUsed'];
    const firstHeap = this.heapHistory[0];
    const growthMb = firstHeap && this.heapHistory.length === heapBudget.growthSamples ? sample.heapUsedMb - firstHeap.heapUsedMb : 0;
    const monotonicGrowth = this.heapHistory.every((entry, index, list) => index === 0 || entry.heapUsedMb > list[index - 1]!.heapUsedMb);
    const memoryPressure =
      sample.heapUsedMb >= heapBudget.warnMb ||
      sample.largeObjectMb >= PERF_BUDGETS['main.largeObject'].warnMb ||
      (growthMb >= heapBudget.growthMb && monotonicGrowth);
    if (memoryPressure) {
      this.onPressure?.({ kind: 'memory pressure', sample });
      if (now - this.lastMemoryWarnAt >= PERF_THROTTLE_MS.mainPressure) {
        this.lastMemoryWarnAt = now;
        this.logger.warn('perf.main', 'memory pressure', { ...sample, growthMb: round(growthMb), growthWindowMs: PERF_MAIN_SAMPLE_MS * (heapBudget.growthSamples - 1) });
      }
    }
    if (
      sample.processCount >= PERF_BUDGETS['main.processCount'].warnCount ||
      sample.processMemoryMb >= PROCESS_MEMORY_WARN_MB
    ) {
      this.onPressure?.({ kind: 'process bloat', sample });
      if (now - this.lastProcessWarnAt >= PERF_THROTTLE_MS.mainPressure) {
        this.lastProcessWarnAt = now;
        this.logger.warn('perf.main', 'process bloat', { ...sample });
      }
    }

    if (now - this.lastWindowAt >= PERF_WINDOW_MS) {
      const lag = this.lagP95.flush(now);
      const max = this.lagMax.flush(now);
      this.logger.info('perf.main', 'window', {
        elapsedMs: now - this.lastWindowAt,
        eventLoop: {
          p50Ms: round(lag?.p50 ?? 0),
          p95Ms: round(lag?.p95 ?? 0),
          maxMs: round(max?.max ?? 0),
          elu: round(eventLoop.elu),
          ...(eventLoop.eluUnavailable ? { eluUnavailable: true } : {}),
        },
        ...sample,
        managed: managedRuntimeStats(),
      });
      this.lastWindowAt = now;
      this.lagP95 = new PerfWindow(0, PERF_WINDOW_MS, now);
      this.lagMax = new PerfWindow(0, PERF_WINDOW_MS, now);
    }
  }

  latest(): { sample?: MainPerfSample; eventLoop?: EventLoopReading; managed: ReturnType<typeof managedRuntimeStats> } {
    return { sample: this.latestSample, eventLoop: this.latestEventLoop, managed: managedRuntimeStats() };
  }

  /**
   * 最小健康采样（独立于 perfLoggingEnabled，不开第二套定时器，无日志/onPressure 副作用）：
   * 供外部限流器/诊断读取当前堆与事件循环指标。
   */
  getHealthSnapshot(): { heapUsedMb: number; largeObjectMb: number; eventLoopP95Ms: number; eventLoopElu: number } {
    if (this.histogram && !this.timer) {
      try {
        this.histogram.enable();
      } catch {
        /* 已启用忽略 */
      }
    }
    const sample = this.latestSample ?? this.sample();
    const el = this.latestEventLoop ?? this.readEventLoop();
    return {
      heapUsedMb: sample.heapUsedMb,
      largeObjectMb: sample.largeObjectMb,
      eventLoopP95Ms: round(el.p95Ms),
      eventLoopElu: round(el.elu),
    };
  }
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

