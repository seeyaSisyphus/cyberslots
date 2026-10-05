import { describe, expect, it } from 'vitest';
import {
  calculateCpuUsage,
  calculateMemoryUsage,
  createInitialDeviceMonitorState,
  DEFAULT_DEVICE_MONITOR_CONFIG,
  DEVICE_DURATION_MAX_SEC,
  DEVICE_DURATION_MIN_SEC,
  DEVICE_THRESHOLD_MAX_PERCENT,
  DEVICE_THRESHOLD_MIN_PERCENT,
  deviceMonitorConfigFromUser,
  sanitizeDeviceThresholds,
  stepDeviceMonitorState,
  type CpuTimes,
} from './deviceMetrics';

describe('calculateCpuUsage', () => {
  it('正确计算单核与多核 CPU 使用率百分比', () => {
    const prev: CpuTimes[] = [
      { user: 100, nice: 0, sys: 50, idle: 850, irq: 0 }, // total 1000, idle 850
      { user: 200, nice: 0, sys: 50, idle: 750, irq: 0 }, // total 1000, idle 750
    ];
    const curr: CpuTimes[] = [
      { user: 190, nice: 0, sys: 60, idle: 850, irq: 0 }, // diff: total 100, idle 0 -> 100%
      { user: 250, nice: 0, sys: 50, idle: 800, irq: 0 }, // diff: total 100, idle 50 -> 50%
    ];
    // 总 diff: total 200, busy 150 -> 75%
    expect(calculateCpuUsage(prev, curr)).toBe(75);
  });

  it('空输入或核数不匹配时安全回退 0', () => {
    expect(calculateCpuUsage([], [])).toBe(0);
    expect(calculateCpuUsage([{ user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }], [])).toBe(0);
  });

  it('满载与空载极端值夹紧在 0 ~ 100 之间', () => {
    const prev: CpuTimes[] = [{ user: 0, nice: 0, sys: 0, idle: 100, irq: 0 }];
    const idleCurr: CpuTimes[] = [{ user: 0, nice: 0, sys: 0, idle: 200, irq: 0 }];
    expect(calculateCpuUsage(prev, idleCurr)).toBe(0);

    const busyCurr: CpuTimes[] = [{ user: 100, nice: 0, sys: 0, idle: 100, irq: 0 }];
    expect(calculateCpuUsage(prev, busyCurr)).toBe(100);
  });
});

describe('calculateMemoryUsage', () => {
  it('正确计算已用字节与一位小数百分比', () => {
    const total = 32 * 1024 * 1024 * 1024;
    const free = 3.2 * 1024 * 1024 * 1024;
    const res = calculateMemoryUsage(total, free);
    expect(res.percent).toBe(90);
    expect(res.usedBytes).toBe(total - free);
  });

  it('无效参数回退 0', () => {
    expect(calculateMemoryUsage(0, 0)).toEqual({ percent: 0, usedBytes: 0 });
    expect(calculateMemoryUsage(-100, 50)).toEqual({ percent: 0, usedBytes: 0 });
  });
});

describe('stepDeviceMonitorState 状态机生命周期', () => {
  const baseSample = {
    cpuModel: 'Test CPU',
    cpuCores: 8,
    totalMemoryBytes: 32 * 1024 * 1024 * 1024,
    usedMemoryBytes: 16 * 1024 * 1024 * 1024,
  };

  it('CPU 与内存均在 90% 以下时保持未告警态', () => {
    let state = createInitialDeviceMonitorState();
    const res = stepDeviceMonitorState(state, {
      ...baseSample,
      cpuPercent: 50,
      memoryPercent: 60,
      nowMs: 1000,
    });
    expect(res.nextState.isOverloaded).toBe(false);
    expect(res.becameOverloaded).toBe(false);
    expect(res.nextState.overloadStartedAt).toBeNull();
  });

  it('单项达到 90% 但不足 15 秒后回落，不触发告警并重置计时', () => {
    let state = createInitialDeviceMonitorState();

    // 0s: 91% 超标开始
    state = stepDeviceMonitorState(state, {
      ...baseSample,
      cpuPercent: 91,
      memoryPercent: 40,
      nowMs: 0,
    }).nextState;
    expect(state.isOverloaded).toBe(false);
    expect(state.overloadStartedAt).toBe(0);

    // 14s: 仍然超标，但未满 15s
    state = stepDeviceMonitorState(state, {
      ...baseSample,
      cpuPercent: 92,
      memoryPercent: 40,
      nowMs: 14_000,
    }).nextState;
    expect(state.isOverloaded).toBe(false);

    // 16s: 掉落到 80%，重置计时器
    state = stepDeviceMonitorState(state, {
      ...baseSample,
      cpuPercent: 80,
      memoryPercent: 40,
      nowMs: 16_000,
    }).nextState;
    expect(state.isOverloaded).toBe(false);
    expect(state.overloadStartedAt).toBeNull();
  });

  it('达到 90% 持续满 15 秒触发告警（becameOverloaded: true），并持续计算秒数', () => {
    let state = createInitialDeviceMonitorState();

    // t = 0s
    state = stepDeviceMonitorState(state, {
      ...baseSample,
      cpuPercent: 40,
      memoryPercent: 92,
      nowMs: 1000,
    }).nextState;
    expect(state.isOverloaded).toBe(false);

    // t = 15s (恰好满 15s)
    const step15 = stepDeviceMonitorState(state, {
      ...baseSample,
      cpuPercent: 40,
      memoryPercent: 92,
      nowMs: 16_000,
    });
    expect(step15.becameOverloaded).toBe(true);
    expect(step15.nextState.isOverloaded).toBe(true);
    expect(step15.nextState.lastMetrics?.overloadDurationSec).toBe(15);

    // t = 20s (继续维持告警)
    const step20 = stepDeviceMonitorState(step15.nextState, {
      ...baseSample,
      cpuPercent: 40,
      memoryPercent: 93,
      nowMs: 21_000,
    });
    expect(step20.becameOverloaded).toBe(false);
    expect(step20.nextState.isOverloaded).toBe(true);
    expect(step20.nextState.lastMetrics?.overloadDurationSec).toBe(20);
  });

  it('进入告警态后，落到 85%~90% 区间时不解除（回差保护），低于 85% 持续满 4 秒才解除', () => {
    let state = createInitialDeviceMonitorState();

    // 建立告警态
    state = stepDeviceMonitorState(state, { ...baseSample, cpuPercent: 95, memoryPercent: 30, nowMs: 0 }).nextState;
    state = stepDeviceMonitorState(state, { ...baseSample, cpuPercent: 95, memoryPercent: 30, nowMs: 15_000 }).nextState;
    expect(state.isOverloaded).toBe(true);

    // 掉到 88%（低于 90%，但高于 85%），维持告警态且不开启恢复计时
    state = stepDeviceMonitorState(state, { ...baseSample, cpuPercent: 88, memoryPercent: 30, nowMs: 18_000 }).nextState;
    expect(state.isOverloaded).toBe(true);
    expect(state.recoveryStartedAt).toBeNull();

    // 掉到 80%（低于 85%），开启恢复观察
    state = stepDeviceMonitorState(state, { ...baseSample, cpuPercent: 80, memoryPercent: 30, nowMs: 20_000 }).nextState;
    expect(state.isOverloaded).toBe(true);
    expect(state.recoveryStartedAt).toBe(20_000);

    // 持续 3 秒（23s），还差 1 秒，未解除
    state = stepDeviceMonitorState(state, { ...baseSample, cpuPercent: 80, memoryPercent: 30, nowMs: 23_000 }).nextState;
    expect(state.isOverloaded).toBe(true);

    // 持续 4 秒（24s），触发解除（becameNormal: true）
    const stepDone = stepDeviceMonitorState(state, { ...baseSample, cpuPercent: 78, memoryPercent: 30, nowMs: 24_000 });
    expect(stepDone.becameNormal).toBe(true);
    expect(stepDone.nextState.isOverloaded).toBe(false);
    expect(stepDone.nextState.lastMetrics?.overloadDurationSec).toBe(0);
  });

  it('阈值等值边界：恰好 90% 计为高负载、恰好 85% 不开启恢复计时', () => {
    let state = createInitialDeviceMonitorState();

    // 恰好 90% 持续满 15s 必须触发（>= 口径，不是 >）
    state = stepDeviceMonitorState(state, { ...baseSample, cpuPercent: 90, memoryPercent: 30, nowMs: 0 }).nextState;
    const at90 = stepDeviceMonitorState(state, { ...baseSample, cpuPercent: 90, memoryPercent: 30, nowMs: 15_000 });
    expect(at90.becameOverloaded).toBe(true);

    // 处于告警态时跌到恰好 85%：不开启恢复计时（< 口径，不是 <=）
    const at85 = stepDeviceMonitorState(at90.nextState, { ...baseSample, cpuPercent: 85, memoryPercent: 30, nowMs: 20_000 });
    expect(at85.nextState.isOverloaded).toBe(true);
    expect(at85.nextState.recoveryStartedAt).toBeNull();

    // 再降 0.1 个百分点才开启恢复观察
    const at849 = stepDeviceMonitorState(at85.nextState, { ...baseSample, cpuPercent: 84.9, memoryPercent: 30, nowMs: 22_000 });
    expect(at849.nextState.isOverloaded).toBe(true);
    expect(at849.nextState.recoveryStartedAt).toBe(22_000);
  });

  it('墙钟回拨不误触发、不误解除，时长不为负', () => {
    let state = createInitialDeviceMonitorState();

    // t=20000 起算高负载
    state = stepDeviceMonitorState(state, { ...baseSample, cpuPercent: 95, memoryPercent: 30, nowMs: 20_000 }).nextState;
    expect(state.overloadStartedAt).toBe(20_000);

    // 回拨到 19000：时长被钳到 0，且不得因此凑满 15s
    const back = stepDeviceMonitorState(state, { ...baseSample, cpuPercent: 95, memoryPercent: 30, nowMs: 19_000 });
    expect(back.becameOverloaded).toBe(false);
    expect(back.nextState.isOverloaded).toBe(false);
    expect(back.nextState.lastMetrics?.overloadDurationSec).toBe(0);

    // 反向：告警态的恢复观察期内回拨，同样不得提前解除
    let alerted = createInitialDeviceMonitorState();
    alerted = stepDeviceMonitorState(alerted, { ...baseSample, cpuPercent: 95, memoryPercent: 30, nowMs: 0 }).nextState;
    alerted = stepDeviceMonitorState(alerted, { ...baseSample, cpuPercent: 95, memoryPercent: 30, nowMs: 15_000 }).nextState;
    expect(alerted.isOverloaded).toBe(true);
    alerted = stepDeviceMonitorState(alerted, { ...baseSample, cpuPercent: 50, memoryPercent: 30, nowMs: 16_000 }).nextState;
    expect(alerted.recoveryStartedAt).toBe(16_000);

    const rolledBack = stepDeviceMonitorState(alerted, { ...baseSample, cpuPercent: 50, memoryPercent: 30, nowMs: 15_500 });
    expect(rolledBack.becameNormal).toBe(false);
    expect(rolledBack.nextState.isOverloaded).toBe(true);
  });

  it('告警态下若 overloadStartedAt 异常缺失，自愈补齐起算点且时长不为 0', () => {
    // 模拟处于 isOverloaded 态但 overloadStartedAt 为 null 的异常输入
    const stateWithNullStart = {
      isOverloaded: true,
      overloadStartedAt: null,
      recoveryStartedAt: null,
      lastMetrics: null,
    };

    const res = stepDeviceMonitorState(stateWithNullStart, { ...baseSample, cpuPercent: 95, memoryPercent: 30, nowMs: 30_000 });
    expect(res.nextState.isOverloaded).toBe(true);
    // 自愈补齐为 nowMs - 15000 = 15000
    expect(res.nextState.overloadStartedAt).toBe(15_000);
    // 时长必须 >= 15 秒，绝不能塌缩为 0
    expect(res.nextState.lastMetrics?.overloadDurationSec).toBe(15);
  });
});

describe('sanitizeDeviceThresholds & deviceMonitorConfigFromUser', () => {
  it('合法数值正常保留并取整', () => {
    const res = sanitizeDeviceThresholds({ thresholdPercent: 75.4, minDurationSec: 20.8 });
    expect(res).toEqual({ thresholdPercent: 75, minDurationSec: 21 });
  });

  it('越界数值安全钳位到合法边界', () => {
    const low = sanitizeDeviceThresholds({ thresholdPercent: 0, minDurationSec: 0 });
    expect(low).toEqual({ thresholdPercent: DEVICE_THRESHOLD_MIN_PERCENT, minDurationSec: DEVICE_DURATION_MIN_SEC });

    const high = sanitizeDeviceThresholds({ thresholdPercent: 120, minDurationSec: 1000 });
    expect(high).toEqual({ thresholdPercent: DEVICE_THRESHOLD_MAX_PERCENT, minDurationSec: DEVICE_DURATION_MAX_SEC });
  });

  it('用户填低阈值必须原样保留（曾误设下限 50，填 10 被静默抬到 50）', () => {
    expect(sanitizeDeviceThresholds({ thresholdPercent: 10, minDurationSec: 5 }).thresholdPercent).toBe(10);
    expect(sanitizeDeviceThresholds({ thresholdPercent: 1, minDurationSec: 5 }).thresholdPercent).toBe(1);
    expect(DEVICE_THRESHOLD_MIN_PERCENT).toBeLessThanOrEqual(1);
  });

  it('低阈值下回差带不塌为负、不永久挂起', () => {
    // 阈值 1%：max(1, 1−5) = 1 → 回差带宽度 0（失去阻尼但不为负）
    const cfg = deviceMonitorConfigFromUser(1, 5);
    expect(cfg.overloadThresholdPercent).toBe(1);
    expect(cfg.recoveryThresholdPercent).toBeGreaterThanOrEqual(1);
    // 阈值 10%：回差带 5~10，正常迟滞
    expect(deviceMonitorConfigFromUser(10, 5).recoveryThresholdPercent).toBe(5);
  });

  it('非法/非数值安全回退默认配置', () => {
    const res = sanitizeDeviceThresholds({ thresholdPercent: 'abc', minDurationSec: NaN });
    expect(res).toEqual({
      thresholdPercent: DEFAULT_DEVICE_MONITOR_CONFIG.overloadThresholdPercent,
      minDurationSec: DEFAULT_DEVICE_MONITOR_CONFIG.overloadMinDurationSec,
    });
  });

  it('deviceMonitorConfigFromUser 正确派生回差带（-5%）', () => {
    const cfg = deviceMonitorConfigFromUser(80, 10);
    expect(cfg.overloadThresholdPercent).toBe(80);
    expect(cfg.overloadMinDurationSec).toBe(10);
    expect(cfg.recoveryThresholdPercent).toBe(75);
    expect(cfg.recoveryMinDurationSec).toBe(DEFAULT_DEVICE_MONITOR_CONFIG.recoveryMinDurationSec);
  });
});
