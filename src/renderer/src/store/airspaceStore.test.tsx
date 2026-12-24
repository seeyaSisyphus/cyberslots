// @vitest-environment jsdom
/**
 * airspaceStore — 引用计数 / 嵌套 / kind 分流 / dock 存在判据。
 *
 * 重点回归：
 * - 两个 reason 并存时注销其中一个不得提前放行（引用计数）；
 * - 重复注销幂等；
 * - useNativeDockPresent 不读 WebViewState.visible（隐藏 view 的反馈环陷阱）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { WebViewState } from '@shared/webBrowser';
import {
  useAirspaceHidden,
  useAirspaceLayer,
  useAirspaceOverlayActive,
  useAirspaceStore,
  useNativeDockPresent,
  type AirspaceKind,
} from './airspaceStore';
import { useChatStore } from './chatStore';
import { useRaceStore } from './raceStore';
import type { ShellView } from './shellRoute';

const SID = 's-airspace';

function readyView(overrides: Partial<WebViewState> = {}): WebViewState {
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
    ...overrides,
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

function Flags(): JSX.Element {
  const hidden = useAirspaceHidden();
  const overlay = useAirspaceOverlayActive();
  return <div data-hidden={hidden ? '1' : '0'} data-overlay={overlay ? '1' : '0'} />;
}

function LayerProbe({ active, kind, source }: { active: boolean; kind: AirspaceKind; source: string }): JSX.Element {
  useAirspaceLayer(active, kind, source);
  const hidden = useAirspaceHidden();
  return <div data-layer-hidden={hidden ? '1' : '0'} />;
}

function DockProbe(): JSX.Element {
  const present = useNativeDockPresent();
  return <div data-dock={present ? '1' : '0'} />;
}

function flags(container: HTMLDivElement): { hidden: string; overlay: string } {
  const el = container.querySelector('[data-hidden]') as HTMLElement;
  return { hidden: el.dataset.hidden ?? '', overlay: el.dataset.overlay ?? '' };
}

beforeEach(() => {
  act(() => {
    useAirspaceStore.getState().clear();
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
    useChatStore.setState({ activeSessionId: null, rightPanels: {}, webViews: {} });
  });
});

describe('airspaceStore 引用计数', () => {
  it('register 后 hidden 为真，注销后恢复；重复注销幂等', () => {
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
    const release = useAirspaceStore.getState().register({ kind: 'overlay', source: 'test.overlay' });
    expect(useAirspaceStore.getState().reasons.size).toBe(1);

    release();
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
    // 幂等：第二次注销不得抛错，也不得影响后续 reason。
    const second = useAirspaceStore.getState().register({ kind: 'popover', source: 'test.popover' });
    release();
    expect(useAirspaceStore.getState().reasons.size).toBe(1);
    second();
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
  });

  it('嵌套：两个 reason 并存，注销其一仍隐藏，注销最后一个才放行', () => {
    const a = useAirspaceStore.getState().register({ kind: 'overlay', source: 'a' });
    const b = useAirspaceStore.getState().register({ kind: 'view', source: 'b' });
    expect(useAirspaceStore.getState().reasons.size).toBe(2);

    a();
    expect(useAirspaceStore.getState().reasons.size).toBe(1);
    b();
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
  });

  it('每次变更都换新 Map（zustand 选择器可感知）', () => {
    const before = useAirspaceStore.getState().reasons;
    const release = useAirspaceStore.getState().register({ kind: 'view', source: 'map' });
    const after = useAirspaceStore.getState().reasons;
    expect(after).not.toBe(before);
    release();
    expect(useAirspaceStore.getState().reasons).not.toBe(after);
  });
});

describe('useAirspaceHidden / useAirspaceOverlayActive', () => {
  it('任一 kind 都触发 hidden；overlay 只认 overlay kind', async () => {
    const container = await mount(<Flags />);
    expect(flags(container)).toEqual({ hidden: '0', overlay: '0' });

    let release!: () => void;
    act(() => {
      release = useAirspaceStore.getState().register({ kind: 'popover', source: 'p' });
    });
    expect(flags(container)).toEqual({ hidden: '1', overlay: '0' });

    act(() => release());
    act(() => {
      release = useAirspaceStore.getState().register({ kind: 'view', source: 'v' });
    });
    expect(flags(container)).toEqual({ hidden: '1', overlay: '0' });

    act(() => release());
    act(() => {
      release = useAirspaceStore.getState().register({ kind: 'overlay', source: 'o' });
    });
    expect(flags(container)).toEqual({ hidden: '1', overlay: '1' });
    act(() => release());
    expect(flags(container)).toEqual({ hidden: '0', overlay: '0' });
  });

  it('useAirspaceLayer 随 active 开合登记/注销，卸载时清理', async () => {
    const container = await mount(<LayerProbe active kind="view" source="view.settings" />);
    const probe = container.querySelector('[data-layer-hidden]') as HTMLElement;
    expect(probe.dataset.layerHidden).toBe('1');

    const root = roots[0]!;
    await act(async () => root.unmount());
    roots.splice(0, 1);
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
  });

  it('useAirspaceLayer active=false 不登记', async () => {
    const container = await mount(<LayerProbe active={false} kind="view" source="view.settings" />);
    expect((container.querySelector('[data-layer-hidden]') as HTMLElement).dataset.layerHidden).toBe('0');
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
  });
});

describe('useNativeDockPresent', () => {
  async function renderWith(overrides: {
    activeSessionId?: string | null;
    shellView?: ShellView | null;
    activeRaceId?: string | null;
    panel?: { open: boolean; activeTab: string } | null;
    view?: Partial<WebViewState> | null;
  }): Promise<string> {
    act(() => {
      useRaceStore.setState({ activeRaceId: overrides.activeRaceId ?? null });
      useChatStore.setState({
        activeSessionId: overrides.activeSessionId === undefined ? SID : overrides.activeSessionId,
        shellView: overrides.shellView ?? null,
        rightPanels:
          overrides.panel === null ? {} : { [SID]: overrides.panel ?? { open: true, activeTab: 'web' } },
        webViews:
          overrides.view === null
            ? {}
            : { [SID]: readyView(overrides.view ?? {}) },
      });
    });
    const container = await mount(<DockProbe />);
    return (container.querySelector('[data-dock]') as HTMLElement).dataset.dock ?? '';
  }

  it('ready + 面板展开 + web tab → 在屏', async () => {
    expect(await renderWith({})).toBe('1');
  });

  it('无活动会话 / 面板未开 / 非 web tab / 无视图 → 不在屏', async () => {
    expect(await renderWith({ activeSessionId: null })).toBe('0');
    expect(await renderWith({ panel: { open: false, activeTab: 'web' } })).toBe('0');
    expect(await renderWith({ panel: { open: true, activeTab: 'files' } })).toBe('0');
    expect(await renderWith({ view: null })).toBe('0');
  });

  it('off / crashed / unresponsive / error / popped → 不在屏', async () => {
    expect(await renderWith({ view: { status: 'off' } })).toBe('0');
    expect(await renderWith({ view: { status: 'crashed' } })).toBe('0');
    expect(await renderWith({ view: { status: 'unresponsive' } })).toBe('0');
    expect(await renderWith({ view: { status: 'error' } })).toBe('0');
    expect(await renderWith({ view: { popped: true } })).toBe('0');
  });

  it('visible=false 不影响判据（反馈环陷阱）', async () => {
    // 隐藏 view 会把 visible 置 false；若判据读它，隐藏动作会反过来否定 dock 存在。
    expect(await renderWith({ view: { visible: false, status: 'ready' } })).toBe('1');
  });

  it('shellView 打开或处于赛马页 → 不在屏（避免在设置/赛马页误报网页已隐藏提示）', async () => {
    expect(await renderWith({ shellView: { kind: 'settings' } })).toBe('0');
    expect(await renderWith({ shellView: { kind: 'usage' } })).toBe('0');
    expect(await renderWith({ activeRaceId: 'r1' })).toBe('0');
  });
});
