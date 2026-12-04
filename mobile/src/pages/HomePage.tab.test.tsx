/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

import HomePage from './HomePage';
import { client, useRemoteStore } from '../store/remoteStore';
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
      refreshAll: vi.fn().mockResolvedValue(true),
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

  describe('待审批横幅点击：先对账再导航（幽灵卡收口）', () => {
    const ghost = {
      sessionId: 's-1',
      requestId: 'req-1',
      isQuestion: false,
      title: '执行危险命令',
      dangerous: false,
      options: [],
      createdAt: Date.now(),
    };

    /** 只放行 approval.list；其余 RPC 一律断连失败 —— 免得首页挂载那轮 refreshAll
     *  用空快照把测试用例布置的 approvals 冲掉。 */
    function mockApprovalList(value: unknown): void {
      vi.spyOn(client, 'isConnected').mockReturnValue(true);
      vi.spyOn(client, 'call').mockImplementation(((method: string) => {
        if (method === 'approval.list') return Promise.resolve(value);
        return Promise.reject(new Error('offline'));
      }) as unknown as typeof client.call);
    }

    it('宿主快照里已经没有这张卡 → 清掉横幅并如实提示，不跳进没有卡的会话', async () => {
      useRemoteStore.setState({ approvals: [ghost] as never });
      mockApprovalList([]);
      const root = createRoot(container);
      await act(async () => {
        root.render(<HomePage />);
      });
      expect(container.textContent).toContain('等待授权审批');

      const header = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('点击处理'),
      );
      expect(header, '横幅标题「点击处理」必须可点（真机事故：点了没反应）').toBeTruthy();
      await act(async () => {
        header!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(useRemoteStore.getState().approvals).toEqual([]);
      expect(useRemoteStore.getState().toast?.message ?? '').toContain('已处理或已超时');
      expect(location.hash, '已失效的审批不应导航').not.toBe('#session/s-1');
      expect(container.textContent).not.toContain('等待授权审批');

      await act(async () => {
        root.unmount();
      });
    });

    it('宿主仍有这张卡 → 导航到对应会话（不清空横幅）', async () => {
      useRemoteStore.setState({ approvals: [ghost] as never });
      mockApprovalList([ghost]);
      const root = createRoot(container);
      await act(async () => {
        root.render(<HomePage />);
      });

      const row = Array.from(container.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('执行危险命令'),
      );
      expect(row).toBeTruthy();
      await act(async () => {
        row!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(location.hash).toBe('#session/s-1');
      expect(useRemoteStore.getState().approvals.map((a) => a.requestId)).toEqual(['req-1']);

      await act(async () => {
        root.unmount();
      });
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

    // jsdom 没有布局引擎：scrollHeight / clientHeight 恒 0，于是
    // `scrollHeight - scrollTop - clientHeight <= 4` 恒真 → 组件会一直判「已滚到底」
    // 并去掉底部羽化（真实浏览器里不会）。这里显式给出几何，才能验证「未到底 → 底部羽化」。
    Object.defineProperty(scrollEl, 'scrollHeight', { value: 600, configurable: true });
    Object.defineProperty(scrollEl, 'clientHeight', { value: 400, configurable: true });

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

  it('首页内容列表容器隐藏滚动条（no-scrollbar）且保持左右对称呼吸留白防宽度跳变', async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<HomePage />);
    });

    const scrollEl = container.querySelector('.overflow-y-auto') as HTMLDivElement | null;
    expect(scrollEl).toBeTruthy();
    // 滚动能力保留（手势/惯性滚动完整），仅视觉上隐藏滚动条 —— 契约 357 的显式选边。
    expect(scrollEl?.classList.contains('no-scrollbar')).toBe(true);
    // 滚动条不再占位，对称呼吸留白由 pl-4/pr-4 各 16px 承担（旧版 pr-3 + 4px 槽位同宽）。
    expect(scrollEl?.classList.contains('pl-4')).toBe(true);
    expect(scrollEl?.classList.contains('pr-4')).toBe(true);
    // 槽位预留类必须缺席：scrollbar-width:none 下它不再生效（实测占位 0px），留着只会谎报防抖机制。
    expect(scrollEl?.classList.contains('scrollbar-stable')).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });
});
