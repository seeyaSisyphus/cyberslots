// @vitest-environment jsdom
/**
 * WebBrowserPanel airspace 契约：
 * 1. 隐藏链只剩 `useAirspaceHidden() || blocking`（源码形状锚点，防回退成逐信号 OR）；
 * 2. 任意 airspace reason 登记 → webSetBounds(null)，注销 → 恢复上报矩形；
 * 3. blocking（崩溃/卡死/加载错误）仍归零；
 * 4. 弹出态不参与 dock 布局同步；
 * 5. 地址栏下拉只在矩形真实伸进 dock 占位时登记 popover reason（短列表不隐藏网页）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, SessionMeta } from '@shared/types';
import type { WebViewState } from '@shared/webBrowser';
import { translate } from '../i18n';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import WebBrowserPanel from './WebBrowserPanel';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const SID = 's-airspace';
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

function view(overrides: Partial<WebViewState> = {}): WebViewState {
  return {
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
    popped: false,
    ownership: 'local',
    annotateSupported: true,
    devtoolsOpen: false,
    devtoolsMode: 'detach',
    tabs: [{ id: 'tab-1', title: 'dev', url: 'http://127.0.0.1:5173/', frozen: false, keepAlive: true, owner: 'user', sessionId: SID }],
    activeTabId: 'tab-1',
    tabLimit: 8,
    ...overrides,
  };
}

const roots: Root[] = [];
const setBounds = vi.fn(async (_sessionId: string, _rect: unknown): Promise<void> => undefined);
const popToggle = vi.fn(async (): Promise<void> => undefined);

async function mount(overrides: Partial<WebViewState> = {}, width = 420): Promise<void> {
  await act(async () => {
    useChatStore.setState({
      settings: { language: 'zh', browser: { tabLimit: 8 } } as unknown as AppSettings,
      activeSessionId: SID,
      webViews: { [SID]: view(overrides) },
      rightPanels: { [SID]: { open: true, activeTab: 'web' } },
    });
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<WebBrowserPanel sessionId={SID} meta={meta} width={width} />);
  });
  // 让 rAF 逐帧上报跑一拍。
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
}

function lastBoundsArg(): unknown {
  const calls = setBounds.mock.calls;
  return calls.length ? calls[calls.length - 1]![1] : undefined;
}

beforeEach(() => {
  localStorage.removeItem('cyberslots:web-narrow-hint-dismissed');
  localStorage.removeItem('cyberslots:web-agent-narrow-hint-dismissed');
  localStorage.removeItem('cyberslots:web-tip-dismissed');
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  setBounds.mockClear();
  popToggle.mockClear();
  window.cyberslots = {
    ...window.cyberslots,
    webSetBounds: setBounds,
    webPopToggle: popToggle,
    webRecordSnapshot: vi.fn(async () => ({ sessionId: SID, tabId: 'tab-1', steps: [], active: false, paused: false, startedAt: 0 })),
    webChromeHistory: vi.fn(async () => []),
    webBookmarkList: vi.fn(async () => []),
    webUrlPool: vi.fn(async () => []),
    webDebugWatch: vi.fn(async () => undefined),
  } as unknown as typeof window.cyberslots;
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  localStorage.removeItem('cyberslots:web-narrow-hint-dismissed');
  localStorage.removeItem('cyberslots:web-agent-narrow-hint-dismissed');
  localStorage.removeItem('cyberslots:web-tip-dismissed');
  act(() => useAirspaceStore.getState().clear());
  setBounds.mockClear();
  vi.unstubAllGlobals();
  useChatStore.setState({ activeSessionId: null, webViews: {}, rightPanels: {}, dockFocusBySession: {} });
});

describe('WebBrowserPanel airspace 隐藏链', () => {
  it('登记任意 reason → 隐藏 view；注销 → 恢复上报', async () => {
    await mount();
    expect(lastBoundsArg()).toMatchObject({ width: expect.any(Number) });

    let release: () => void = () => undefined;
    await act(async () => {
      release = useAirspaceStore.getState().register({ kind: 'view', source: 'test.view' });
    });
    expect(lastBoundsArg()).toBeNull();

    await act(async () => {
      release();
    });
    // rAF 逐帧上报在 act 作用域外才推进；用 waitFor 等它恢复。
    await vi.waitFor(
      () => expect(lastBoundsArg()).toMatchObject({ width: expect.any(Number) }),
      { timeout: 2000, interval: 20 },
    );
    expect(lastBoundsArg()).toMatchObject({ width: expect.any(Number) });
  });

  it('浮层隐藏网页时在占位区中央说明，关闭后移除', async () => {
    await mount();
    const selector = '[data-airspace-hidden-hint]';
    expect(document.querySelector(selector)).toBeNull();

    for (const kind of ['overlay', 'popover'] as const) {
      let release: () => void = () => undefined;
      await act(async () => {
        release = useAirspaceStore.getState().register({ kind, source: `test.${kind}` });
      });

      const hint = document.querySelector<HTMLElement>(selector);
      expect(hint, `${kind} 应显示隐藏原因`).not.toBeNull();
      expect(hint?.textContent).toContain(translate('airspaceHiddenHint'));
      for (const token of ['absolute', 'inset-0', 'flex', 'items-center', 'justify-center', 'pointer-events-none']) {
        expect(hint?.className, `${kind} 提示应居中且不拦截操作`).toContain(token);
      }

      await act(async () => release());
      expect(document.querySelector(selector)).toBeNull();
    }
  });

  it('整页视图与面板自身复核层不重复显示隐藏提示', async () => {
    await mount();
    for (const reason of [
      { kind: 'view', source: 'view.settings' },
      { kind: 'overlay', source: 'web.review' },
    ] as const) {
      let release: () => void = () => undefined;
      await act(async () => {
        release = useAirspaceStore.getState().register(reason);
      });
      expect(document.querySelector('[data-airspace-hidden-hint]')).toBeNull();
      await act(async () => release());
    }
  });

  it('blocking（崩溃）仍然归零', async () => {
    await mount({ status: 'crashed' });
    expect(lastBoundsArg()).toBeNull();
  });

  it('弹出态不参与 dock 布局同步（无矩形上报）', async () => {
    await mount({ popped: true });
    expect(lastBoundsArg()).toBeUndefined();
  });

  it('地址栏短列表不隐藏网页；下拉伸进 dock 占位才登记 popover reason', async () => {
    window.cyberslots.webUrlPool = vi.fn(async () => [
      { url: 'https://a.example/1', sessionId: SID, lastSeen: 1 },
    ]);
    await mount();
    const input = document.querySelector<HTMLInputElement>(
      `input[placeholder="${translate('webAddressPlaceholder')}"]`,
    )!;
    await act(async () => {
      input.focus();
      await Promise.resolve();
    });
    expect(useAirspaceStore.getState().reasons.size).toBe(0);

    // 长列表 + 让下拉与 dock 占位相交。
    window.cyberslots.webUrlPool = vi.fn(async () =>
      Array.from({ length: 12 }, (_, i) => ({ url: `https://b.example/${i}`, sessionId: SID, lastSeen: i })),
    );
    await act(async () => {
      input.blur();
      input.focus();
      await Promise.resolve();
    });
    const placeholder = document.querySelector<HTMLElement>('[data-web-dock-placeholder]')!;
    placeholder.getBoundingClientRect = () =>
      ({ left: 100, top: 200, right: 400, bottom: 600, width: 300, height: 400, x: 100, y: 200, toJSON: () => ({}) }) as DOMRect;
    const dropdown = document.querySelector<HTMLElement>('div.left-0.right-0.top-full')!;
    expect(dropdown).toBeTruthy();
    dropdown.getBoundingClientRect = () =>
      ({ left: 120, top: 250, right: 380, bottom: 500, width: 260, height: 250, x: 120, y: 250, toJSON: () => ({}) }) as DOMRect;
    // 布局唤起（resize）触发重测：此时矩形真实相交 → 登记 popover reason。
    await act(async () => {
      window.dispatchEvent(new Event('resize'));
      await new Promise((r) => setTimeout(r, 20));
    });

    const reasons = [...useAirspaceStore.getState().reasons.values()];
    expect(reasons.some((r) => r.kind === 'popover' && r.source === 'web.addressDropdown')).toBe(true);
  });

  it('源码形状：停靠隐藏与 bounds 写通道独占委托 DockedWebViewController，旧逐信号接线不得回归', () => {
    const panelSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/components/WebBrowserPanel.tsx'),
      'utf8',
    );
    expect(panelSrc).toContain('useDockedWebView({');
    expect(panelSrc).not.toContain('window.cyberslots.webSetBounds(');
    expect(panelSrc).not.toContain('window.cyberslots.webFreezeFrame(');
    expect(panelSrc).not.toContain('legacyHiddenChain');
    expect(panelSrc).not.toContain('dockMenusOpen');
    expect(panelSrc).not.toContain('acceptCompareOpen');

    const ctrlSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/web/dockedWebViewController.ts'),
      'utf8',
    );
    expect(ctrlSrc).toContain("if (r.kind === 'view') return { kind: 'hidden-immediate', sessionId: hostSessionId };");
    expect(ctrlSrc).toContain("if (reasons.size > 0) return { kind: 'hidden-freeze', sessionId: hostSessionId };");
    expect(ctrlSrc).not.toContain('legacyHiddenChain');
    expect(ctrlSrc).not.toContain('dockMenusOpen');
    expect(ctrlSrc).not.toContain('acceptCompareOpen');
  });

  it('Agent 标签页在 <1280px 侧栏前台围观时提示后台 1080p 与一键放大/弹出/不再提示，>=1280px 隐藏且关闭后不回落普通提示', async () => {
    const agentTab = {
      id: 'tab-agent',
      title: 'Agent',
      url: 'http://127.0.0.1:5173/',
      frozen: false,
      keepAlive: true,
      owner: 'agent' as const,
      sessionId: SID,
    };
    await mount({ tabs: [agentTab], activeTabId: 'tab-agent', narrowViewport: true }, 600);
    const hint = document.querySelector<HTMLElement>('[data-agent-narrow-hint]');
    expect(hint).toBeTruthy();
    expect(hint?.textContent).toContain('600px');

    const btns = Array.from(hint!.querySelectorAll('button'));
    expect(btns.map((b) => b.textContent || b.getAttribute('aria-label'))).toEqual([
      translate('dockFocusOn'),
      translate('webPopOut'),
      translate('webNarrowHintDismiss'),
    ]);
    await act(async () => {
      btns[0]!.click();
    });
    expect(useChatStore.getState().dockFocusBySession[SID]).toBe(true);
    // 已进入 dockFocus 时隐藏冗余「放大」按钮，保留「弹出到独立窗口」与关闭按钮
    const buttonsInFocus = Array.from(document.querySelectorAll('[data-agent-narrow-hint] button'));
    expect(buttonsInFocus.map((b) => b.textContent || b.getAttribute('aria-label'))).toEqual([
      translate('webPopOut'),
      translate('webNarrowHintDismiss'),
    ]);
    await act(async () => {
      (buttonsInFocus[0] as HTMLButtonElement).click();
    });
    expect(popToggle).toHaveBeenCalledWith(SID, expect.any(String));

    // 点关闭按钮：立即隐藏、持久化记忆，且即使 narrowViewport=true 也不回落出普通 <768px 提示
    await act(async () => {
      (buttonsInFocus[1] as HTMLButtonElement).click();
    });
    expect(document.querySelector('[data-agent-narrow-hint]')).toBeNull();
    expect(document.querySelector('[data-narrow-hint]')).toBeNull();
    expect(localStorage.getItem('cyberslots:web-agent-narrow-hint-dismissed')).toBe('true');

    // 重挂仍保持关闭
    await act(async () => {
      for (const r of roots.splice(0)) r.unmount();
    });
    await mount({ tabs: [agentTab], activeTabId: 'tab-agent', narrowViewport: true }, 600);
    expect(document.querySelector('[data-agent-narrow-hint]')).toBeNull();
    expect(document.querySelector('[data-narrow-hint]')).toBeNull();

    // 清掉记忆且 >=1280px 时不再显示 Agent 窄侧栏提示
    localStorage.removeItem('cyberslots:web-agent-narrow-hint-dismissed');
    await act(async () => {
      for (const r of roots.splice(0)) r.unmount();
    });
    await mount({ tabs: [agentTab], activeTabId: 'tab-agent', narrowViewport: false }, 1360);
    expect(document.querySelector('[data-agent-narrow-hint]')).toBeNull();
  });

  it('普通标签页 <768px 窄视口提示：排除弹出态与 iphone14 预设，支持一键放大/弹出与独立持久化关闭', async () => {
    // 弹出态、iphone14 预设、阻塞态、无视图空态均不展示
    for (const hiddenCase of [
      { narrowViewport: true, popped: true },
      { narrowViewport: true, viewportPreset: 'iphone14' as const },
      { narrowViewport: true, status: 'crashed' as const },
      { narrowViewport: true, status: 'off' as const },
    ]) {
      await mount(hiddenCase, 600);
      expect(document.querySelector('[data-narrow-hint]')).toBeNull();
      await act(async () => {
        for (const r of roots.splice(0)) r.unmount();
      });
    }

    // 正常窄视口（adaptive / <768px）显示提示与「放大 / 弹出 / 不再提示」
    await mount({ narrowViewport: true, viewportPreset: 'adaptive' }, 600);
    const hint = document.querySelector<HTMLElement>('[data-narrow-hint]');
    expect(hint).toBeTruthy();
    expect(hint?.textContent).toContain(translate('webNarrowHint'));

    const btns = Array.from(hint!.querySelectorAll('button'));
    expect(btns.map((b) => b.textContent || b.getAttribute('aria-label'))).toEqual([
      translate('dockFocusOn'),
      translate('webPopOut'),
      translate('webNarrowHintDismiss'),
    ]);

    await act(async () => {
      btns[0]!.click();
    });
    expect(useChatStore.getState().dockFocusBySession[SID]).toBe(true);
    const buttonsInFocus = Array.from(document.querySelectorAll('[data-narrow-hint] button'));
    expect(buttonsInFocus.map((b) => b.textContent || b.getAttribute('aria-label'))).toEqual([
      translate('webPopOut'),
      translate('webNarrowHintDismiss'),
    ]);

    await act(async () => {
      (buttonsInFocus[0] as HTMLButtonElement).click();
    });
    expect(popToggle).toHaveBeenCalledWith(SID, expect.any(String));

    // 点关闭后持久化不再提示，重挂不复现，且不影响 Agent 窄提示独立记忆
    await act(async () => {
      (buttonsInFocus[1] as HTMLButtonElement).click();
    });
    expect(document.querySelector('[data-narrow-hint]')).toBeNull();
    expect(localStorage.getItem('cyberslots:web-narrow-hint-dismissed')).toBe('true');

    await act(async () => {
      for (const r of roots.splice(0)) r.unmount();
    });
    await mount({ narrowViewport: true, viewportPreset: 'adaptive' }, 600);
    expect(document.querySelector('[data-narrow-hint]')).toBeNull();

    await act(async () => {
      for (const r of roots.splice(0)) r.unmount();
    });
    const agentTab = {
      id: 'tab-agent',
      title: 'Agent',
      url: 'http://127.0.0.1:5173/',
      frozen: false,
      keepAlive: true,
      owner: 'agent' as const,
      sessionId: SID,
    };
    await mount({ tabs: [agentTab], activeTabId: 'tab-agent', narrowViewport: true }, 600);
    expect(document.querySelector('[data-agent-narrow-hint]')).toBeTruthy();
  });

  it('地址栏 blur 后立即卸载必须清理 150ms 定时器，避免卸载后触发 setAddrFocused', async () => {
    await mount();
    const input = document.querySelector<HTMLInputElement>(
      `input[placeholder="${translate('webAddressPlaceholder')}"]`,
    )!;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      await act(async () => {
        input.focus();
        input.blur();
      });
      const blurCall = setTimeoutSpy.mock.calls.find((call) => call[1] === 150);
      expect(blurCall).toBeTruthy();
      await act(async () => {
        for (const r of roots.splice(0)) r.unmount();
      });
      expect(clearTimeoutSpy).toHaveBeenCalled();
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }
  });

  it('存在 webFreezeFrame 时隐藏前抓取变暗冻帧覆盖占位区；失败/超时退回隐藏提示，恢复后立即清空', async () => {
    const freezeFrame = vi.fn(async () => 'data:image/jpeg;base64,ZnJlZXpl');
    window.cyberslots = {
      ...window.cyberslots,
      webFreezeFrame: freezeFrame,
    } as unknown as typeof window.cyberslots;

    await mount();
    let release: () => void = () => undefined;
    await act(async () => {
      release = useAirspaceStore.getState().register({ kind: 'overlay', source: 'test.modal' });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(freezeFrame).toHaveBeenCalledWith(SID);
    const frameEl = document.querySelector<HTMLElement>('[data-web-freeze-frame]');
    expect(frameEl).not.toBeNull();
    expect(frameEl!.querySelector('img')?.getAttribute('src')).toBe('data:image/jpeg;base64,ZnJlZXpl');
    expect(document.querySelector('[data-airspace-hidden-hint]')).toBeNull();

    await act(async () => {
      release();
    });
    expect(document.querySelector('[data-web-freeze-frame]')).toBeNull();

    // 捕获失败回退提示文案
    freezeFrame.mockResolvedValueOnce(null as unknown as string);
    await act(async () => {
      release = useAirspaceStore.getState().register({ kind: 'overlay', source: 'test.modal2' });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-web-freeze-frame]')).toBeNull();
    expect(document.querySelector('[data-airspace-hidden-hint]')).not.toBeNull();
    await act(async () => {
      release();
    });
  });
});
