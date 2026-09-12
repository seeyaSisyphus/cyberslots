/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

import HomePage from './HomePage';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

describe('HomePage 顶部 Tab 切换测试', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    global.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
    localStorage.clear();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'ready',
      sessions: [],
      approvals: [],
      notifications: [],
      crons: [],
      sessionsLoaded: true,
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshRaces: vi.fn().mockResolvedValue(undefined),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    document.body.removeChild(container);
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('在有待审批项时列表顶部动态渲染审批提醒卡片，无审批时自然隐去', async () => {
    // 设置含有 1 条待审批
    useRemoteStore.setState({
      approvals: [
        {
          sessionId: 's-1',
          requestId: 'req-1',
          isQuestion: false,
          title: '执行危险命令',
          dangerous: false,
          options: [],
          createdAt: Date.now(),
        },
      ] as never,
    });

    const root = createRoot(container);
    await act(async () => {
      root.render(<HomePage />);
    });

    // 证明列表顶部渲染了待审批提醒
    expect(container.textContent).toContain('等待授权审批');
    expect(container.textContent).toContain('执行危险命令');

    // 清空审批后自动隐去
    await act(async () => {
      useRemoteStore.setState({ approvals: [] });
    });
    expect(container.textContent).not.toContain('等待授权审批');

    await act(async () => {
      root.unmount();
    });
  });

  it('首页内容列表滚动时动态激活顶部羽化遮罩防硬切，滚回顶部自动恢复', async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<HomePage />);
    });

    // 找到可滚动的列表容器
    const scrollEl = container.querySelector('.overflow-y-auto') as HTMLDivElement | null;
    expect(scrollEl).toBeTruthy();

    const getMask = (el: HTMLElement | null): string => {
      if (!el) return '';
      const key = Object.keys(el).find((k) => k.startsWith('__reactProps'));
      const style = (key ? (el as unknown as Record<string, { style?: Record<string, string> }>)[key]?.style : {}) ?? {};
      return style.maskImage || style.WebkitMaskImage || el.style.maskImage || el.style.webkitMaskImage || '';
    };

    // 1. 初始未滚动状态（scrollTop = 0）：仅底部羽化，顶部不羽化保证卡片清晰
    const initialMask = getMask(scrollEl);
    expect(initialMask).toContain('calc(100% - 36px)');
    expect(initialMask).not.toContain('transparent 0px');

    // 2. 模拟向上滚动（scrollTop = 20）：触发顶部 36px 羽化渐变
    Object.defineProperty(scrollEl, 'scrollTop', { value: 20, writable: true, configurable: true });
    await act(async () => {
      scrollEl?.dispatchEvent(new Event('scroll'));
    });

    const scrolledMask = getMask(scrollEl);
    expect(scrolledMask).toContain('transparent 0px');
    expect(scrolledMask).toContain('36px');

    // 3. 模拟滚回顶部（scrollTop = 0）：恢复仅底部羽化
    Object.defineProperty(scrollEl, 'scrollTop', { value: 0, writable: true, configurable: true });
    await act(async () => {
      scrollEl?.dispatchEvent(new Event('scroll'));
    });

    const resetMask = getMask(scrollEl);
    expect(resetMask).toContain('calc(100% - 36px)');
    expect(resetMask).not.toContain('transparent 0px');

    await act(async () => {
      root.unmount();
    });
  });

  it('首页内容列表容器挂载 scrollbar-stable 与对称补偿 padding 防展开折叠时宽度跳变', async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<HomePage />);
    });

    const scrollEl = container.querySelector('.overflow-y-auto') as HTMLDivElement | null;
    expect(scrollEl).toBeTruthy();
    expect(scrollEl?.classList.contains('scrollbar-stable')).toBe(true);
    expect(scrollEl?.classList.contains('pl-4')).toBe(true);
    expect(scrollEl?.classList.contains('pr-3')).toBe(true);

    // 验证 style 声明了 scrollbarGutter: 'stable'
    const key = Object.keys(scrollEl!).find((k) => k.startsWith('__reactProps'));
    const style = (key ? (scrollEl as unknown as Record<string, { style?: Record<string, string> }>)[key]?.style : {}) ?? {};
    expect(style.scrollbarGutter || scrollEl?.style.scrollbarGutter).toBe('stable');

    await act(async () => {
      root.unmount();
    });
  });
});
