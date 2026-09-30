import os from 'node:os';
import {
  calculateCpuUsage,
  calculateMemoryUsage,
  createInitialDeviceMonitorState,
  DEFAULT_DEVICE_MONITOR_CONFIG,
  stepDeviceMonitorState,
  type CpuTimes,
  type DeviceMonitorConfig,
  type DeviceMonitorState,
  type DevicePerformanceMetrics,
} from '@shared/deviceMetrics';
import { log } from '../log/logger';

export interface DeviceMonitorDeps {
  getCpuSamples?: () => Array<{ model: string; times: CpuTimes }>;
  getMemory?: () => { totalBytes: number; freeBytes: number };
  now?: () => number;
  config?: DeviceMonitorConfig;
  sampleIntervalMs?: number;
}

export class DeviceMonitor {
  private timer: NodeJS.Timeout | null = null;
  private prevCpuTimes: CpuTimes[] | null = null;
  private state: DeviceMonitorState = createInitialDeviceMonitorState();
  /** 上一拍墙钟时刻：观测断层（休眠/校时）判据，见 sample() 的跳变守卫。 */
  private lastSampleAt: number | null = null;
  /** 采样失败只在「成功 → 失败」翻转时记一次，防每拍 warn 刷屏。 */
  private cpuSampleFailLogged = false;
  private memSampleFailLogged = false;
  private readonly config: DeviceMonitorConfig;
  private readonly sampleIntervalMs: number;
  private readonly getCpuSamples: () => Array<{ model: string; times: CpuTimes }>;
  private readonly getMemory: () => { totalBytes: number; freeBytes: number };
  private readonly now: () => number;
  private readonly metricsListeners = new Set<(metrics: DevicePerformanceMetrics) => void>();
  private readonly overloadListeners = new Set<(metrics: DevicePerformanceMetrics) => void>();
  private readonly normalListeners = new Set<(metrics: DevicePerformanceMetrics) => void>();

  constructor(deps: DeviceMonitorDeps = {}) {
    this.config = deps.config ?? DEFAULT_DEVICE_MONITOR_CONFIG;
    this.sampleIntervalMs = deps.sampleIntervalMs ?? 2000;
    this.now = deps.now ?? (() => Date.now());
    this.getCpuSamples =
      deps.getCpuSamples ??
      (() => {
        try {
          const samples = os.cpus().map((c) => ({ model: c.model, times: c.times }));
          this.cpuSampleFailLogged = false;
          return samples;
        } catch (err) {
          if (!this.cpuSampleFailLogged) {
            this.cpuSampleFailLogged = true;
            log.warn('system.device', 'cpu sample failed (further failures muted)', undefined, err);
          }
          return [];
        }
      });
    this.getMemory =
      deps.getMemory ??
      (() => {
        try {
          const mem = { totalBytes: os.totalmem(), freeBytes: os.freemem() };
          this.memSampleFailLogged = false;
          return mem;
        } catch (err) {
          if (!this.memSampleFailLogged) {
            this.memSampleFailLogged = true;
            log.warn('system.device', 'memory sample failed (further failures muted)', undefined, err);
          }
          return { totalBytes: 0, freeBytes: 0 };
        }
      });
  }

  start(): void {
    if (this.timer) return;
    // 首次采样建立基线
    this.sample();
    this.timer = setInterval(() => {
      this.sample();
    }, this.sampleIntervalMs);
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.metricsListeners.clear();
    this.overloadListeners.clear();
    this.normalListeners.clear();
    this.prevCpuTimes = null;
    this.lastSampleAt = null;
  }

  sample(): DevicePerformanceMetrics | null {
    const rawCpus = this.getCpuSamples();
    const currTimes = rawCpus.map((c) => c.times);
    const cpuModel = rawCpus[0]?.model ?? 'Unknown CPU';
    const cpuCores = rawCpus.length;

    let cpuPercent = 0;
    if (this.prevCpuTimes && this.prevCpuTimes.length === currTimes.length) {
      cpuPercent = calculateCpuUsage(this.prevCpuTimes, currTimes);
    }
    this.prevCpuTimes = currTimes;

    const { totalBytes, freeBytes } = this.getMemory();
    const { percent: memoryPercent, usedBytes: usedMemoryBytes } = calculateMemoryUsage(totalBytes, freeBytes);

    const nowMs = this.now();
    // 观测断层守卫：休眠/待机期间墙钟照走而 setInterval 停摆，唤醒后首拍的
    // 墙钟差可达数小时 —— 直接喂给状态机会让「持续 15s」瞬间成立（并报出
    // 「持续 7200 秒」的荒谬时长）。间隔超出 3 倍采样周期即视为断层，
    // 作废本拍的超载/恢复计时窗（等同于重新开窗，只影响首个采样周期）。
    const gap = this.lastSampleAt === null ? 0 : nowMs - this.lastSampleAt;
    if (gap > this.sampleIntervalMs * 3) {
      this.state = {
        ...this.state,
        overloadStartedAt: null,
        recoveryStartedAt: null,
      };
    }
    this.lastSampleAt = nowMs;

    const stepResult = stepDeviceMonitorState(
      this.state,
      {
        cpuPercent,
        memoryPercent,
        usedMemoryBytes,
        totalMemoryBytes: totalBytes,
        cpuModel,
        cpuCores,
        nowMs,
      },
      this.config,
    );

    this.state = stepResult.nextState;
    const metrics = this.state.lastMetrics;

    if (stepResult.becameOverloaded && metrics) {
      log.warn('system.device', 'Device overload detected', {
        cpu: metrics.cpuPercent,
        mem: metrics.memoryPercent,
        duration: metrics.overloadDurationSec,
        thresholdPercent: this.config.overloadThresholdPercent,
        minDurationSec: this.config.overloadMinDurationSec,
      });
      for (const listener of this.overloadListeners) {
        try {
          listener(metrics);
        } catch (err) {
          log.warn('system.device', 'overload listener error', undefined, err);
        }
      }
    } else if (stepResult.becameNormal && metrics) {
      log.info('system.device', 'Device overload recovered', {
        cpu: metrics.cpuPercent,
        mem: metrics.memoryPercent,
      });
      for (const listener of this.normalListeners) {
        try {
          listener(metrics);
        } catch (err) {
          log.warn('system.device', 'normal listener error', undefined, err);
        }
      }
    }

    if (metrics) {
      for (const listener of this.metricsListeners) {
        try {
          listener(metrics);
        } catch (err) {
          log.warn('system.device', 'metrics listener error', undefined, err);
        }
      }
    }

    return metrics;
  }

  getLatestMetrics(): DevicePerformanceMetrics | null {
    return this.state.lastMetrics;
  }

  onMetrics(listener: (metrics: DevicePerformanceMetrics) => void): () => void {
    this.metricsListeners.add(listener);
    return () => this.metricsListeners.delete(listener);
  }

  onOverload(listener: (metrics: DevicePerformanceMetrics) => void): () => void {
    this.overloadListeners.add(listener);
    return () => this.overloadListeners.delete(listener);
  }

  onNormal(listener: (metrics: DevicePerformanceMetrics) => void): () => void {
    this.normalListeners.add(listener);
    return () => this.normalListeners.delete(listener);
  }
}

let instance: DeviceMonitor | null = null;

export function getDeviceMonitor(): DeviceMonitor {
  if (!instance) {
    instance = new DeviceMonitor();
  }
  return instance;
}
