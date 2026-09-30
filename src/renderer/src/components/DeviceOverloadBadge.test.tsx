// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceOverloadBadge } from './DeviceOverloadBadge';
import type { CyberSlotsApi } from '@shared/ipc';
import type { DevicePerformanceMetrics } from '@shared/deviceMetrics';

describe('DeviceOverloadBadge', () => {
  let listeners: ((m: DevicePerformanceMetrics) => void)[] = [];
  let mockGetMetrics = vi.fn<() => Promise<DevicePerformanceMetrics | null>>();
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    listeners = [];
    mockGetMetrics = vi.fn().mockResolvedValue(null);
    window.cyberslots = {
      ...window.cyberslots,
      deviceGetMetrics: mockGetMetrics,
      onDeviceMetrics: (fn: (m: DevicePerformanceMetrics) => void) => {
        listeners.push(fn);
        return () => {
          listeners = listeners.filter((l) => l !== fn);
        };
      },
    } as unknown as CyberSlotsApi;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    // 注销守卫：组件 cleanup 被删掉时这里必须变红（否则常驻挂载的窗口
    // 每次重挂载都会泄漏一条 IPC 回调）。
    expect(listeners).toHaveLength(0);
    container.remove();
    document.body.innerHTML = '';
  });

  it('未过载时（isOverloaded 为 false）不渲染任何元素', async () => {
    mockGetMetrics.mockResolvedValue({
      cpuPercent: 50,
      memoryPercent: 60,
      usedMemoryBytes: 16 * 1024 * 1024 * 1024,
      totalMemoryBytes: 32 * 1024 * 1024 * 1024,
      cpuModel: 'Intel Core i7',
      cpuCores: 8,
      isOverloaded: false,
      overloadDurationSec: 0,
      timestamp: Date.now(),
    });

    await act(async () => {
      root.render(<DeviceOverloadBadge />);
    });

    expect(container.querySelector('[data-testid="device-overload-badge"]')).toBeNull();
  });

  it('过载时（isOverloaded 为 true）渲染 CPU 和内存数值', async () => {
    mockGetMetrics.mockResolvedValue({
      cpuPercent: 92.4,
      memoryPercent: 95.8,
      usedMemoryBytes: 30 * 1024 * 1024 * 1024,
      totalMemoryBytes: 32 * 1024 * 1024 * 1024,
      cpuModel: 'Intel Core i7',
      cpuCores: 8,
      isOverloaded: true,
      overloadDurationSec: 18,
      timestamp: Date.now(),
    });

    await act(async () => {
      root.render(<DeviceOverloadBadge />);
    });

    const badge = container.querySelector('[data-testid="device-overload-badge"]');
    expect(badge).toBeTruthy();
    expect(badge?.textContent).toContain('92%');
    expect(badge?.textContent).toContain('96%');
  });

  it('收到实时事件推送后动态显隐', async () => {
    await act(async () => {
      root.render(<DeviceOverloadBadge />);
    });
    expect(container.querySelector('[data-testid="device-overload-badge"]')).toBeNull();

    // 推送过载
    await act(async () => {
      for (const l of listeners) {
        l({
          cpuPercent: 91,
          memoryPercent: 40,
          usedMemoryBytes: 8 * 1024 * 1024 * 1024,
          totalMemoryBytes: 16 * 1024 * 1024 * 1024,
          cpuModel: 'AMD Ryzen',
          cpuCores: 16,
          isOverloaded: true,
          overloadDurationSec: 15,
          timestamp: Date.now(),
        });
      }
    });

    const badge = container.querySelector('[data-testid="device-overload-badge"]');
    expect(badge).toBeTruthy();
    expect(badge?.textContent).toContain('91%');

    // 推送恢复正常
    await act(async () => {
      for (const l of listeners) {
        l({
          cpuPercent: 40,
          memoryPercent: 40,
          usedMemoryBytes: 8 * 1024 * 1024 * 1024,
          totalMemoryBytes: 16 * 1024 * 1024 * 1024,
          cpuModel: 'AMD Ryzen',
          cpuCores: 16,
          isOverloaded: false,
          overloadDurationSec: 0,
          timestamp: Date.now(),
        });
      }
    });

    expect(container.querySelector('[data-testid="device-overload-badge"]')).toBeNull();
  });
});
