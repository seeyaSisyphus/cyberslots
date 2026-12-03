// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WebViewState } from '@shared/webBrowser';

import { useChatStore } from './chatStore';
import { useToastStore } from './toastStore';

function makeView(popped: boolean): WebViewState {
  return {
    sessionId: 's1',
    status: 'ready',
    url: 'https://example.com/',
    title: 'Example',
    canBack: false,
    canForward: false,
    annotating: false,
    recording: { active: false, paused: false, stepCount: 0 },
    consoleErrorCount: 0,
    netErrorCount: 0,
    downloadActive: 0,
    downloadUnread: 0,
    downloadFailed: 0,
    narrowViewport: false,
    viewportPreset: 'adaptive',
    visible: !popped,
    popped,
    ownership: 'external',
    annotateSupported: true,
    tabs: [{ id: 'tab-1', title: 'Example', url: 'https://example.com/', frozen: false, keepAlive: true, owner: 'user', sessionId: 's1' }],
    activeTabId: 'tab-1',
    tabLimit: 8,
    devtoolsOpen: false,
    devtoolsMode: 'detach',
  };
}

describe('webOpenInPanel · 弹出态与内嵌态分流', () => {
  let webOpenMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    webOpenMock = vi.fn(async () => undefined);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      webOpen: webOpenMock,
    };
    useChatStore.setState({
      webViews: {},
      rightPanels: {},
      dockFocus: false,
      dockFocusSidebar: null,
      sidebarCollapsed: false,
    });
    useToastStore.getState().dismiss();
  });

  it('内嵌态（未弹出）：展开右侧网页面板、按需开启 dockFocus，并调用 webOpen', async () => {
    useChatStore.setState({
      webViews: { s1: makeView(false) },
      rightPanels: { s1: { open: false, activeTab: 'files' } },
    });

    await useChatStore.getState().webOpenInPanel('s1', 'https://example.com/a', true);

    const st = useChatStore.getState();
    expect(st.rightPanels.s1).toEqual({ open: true, activeTab: 'web' });
    expect(st.dockFocus).toBe(true);
    expect(webOpenMock).toHaveBeenCalledWith('s1', 'https://example.com/a');
  });

  it('弹出态（已弹出独立窗）：保持主窗右侧面板与侧栏不动，只调用 webOpen 唤起弹出窗', async () => {
    useChatStore.setState({
      webViews: { s1: makeView(true) },
      rightPanels: { s1: { open: false, activeTab: 'web' } },
      dockFocus: false,
    });

    await useChatStore.getState().webOpenInPanel('s1', 'https://example.com/b', true);

    const st = useChatStore.getState();
    expect(st.rightPanels.s1).toEqual({ open: false, activeTab: 'web' });
    expect(st.dockFocus).toBe(false);
    expect(webOpenMock).toHaveBeenCalledWith('s1', 'https://example.com/b');
  });

  it('弹出态异常回嵌兜底：webOpen 期间主进程把 popped 落回 false 时，补展开右侧面板', async () => {
    webOpenMock.mockImplementationOnce(async () => {
      useChatStore.setState({ webViews: { s1: makeView(false) } });
    });
    useChatStore.setState({
      webViews: { s1: makeView(true) },
      rightPanels: { s1: { open: false, activeTab: 'web' } },
    });

    await useChatStore.getState().webOpenInPanel('s1', 'https://example.com/c');

    expect(useChatStore.getState().rightPanels.s1).toEqual({ open: true, activeTab: 'web' });
  });

  it('达到页签上限时：webOpen 返回 tab-limit 后弹出 warn Toast 提示', async () => {
    webOpenMock.mockResolvedValueOnce({ ok: false, reason: 'tab-limit', limit: 20 });
    useChatStore.setState({
      settings: { language: 'zh', browser: { tabLimit: 20 } } as never,
      webViews: { s1: makeView(false) },
      rightPanels: { s1: { open: false, activeTab: 'files' } },
    });

    await useChatStore.getState().webOpenInPanel('s1', 'https://example.com/21');

    const toast = useToastStore.getState().active;
    expect(toast?.kind).toBe('warn');
    expect(toast?.message).toContain('20');
  });
});
