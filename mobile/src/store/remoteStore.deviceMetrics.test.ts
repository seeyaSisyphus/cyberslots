/**
 * @vitest-environment jsdom
 *
 * 硬件告警投影的生命周期契约（契约 203：每条断言都要能红）。
 *
 * 指示器表达的是主机「当前」状态，而非可容忍的陈旧列表：链路不在位时
 * 必须清空 `deviceMetrics`，否则主机退出/崩溃后手机端会把冻结读数
 * 无限期当成「电脑高负载」展示（push 只走 authed conn，断连后永不纠正）。
 */
import { describe, expect, it, beforeEach } from 'vitest';
import { connStatePatch, useRemoteStore } from './remoteStore';
import type { DevicePerformanceMetrics } from '@shared/deviceMetrics';

const OVERLOADED: DevicePerformanceMetrics = {
  cpuPercent: 95,
  memoryPercent: 92,
  usedMemoryBytes: 29 * 1024 * 1024 * 1024,
  totalMemoryBytes: 32 * 1024 * 1024 * 1024,
  cpuModel: 'Core i7',
  cpuCores: 8,
  isOverloaded: true,
  overloadDurationSec: 20,
  timestamp: 1_700_000_000_000,
  thresholdPercent: 90,
};

describe('硬件告警投影的清理契约', () => {
  beforeEach(() => {
    useRemoteStore.setState({ deviceMetrics: OVERLOADED });
  });

  it('非 ready 态清空 deviceMetrics（断连即撤下告警）', () => {
    for (const state of ['disconnected', 'connecting', 'authenticating', 'reconnecting'] as const) {
      useRemoteStore.setState({ deviceMetrics: OVERLOADED });
      const patch = connStatePatch(state);
      expect(patch.deviceMetrics, `${state} 必须清空告警投影`).toBeNull();
      expect(patch.connState).toBe(state);
    }
  });

  it('ready 态保留现有投影（不误清，auth 补推会随后带回最新值）', () => {
    const patch = connStatePatch('ready');
    expect(patch.connState).toBe('ready');
    // 未显式携带 deviceMetrics 键 = 保留 store 现值
    expect('deviceMetrics' in patch).toBe(false);
  });

  it('unpair 重置清空 deviceMetrics（换主机前不残留上一台读数）', () => {
    useRemoteStore.getState().unpair();
    expect(useRemoteStore.getState().deviceMetrics).toBeNull();
  });
});
