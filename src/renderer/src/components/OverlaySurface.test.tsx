// @vitest-environment jsdom
/**
 * OverlaySurface — column/window 分流、airspace 自动登记、提示 pill、activeCount。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WebViewState } from '@shared/webBrowser';
import OverlaySurface from './OverlaySurface';
import { reset } from '../layers/layerStore';
import { expectRootPath, mountWithLayerRoot } from '../layers/testUtils';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import { useOverlayHostStore } from '../store/overlayHostStore';

const SID = 's-overlay';
const HINT_ZH = '网页已暂时隐藏 · 关闭后恢复';

function readyView(): WebViewState {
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
    tabs: [
      {
        id: 'tab-1',
        title: 'dev',
        url: 'http://127.0.0.1:5173/',
        frozen: false,
        keepAlive: true,
        owner: 'user',
        sessionId: SID,
      },
    ],
    activeTabId: 'tab-1',
    tabLimit: 8,
  };
}

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return container;
}

function setDockPresent(present: boolean): void {
  act(() => {
    useChatStore.setState({
      activeSessionId: present ? SID : null,
      rightPanels: present ? { [SID]: { open: true, activeTab: 'web' } } : {},
      webViews: present ? { [SID]: readyView() } : {},
    });
  });
}

function setHost(): HTMLElement {
  const host = document.createElement('div');
  document.body.appendChild(host);
  act(() => useOverlayHostStore.getState().setHost(host));
  return host;
}

beforeEach(() => {
  reset();
  act(() => {
    useAirspaceStore.getState().clear();
    useOverlayHostStore.setState({ el: null, activeCount: 0 });
    useChatStore.setState({ activeSessionId: null, rightPanels: {}, webViews: {} });
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  act(() => {
    useAirspaceStore.getState().clear();
    useOverlayHostStore.setState({ el: null, activeCount: 0 });
    useChatStore.setState({ activeSessionId: null, rightPanels: {}, webViews: {} });
  });
});

describe('OverlaySurface', () => {
  it('column + 有宿主：portal 进宿主、absolute、不登记 reason、无提示', async () => {
    const host = setHost();
    setDockPresent(true);
    await mount(
      <OverlaySurface mode="column" z="z-50">
        <div>card</div>
      </OverlaySurface>,
    );

    const overlay = host.querySelector('div') as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(overlay.className).toContain('absolute');
    expect(overlay.className).not.toContain('fixed');
    expect(overlay.className).toContain('z-50');
    expect(host.textContent).toContain('card');
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
    expect(document.body.textContent).not.toContain(HINT_ZH);
  });

  it('column + 无宿主：就地 fixed 全屏（不 portal、不登记 reason）', async () => {
    setDockPresent(false);
    const container = await mount(
      <OverlaySurface mode="column" source="test.columnFallback">
        <div>card</div>
      </OverlaySurface>,
    );
    // 无 ChatView 即无 dock：就地渲染（保持改造前 ColumnOverlay 的 DOM 归属），
    // 不 portal 到 body、不登记 reason。
    const overlay = container.querySelector('div.fixed.inset-0') as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(overlay.className).toContain('fixed');
    expect(overlay.className).toContain('inset-0');
    expect(container.textContent).toContain('card');
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
  });

  it('window + dock 在屏：登记 reason 并渲染右下角提示', async () => {
    setHost();
    setDockPresent(true);
    await mount(
      <OverlaySurface mode="window" z="z-50">
        <div>dialog</div>
      </OverlaySurface>,
    );

    expect(useAirspaceStore.getState().reasons.size).toBe(1);
    expect(document.body.textContent).toContain('dialog');
    expect(document.body.textContent).toContain(HINT_ZH);
    const pill = [...document.querySelectorAll('div')].find(
      (el) => el.classList.contains('bottom-1.5') && el.textContent?.includes(HINT_ZH),
    ) as HTMLElement;
    expect(pill).toBeTruthy();
    expect(pill.className).toContain('pointer-events-none');
    expect(pill.className).toContain('bottom-1.5');
    expect(pill.className).toContain('right-3');
  });

  it('window + dock 不在屏：登记 reason 但不渲染提示', async () => {
    setHost();
    setDockPresent(false);
    await mount(
      <OverlaySurface mode="window">
        <div>dialog</div>
      </OverlaySurface>,
    );
    expect(useAirspaceStore.getState().reasons.size).toBe(1);
    expect(document.body.textContent).not.toContain(HINT_ZH);
  });

  it('window + 无宿主：不渲染提示（无会话列可提示）', async () => {
    setDockPresent(true);
    await mount(
      <OverlaySurface mode="window">
        <div>dialog</div>
      </OverlaySurface>,
    );
    expect(document.body.textContent).not.toContain(HINT_ZH);
  });

  it('z / className 透传，onClick 命中遮罩', async () => {
    setDockPresent(false);
    let clicked = 0;
    await mount(
      <OverlaySurface mode="window" z="z-[60]" className="modal-backdrop" onClick={() => (clicked += 1)}>
        <div>dialog</div>
      </OverlaySurface>,
    );
    const overlay = document.querySelector('body > div.fixed.inset-0') as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(overlay.className).toContain('z-[60]');
    expect(overlay.className).toContain('modal-backdrop');
    act(() => overlay.click());
    expect(clicked).toBe(1);
  });

  it('挂载/卸载维护 overlayHostStore.activeCount，卸载后 reason 释放', async () => {
    expect(useOverlayHostStore.getState().activeCount).toBe(0);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    root.render(
      <OverlaySurface mode="window" source="test.count">
        <div>dialog</div>
      </OverlaySurface>,
    );
    await act(async () => {});
    expect(useOverlayHostStore.getState().activeCount).toBe(1);
    expect(useAirspaceStore.getState().reasons.size).toBe(1);

    await act(async () => root.unmount());
    expect(useOverlayHostStore.getState().activeCount).toBe(0);
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
  });

  it('root 路径（window）：portal 到 window root、data-layer-* 齐备、内联 zIndex', async () => {
    const h = await mountWithLayerRoot(
      'window',
      <OverlaySurface mode="window" z="z-50" source="test.rootWindow">
        <div>dialog</div>
      </OverlaySurface>,
    );
    const surface = document.body.querySelector('[data-layer-source="test.rootWindow"]') as HTMLElement;
    expectRootPath(surface, h.rootEl);
    expect(surface.dataset.layerScope).toBe('window');
    expect(surface.dataset.layerPriority).toBe('50');
    expect(surface.style.zIndex).toBe(
      String(50 * 100000 + Number(surface.dataset.layerSeq)),
    );
    expect(useAirspaceStore.getState().reasons.size).toBe(1);
    await h.unmount();
  });

  it('root 路径（column）：父 C 下 portal 到 column root、z-50 高于 z-40、不登记 reason', async () => {
    const h = await mountWithLayerRoot(
      'column',
      <OverlaySurface mode="column" z="z-50" source="test.rootColumn">
        <div>card</div>
      </OverlaySurface>,
      'column',
    );
    const surface = h.container.querySelector('[data-layer-source="test.rootColumn"]') as HTMLElement;
    expectRootPath(surface, h.rootEl);
    expect(surface.dataset.layerScope).toBe('column');
    expect(surface.dataset.layerPriority).toBe('50');
    expect(Number(surface.style.zIndex)).toBeGreaterThan(40 * 100000);
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
    await h.unmount();
  });
});
