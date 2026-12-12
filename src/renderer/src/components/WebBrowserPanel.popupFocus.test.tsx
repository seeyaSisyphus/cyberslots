// @vitest-environment jsdom
/**
 * WebBrowserPanel 弹出占位态「激活窗口」契约（V1.5 §3.3）。
 *
 * 页面弹出到独立窗口后，面板只显示占位提示；用户常把它最小化 / 埋在几十个窗口后面，
 * 唯一确定性的找回入口就是这里的「激活窗口」按钮 —— 它必须：
 *   1. 只在弹出态出现（内嵌态没有任何窗口可激活）；
 *   2. 点击后调 webPopupFocus（不是回嵌、不是重新弹出）；
 *   3. 与「回嵌到面板」并存但不互相顶替（激活 ≠ 回嵌）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, SessionMeta } from '@shared/types';
import type { WebViewState, WebUrlPoolEntry } from '@shared/webBrowser';
import { translate } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { resetUiPreferenceStoreForTest } from '../store/uiPreferenceStore';
import WebBrowserPanel from './WebBrowserPanel';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const SID = 's-web';

const meta: SessionMeta = {
  id: SID,
  engine: 'kimi',
  title: '网页会话',
  cwd: 'C:\\proj',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
};

/** 弹出态视图快照（主进程 webEvent 的渲染层投影）。 */
const POPPED_VIEW: WebViewState = {
  sessionId: SID,
  status: 'ready',
  url: 'http://127.0.0.1:5173/',
  title: 'dev',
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
  visible: false,
  popped: true,
  ownership: 'local',
  annotateSupported: true,
  tabs: [{ id: 'tab-1', title: 'dev', url: 'http://127.0.0.1:5173/', frozen: false, keepAlive: true, owner: 'user', sessionId: SID }],
  activeTabId: 'tab-1',
  tabLimit: 8,
  devtoolsOpen: false,
  devtoolsMode: 'detach',
};

const roots: Root[] = [];
const mockFocus = vi.fn(async () => undefined);
const mockPopToggle = vi.fn(async () => undefined);

function buttonByText(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text);
}

async function mount(popped: boolean, overrides: Partial<WebViewState> = {}): Promise<void> {
  await act(async () => {
    useChatStore.setState({
      settings: { language: 'zh', browser: { tabLimit: 8 } } as unknown as AppSettings,
      webViews: { [SID]: { ...POPPED_VIEW, popped, ...overrides } },
      rightPanels: { [SID]: { open: false, activeTab: 'web' } },
    });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<WebBrowserPanel sessionId={SID} meta={meta} width={420} />);
  });
}

beforeEach(() => {
  resetUiPreferenceStoreForTest();
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  window.cyberslots = {
    ...window.cyberslots,
    webPopupFocus: mockFocus,
    webPopToggle: mockPopToggle,
    webRecordSnapshot: vi.fn(async () => ({ sessionId: SID, tabId: 'tab-1', steps: [], active: false, paused: false, startedAt: 0 })),
    webChromeHistory: vi.fn(async () => []),
    webBookmarkList: vi.fn(async () => []),
    webUrlPool: vi.fn(async () => []),
    webDebugWatch: vi.fn(async () => undefined),
    webSetBounds: vi.fn(async () => undefined),
  } as unknown as typeof window.cyberslots;
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  mockFocus.mockClear();
  mockPopToggle.mockClear();
  vi.unstubAllGlobals();
  useChatStore.setState({ webViews: {}, rightPanels: {} });
});

describe('WebBrowserPanel 弹出态「激活窗口」', () => {
  const focusLabel = translate('webPopFocus');
  const popInLabel = translate('webPopIn');

  it('弹出态渲染激活窗口 + 回嵌到面板两个按钮', async () => {
    await mount(true);
    expect(buttonByText(focusLabel)).toBeTruthy();
    expect(buttonByText(popInLabel)).toBeTruthy();
  });

  it('点「激活窗口」调 webPopupFocus，且不触发回嵌', async () => {
    await mount(true);
    const btn = buttonByText(focusLabel);
    await act(async () => {
      btn?.click();
    });
    expect(mockFocus).toHaveBeenCalledWith(SID);
    expect(mockPopToggle).not.toHaveBeenCalled();
  });

  it('点「回嵌到面板」仍走 webPopToggle（两个动作互不顶替）', async () => {
    await mount(true);
    await act(async () => {
      buttonByText(popInLabel)?.click();
    });
    expect(mockPopToggle).toHaveBeenCalledTimes(1);
    expect(mockFocus).not.toHaveBeenCalled();
  });

  it('内嵌态不渲染激活窗口按钮（没有独立窗口可激活）', async () => {
    await mount(false);
    expect(buttonByText(focusLabel)).toBeUndefined();
  });

  // 回归锚点：弹出态 + 页面首屏加载失败（did-fail-load → status='error'）。
  // view 挂在独立窗口、dock 里没有页面可看，面板必须仍是「弹出占位 + 激活窗口」，
  // 不得被内嵌态的「页面加载失败」错误页顶掉（用户只能去任务栏翻窗口）；
  // 页面故障与重载入口都在独立窗口里，面板不镜像。
  it('弹出态首屏加载失败仍渲染激活窗口 + 回嵌，且不盖出内嵌错误页', async () => {
    await mount(true, { status: 'error', errorCode: -102, errorText: 'ERR_CONNECTION_REFUSED' });

    expect(buttonByText(focusLabel)).toBeTruthy();
    expect(buttonByText(popInLabel)).toBeTruthy();
    expect(document.body.textContent).toContain(translate('webPoppedHint'));
    expect(document.body.textContent).not.toContain(translate('webLoadError'));
    expect(document.body.textContent).not.toContain('ERR_CONNECTION_REFUSED');
    expect(buttonByText(translate('webReload'))).toBeUndefined();

    const btn = buttonByText(focusLabel);
    await act(async () => {
      btn?.click();
    });
    expect(mockFocus).toHaveBeenCalledWith(SID);
  });

  it('弹出态崩溃 / 卡死 / 证书错误同样保住激活窗口入口', async () => {
    for (const broken of [
      { status: 'crashed' as const, errorText: 'render-process-gone: crashed' },
      { status: 'unresponsive' as const },
      { status: 'error' as const, certError: { host: 'a.example', fingerprint: 'ab:cd:ef' } },
    ]) {
      await mount(true, broken);
      expect(buttonByText(focusLabel), `${broken.status} 应保留激活窗口`).toBeTruthy();
      expect(document.body.textContent, `${broken.status} 不应镜像页面故障`).not.toContain(translate('webCrashed'));
      expect(document.body.textContent, `${broken.status} 不应镜像页面故障`).not.toContain(translate('webUnresponsive'));
      expect(document.body.textContent, `${broken.status} 不应镜像页面故障`).not.toContain(translate('webCertTitle'));
      expect(buttonByText(translate('webReload')), `${broken.status} 不应渲染主窗重载`).toBeUndefined();
      await act(async () => {
        for (const r of roots.splice(0)) r.unmount();
      });
    }
  });

  it('内嵌态加载失败照旧渲染错误占位与「重新加载」（不受弹出态优先影响）', async () => {
    const mockReload = vi.fn(async () => undefined);
    window.cyberslots = { ...window.cyberslots, webReload: mockReload } as unknown as typeof window.cyberslots;

    await mount(false, { status: 'error', errorCode: -102, errorText: 'ERR_CONNECTION_REFUSED' });
    expect(buttonByText(focusLabel)).toBeUndefined();
    expect(document.body.textContent).not.toContain(translate('webPoppedHint'));
    const reload = buttonByText(translate('webReload'));
    expect(reload).toBeTruthy();
    await act(async () => {
      reload?.click();
    });
    expect(mockReload).toHaveBeenCalledWith(SID, true);
  });

  it('弹出态不渲染 URL 地址输入框（导航真源是独立窗口的 Omnibox），内嵌态照旧渲染', async () => {
    await mount(true);
    expect(document.querySelector<HTMLInputElement>(
      `input[placeholder="${translate('webAddressPlaceholder')}"]`,
    )).toBeNull();

    await act(async () => {
      for (const r of roots.splice(0)) r.unmount();
    });
    await mount(false);
    expect(document.querySelector<HTMLInputElement>(
      `input[placeholder="${translate('webAddressPlaceholder')}"]`,
    )).toBeTruthy();
  });

  it('书签栏开关写真实 key cs.webShowBookmarks，重挂载按记忆恢复', async () => {
    await mount(true);
    expect(document.body.textContent).toContain(translate('webBookmarkEmpty'));

    const more = [...document.querySelectorAll('button')].find((b) =>
      b.querySelector('.lucide-ellipsis, .lucide-more-horizontal'),
    );
    expect(more).toBeTruthy();
    await act(async () => {
      more!.click();
    });
    const toggle = [...document.querySelectorAll('button')].find(
      (b) => b.textContent?.trim() === translate('webShowBookmarksBar'),
    );
    expect(toggle).toBeTruthy();
    await act(async () => {
      toggle!.click();
    });
    expect(localStorage.getItem('cs.webShowBookmarks')).toBe('0');
    expect(document.body.textContent).not.toContain(translate('webBookmarkEmpty'));

    // 重挂载：从中心读回关闭值，书签栏不再渲染。
    await act(async () => {
      for (const r of roots.splice(0)) r.unmount();
    });
    document.body.innerHTML = '';
    await mount(true);
    expect(document.body.textContent).not.toContain(translate('webBookmarkEmpty'));
  });
});

describe('WebBrowserPanel 地址栏跟随活动 tab', () => {
  it('地址栏聚焦时切到新建空白 tab，仍清空上一个 tab 的 URL', async () => {
    await mount(false);
    const input = document.querySelector<HTMLInputElement>(
      `input[placeholder="${translate('webAddressPlaceholder')}"]`,
    );
    expect(input).toBeTruthy();
    expect(input?.value).toBe('http://127.0.0.1:5173/');

    await act(async () => {
      input?.focus();
    });
    expect(document.activeElement).toBe(input);

    // 「+」先聚焦地址栏，随后主进程才推送新活动 tab；这里模拟推送落地这一拍。
    await act(async () => {
      const prev = useChatStore.getState().webViews[SID]!;
      useChatStore.setState({
        webViews: {
          [SID]: {
            ...prev,
            url: '',
            title: '',
            activeTabId: 'tab-2',
            tabs: [
              ...prev.tabs,
              { id: 'tab-2', title: '', url: '', frozen: false, keepAlive: true, owner: 'user', sessionId: SID },
            ],
          },
        },
      });
    });

    expect(document.querySelector<HTMLInputElement>(
      `input[placeholder="${translate('webAddressPlaceholder')}"]`,
    )?.value).toBe('');
  });
});

describe('WebBrowserPanel 空状态推荐 URL 列表', () => {
  it('空状态下 URL 容器具备 max-w-[640px] 宽幅与 w-full 按钮', async () => {
    const sampleUrls: WebUrlPoolEntry[] = [
      { url: 'https://enlightnew.example.net/subSysPortal/index.html', sessionId: SID, lastSeen: 1 },
      { url: 'https://jenkins.example.test/job/genai/1807/execution/node/3/log/', sessionId: SID, lastSeen: 2 },
    ];
    window.cyberslots.webUrlPool = vi.fn(async () => sampleUrls);

    await act(async () => {
      useChatStore.setState({
        settings: { language: 'zh', browser: { tabLimit: 8 } } as unknown as AppSettings,
        webViews: {},
        rightPanels: { [SID]: { open: false, activeTab: 'web' } },
      });
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<WebBrowserPanel sessionId={SID} meta={meta} width={640} />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    const urlBtn = buttonByText(sampleUrls[0]!.url);
    expect(urlBtn).toBeTruthy();
    expect(urlBtn?.className).toContain('w-full');
    expect(urlBtn?.className).toContain('truncate');
    const container = urlBtn?.closest('.max-w-\\[640px\\]');
    expect(container).toBeTruthy();
    expect(container?.className).toContain('w-full');
  });
});

describe('WebBrowserPanel 批注清单与主进程快照同步', () => {
  it('挂载拉取权威快照、批注按钮展示计数徽标、点清空同步清店与主进程', async () => {
    const snapFn = vi.fn(async () => [
      {
        id: 'ann-s1',
        url: 'http://127.0.0.1:5173/',
        title: 'dev',
        ownership: 'local' as const,
        selector: '#btn',
        box: { x: 1, y: 2, width: 10, height: 20 },
        viewport: { width: 800, height: 600, dpr: 1 },
        scroll: { x: 0, y: 0 },
        instruction: '放大标题',
        createdAt: 1,
      },
    ]);
    const clearFn = vi.fn(async () => undefined);
    window.cyberslots = {
      ...window.cyberslots,
      webAnnotationsSnapshot: snapFn,
      webAnnotationClear: clearFn,
    } as unknown as typeof window.cyberslots;

    await mount(false);
    await vi.waitFor(() => expect(snapFn).toHaveBeenCalledWith(SID));
    expect(useChatStore.getState().webAnnotations[SID]).toHaveLength(1);
    expect(document.body.textContent).toContain('放大标题');

    const clearBtn = buttonByText(translate('webAnnClear'));
    expect(clearBtn).toBeTruthy();
    await act(async () => {
      clearBtn!.click();
    });
    expect(clearFn).toHaveBeenCalledWith(SID);
    expect(useChatStore.getState().webAnnotations[SID]).toEqual([]);
  });
});

describe('WebBrowserPanel 批注模式跨窗 Esc 退出', () => {
  it('内嵌展开且 annotating=true 时，焦点留在主窗按 Esc 调用 webAnnotate(SID, false)；地址栏聚焦/折叠/弹出时不误退', async () => {
    const webAnnotate = vi.fn(async () => undefined);
    window.cyberslots = { ...window.cyberslots, webAnnotate } as unknown as typeof window.cyberslots;

    await mount(false);
    await act(async () => {
      useChatStore.setState({
        webViews: { [SID]: { ...POPPED_VIEW, popped: false, annotating: true } },
        rightPanels: { [SID]: { open: true, activeTab: 'web' } },
      });
    });

    // 地址栏聚焦时（addrFocused=true）按第 1 下 Esc 先收起地址栏焦点，不误退批注
    const addrInput = document.querySelector<HTMLInputElement>(`input[placeholder="${translate('webAddressPlaceholder')}"]`)!;
    expect(addrInput).toBeTruthy();
    await act(async () => {
      addrInput.focus();
    });
    await act(async () => {
      addrInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(webAnnotate).not.toHaveBeenCalled();

    // 失焦回到面板后，按第 2 下 Esc 退出批注
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(webAnnotate).toHaveBeenCalledWith(SID, false);

    // 弹出态（popped=true）由弹出窗负责 Esc，主窗不误退
    webAnnotate.mockClear();
    await act(async () => {
      useChatStore.setState({
        webViews: { [SID]: { ...POPPED_VIEW, popped: true, annotating: true } },
      });
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(webAnnotate).not.toHaveBeenCalled();

    // 面板收起态（open=false）不抢 Esc
    await act(async () => {
      useChatStore.setState({
        webViews: { [SID]: { ...POPPED_VIEW, popped: false, annotating: true } },
        rightPanels: { [SID]: { open: false, activeTab: 'web' } },
      });
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(webAnnotate).not.toHaveBeenCalled();
  });
});

describe('WebBrowserPanel 无地址空态工具栏按钮与去除控制态势条', () => {
  it('未输入地址时除前进/后退/发送报错给agent外按钮均可用，且不显示内置浏览器控制运行中条', async () => {
    const webReload = vi.fn(async () => undefined);
    const webOpenDevtools = vi.fn(async () => undefined);
    const webSetViewport = vi.fn(async () => undefined);
    const webClearData = vi.fn(async () => undefined);
    const webClose = vi.fn(async () => undefined);
    const webDebugSnapshot = vi.fn(async () => ({ console: [], network: [] }));
    const onWebDebugEvent = vi.fn(() => () => undefined);
    const webLocalStorage = vi.fn(async () => null);
    window.cyberslots = {
      ...window.cyberslots,
      webReload,
      webOpenDevtools,
      webSetViewport,
      webClearData,
      webClose,
      webDebugSnapshot,
      onWebDebugEvent,
      webLocalStorage,
    } as unknown as typeof window.cyberslots;

    await act(async () => {
      useChatStore.setState({
        settings: {
          language: 'zh',
          browser: { tabLimit: 8 },
          browserUse: { enabled: true, mode: 'builtin' },
        } as unknown as AppSettings,
        webViews: {},
        rightPanels: { [SID]: { open: true, activeTab: 'web' } },
        browser: { status: 'running', mode: 'builtin', actions: [], acting: false },
        dockFocus: false,
      });
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<WebBrowserPanel sessionId={SID} meta={meta} width={640} />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    // 不渲染「内置浏览器控制运行中」态势条
    expect(host.querySelector('[data-builtin-control-strip]')).toBeNull();
    expect(host.textContent).not.toContain(translate('controlBuiltinReady'));

    const headerBtns = [...host.querySelectorAll<HTMLButtonElement>('header button')];
    // 顺序：0=后退 1=前进 2=刷新 3=DevTools 4=调试抽屉 5=发送报错给agent 6=下载 7=放大 8=弹出 9=更多
    expect(headerBtns).toHaveLength(10);
    expect(headerBtns[0]!.disabled).toBe(true); // 后退（无历史）
    expect(headerBtns[1]!.disabled).toBe(true); // 前进（无历史）
    expect(headerBtns[2]!.disabled).toBe(false); // 刷新
    expect(headerBtns[3]!.disabled).toBe(false); // DevTools
    expect(headerBtns[4]!.disabled).toBe(false); // 调试抽屉
    expect(headerBtns[5]!.disabled).toBe(true); // 发送报错给 agent
    expect(headerBtns[6]!.disabled).toBe(false); // 下载
    expect(headerBtns[7]!.disabled).toBe(false); // 放大
    expect(headerBtns[8]!.disabled).toBe(false); // 弹出
    expect(headerBtns[9]!.disabled).toBe(false); // 更多

    await act(async () => {
      headerBtns[2]!.click(); // 刷新
      headerBtns[3]!.click(); // DevTools
      headerBtns[4]!.click(); // 调试抽屉
      headerBtns[7]!.click(); // 放大
      headerBtns[8]!.click(); // 弹出
    });
    expect(webReload).toHaveBeenCalledWith(SID, false);
    expect(webOpenDevtools).toHaveBeenCalledWith(SID);
    expect(useChatStore.getState().dockFocus).toBe(true);
    expect(mockPopToggle).toHaveBeenCalledTimes(1);
    // 调试抽屉已打开（无视图时也可展开）
    expect(host.textContent).toContain(translate('dbgEmpty'));

    // 打开「更多」菜单，依赖视口/缓存/重载/关闭的操作均可点击
    await act(async () => {
      headerBtns[9]!.click();
    });
    const vpBtn = buttonByText('1280');
    const hardReloadBtn = buttonByText(translate('webHardReload'));
    const clearKeepBtn = buttonByText(translate('webClearDataKeepLogin'));
    const clearAllBtn = buttonByText(translate('webClearDataAll'));
    const closeViewBtn = buttonByText(translate('webCloseView'));
    expect(vpBtn?.disabled).toBe(false);
    expect(hardReloadBtn?.disabled).toBe(false);
    expect(clearKeepBtn?.disabled).toBe(false);
    expect(clearAllBtn?.disabled).toBe(false);
    expect(closeViewBtn?.disabled).toBe(false);

    await act(async () => { vpBtn?.click(); });
    expect(webSetViewport).toHaveBeenCalledWith(SID, '1280');
    await act(async () => { headerBtns[9]!.click(); });
    await act(async () => { buttonByText(translate('webHardReload'))?.click(); });
    expect(webReload).toHaveBeenCalledWith(SID, true);
    await act(async () => { headerBtns[9]!.click(); });
    await act(async () => { buttonByText(translate('webClearDataKeepLogin'))?.click(); });
    expect(webClearData).toHaveBeenCalledWith(SID, true);
    await act(async () => { headerBtns[9]!.click(); });
    await act(async () => { buttonByText(translate('webClearDataAll'))?.click(); });
    expect(webClearData).toHaveBeenCalledWith(SID, false);
    await act(async () => { headerBtns[9]!.click(); });
    await act(async () => { buttonByText(translate('webCloseView'))?.click(); });
    expect(webClose).toHaveBeenCalledWith(SID);
    useChatStore.setState({ dockFocus: false });
  });
});
