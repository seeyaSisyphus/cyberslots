import { describe, expect, it, vi } from 'vitest';
import { DeviceMonitor } from './deviceMonitor';
import { DEFAULT_DEVICE_MONITOR_CONFIG, type CpuTimes } from '@shared/deviceMetrics';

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

  it('已告警后发生观测断层：窗口重开并重新累计，时长不得卡死（0 或恒定值）', () => {
    let now = 0;
    const monitor = new DeviceMonitor({
      now: () => now,
      getCpuSamples: () => [{ model: 'Core i7', times: { user: 100, nice: 0, sys: 0, idle: 900, irq: 0 } }],
      getMemory: () => ({ totalBytes: 1000, freeBytes: 50 }), // RAM 95% 持续超标
      sampleIntervalMs: 2000,
    });
    const onOverload = vi.fn();
    monitor.onOverload(onOverload);
    const tick = (): void => {
      now += 2000;
      monitor.sample();
    };

    monitor.sample(); // t=0 起算
    for (let i = 0; i < 8; i++) tick(); // t=16s：触发告警
    expect(onOverload).toHaveBeenCalledTimes(1);
    expect(monitor.getLatestMetrics()?.isOverloaded).toBe(true);
    expect(monitor.getLatestMetrics()?.overloadDurationSec).toBeGreaterThanOrEqual(15);

    // 告警期间观测断层（休眠/长阻塞）。旧实现只清起算点、不清告警位，
    // 时长会永久卡在 0（用户实测「持续 0s」卡死形态）；只清一半状态
    // 还会让后续时长无法重新累计。
    now += 7_200_000;
    monitor.sample();
    expect(monitor.getLatestMetrics()?.isOverloaded).toBe(false); // 窗口整体重开
    expect(monitor.getLatestMetrics()?.overloadDurationSec).toBe(0); // 未告警态不报时长

    // 断层后连续观测满 15s 重新告警，且时长继续攀升（不是冻结值）
    for (let i = 0; i < 8; i++) tick();
    expect(onOverload).toHaveBeenCalledTimes(2);
    const secondDuration = monitor.getLatestMetrics()?.overloadDurationSec ?? 0;
    expect(secondDuration).toBeGreaterThanOrEqual(15);
    tick();
    expect(monitor.getLatestMetrics()?.overloadDurationSec ?? 0).toBeGreaterThan(secondDuration);

    monitor.dispose();
  });

  it('setConfig 换配置时重置在途窗口：不继承旧阈值下的累计时长', () => {
    let now = 1000;
    let mem = { totalBytes: 1000, freeBytes: 50 }; // 95% RAM（默认 90% 阈值下已超载）
    const monitor = new DeviceMonitor({
      now: () => now,
      getCpuSamples: () => [{ model: 'Core i7', times: { user: 100, nice: 0, sys: 0, idle: 900, irq: 0 } }],
      getMemory: () => mem,
      sampleIntervalMs: 2000,
    });
    const onOverload = vi.fn();
    monitor.onOverload(onOverload);

    const tick = (): void => {
      now += 2000;
      monitor.sample();
    };

    // 默认阈值下先累计 10 秒（还差 5 秒才触发）
    monitor.sample(); // t=1000 开窗
    for (let i = 0; i < 5; i++) tick(); // t=11000，累计 10s
    expect(onOverload).not.toHaveBeenCalled();

    // 换配置（阈值 70% / 持续 6s）：窗口必须作废重开。
    // 若不清窗，overloadStartedAt 仍是 t=1000，下一拍累计 12s ≥ 6s 会立刻触发。
    monitor.setConfig({
      overloadThresholdPercent: 70,
      overloadMinDurationSec: 6,
      recoveryThresholdPercent: 65,
      recoveryMinDurationSec: 4,
    });
    tick(); // t=13000
    expect(onOverload).not.toHaveBeenCalled(); // 清窗后计时归零，未达新时长
    expect(monitor.getLatestMetrics()?.overloadDurationSec).toBe(0);
    expect(monitor.getLatestMetrics()?.thresholdPercent).toBe(70);

    // 按新配置重新连续累计满 6s 才触发
    for (let i = 0; i < 3; i++) tick(); // t=19000，累计 6s
    expect(onOverload).toHaveBeenCalledTimes(1);
    expect(monitor.getLatestMetrics()?.isOverloaded).toBe(true);

    monitor.dispose();
  });

  it('setConfig 收到相同配置时不动在途窗口（无关设置写入不得清零累计）', () => {
    let now = 1000;
    const monitor = new DeviceMonitor({
      now: () => now,
      getCpuSamples: () => [{ model: 'Core i7', times: { user: 100, nice: 0, sys: 0, idle: 900, irq: 0 } }],
      getMemory: () => ({ totalBytes: 1000, freeBytes: 50 }), // 95% RAM
      sampleIntervalMs: 2000,
    });
    const onOverload = vi.fn();
    monitor.onOverload(onOverload);

    const tick = (): void => {
      now += 2000;
      monitor.sample();
    };

    monitor.sample(); // t=1000 开窗
    tick(); // t=3000

    // 任意设置写入都会经 applyDeviceThresholds → setConfig。配置未变时不得清窗，
    // 否则每改一次无关设置就把 15s 累计清零 → 真实告警被无限期推迟（静默漏报）。
    monitor.setConfig({ ...DEFAULT_DEVICE_MONITOR_CONFIG });

    // 正常累计满 15s 必须照常触发（若无 no-op 守卫，窗口在第 3 秒被清，此处仍差 2s）
    for (let i = 0; i < 7; i++) tick(); // t=17000，累计 16s
    expect(onOverload).toHaveBeenCalledTimes(1);
    expect(monitor.getLatestMetrics()?.overloadDurationSec).toBeGreaterThanOrEqual(15);

    monitor.dispose();
  });
});
