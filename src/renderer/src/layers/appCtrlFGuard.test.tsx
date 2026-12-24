// @vitest-environment jsdom
/**
 * App Ctrl+F 守卫 — 计划 I8 的可红锚点。
 *
 * 计划要求的文件名是 GlobalSearchDialog.shortcut.test.tsx；本会话允许面不包含
 * 该组件文件，故把同一契约收在 layers 测试目录：静态锚定 App.tsx 的守卫行 +
 * 行为验证 anyOverlayOpen() 随 LayerSurface 挂载/卸载变化。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings } from '@shared/types';
import App from '../App';
import { anyBlockingOverlayOpen, anyOverlayOpen as anyShortcutOverlayOpen } from '../shortcuts';
import { useChatStore } from '../store/chatStore';
import LayerSurface from './LayerSurface';
import { registerLegacyEscapeEntry, resetEscapeOrder } from './escapeOrder';
import { anyOverlayOpen, reset } from './layerStore';
import { mountWithLayerRoot } from './testUtils';

const roots: Root[] = [];

function installAppMocks(): void {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  const noopUnsub = (): (() => void) => () => {};
  const bridge = new Proxy<Record<string, unknown>>(
    {
      platform: 'linux',
      systemThemeGet: vi.fn().mockResolvedValue(true),
      windowChromeState: vi.fn().mockResolvedValue({ focused: true, maximized: false }),
      notificationList: vi.fn().mockResolvedValue([]),
      raceList: vi.fn().mockResolvedValue([]),
      sessionList: vi.fn().mockResolvedValue([]),
      appUpdateGetState: vi.fn().mockResolvedValue({ status: 'idle', version: '1.1.0' }),
      providerQuota: vi.fn().mockResolvedValue([]),
      usageStats: vi.fn().mockResolvedValue({
        totals: { requests: 0, totalTokens: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPartial: false },
        byEngine: [],
        byModel: [],
        trend: [],
      }),
      engineConfigsSnapshot: vi.fn().mockResolvedValue({ engines: {} }),
      loginItemGet: vi.fn().mockResolvedValue({ openAtLogin: false }),
      contextMenuStatus: vi.fn().mockResolvedValue({ installed: false, supported: false }),
      deviceMetricsGet: vi.fn().mockResolvedValue(null),
      browserStatus: vi.fn().mockResolvedValue({ running: false }),
      computerStatus: vi.fn().mockResolvedValue({ running: false }),
    },
    {
      get(target, prop) {
        if (typeof prop !== 'string') return undefined;
        if (prop in target) return target[prop];
        if (prop.startsWith('on')) return () => noopUnsub;
        return vi.fn().mockResolvedValue(undefined);
      },
    },
  );
  Object.defineProperty(window, 'cyberslots', { value: bridge, writable: true, configurable: true });
}

beforeEach(() => {
  reset();
  resetEscapeOrder();
  installAppMocks();
  useChatStore.setState({
    settings: {
      ...(useChatStore.getState().settings as AppSettings),
      language: 'zh',
      themeMode: 'dark',
      workspaces: [],
      engineOrder: ['codex', 'claude'],
      onboardingCompleted: true,
    } as AppSettings,
    sidebarSearchOpen: false,
    onboardingOpen: false,
    shellView: null,
    activeSessionId: null,
  });
});

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => {
      r.unmount();
    });
  }
  reset();
  resetEscapeOrder();
  document.body.innerHTML = '';
});

describe('App Ctrl+F 守卫', () => {
  it('挂载真实 App：启动蒙层期拦截 Ctrl+F；蒙层结束后正常打开；WelcomeOverlay 或活跃 LayerSurface 打开时拦截 Ctrl+F', async () => {
    vi.useFakeTimers();
    try {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push(root);
      await act(async () => {
        root.render(<App />);
      });

      // 启动蒙层期间：Ctrl+F 必须被拦住
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(useChatStore.getState().sidebarSearchOpen).toBe(false);

      // 推进启动蒙层结束（700ms 最短停留 + 280ms 淡出）
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1100);
      });

      // 无浮层：Ctrl+F 正常打开侧栏搜索
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(useChatStore.getState().sidebarSearchOpen).toBe(true);

      // 关闭后打开 WelcomeOverlay（onboardingOpen=true）：Ctrl+F 必须被拦住
      await act(async () => {
        useChatStore.setState({ sidebarSearchOpen: false, onboardingOpen: true });
      });
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(useChatStore.getState().sidebarSearchOpen).toBe(false);

      // 关闭 WelcomeOverlay 后直接往 App 已有 window root 内挂 LayerSurface（不双挂 LayerRoot）
      await act(async () => {
        useChatStore.setState({ onboardingOpen: false });
      });
      const overlayHost = document.createElement('div');
      document.body.appendChild(overlayHost);
      const overlayRoot = createRoot(overlayHost);
      await act(async () => {
        overlayRoot.render(
          <LayerSurface mode="window" z="z-40" source="test.ctrlF.app">
            <div>layer</div>
          </LayerSurface>,
        );
      });
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(useChatStore.getState().sidebarSearchOpen).toBe(false);
      await act(async () => {
        overlayRoot.unmount();
      });
      overlayHost.remove();
      // 卸载浮层后 Ctrl+F 恢复可用
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
      });
      expect(useChatStore.getState().sidebarSearchOpen).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('anyOverlayOpen() / anyBlockingOverlayOpen() 随 active surface 切换，且页面级 legacy Esc 不误拦 Ctrl+F', async () => {
    expect(anyOverlayOpen()).toBe(false);
    expect(anyBlockingOverlayOpen()).toBe(false);

    const legacy = registerLegacyEscapeEntry(() => undefined);
    expect(anyShortcutOverlayOpen()).toBe(true);
    expect(anyBlockingOverlayOpen()).toBe(false);
    legacy.unregister();

    useChatStore.setState({ onboardingOpen: true });
    expect(anyBlockingOverlayOpen()).toBe(true);
    useChatStore.setState({ onboardingOpen: false });

    const h = await mountWithLayerRoot(
      'window',
      <LayerSurface mode="window" z="z-40" source="test.ctrlF">
        <div>layer</div>
      </LayerSurface>,
    );
    expect(anyOverlayOpen()).toBe(true);
    expect(anyBlockingOverlayOpen()).toBe(true);
    await h.unmount();
    expect(anyOverlayOpen()).toBe(false);
    expect(anyBlockingOverlayOpen()).toBe(false);
  });
});
