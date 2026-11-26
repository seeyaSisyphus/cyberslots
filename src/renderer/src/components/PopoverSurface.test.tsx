// @vitest-environment jsdom
/**
 * PopoverSurface — 锚定定位、真实相交才登记、动效/层叠透传、离场期间 reason 保活。
 *
 * jsdom 无布局：统一覆写 getBoundingClientRect 喂受控矩形；轮询用假时钟推进。
 */

import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import PopoverSurface, { type PopoverAlign } from './PopoverSurface';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';

const DOCK = { left: 800, top: 100, width: 200, height: 600 };
/** dock 有效左缘 = 800 + 4 = 804，右缘 1000。 */
const INTERSECTING_POP = { left: 850, top: 120, width: 100, height: 100 };
const OUTSIDE_POP = { left: 100, top: 120, width: 100, height: 100 };

function makeRect(r: { left: number; top: number; width: number; height: number }): DOMRect {
  return {
    x: r.left,
    y: r.top,
    left: r.left,
    top: r.top,
    right: r.left + r.width,
    bottom: r.top + r.height,
    width: r.width,
    height: r.height,
    toJSON: () => ({}),
  } as DOMRect;
}

let rects = new WeakMap<Element, DOMRect>();
const originalRect = Element.prototype.getBoundingClientRect;
const roots: Root[] = [];

function Harness({
  open,
  leaving,
  animated,
  align,
  fitViewport,
  onDismiss,
  withAnchor = true,
}: {
  open: boolean;
  leaving?: boolean;
  animated?: boolean;
  align?: PopoverAlign;
  fitViewport?: boolean;
  onDismiss?: () => void;
  withAnchor?: boolean;
}): JSX.Element {
  const anchorRef = useRef<HTMLButtonElement>(null);
  return (
    <>
      {withAnchor ? (
        <button ref={anchorRef} data-anchor>
          anchor
        </button>
      ) : null}
      <PopoverSurface
        open={open}
        leaving={leaving}
        animated={animated}
        align={align}
        fitViewport={fitViewport}
        onDismiss={onDismiss}
        anchorRef={anchorRef}
        source="test.popover"
        backdropZ="z-40"
      >
        <div>menu</div>
      </PopoverSurface>
    </>
  );
}

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

function setRect(el: Element | null, r: { left: number; top: number; width: number; height: number }): void {
  if (!el) throw new Error('element missing');
  rects.set(el, makeRect(r));
}

function setPopRect(r: { left: number; top: number; width: number; height: number }): void {
  setRect(document.querySelector('[data-airspace-popover]'), r);
}

function setAnchorRect(container: HTMLElement, r: { left: number; top: number; width: number; height: number }): void {
  setRect(container.querySelector('[data-anchor]'), r);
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

function panel(): HTMLElement {
  return document.querySelector('[data-airspace-popover]') as HTMLElement;
}

function backdrop(): HTMLElement | null {
  return document.querySelector('body > div.fixed.inset-0') as HTMLElement | null;
}

beforeEach(() => {
  rects = new WeakMap();
  Element.prototype.getBoundingClientRect = function (this: Element) {
    return rects.get(this) ?? makeRect({ left: 0, top: 0, width: 0, height: 0 });
  };
  vi.useFakeTimers();
  const dock = document.createElement('div');
  dock.setAttribute('data-web-dock-placeholder', '');
  document.body.appendChild(dock);
  rects.set(dock, makeRect(DOCK));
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

describe('PopoverSurface 定位', () => {
  it('bottom-end：top = anchor.bottom + gap，right = 视口宽 - anchor.right', async () => {
    const { container } = await mount(<Harness open align="bottom-end" />);
    setAnchorRect(container, { left: 100, top: 50, width: 50, height: 20 });
    resize();
    expect(panel().style.top).toBe('74px');
    expect(panel().style.right).toBe(`${window.innerWidth - 150}px`);
  });

  it('left-end：右缘贴在锚点左缘再留 gap', async () => {
    const { container } = await mount(<Harness open align="left-end" />);
    setAnchorRect(container, { left: 100, top: 50, width: 50, height: 20 });
    resize();
    expect(panel().style.top).toBe('50px');
    expect(panel().style.right).toBe(`${window.innerWidth - 100 + 4}px`);
  });

  it('锚点缺失时落在右上角（绝不 (0,0)）', async () => {
    await mount(<Harness open withAnchor={false} />);
    resize();
    expect(panel().style.top).toBe('8px');
    expect(panel().style.right).toBe('8px');
  });

  it('纯位移由 250ms 轮询跟手（锚点下移后位置更新）', async () => {
    const { container } = await mount(<Harness open align="bottom-end" />);
    setAnchorRect(container, { left: 100, top: 50, width: 50, height: 20 });
    resize();
    expect(panel().style.top).toBe('74px');

    setAnchorRect(container, { left: 100, top: 120, width: 50, height: 20 });
    advance(250);
    expect(panel().style.top).toBe('144px');
  });

  it('fitViewport：bottom-end 面板超宽出左缘时夹紧 right 并写入 --popover-avail-h', async () => {
    const { container } = await mount(<Harness open align="bottom-end" fitViewport />);
    setAnchorRect(container, { left: 100, top: 50, width: 50, height: 20 });
    Object.defineProperty(panel(), 'offsetWidth', { configurable: true, value: 260 });
    Object.defineProperty(panel(), 'offsetHeight', { configurable: true, value: 120 });
    resize();
    // anchor.right = 150，面板宽 260 若按 right = vw - 150 会向左伸出 -110px；
    // 必须夹紧 right <= vw - 8 - 260，使左缘保在 8px。
    expect(panel().style.right).toBe(`${window.innerWidth - 8 - 260}px`);
    expect(panel().style.getPropertyValue('--popover-avail-h')).toBe(`${window.innerHeight - 8 - 74}px`);
  });
});

describe('PopoverSurface airspace 相交判据', () => {
  it('open + 与 dock 相交 → 登记一条 popover reason', async () => {
    await mount(<Harness open />);
    setPopRect(INTERSECTING_POP);
    resize();
    const reasons = [...useAirspaceStore.getState().reasons.values()];
    expect(reasons).toHaveLength(1);
    expect(reasons[0]!.kind).toBe('popover');
    expect(reasons[0]!.source).toBe('test.popover');
  });

  it('open + 未相交 → 不登记（小菜单不得隐藏网页）', async () => {
    await mount(<Harness open />);
    setPopRect(OUTSIDE_POP);
    resize();
    expect(reasonCount()).toBe(0);
  });

  it('resize 进出相交区时登记/注销', async () => {
    await mount(<Harness open />);
    setPopRect(INTERSECTING_POP);
    resize();
    expect(reasonCount()).toBe(1);

    setPopRect(OUTSIDE_POP);
    resize();
    expect(reasonCount()).toBe(0);

    setPopRect(INTERSECTING_POP);
    resize();
    expect(reasonCount()).toBe(1);
  });

  it('关闭后 reason 释放', async () => {
    const { root } = await mount(<Harness open />);
    setPopRect(INTERSECTING_POP);
    resize();
    expect(reasonCount()).toBe(1);

    await act(async () => {
      root.render(<Harness open={false} />);
    });
    expect(reasonCount()).toBe(0);
  });

  it('离场动画期间 reason 与动效类同寿', async () => {
    const { root } = await mount(<Harness open onDismiss={() => {}} />);
    setPopRect(INTERSECTING_POP);
    resize();
    expect(reasonCount()).toBe(1);

    await act(async () => {
      root.render(<Harness open leaving onDismiss={() => {}} />);
    });
    expect(reasonCount()).toBe(1);
    expect(panel().className).toContain('pop-out');
    expect(panel().className).toContain('pointer-events-none');
    expect(backdrop()?.className).toContain('overlay-out');

    await act(async () => {
      root.render(<Harness open={false} leaving onDismiss={() => {}} />);
    });
    expect(reasonCount()).toBe(0);
  });
});

describe('PopoverSurface 动效 / 层叠 / 遮罩', () => {
  it('animated=false 不施加进出场类', async () => {
    await mount(<Harness open animated={false} onDismiss={() => {}} />);
    expect(panel().className).not.toContain('pop-in');
    expect(backdrop()?.className).not.toContain('overlay-in');
  });

  it('backdropZ 透传（WebBrowserPanel 用 z-40 保持原层叠）', async () => {
    await mount(<Harness open onDismiss={() => {}} />);
    expect(backdrop()?.className).toContain('z-40');
  });

  it('onDismiss：点击遮罩关闭', async () => {
    const onDismiss = vi.fn();
    await mount(<Harness open onDismiss={onDismiss} />);
    act(() => backdrop()!.click());
    expect(onDismiss).toHaveBeenCalledOnce();
  });
});
