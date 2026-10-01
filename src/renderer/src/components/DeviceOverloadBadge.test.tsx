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
      thresholdPercent: 90,
    });

    await act(async () => {
      root.render(<DeviceOverloadBadge />);
    });

    expect(container.querySelector('[data-testid="device-overload-badge"]')).toBeNull();
  });

  it('过载时渲染 ⚡+CPU/内存 数据胶囊（与手机端同构），点击展开详情面板', async () => {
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
      thresholdPercent: 90,
    });

    await act(async () => {
      root.render(<DeviceOverloadBadge />);
    });

    const badge = container.querySelector('[data-testid="device-overload-badge"]');
    expect(badge).toBeTruthy();
    // 与手机端指示器同构：⚡ + 取整后的 CPU%/内存%
    expect(badge?.textContent).toContain('⚡');
    expect(badge?.textContent).toContain('92%');
    expect(badge?.textContent).toContain('96%');
    // 无底色块：不是整块琥珀背景（仅纯文字 + hover 反馈）
    expect(badge?.className).not.toContain('bg-warn');
    // 默认面板未展开
    expect(document.body.querySelector('[data-testid="device-overload-panel"]')).toBeNull();

    // hover 不再弹 tooltip（交互心智 = 点击开面板）
    await act(async () => {
      badge?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 450);
      await promise;
    });
    expect(document.body.querySelector('[role="tooltip"]')).toBeNull();

    // 点击展开面板
    await act(async () => {
      (badge as HTMLButtonElement).click();
    });

    const panel = document.body.querySelector('[data-testid="device-overload-panel"]');
    expect(panel).toBeTruthy();
    expect(panel?.textContent).toContain('92%');
    expect(panel?.textContent).toContain('96%');
  });

  it('时长原样透传：0 值不得被渲染层兜底成 15s（失真读数必须可区分）', async () => {
    mockGetMetrics.mockResolvedValue({
      cpuPercent: 92.4,
      memoryPercent: 95.8,
      usedMemoryBytes: 30 * 1024 * 1024 * 1024,
      totalMemoryBytes: 32 * 1024 * 1024 * 1024,
      cpuModel: 'Intel Core i7',
      cpuCores: 8,
      isOverloaded: true,
      overloadDurationSec: 0,
      timestamp: Date.now(),
      thresholdPercent: 90,
    });

    await act(async () => {
      root.render(<DeviceOverloadBadge />);
    });

    const badge = container.querySelector('[data-testid="device-overload-badge"]');
    expect(badge).toBeTruthy();
    // 曾把主进程恒 0 的失真值兜底成恒定「持续 15s」——0 必须原样透传
    expect(badge?.getAttribute('aria-label')).toContain('0s');
    expect(badge?.getAttribute('aria-label')).not.toContain('15s');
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
          thresholdPercent: 90,
          timestamp: Date.now(),
        });
      }
    });

    const badge = container.querySelector('[data-testid="device-overload-badge"]');
    expect(badge).toBeTruthy();

    // 点击展开面板
    await act(async () => {
      (badge as HTMLButtonElement).click();
    });
    const panel = document.body.querySelector('[data-testid="device-overload-panel"]');
    expect(panel).toBeTruthy();
    expect(panel?.textContent).toContain('91%');
    // 单项超载精准着色：CPU 91% (>=90%) 亮 warn，内存 40% (<90%) 不亮 warn
    const allTabular = panel?.querySelectorAll('.tabular-nums');
    expect(allTabular?.[0]?.textContent).toBe('91%');
    expect(allTabular?.[0]?.className).toContain('text-warn');
    expect(allTabular?.[1]?.textContent).toBe('40%');
    expect(allTabular?.[1]?.className).not.toContain('text-warn');
    expect(allTabular?.[1]?.className).toContain('text-ink');
    // 推送恢复正常
    await act(async () => {
      for (const l of listeners) {
        l({
          cpuPercent: 40,
          memoryPercent: 40,
          usedMemoryBytes: 8 * 1024 * 1024 * 1024,
          totalMemoryBytes: 16 * 1024 * 1024 * 1024,
          cpuModel: 'AMD Ryzen',
          thresholdPercent: 90,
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
