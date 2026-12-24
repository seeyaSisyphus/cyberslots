import v8 from 'node:v8';

import {
  mbFromBytes,
  PERF_BUDGETS,
  PERF_MAIN_SAMPLE_MS,
  PERF_WINDOW_MS,
  perfLoggingEnabled,
} from '@shared/perfBudgets';
import { log } from '../log/logger';
import { registerManagedInterval, type ManagedIntervalHandle } from './managedRuntime';
import type { MainPerfSample, PerfPressure } from './perfMonitor';

export type MemoryPressureLevel = 'warn' | 'critical';

export interface MemoryReclaimer {
  name: string;
  reclaim: (level: MemoryPressureLevel) => Record<string, number> | void;
}

export interface MemoryPressureReliefResult {
  kind?: PerfPressure['kind'];
  level: MemoryPressureLevel;
  heapUsedMb: number;
  largeObjectMb: number;
  heapLimitMb: number;
  processCount?: number;
  processMemoryMb?: number;
  reclaimed: Record<string, Record<string, number>>;
}

export const MEMORY_PRESSURE_RELIEF_MSG = 'memory pressure relief';

const CRITICAL_HEAP_LIMIT_RATIO = 0.7;
export const PROCESS_MEMORY_WARN_MB = 2048;
export const PROCESS_MEMORY_CRITICAL_MB = PROCESS_MEMORY_WARN_MB * 2;

/** 按 V8 large_object_space / heapUsed 与堆上限比例划分主进程内存压力档位（仅增长预警不触发清理）。 */
export function classifyMemoryPressureLevel(
  sample: Pick<MainPerfSample, 'heapUsedMb' | 'largeObjectMb'>,
  heapLimitMb: number,
): MemoryPressureLevel | null {
  const largeWarn = PERF_BUDGETS['main.largeObject'].warnMb;
  const heapWarn = PERF_BUDGETS['main.heapUsed'].warnMb;
  if (
    sample.largeObjectMb >= largeWarn * 2 ||
    sample.heapUsedMb >= heapWarn * 2 ||
    (heapLimitMb > 0 && sample.heapUsedMb / heapLimitMb >= CRITICAL_HEAP_LIMIT_RATIO)
  ) {
    return 'critical';
  }
  if (sample.largeObjectMb >= largeWarn || sample.heapUsedMb >= heapWarn) {
    return 'warn';
  }
  return null;
}

/** 按 Electron 进程总数与总工作集内存划分进程膨胀档位（与 V8 堆阈值独立）。 */
export function classifyProcessPressureLevel(
  sample: Pick<MainPerfSample, 'processCount' | 'processMemoryMb'>,
): MemoryPressureLevel | null {
  const warnCount = PERF_BUDGETS['main.processCount'].warnCount;
  if (sample.processCount >= warnCount * 2 || sample.processMemoryMb >= PROCESS_MEMORY_CRITICAL_MB) {
    return 'critical';
  }
  if (sample.processCount >= warnCount || sample.processMemoryMb >= PROCESS_MEMORY_WARN_MB) {
    return 'warn';
  }
  return null;
}

/** 按现有 `PerfPressure['kind']` 分发内存压力或进程膨胀档位判断。 */
export function classifyPressureLevel(
  kind: PerfPressure['kind'],
  sample: Pick<MainPerfSample, 'heapUsedMb' | 'largeObjectMb' | 'processCount' | 'processMemoryMb'>,
  heapLimitMb: number,
): MemoryPressureLevel | null {
  if (kind === 'process bloat') return classifyProcessPressureLevel(sample);
  return classifyMemoryPressureLevel(sample, heapLimitMb);
}

export interface MemoryPressureReliefDeps {
  reclaimers: readonly MemoryReclaimer[];
  now?: () => number;
  heapLimitMb?: () => number;
  /** 可选完整采样器（供关闭 perf 日志后的兜底轮询获取真实 processCount/processMemoryMb）。 */
  collectSample?: () => MainPerfSample;
  logger?: Pick<typeof log, 'warn'>;
  cooldownMs?: number;
  logThrottleMs?: number;
}

function sampleHeapPressureFallback(): MainPerfSample {
  const memory = process.memoryUsage();
  const spaces = v8.getHeapSpaceStatistics();
  const spaceMb = (name: string): number => mbFromBytes(spaces.find((s) => s.space_name === name)?.space_used_size ?? 0);
  return {
    heapUsedMb: mbFromBytes(memory.heapUsed),
    oldSpaceMb: spaceMb('old_space'),
    largeObjectMb: spaceMb('large_object_space'),
    processCount: 0,
    processByType: {},
    processCpuPercent: 0,
    processMemoryMb: 0,
  };
}

/** 创建主进程内存压力主动释放控制器：带节流冷却，warn→critical 升级可立即穿透执行；零回收重复告警按 5 分钟节流。 */
export function createMemoryPressureRelief(deps: MemoryPressureReliefDeps): {
  handlePressure: (pressure: PerfPressure) => MemoryPressureReliefResult | null;
  startFallbackIfPerfLogOff: (sampleFn?: () => MainPerfSample) => ManagedIntervalHandle | undefined;
} {
  const cooldownMs = deps.cooldownMs ?? PERF_MAIN_SAMPLE_MS;
  const logThrottleMs = deps.logThrottleMs ?? PERF_WINDOW_MS;
  const heapLimitMb = deps.heapLimitMb ?? (() => mbFromBytes(v8.getHeapStatistics().heap_size_limit));
  const now = deps.now ?? (() => Date.now());
  const logger = deps.logger ?? log;

  interface KindState {
    lastRunAt: number;
    lastLevel: MemoryPressureLevel | null;
    lastLogAt: number;
    lastLoggedLevel: MemoryPressureLevel | null;
  }
  const createKindState = (): KindState => ({
    lastRunAt: Number.NEGATIVE_INFINITY,
    lastLevel: null,
    lastLogAt: Number.NEGATIVE_INFINITY,
    lastLoggedLevel: null,
  });
  const stateByKind: Record<PerfPressure['kind'], KindState> = {
    'memory pressure': createKindState(),
    'process bloat': createKindState(),
  };

  const handlePressure = (pressure: PerfPressure): MemoryPressureReliefResult | null => {
    const limit = heapLimitMb();
    const level = classifyPressureLevel(pressure.kind, pressure.sample, limit);
    if (!level) return null;

    const state = stateByKind[pressure.kind];
    const t = now();
    const inCooldown = t >= state.lastRunAt && t - state.lastRunAt < cooldownMs;
    const escalated = level === 'critical' && state.lastLevel !== 'critical';
    if (inCooldown && !escalated) return null;

    state.lastRunAt = t;
    state.lastLevel = level;

    const reclaimed: Record<string, Record<string, number>> = {};
    let totalReclaimed = 0;
    for (const r of deps.reclaimers) {
      try {
        const raw = r.reclaim(level);
        if (raw && typeof raw === 'object') {
          const stats: Record<string, number> = {};
          for (const [k, val] of Object.entries(raw)) {
            if (typeof val === 'number' && Number.isFinite(val)) {
              stats[k] = val;
              totalReclaimed += val;
            }
          }
          reclaimed[r.name] = stats;
        }
      } catch (err) {
        if (perfLoggingEnabled()) {
          logger.warn(
            'perf.main',
            'memory pressure reclaimer failed',
            { kind: pressure.kind, reclaimer: r.name, level },
            err instanceof Error ? err : undefined,
          );
        }
      }
    }

    const shouldLog =
      perfLoggingEnabled() &&
      (totalReclaimed > 0 || level !== state.lastLoggedLevel || t < state.lastLogAt || t - state.lastLogAt >= logThrottleMs);
    if (shouldLog) {
      state.lastLogAt = t;
      state.lastLoggedLevel = level;
      logger.warn('perf.main', MEMORY_PRESSURE_RELIEF_MSG, {
        kind: pressure.kind,
        level,
        heapUsedMb: pressure.sample.heapUsedMb,
        largeObjectMb: pressure.sample.largeObjectMb,
        heapLimitMb: limit,
        ...(pressure.kind === 'process bloat'
          ? { processCount: pressure.sample.processCount, processMemoryMb: pressure.sample.processMemoryMb }
          : {}),
        reclaimed,
      });
    }

    return {
      kind: pressure.kind,
      level,
      heapUsedMb: pressure.sample.heapUsedMb,
      largeObjectMb: pressure.sample.largeObjectMb,
      heapLimitMb: limit,
      ...(pressure.kind === 'process bloat'
        ? { processCount: pressure.sample.processCount, processMemoryMb: pressure.sample.processMemoryMb }
        : {}),
      reclaimed,
    };
  };

  return {
    handlePressure,
    startFallbackIfPerfLogOff(sampleFn = deps.collectSample ?? sampleHeapPressureFallback): ManagedIntervalHandle | undefined {
      if (perfLoggingEnabled()) return undefined;
      return registerManagedInterval('memory-pressure-guard', PERF_MAIN_SAMPLE_MS, () => {
        const sample = sampleFn();
        handlePressure({ kind: 'memory pressure', sample });
        handlePressure({ kind: 'process bloat', sample });
      });
    },
  };
}
