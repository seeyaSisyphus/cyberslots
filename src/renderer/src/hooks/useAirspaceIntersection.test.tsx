// @vitest-environment jsdom
/**
 * useAirspaceIntersection — 真实相交才登记 / 纯位移跟手 / watchLayout 开关。
 *
 * jsdom 没有布局引擎：统一覆写 getBoundingClientRect，用 WeakMap 给元素喂
 * 受控矩形。轮询用假时钟推进，避免真实 250ms 带来的抖动。
 */

import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useAirspaceIntersection } from './useAirspaceIntersection';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';

const DOCK_LEFT = 100;
const DOCK_TOP = 0;
const DOCK_WIDTH = 400;
const DOCK_HEIGHT = 300;

function makeRect(x: number, y: number, width: number, height: number): DOMRect {
  return {
    x,
    y,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    width,
    height,
    toJSON: () => ({}),
  } as DOMRect;
}

let rects = new WeakMap<Element, DOMRect>();
const originalRect = Element.prototype.getBoundingClientRect;
const roots: Root[] = [];

function Probe({ active, watchLayout }: { active: boolean; watchLayout?: boolean }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useAirspaceIntersection(ref, active, 'popover', 'test.popover', { watchLayout });
  return <div ref={ref} data-probe />;
}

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

function addDock(): HTMLElement {
  const dock = document.createElement('div');
  dock.setAttribute('data-web-dock-placeholder', '');
  document.body.appendChild(dock);
  rects.set(dock, makeRect(DOCK_LEFT, DOCK_TOP, DOCK_WIDTH, DOCK_HEIGHT));
  return dock;
}

function setProbeRect(container: HTMLDivElement, x: number, y: number, w: number, h: number): void {
  const probe = container.querySelector('[data-probe]');
  if (!probe) throw new Error('probe not mounted');
  rects.set(probe, makeRect(x, y, w, h));
}

function resize(): void {
  act(() => {
    window.dispatchEvent(new Event('resize'));
  });
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function reasonCount(): number {
  return useAirspaceStore.getState().reasons.size;
}

beforeEach(() => {
  rects = new WeakMap();
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return rects.get(this) ?? makeRect(0, 0, 0, 0);
  };
  vi.useFakeTimers();
  act(() => {
    useAirspaceStore.getState().clear();
    useChatStore.setState({ sidebarCollapsed: false, dockFocus: false });
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  Element.prototype.getBoundingClientRect = originalRect;
  vi.useRealTimers();
  act(() => useAirspaceStore.getState().clear());
});

describe('useAirspaceIntersection', () => {
  it('相交时登记一条 reason；不相交不登记', async () => {
    addDock();
    const container = await mount(<Probe active />);

    setProbeRect(container, DOCK_LEFT + 10, 20, 120, 80);
    resize();
    expect(reasonCount()).toBe(1);

    setProbeRect(container, 0, 20, 50, 80);
    resize();
    expect(reasonCount()).toBe(0);
  });

  it('4px 左缘内缩：只压住 3px 不算相交，压进 5px 才算', async () => {
    addDock();
    const container = await mount(<Probe active />);

    // dock 有效左缘 = 100 + 4 = 104；元素右缘 103 → 不相交。
    setProbeRect(container, 50, 20, 53, 80);
    resize();
    expect(reasonCount()).toBe(0);

    // 右缘 105 → 相交。
    setProbeRect(container, 50, 20, 55, 80);
    resize();
    expect(reasonCount()).toBe(1);
  });

  it('纯位移（无 resize）由 250ms 轮询跟手：移出后注销', async () => {
    addDock();
    const container = await mount(<Probe active />);
    setProbeRect(container, DOCK_LEFT + 10, 20, 120, 80);
    resize();
    expect(reasonCount()).toBe(1);
    const id = [...useAirspaceStore.getState().reasons.keys()][0];

    // 仍在 dock 内平移：不得注销重登记（reason id 不变，避免隐藏状态闪断）。
    setProbeRect(container, DOCK_LEFT + 40, 60, 120, 80);
    advance(250);
    expect(reasonCount()).toBe(1);
    expect([...useAirspaceStore.getState().reasons.keys()][0]).toBe(id);

    // 移出 dock：轮询发现后注销。
    setProbeRect(container, 0, 500, 120, 80);
    advance(250);
    expect(reasonCount()).toBe(0);
  });

  it('sidebarCollapsed / rightPanels / dockFocus 变化立即重测（不等轮询）', async () => {
    addDock();
    const container = await mount(<Probe active />);
    setProbeRect(container, DOCK_LEFT + 10, 20, 120, 80);
    resize();
    expect(reasonCount()).toBe(1);

    setProbeRect(container, 0, 500, 120, 80);
    act(() => {
      useChatStore.setState({ sidebarCollapsed: true });
    });
    expect(reasonCount()).toBe(0);

    setProbeRect(container, DOCK_LEFT + 10, 20, 120, 80);
    act(() => {
      useChatStore.setState({ rightPanels: { s: { open: true, activeTab: 'web' } } });
    });
    expect(reasonCount()).toBe(1);

    setProbeRect(container, 0, 500, 120, 80);
    act(() => {
      useChatStore.setState({ dockFocus: true });
    });
    expect(reasonCount()).toBe(0);
  });

  it('watchLayout=false 时停止轮询，但仍响应 resize', async () => {
    addDock();
    const container = await mount(<Probe active watchLayout={false} />);
    setProbeRect(container, DOCK_LEFT + 10, 20, 120, 80);
    resize();
    expect(reasonCount()).toBe(1);

    setProbeRect(container, 0, 500, 120, 80);
    advance(2000);
    expect(reasonCount()).toBe(1);

    resize();
    expect(reasonCount()).toBe(0);
  });

  it('无 dock 占位时不登记', async () => {
    const container = await mount(<Probe active />);
    setProbeRect(container, DOCK_LEFT + 10, 20, 120, 80);
    resize();
    expect(reasonCount()).toBe(0);
  });

  it('active=false 不登记；卸载时清理', async () => {
    addDock();
    const container = await mount(<Probe active={false} />);
    setProbeRect(container, DOCK_LEFT + 10, 20, 120, 80);
    resize();
    expect(reasonCount()).toBe(0);

    const root = roots[0]!;
    await act(async () => {
      root.render(<Probe active />);
    });
    resize();
    expect(reasonCount()).toBe(1);

    await act(async () => {
      root.unmount();
    });
    roots.splice(0, 1);
    expect(reasonCount()).toBe(0);
  });
});
