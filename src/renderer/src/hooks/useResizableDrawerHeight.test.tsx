// @vitest-environment jsdom
import { act, useRef, type PointerEvent } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetUiPreferenceStoreForTest } from '../store/uiPreferenceStore';
import { useResizableDrawerHeight, type ResizableDrawerHeightResult } from './useResizableDrawerHeight';

const DEBUG_KEY = 'cs.webDebugDrawerHeight';
const DOWNLOAD_KEY = 'cs.webDownloadDrawerHeight';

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
  resetUiPreferenceStoreForTest();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  resetUiPreferenceStoreForTest();
});

describe('useResizableDrawerHeight', () => {
  it('按两个真实抽屉 key 读取记忆值，越界/无效值回退默认高度', () => {
    localStorage.setItem(DEBUG_KEY, '320');
    act(() => root.render(<Probe preferenceId="webDebugDrawerHeight" defaultHeight={240} />));
    expect(latest!.height).toBe(320);

    act(() => root.unmount());
    root = createRoot(container);
    localStorage.setItem(DOWNLOAD_KEY, '9999');
    act(() => root.render(<Probe preferenceId="webDownloadDrawerHeight" defaultHeight={240} />));
    expect(latest!.height).toBe(240);
  });

  it('拖动把手按夹紧范围更新高度并写回对应真实 key，松手后停止跟随', () => {
    const capture = vi.fn();
    act(() =>
      root.render(
        <Probe preferenceId="webDownloadDrawerHeight" defaultHeight={260} minHeight={180} maxHeight={400} />,
      ),
    );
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
    expect(localStorage.getItem(DOWNLOAD_KEY)).toBe('360');
    // 另一个抽屉 key 不被误写。
    expect(localStorage.getItem(DEBUG_KEY)).toBeNull();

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

  it('maxViewportRatio 限制拖拽高度不超过视口比例，并写入真实 key', () => {
    const origH = window.innerHeight;
    Object.defineProperty(window, 'innerHeight', { value: 400, configurable: true });
    try {
      act(() =>
        root.render(
          <Probe preferenceId="webDebugDrawerHeight" defaultHeight={200} minHeight={180} maxHeight={600} maxViewportRatio={0.7} />,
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
      expect(localStorage.getItem(DEBUG_KEY)).toBe('280');
    } finally {
      Object.defineProperty(window, 'innerHeight', { value: origH, configurable: true });
    }
  });
});
