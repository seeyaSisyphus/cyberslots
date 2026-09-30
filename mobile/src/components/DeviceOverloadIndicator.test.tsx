/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeviceOverloadIndicator } from './DeviceOverloadIndicator';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { DevicePerformanceMetrics } from '@shared/deviceMetrics';

const roots: Root[] = [];

function overloaded(overrides: Partial<DevicePerformanceMetrics> = {}): DevicePerformanceMetrics {
  return {
    cpuPercent: 91.8,
    memoryPercent: 95.2,
    usedMemoryBytes: 30 * 1024 * 1024 * 1024,
    totalMemoryBytes: 32 * 1024 * 1024 * 1024,
    cpuModel: 'Core i7',
    cpuCores: 8,
    isOverloaded: true,
    overloadDurationSec: 20,
    timestamp: Date.now(),
    ...overrides,
  };
}

describe('DeviceOverloadIndicator', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({ deviceMetrics: null });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  function renderIndicator(compact = false): HTMLElement {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    act(() => {
      root.render(<DeviceOverloadIndicator compact={compact} />);
    });
    return host;
  }

  it('未超载（deviceMetrics 为空或 isOverloaded 为 false）时不渲染任何元素', () => {
    const host1 = renderIndicator();
    expect(host1.querySelector('[data-testid="device-overload-indicator"]')).toBeNull();

    act(() => {
      useRemoteStore.setState({ deviceMetrics: overloaded({ isOverloaded: false, overloadDurationSec: 0 }) });
    });

    const host2 = renderIndicator();
    expect(host2.querySelector('[data-testid="device-overload-indicator"]')).toBeNull();
  });

  it('超载（isOverloaded 为 true）时渲染指示器并显示 CPU 和内存百分比', () => {
    act(() => {
      useRemoteStore.setState({ deviceMetrics: overloaded() });
    });

    const host = renderIndicator();
    const btn = host.querySelector('[data-testid="device-overload-indicator"]');
    expect(btn).toBeTruthy();
    expect(btn?.textContent).toContain('92%/95%');
  });

  it('点击指示器展开详情抽屉：断言落在抽屉节点上（指示器自身文本会污染 body 断言）', () => {
    act(() => {
      useRemoteStore.setState({
        deviceMetrics: overloaded({ cpuModel: 'Intel(R) Core(TM) i7-6700K', cpuPercent: 95, memoryPercent: 92 }),
      });
    });

    const host = renderIndicator();
    // 断言前：抽屉必须不存在（防「改坏抽屉仍全绿」）
    expect(document.querySelector('[data-testid="device-overload-sheet"]')).toBeNull();

    const btn = host.querySelector<HTMLButtonElement>('[data-testid="device-overload-indicator"]');
    act(() => {
      btn?.click();
    });

    const sheet = document.querySelector('[data-testid="device-overload-sheet"]');
    expect(sheet).toBeTruthy();
    expect(sheet?.textContent).toContain('Intel(R) Core(TM) i7-6700K');
    expect(sheet?.textContent).toContain('95%');
    expect(sheet?.textContent).toContain('92%');
    // 本地化标签（英文环境下不得再出现硬编码中文）
    expect(sheet?.textContent).toContain('已用');
  });

  it('超载解除后复位：抽屉关闭且下一轮超载不自动重开', () => {
    act(() => {
      useRemoteStore.setState({ deviceMetrics: overloaded() });
    });
    const host = renderIndicator();
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="device-overload-indicator"]')?.click();
    });
    expect(document.querySelector('[data-testid="device-overload-sheet"]')).toBeTruthy();

    // 回落到安全水位（状态机 85%+4s 的常规恢复路径）
    act(() => {
      useRemoteStore.setState({ deviceMetrics: overloaded({ isOverloaded: false, overloadDurationSec: 0, timestamp: Date.now() + 1 }) });
    });
    expect(document.querySelector('[data-testid="device-overload-sheet"]')).toBeNull();

    // 新一轮超载：抽屉必须保持关闭（用户的打开意图不得跨周期继承）
    act(() => {
      useRemoteStore.setState({ deviceMetrics: overloaded({ timestamp: Date.now() + 2 }) });
    });
    expect(host.querySelector('[data-testid="device-overload-indicator"]')).toBeTruthy();
    expect(document.querySelector('[data-testid="device-overload-sheet"]')).toBeNull();
  });

  it('英文环境下抽屉不含硬编码中文（契约 206）', () => {
    useI18nStore.getState().setLocale('en');
    act(() => {
      useRemoteStore.setState({ deviceMetrics: overloaded() });
    });
    const host = renderIndicator();
    act(() => {
      host.querySelector<HTMLButtonElement>('[data-testid="device-overload-indicator"]')?.click();
    });

    const sheet = document.querySelector('[data-testid="device-overload-sheet"]');
    expect(sheet).toBeTruthy();
    expect(sheet?.textContent).toContain('Used');
    expect(sheet?.textContent).toContain('Total');
    expect(sheet?.textContent).toContain('cores');
    expect(sheet?.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('链路断开清空投影后指示器消失（不把冻结读数当现状展示）', () => {
    act(() => {
      useRemoteStore.setState({ deviceMetrics: overloaded() });
    });
    const host = renderIndicator();
    expect(host.querySelector('[data-testid="device-overload-indicator"]')).toBeTruthy();

    // 断连：store 侧清空（client.onState 非 ready 分支 / unpair 重置同口径）
    act(() => {
      useRemoteStore.setState({ deviceMetrics: null });
    });
    expect(host.querySelector('[data-testid="device-overload-indicator"]')).toBeNull();
  });
});
