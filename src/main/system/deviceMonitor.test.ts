import { describe, expect, it, vi } from 'vitest';
import { DeviceMonitor } from './deviceMonitor';
import type { CpuTimes } from '@shared/deviceMetrics';

describe('DeviceMonitor', () => {
  it('定时采样并正确派发 metrics 事件', () => {
    let now = 1000;
    let cpuTimes: CpuTimes[] = [{ user: 100, nice: 0, sys: 0, idle: 900, irq: 0 }];
    let mem = { totalBytes: 1000, freeBytes: 500 };

    const monitor = new DeviceMonitor({
      now: () => now,
      getCpuSamples: () => cpuTimes.map((times) => ({ model: 'Core i7', times })),
      getMemory: () => mem,
      sampleIntervalMs: 2000,
    });

    const received: number[] = [];
    monitor.onMetrics((m) => received.push(m.cpuPercent));

    // 首次采样（基线，CPU 为 0）
    const m1 = monitor.sample();
    expect(m1?.cpuPercent).toBe(0);
    expect(m1?.memoryPercent).toBe(50);
    expect(received.length).toBe(1);

    // 第二次采样：diff 100, idle 20 -> 80%
    now += 2000;
    cpuTimes = [{ user: 180, nice: 0, sys: 0, idle: 920, irq: 0 }];
    const m2 = monitor.sample();
    expect(m2?.cpuPercent).toBe(80);
    expect(received.length).toBe(2);

    monitor.dispose();
  });

  it('持续超 90% 满 15 秒触发 onOverload，回落后触发 onNormal', () => {
    let now = 1000;
    let cpuTimes: CpuTimes[] = [{ user: 100, nice: 0, sys: 0, idle: 900, irq: 0 }];
    let mem = { totalBytes: 1000, freeBytes: 50 }; // 95% RAM

    const monitor = new DeviceMonitor({
      now: () => now,
      getCpuSamples: () => cpuTimes.map((times) => ({ model: 'Core i7', times })),
      getMemory: () => mem,
      sampleIntervalMs: 2000,
    });

    const onOverload = vi.fn();
    const onNormal = vi.fn();
    monitor.onOverload(onOverload);
    monitor.onNormal(onNormal);

    // 真实 2s 节拍推进（单次大跳会被观测断层守卫判为休眠，见下一条用例）
    const tick = (): void => {
      now += 2000;
      monitor.sample();
    };

    // t=0 首拍：RAM 95% 超标，开始计时
    monitor.sample();
    expect(onOverload).not.toHaveBeenCalled();

    // t=14s：7 拍后仍未满 15s
    for (let i = 0; i < 7; i++) tick();
    expect(onOverload).not.toHaveBeenCalled();

    // t=16s：满 15s，触发 overload
    tick();
    expect(onOverload).toHaveBeenCalledTimes(1);
    expect(monitor.getLatestMetrics()?.isOverloaded).toBe(true);

    // 内存回落至 50% (<85%)：开始恢复观察，2s 尚不足 4s
    mem = { totalBytes: 1000, freeBytes: 500 };
    tick();
    expect(onNormal).not.toHaveBeenCalled();

    // 满 4s 恢复窗口后解除
    tick();
    tick();
    expect(onNormal).toHaveBeenCalledTimes(1);
    expect(monitor.getLatestMetrics()?.isOverloaded).toBe(false);

    monitor.dispose();
  });

  it('start() 接线定时器且幂等；dispose() 后彻底停摆', () => {
    vi.useFakeTimers();
    try {
      let now = 1000;
      const monitor = new DeviceMonitor({
        now: () => now,
        getCpuSamples: () => [{ model: 'Core i7', times: { user: 100, nice: 0, sys: 0, idle: 900, irq: 0 } }],
        getMemory: () => ({ totalBytes: 1000, freeBytes: 500 }),
        sampleIntervalMs: 2000,
      });
      const onMetrics = vi.fn();
      monitor.onMetrics(onMetrics);

      monitor.start(); // 首拍基线（同步）
      monitor.start(); // 重复 start 不得叠加定时器
      expect(onMetrics).toHaveBeenCalledTimes(1);

      now += 2000;
      vi.advanceTimersByTime(2000);
      expect(onMetrics).toHaveBeenCalledTimes(2);
      now += 2000;
      vi.advanceTimersByTime(2000);
      expect(onMetrics).toHaveBeenCalledTimes(3);

      monitor.dispose();
      const frozen = monitor.getLatestMetrics();
      now += 10_000;
      vi.advanceTimersByTime(10_000);
      // 定时器与监听器都已清：既不再采样（时间戳不前进），也不再回调
      expect(onMetrics).toHaveBeenCalledTimes(3);
      expect(monitor.getLatestMetrics()?.timestamp).toBe(frozen?.timestamp);
    } finally {
      vi.useRealTimers();
    }
  });

  it('观测断层（休眠/校时）作废计时窗，不把休眠时长报成持续超载', () => {
    let now = 0;
    let cpuTimes: CpuTimes[] = [{ user: 100, nice: 0, sys: 0, idle: 900, irq: 0 }];
    const monitor = new DeviceMonitor({
      now: () => now,
      getCpuSamples: () => cpuTimes.map((times) => ({ model: 'Core i7', times })),
      getMemory: () => ({ totalBytes: 1000, freeBytes: 50 }), // RAM 95% 持续超标
      sampleIntervalMs: 2000,
    });
    const onOverload = vi.fn();
    monitor.onOverload(onOverload);

    monitor.sample(); // t=0 起算
    now += 2000;
    cpuTimes = [{ user: 180, nice: 0, sys: 0, idle: 920, irq: 0 }];
    monitor.sample(); // t=2s 正常节拍，仍在计时窗内
    expect(onOverload).not.toHaveBeenCalled();

    // 模拟合盖休眠 2 小时后唤醒：墙钟跳变但 setInterval 未走
    now += 7_200_000;
    monitor.sample();
    expect(onOverload).not.toHaveBeenCalled(); // 断层作废了计时窗
    expect(monitor.getLatestMetrics()?.overloadDurationSec).toBe(0);

    // 断层之后重新连续观测满 15s 才允许触发
    for (let i = 0; i < 8; i++) {
      now += 2000;
      monitor.sample();
    }
    expect(onOverload).toHaveBeenCalledTimes(1);
    expect(monitor.getLatestMetrics()?.overloadDurationSec).toBeGreaterThanOrEqual(15);
  });
});
