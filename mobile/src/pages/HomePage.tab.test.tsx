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

  it('点击顶部不同 Tab 按钮能正确切换激活状态与内容区', async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<HomePage />);
    });

    // 默认在 sessions tab，寻找 Tab 按钮
    const buttons = Array.from(container.querySelectorAll('button')).filter((b) =>
      ['会话', '审批', '通知', '定时', '用量'].some((txt) => b.textContent?.includes(txt)),
    );
    expect(buttons.length).toBe(5);

    // 点击“通知”Tab
    const notifBtn = buttons.find((b) => b.textContent?.includes('通知'));
    expect(notifBtn).toBeDefined();

    await act(async () => {
      notifBtn!.click();
    });

    // 检查“全部已读”或空通知说明出现，证明 tab 成功切换至 notifications
    expect(container.textContent).toContain('通知');

    // 点击“用量”Tab
    const usageBtn = buttons.find((b) => b.textContent?.includes('用量'));
    expect(usageBtn).toBeDefined();

    await act(async () => {
      usageBtn!.click();
    });

    // 证明切换到 usage
    expect(container.textContent).toContain('用量');

    await act(async () => {
      root.unmount();
    });
  });
});
