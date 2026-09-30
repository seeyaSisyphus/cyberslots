/**
 * deviceMetrics — 系统硬件（CPU / 内存）监控指标与高负载状态机纯逻辑。
 * 跨端共享（桌面端主进程/渲染层 + 移动端 PWA）。
 */

export interface CpuTimes {
  user: number;
  nice: number;
  sys: number;
  idle: number;
  irq: number;
}

export interface DevicePerformanceMetrics {
  cpuPercent: number;
  memoryPercent: number;
  usedMemoryBytes: number;
  totalMemoryBytes: number;
  cpuModel: string;
  cpuCores: number;
  isOverloaded: boolean;
  overloadDurationSec: number;
  timestamp: number;
}

export interface DeviceMonitorConfig {
  /** 触发超载的百分比阈值（默认 90） */
  overloadThresholdPercent: number;
  /** 持续超载触发告警的秒数（默认 15） */
  overloadMinDurationSec: number;
  /** 解除超载的百分比回差阈值（默认 85） */
  recoveryThresholdPercent: number;
  /** 持续低于恢复阈值才解除告警的秒数（默认 4） */
  recoveryMinDurationSec: number;
}

export const DEFAULT_DEVICE_MONITOR_CONFIG: DeviceMonitorConfig = {
  overloadThresholdPercent: 90,
  overloadMinDurationSec: 15,
  recoveryThresholdPercent: 85,
  recoveryMinDurationSec: 4,
};

export interface DeviceMonitorState {
  isOverloaded: boolean;
  /** 连续超载开始时间戳，未处于超载区间时为 null */
  overloadStartedAt: number | null;
  /** 处于已告警态时，连续处于安全水位的开始时间戳，未处于恢复观测时为 null */
  recoveryStartedAt: number | null;
  /** 最近一次成功计算的指标快照 */
  lastMetrics: DevicePerformanceMetrics | null;
}

export function createInitialDeviceMonitorState(): DeviceMonitorState {
  return {
    isOverloaded: false,
    overloadStartedAt: null,
    recoveryStartedAt: null,
    lastMetrics: null,
  };
}

/**
 * 根据两次采样之间的 CPU times 差异计算总 CPU 占用率百分比（0 ~ 100）。
 */
export function calculateCpuUsage(prev: CpuTimes[], curr: CpuTimes[]): number {
  if (!prev.length || !curr.length || prev.length !== curr.length) {
    return 0;
  }

  let totalDiff = 0;
  let idleDiff = 0;

  for (let i = 0; i < curr.length; i++) {
    const p = prev[i];
    const c = curr[i];
    if (!p || !c) continue;
    const user = Math.max(0, c.user - p.user);
    const nice = Math.max(0, c.nice - p.nice);
    const sys = Math.max(0, c.sys - p.sys);
    const idle = Math.max(0, c.idle - p.idle);
    const irq = Math.max(0, c.irq - p.irq);

    const coreTotal = user + nice + sys + idle + irq;
    totalDiff += coreTotal;
    idleDiff += idle;
  }

  if (totalDiff <= 0) return 0;
  const busyDiff = Math.max(0, totalDiff - idleDiff);
  const percent = (busyDiff / totalDiff) * 100;
  return Math.min(100, Math.max(0, Math.round(percent * 10) / 10));
}

/**
 * 计算内存占用率百分比（0 ~ 100）。
 */
export function calculateMemoryUsage(totalBytes: number, freeBytes: number): {
  percent: number;
  usedBytes: number;
} {
  if (totalBytes <= 0) return { percent: 0, usedBytes: 0 };
  const usedBytes = Math.max(0, totalBytes - Math.max(0, freeBytes));
  const percent = Math.min(100, Math.max(0, Math.round((usedBytes / totalBytes) * 1000) / 10));
  return { percent, usedBytes };
}

export interface StateStepResult {
  nextState: DeviceMonitorState;
  becameOverloaded: boolean;
  becameNormal: boolean;
}

/**
 * 纯状态机步进：输入新一次采样的硬件数据，返回更新后的状态及翻转信号。
 */
export function stepDeviceMonitorState(
  state: DeviceMonitorState,
  sample: {
    cpuPercent: number;
    memoryPercent: number;
    usedMemoryBytes: number;
    totalMemoryBytes: number;
    cpuModel: string;
    cpuCores: number;
    nowMs: number;
  },
  config: DeviceMonitorConfig = DEFAULT_DEVICE_MONITOR_CONFIG,
): StateStepResult {
  const { cpuPercent, memoryPercent, usedMemoryBytes, totalMemoryBytes, cpuModel, cpuCores, nowMs } = sample;
  const isHighLoad = cpuPercent >= config.overloadThresholdPercent || memoryPercent >= config.overloadThresholdPercent;
  const isSafeLoad = cpuPercent < config.recoveryThresholdPercent && memoryPercent < config.recoveryThresholdPercent;

  let becameOverloaded = false;
  let becameNormal = false;
  let isOverloaded = state.isOverloaded;
  let overloadStartedAt = state.overloadStartedAt;
  let recoveryStartedAt = state.recoveryStartedAt;

  if (!isOverloaded) {
    // 尚未处于告警态
    if (isHighLoad) {
      if (overloadStartedAt === null) {
        overloadStartedAt = nowMs;
      }
      const durationSec = Math.max(0, Math.floor((nowMs - overloadStartedAt) / 1000));
      if (durationSec >= config.overloadMinDurationSec) {
        isOverloaded = true;
        becameOverloaded = true;
        recoveryStartedAt = null;
      }
    } else {
      // 掉出高负载，重置起算点
      overloadStartedAt = null;
    }
  } else {
    // 处于告警态，检查滞后解除
    if (isSafeLoad) {
      if (recoveryStartedAt === null) {
        recoveryStartedAt = nowMs;
      }
      const recoveryDurationSec = Math.max(0, Math.floor((nowMs - recoveryStartedAt) / 1000));
      if (recoveryDurationSec >= config.recoveryMinDurationSec) {
        isOverloaded = false;
        becameNormal = true;
        overloadStartedAt = null;
        recoveryStartedAt = null;
      }
    } else {
      // 仍然处于高水位（>=85%），撤销恢复计时
      recoveryStartedAt = null;
    }
  }

  const overloadDurationSec = isOverloaded && overloadStartedAt !== null
    ? Math.max(0, Math.floor((nowMs - overloadStartedAt) / 1000))
    : 0;

  const nextMetrics: DevicePerformanceMetrics = {
    cpuPercent,
    memoryPercent,
    usedMemoryBytes,
    totalMemoryBytes,
    cpuModel,
    cpuCores,
    isOverloaded,
    overloadDurationSec,
    timestamp: nowMs,
  };

  return {
    nextState: {
      isOverloaded,
      overloadStartedAt,
      recoveryStartedAt,
      lastMetrics: nextMetrics,
    },
    becameOverloaded,
    becameNormal,
  };
}
