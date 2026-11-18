// @vitest-environment jsdom
import { act, useRef, type PointerEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useResizableDrawerHeight, type ResizableDrawerHeightResult } from './useResizableDrawerHeight';

let container: HTMLDivElement;
let root: Root;
let latest: ResizableDrawerHeightResult | null = null;

function Probe(props: Omit<Parameters<typeof useResizableDrawerHeight>[0], 'rootRef'>): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  latest = useResizableDrawerHeight({ ...props, rootRef });
  return (
    <div ref={rootRef} style={{ height: latest.renderHeight }}>
      <div data-handle {...latest.dragHandleProps} />
    </div>
  );
}

beforeEach(() => {
  latest = null;
  localStorage.clear();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
});

describe('useResizableDrawerHeight', () => {
  it('读取 localStorage 记忆值，越界/无效值回退默认高度', () => {
    localStorage.setItem('k-drawer', '320');
    act(() => root.render(<Probe storageKey="k-drawer" defaultHeight={240} />));
    expect(latest!.height).toBe(320);

    act(() => root.unmount());
    root = createRoot(container);
    localStorage.setItem('k-drawer', '9999');
    act(() => root.render(<Probe storageKey="k-drawer" defaultHeight={240} />));
    expect(latest!.height).toBe(240);
  });

  it('拖动把手按夹紧范围更新高度并写回 localStorage，松手后停止跟随', () => {
    const capture = vi.fn();
    act(() => root.render(<Probe storageKey="k-drag" defaultHeight={260} minHeight={180} maxHeight={400} />));
    expect(latest!.renderHeight).toBe(260);

    act(() => {
      latest!.dragHandleProps.onPointerDown({
        preventDefault: vi.fn(),
        pointerId: 1,
        clientY: 500,
        target: { setPointerCapture: capture },
      } as unknown as PointerEvent<HTMLElement>);
    });
    expect(capture).toHaveBeenCalledWith(1);

    // 上拖 100px → 260 + 100 = 360
    act(() => {
      latest!.dragHandleProps.onPointerMove({ clientY: 400 } as PointerEvent<HTMLElement>);
    });
    expect(latest!.height).toBe(360);
    expect(localStorage.getItem('k-drag')).toBe('360');

    // 上拖超限 → 夹紧到 maxHeight 400
    act(() => {
      latest!.dragHandleProps.onPointerMove({ clientY: 100 } as PointerEvent<HTMLElement>);
    });
    expect(latest!.height).toBe(400);

    // 松手后移动不再改高度
    act(() => {
      latest!.dragHandleProps.onPointerUp();
    });
    act(() => {
      latest!.dragHandleProps.onPointerMove({ clientY: 700 } as PointerEvent<HTMLElement>);
    });
    expect(latest!.height).toBe(400);
  });

  it('maxViewportRatio 限制拖拽高度不超过视口比例', () => {
    const origH = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { value: 400, configurable: true });
    try {
      act(() =>
        root.render(
          <Probe storageKey="k-ratio" defaultHeight={200} minHeight={180} maxHeight={600} maxViewportRatio={0.7} />,
        ),
      );
      act(() => {
        latest!.dragHandleProps.onPointerDown({
          preventDefault: vi.fn(),
          pointerId: 2,
          clientY: 300,
          target: {},
        } as unknown as PointerEvent<HTMLElement>);
      });
      act(() => {
        latest!.dragHandleProps.onPointerMove({ clientY: 0 } as PointerEvent<HTMLElement>);
      });
      // 400 * 0.7 = 280 < maxHeight 600
      expect(latest!.height).toBe(280);
    } finally {
      Object.defineProperty(window, 'innerHeight', { value: origH, configurable: true });
    }
  });
});
