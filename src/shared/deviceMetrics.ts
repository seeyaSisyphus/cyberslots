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
  /**
   * 本次判定使用的触发阈值百分比（随设置页自定义）。
   * 随载荷下发，使双端 UI（进度条警示色、说明文案）自动跟随配置，
   * 无需各自读取设置或另开推送通道。
   */
  thresholdPercent: number;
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

/**
 * 阈值边界（用户可配）：百分比 1~99，持续秒数 5~600。
 * 消毒与 UI 输入钳位共用同一组常量，严禁两端各写一份。
 *
 * 下限取 1 而非某个「看似合理」的中间值（曾误设 50，用户填 10 被静默抬到 50）：
 * 阈值是用户的判断，产品不该替他决定「多少才算高」。低阈值下回差带由
 * `deviceMonitorConfigFromUser` 以 `max(1, 阈值 − 5)` 派生，窄到零宽时只是
 * 失去迟滞阻尼、不会出现负数或永久挂起。
 */
export const DEVICE_THRESHOLD_MIN_PERCENT = 1;
export const DEVICE_THRESHOLD_MAX_PERCENT = 99;
export const DEVICE_DURATION_MIN_SEC = 5;
export const DEVICE_DURATION_MAX_SEC = 600;

/**
 * 把用户配置的阈值钳到合法区间（非法值回退 `fallback`，缺省为默认配置）。
 *
 * `fallback` 存在的意义：部分更新路径（`SettingsStore.set` / 手机 RPC）会先把
 * `current` 合并进 raw，但**显式传入的非法值**会覆盖掉 current —— 此时若回退
 * 到编译期默认（90/15），等于把用户已调好的阈值静默重置。「非法的本次输入
 * 不生效、保留用户原值」才是正确语义，故调用方须把自己的 current 传进来；
 * 只有首次迁移（无 current 可保留）才回退默认。
 */
export function sanitizeDeviceThresholds(
  raw: {
    thresholdPercent?: unknown;
    minDurationSec?: unknown;
  },
  fallback: { thresholdPercent: number; minDurationSec: number } = {
    thresholdPercent: DEFAULT_DEVICE_MONITOR_CONFIG.overloadThresholdPercent,
    minDurationSec: DEFAULT_DEVICE_MONITOR_CONFIG.overloadMinDurationSec,
  },
): { thresholdPercent: number; minDurationSec: number } {
  const pct = raw.thresholdPercent;
  const sec = raw.minDurationSec;
  const thresholdPercent =
    typeof pct === 'number' && Number.isFinite(pct)
      ? Math.max(DEVICE_THRESHOLD_MIN_PERCENT, Math.min(DEVICE_THRESHOLD_MAX_PERCENT, Math.round(pct)))
      : fallback.thresholdPercent;
  const minDurationSec =
    typeof sec === 'number' && Number.isFinite(sec)
      ? Math.max(DEVICE_DURATION_MIN_SEC, Math.min(DEVICE_DURATION_MAX_SEC, Math.round(sec)))
      : fallback.minDurationSec;
  return { thresholdPercent, minDurationSec };
}

export const DEFAULT_DEVICE_MONITOR_CONFIG: DeviceMonitorConfig = {
  overloadThresholdPercent: 90,
  overloadMinDurationSec: 15,
  recoveryThresholdPercent: 85,
  recoveryMinDurationSec: 4,
};

/**
 * 由用户配置（阈值百分比 + 持续秒数）派生完整判定配置。
 *
 * 回差阈值固定为「触发阈值 − 5 个百分点」（下限 1）：回差带宽是防临界抖动的
 * 工程常量，不随用户阈值漂移；否则把阈值调到 51% 时回差带会变成负数。
 */
export function deviceMonitorConfigFromUser(thresholdPercent: number, minDurationSec: number): DeviceMonitorConfig {
  const sanitized = sanitizeDeviceThresholds({ thresholdPercent, minDurationSec });
  return {
    overloadThresholdPercent: sanitized.thresholdPercent,
    overloadMinDurationSec: sanitized.minDurationSec,
    recoveryThresholdPercent: Math.max(1, sanitized.thresholdPercent - 5),
    recoveryMinDurationSec: DEFAULT_DEVICE_MONITOR_CONFIG.recoveryMinDurationSec,
  };
}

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
    // 处于告警态：若 overloadStartedAt 因断层等原因丢失，自愈补齐起算点（至少满足触发阈值时长，防 durationSec 塌缩为 0）
    if (overloadStartedAt === null) {
      overloadStartedAt = nowMs - config.overloadMinDurationSec * 1000;
    }
    // 检查滞后解除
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
    thresholdPercent: config.overloadThresholdPercent,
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
