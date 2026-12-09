// @vitest-environment jsdom
/**
 * PopoverSurface — 锚定定位、真实相交才登记、动效/层叠透传、离场期间 reason 保活。
 *
 * jsdom 无布局：统一覆写 getBoundingClientRect 喂受控矩形；轮询用假时钟推进。
 */

import { act, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DialogFrame from './DialogFrame';
import OverlaySurface from './OverlaySurface';
import PopoverSurface, { type PopoverAlign } from './PopoverSurface';
import LayerRoot from '../layers/LayerRoot';
import { LayerScopeProvider } from '../layers/LayerScope';
import { reset as resetLayerStore } from '../layers/layerStore';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore } from '../store/chatStore';
import { useOverlayHostStore } from '../store/overlayHostStore';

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
  z,
  backdropZ = 'z-40',
}: {
  open: boolean;
  leaving?: boolean;
  animated?: boolean;
  align?: PopoverAlign;
  fitViewport?: boolean;
  onDismiss?: () => void;
  withAnchor?: boolean;
  z?: string;
  backdropZ?: string;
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
        z={z}
        backdropZ={backdropZ}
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
  return (
    (document.querySelector('[data-layer-root="window"] > div.fixed.inset-0') as HTMLElement | null) ??
    (document.querySelector('body > div.fixed.inset-0') as HTMLElement | null)
  );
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
    resetLayerStore();
    useOverlayHostStore.setState({ el: null, activeCount: 0 });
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
  act(() => {
    resetLayerStore();
    useOverlayHostStore.setState({ el: null, activeCount: 0 });
    useAirspaceStore.getState().clear();
  });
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

  it('锚点从 DOM 拆离（isConnected=false）时退回右上角而不测量 {0,0,0,0}', async () => {
    const anchorEl = document.createElement('button');
    document.body.appendChild(anchorEl);
    setRect(anchorEl, { left: 320, top: 480, width: 80, height: 24 });
    await mount(
      <PopoverSurface open align="top-start" anchorRef={{ current: anchorEl }} onDismiss={() => {}} source="test.detached">
        <div>menu</div>
      </PopoverSurface>,
    );
    resize();
    expect(panel().style.left).toBe('320px');

    anchorEl.remove();
    setRect(anchorEl, { left: 0, top: 0, width: 0, height: 0 });
    resize();
    expect(panel().style.top).toBe('8px');
    expect(panel().style.right).toBe('8px');
    expect(panel().style.left).toBe('');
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

describe('PopoverSurface window scope 层叠抬升（P0-2）', () => {
  it('在 LayerScopeProvider scope="window" 内将遮罩与面板抬升到 WINDOW_ROOT_Z(60) 之上（>=65 / >=70）', async () => {
    await mount(
      <LayerScopeProvider scope="window">
        <Harness open z="z-40" backdropZ="z-30" onDismiss={() => {}} />
      </LayerScopeProvider>,
    );
    expect(Number(backdrop()?.style.zIndex)).toBeGreaterThanOrEqual(65);
    expect(Number(backdrop()?.style.zIndex)).toBeGreaterThan(60);
    expect(Number(panel().style.zIndex)).toBeGreaterThanOrEqual(70);
    expect(Number(panel().style.zIndex)).toBeGreaterThan(Number(backdrop()?.style.zIndex));
    expect(backdrop()?.className).toContain('z-30');
    expect(panel().className).toContain('z-40');
    expect(backdrop()?.getAttribute('data-airspace-safe')).toBe('popover-surface');
    expect(panel().getAttribute('data-airspace-safe')).toBe('popover-surface');

    // 相交判据仍正常生效
    setPopRect(INTERSECTING_POP);
    resize();
    expect(reasonCount()).toBe(1);
  });

  it('在 window scope 内未传 z / backdropZ 时使用默认 z-50 / z-10 并抬升至 70 / 65', async () => {
    const DefaultHarness = (): JSX.Element => {
      const anchorRef = useRef<HTMLButtonElement>(null);
      return (
        <LayerScopeProvider scope="window">
          <button ref={anchorRef}>anchor</button>
          <PopoverSurface open anchorRef={anchorRef} onDismiss={() => {}} source="test.defaultWindow">
            <div>menu</div>
          </PopoverSurface>
        </LayerScopeProvider>
      );
    };
    await mount(<DefaultHarness />);
    expect(backdrop()?.style.zIndex).toBe('65');
    expect(panel().style.zIndex).toBe('70');
  });

  it('在 window scope 内传入更高数值 z-[80]/z-[75] 时按最大值保留', async () => {
    await mount(
      <LayerScopeProvider scope="window">
        <Harness open z="z-[80]" backdropZ="z-[75]" onDismiss={() => {}} />
      </LayerScopeProvider>,
    );
    expect(backdrop()?.style.zIndex).toBe('75');
    expect(panel().style.zIndex).toBe('80');
  });

  it('在 window scope 之外（无 scope 或 column scope）保持原有行为，不注入内联 zIndex', async () => {
    await mount(<Harness open z="z-40" backdropZ="z-30" onDismiss={() => {}} />);
    expect(backdrop()?.style.zIndex).toBe('');
    expect(panel().style.zIndex).toBe('');
    expect(backdrop()?.className).toContain('z-30');
    expect(panel().className).toContain('z-40');

    await mount(
      <LayerScopeProvider scope="column">
        <Harness open z="z-40" backdropZ="z-30" onDismiss={() => {}} />
      </LayerScopeProvider>,
    );
    const panels = document.body.querySelectorAll<HTMLElement>('[data-airspace-popover]');
    const backdrops = document.body.querySelectorAll<HTMLElement>('body > div.fixed.inset-0');
    expect(backdrops[1]?.style.zIndex).toBe('');
    expect(panels[1]?.style.zIndex).toBe('');
  });

  it('window DialogFrame（LayerRoot zIndex=60）内打开 PopoverSurface 时高于弹窗且点击不穿透关闭父弹窗', async () => {
    const onDialogClose = vi.fn();
    const onPopDismiss = vi.fn();
    const { root } = await mount(<LayerRoot scope="window" />);
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <DialogFrame open onClose={onDialogClose} closeOnBackdrop ariaLabel="quick-zoom">
            <Harness open z="z-40" backdropZ="z-30" onDismiss={onPopDismiss} />
          </DialogFrame>
        </>,
      );
    });

    const windowRoot = document.body.querySelector<HTMLElement>('[data-layer-root="window"]')!;
    expect(windowRoot.style.zIndex).toBe('60');
    expect(backdrop()?.parentElement).toBe(windowRoot);
    expect(panel().parentElement).toBe(windowRoot);
    expect(Number(backdrop()?.style.zIndex)).toBeGreaterThanOrEqual(65);
    expect(Number(panel().style.zIndex)).toBeGreaterThanOrEqual(70);

    act(() => panel().click());
    expect(onPopDismiss).not.toHaveBeenCalled();
    expect(onDialogClose).not.toHaveBeenCalled();

    act(() => backdrop()!.click());
    expect(onPopDismiss).toHaveBeenCalledOnce();
    expect(onDialogClose).not.toHaveBeenCalled();
  });

  it('window root 内先开 PopoverSurface 后再开 z-50 模态，新模态按 seq 叠在旧 Popover 之上（K1）', async () => {
    const onDialogClose = vi.fn();
    const { root } = await mount(<LayerRoot scope="window" />);
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <DialogFrame open onClose={onDialogClose} closeOnBackdrop={false} ariaLabel="quick-zoom">
            <Harness open z="z-40" backdropZ="z-30" onDismiss={() => {}} />
            <OverlaySurface mode="window" z="z-50" active mounted source="test.modal">
              <div>modal</div>
            </OverlaySurface>
          </DialogFrame>
        </>,
      );
    });

    const windowRoot = document.body.querySelector<HTMLElement>('[data-layer-root="window"]')!;
    const modal = windowRoot.querySelector<HTMLElement>('[data-layer-source="test.modal"]')!;
    expect(modal).not.toBeNull();
    expect(Number(modal.style.zIndex)).toBeGreaterThan(Number(panel().style.zIndex));
  });

  it('window root 内先开 z-40 PopoverSurface 后再开 z-40 DialogFrame，新弹窗按 seq 叠在旧 Popover 之上', async () => {
    const { root } = await mount(<LayerRoot scope="window" />);
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <DialogFrame open onClose={() => {}} closeOnBackdrop={false} source="test.parent.z40" ariaLabel="quick-zoom">
            <Harness open z="z-40" backdropZ="z-30" onDismiss={() => {}} />
          </DialogFrame>
        </>,
      );
    });

    const windowRoot = document.body.querySelector<HTMLElement>('[data-layer-root="window"]')!;
    const parentDialog = windowRoot.querySelector<HTMLElement>('[data-layer-source="test.parent.z40"]')!;
    expect(Number(backdrop()!.style.zIndex)).toBeGreaterThan(Number(parentDialog.style.zIndex));
    expect(Number(panel().style.zIndex)).toBeGreaterThan(Number(backdrop()!.style.zIndex));

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <DialogFrame open onClose={() => {}} closeOnBackdrop={false} source="test.parent.z40" ariaLabel="quick-zoom">
            <Harness open z="z-40" backdropZ="z-30" onDismiss={() => {}} />
          </DialogFrame>
          <DialogFrame open onClose={() => {}} closeOnBackdrop source="test.newer.z40" ariaLabel="swarm-board">
            <div>newer z-40 dialog</div>
          </DialogFrame>
        </>,
      );
    });

    const newerDialog = windowRoot.querySelector<HTMLElement>('[data-layer-source="test.newer.z40"]')!;
    expect(newerDialog).not.toBeNull();
    expect(Number(newerDialog.style.zIndex)).toBeGreaterThan(Number(panel().style.zIndex));
  });
});
