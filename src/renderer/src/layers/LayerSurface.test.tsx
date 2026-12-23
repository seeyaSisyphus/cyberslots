// @vitest-environment jsdom
/**
 * LayerSurface / LayerRoot — 作用域 root、portal 目标、seq/z、嵌套提升、点击阻断。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LayerRoot from './LayerRoot';
import { LayerScopeProvider } from './LayerScope';
import LayerSurface from './LayerSurface';
import { reset } from './layerStore';
import { useAirspaceStore } from '../store/airspaceStore';
import { useOverlayHostStore } from '../store/overlayHostStore';

let container: HTMLDivElement;
let root: Root;

async function mount(node: React.ReactNode): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(node);
  });
}

/** 先挂 root，再挂 surface：真实应用里 root 在 App/ChatView 首屏就注册，surface 后开。 */
async function mountWithRoot(scope: 'window' | 'column', surface: React.ReactNode): Promise<void> {
  await mount(<LayerRoot scope={scope} />);
  await act(async () => {
    root.render(
      <>
        <LayerRoot scope={scope} />
        {surface}
      </>,
    );
  });
}

beforeEach(() => {
  reset();
  useAirspaceStore.getState().clear();
  useOverlayHostStore.setState({ el: null, activeCount: 0 });
});

afterEach(async () => {
  if (root) await act(async () => root.unmount());
  document.body.innerHTML = '';
});

describe('LayerRoot / LayerSurface', () => {
  it('window surface portal 到 window root，带 scope/seq/priority 与内联 zIndex', async () => {
    await mountWithRoot(
      'window',
      <LayerSurface mode="window" z="z-50">
        <div data-testid="card">card</div>
      </LayerSurface>,
    );

    const rootEl = document.body.querySelector('[data-layer-root="window"]') as HTMLElement;
    const surface = document.body.querySelector('[data-layer-scope="window"]') as HTMLElement;
    expect(rootEl).toBeTruthy();
    expect(surface).toBeTruthy();
    expect(surface.parentElement).toBe(rootEl);
    expect(surface.dataset.layerSeq).toBe('1');
    expect(surface.dataset.layerPriority).toBe('50');
    expect(surface.style.zIndex).toBe(String(50 * 100000 + 1));
    expect(surface.className).toContain('absolute');
    expect(surface.className).not.toContain('fixed');
  });

  it('column surface portal 到 column root', async () => {
    await mountWithRoot(
      'column',
      <LayerScopeProvider scope="column">
        <LayerSurface mode="column" z="z-40">
          <div>card</div>
        </LayerSurface>
      </LayerScopeProvider>,
    );

    const rootEl = container.querySelector('[data-layer-root="column"]') as HTMLElement;
    const surface = container.querySelector('[data-layer-scope="column"]') as HTMLElement;
    expect(rootEl).toBeTruthy();
    expect(surface.parentElement).toBe(rootEl);
    expect(surface.style.zIndex).toBe(String(40 * 100000 + 1));
  });

  it('column surface 在 window 父层里提升为 window，且仍是 window root 的直接子层', async () => {
    await mountWithRoot(
      'window',
      <LayerSurface mode="window" z="z-50">
        <LayerSurface mode="column" z="z-50">
          <div>nested</div>
        </LayerSurface>
      </LayerSurface>,
    );

    const surfaces = document.body.querySelectorAll('[data-layer-scope="window"]');
    expect(surfaces.length).toBe(2);
    const rootEl = document.body.querySelector('[data-layer-root="window"]') as HTMLElement;
    for (const surface of Array.from(surfaces)) {
      expect(surface.parentElement).toBe(rootEl);
    }
    const seqs = Array.from(surfaces)
      .map((el) => Number((el as HTMLElement).dataset.layerSeq))
      .sort((a, b) => a - b);
    expect(seqs).toEqual([1, 2]);
  });

  it('嵌套 surface 的 onClick 不冒泡到父 surface', async () => {
    const outer = vi.fn();
    const inner = vi.fn();
    await mountWithRoot(
      'window',
      <LayerSurface mode="window" z="z-40" onClick={outer}>
        <LayerSurface mode="column" z="z-50" onClick={inner}>
          <div data-testid="inner">inner</div>
        </LayerSurface>
      </LayerSurface>,
    );

    const innerSurface = document.body.querySelector('[data-layer-seq="2"]') as HTMLElement;
    await act(async () => {
      innerSurface.click();
    });
    expect(inner).toHaveBeenCalledTimes(1);
    expect(outer).not.toHaveBeenCalled();
  });

  it('window surface 登记一条 airspace reason，卸载释放；activeCount 同步', async () => {
    await mountWithRoot(
      'window',
      <LayerSurface mode="window" z="z-50" source="test.window">
        <div>card</div>
      </LayerSurface>,
    );

    expect(useAirspaceStore.getState().reasons.size).toBe(1);
    expect(useOverlayHostStore.getState().activeCount).toBe(1);

    await act(async () => root.unmount());
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
    expect(useOverlayHostStore.getState().activeCount).toBe(0);
    root = undefined as unknown as Root;
  });

  it('mounted=false 不 portal、不登记 reason', async () => {
    await mountWithRoot(
      'window',
      <LayerSurface mode="window" mounted={false} active={false}>
        <div>card</div>
      </LayerSurface>,
    );
    expect(document.body.querySelector('[data-layer-scope="window"]')).toBeNull();
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
  });

  it('active=false + mounted=true（离场首帧）让出指针命中，且不释放 reason', async () => {
    await mountWithRoot(
      'window',
      <LayerSurface mode="window" z="z-50" active={false} mounted source="test.leaving">
        <div>card</div>
      </LayerSurface>,
    );
    const surface = document.body.querySelector('[data-layer-source="test.leaving"]') as HTMLElement;
    expect(surface).toBeTruthy();
    expect(surface.style.pointerEvents).toBe('none');
    // 离场期间仍保持 reason，避免 WebContentsView 闪回。
    expect(useAirspaceStore.getState().reasons.size).toBe(1);
    expect(useOverlayHostStore.getState().activeCount).toBe(1);
  });

  it('显式 leaving 让出指针命中', async () => {
    await mountWithRoot(
      'window',
      <LayerSurface mode="window" z="z-50" leaving className="overlay-fade-in" source="test.explicitLeaving">
        <div>card</div>
      </LayerSurface>,
    );
    const explicit = document.body.querySelector('[data-layer-source="test.explicitLeaving"]') as HTMLElement;
    expect(explicit.style.pointerEvents).toBe('none');
  });

  it('overlay-fade-out class 兜底让出指针命中（legacy 调用点）', async () => {
    await mountWithRoot(
      'window',
      <LayerSurface mode="window" z="z-50" className="overlay-fade-out" source="test.classLeaving">
        <div>card</div>
      </LayerSurface>,
    );
    const byClass = document.body.querySelector('[data-layer-source="test.classLeaving"]') as HTMLElement;
    expect(byClass.style.pointerEvents).toBe('none');
  });

  it('默认遮罩单一真源（契约 289）：未传背景类时 window 自动注入 modal-backdrop、column 自动注入 bg-transparent', async () => {
    await mountWithRoot(
      'window',
      <LayerSurface mode="window" z="z-50" source="test.winBackdrop">
        <div>win</div>
      </LayerSurface>,
    );
    const winSurface = document.body.querySelector('[data-layer-source="test.winBackdrop"]') as HTMLElement;
    expect(winSurface.className).toContain('modal-backdrop');
    expect(winSurface.className).not.toContain('bg-transparent');

    await act(async () => root.unmount());
    document.body.innerHTML = '';

    await mountWithRoot(
      'column',
      <LayerScopeProvider scope="column">
        <LayerSurface mode="column" z="z-40" source="test.colBackdrop">
          <div>col</div>
        </LayerSurface>
      </LayerScopeProvider>,
    );
    const colSurface = container.querySelector('[data-layer-source="test.colBackdrop"]') as HTMLElement;
    expect(colSurface.className).toContain('bg-transparent');
    expect(colSurface.className).not.toContain('modal-backdrop');
    expect(colSurface.hasAttribute('data-column-veil')).toBe(false);
  });

  it('方案 A 宽列轻雾化：支持已挂载节点响应 data-chat-wide 实时切换、816/817 边界及显式背景保护', async () => {
    try {
      delete document.documentElement.dataset.chatWide;
      await mount(<LayerRoot scope="column" />);
      const colRoot = container.querySelector('[data-layer-root="column"]') as HTMLDivElement;
      expect(colRoot).not.toBeNull();
      Object.defineProperty(colRoot, 'clientWidth', { value: 1100, configurable: true });

      await act(async () => {
        root.render(
          <>
            <LayerRoot scope="column" />
            <LayerScopeProvider scope="column">
              <LayerSurface mode="column" z="z-40" source="test.wideLive">
                <div>col</div>
              </LayerSurface>
              <LayerSurface mode="column" z="z-40" className="bg-bg-panel" source="test.wideExplicitBg">
                <div>explicit</div>
              </LayerSurface>
            </LayerScopeProvider>
          </>,
        );
      });
      const liveEl = colRoot.querySelector('[data-layer-source="test.wideLive"]') as HTMLElement;
      const explicitEl = colRoot.querySelector('[data-layer-source="test.wideExplicitBg"]') as HTMLElement;
      // 1) 默认 768px（无 data-chat-wide）：宽列保持零蒙层
      expect(liveEl.hasAttribute('data-column-veil')).toBe(false);

      // 2) 不重挂节点，直接变更 data-chat-wide='1'：MutationObserver 立即开启轻雾化，且不覆盖显式 bg-* 背景
      await act(async () => {
        document.documentElement.dataset.chatWide = '1';
        await Promise.resolve();
      });
      expect(liveEl.getAttribute('data-column-veil')).toBe('1');
      expect(liveEl.className).toContain('bg-transparent');
      expect(explicitEl.hasAttribute('data-column-veil')).toBe(false);

      // 3) 切回 default：MutationObserver 立即关闭轻雾化
      await act(async () => {
        delete document.documentElement.dataset.chatWide;
        await Promise.resolve();
      });
      expect(liveEl.hasAttribute('data-column-veil')).toBe(false);

      // 4) 精确边界：816px 关闭、817px 开启
      Object.defineProperty(colRoot, 'clientWidth', { value: 816, configurable: true });
      await act(async () => {
        document.documentElement.dataset.chatWide = '1';
        root.render(
          <>
            <LayerRoot scope="column" />
            <LayerScopeProvider scope="column">
              <LayerSurface key="b816" mode="column" z="z-40" source="test.b816">
                <div>816</div>
              </LayerSurface>
            </LayerScopeProvider>
          </>,
        );
      });
      expect((colRoot.querySelector('[data-layer-source="test.b816"]') as HTMLElement).hasAttribute('data-column-veil')).toBe(false);

      Object.defineProperty(colRoot, 'clientWidth', { value: 817, configurable: true });
      await act(async () => {
        root.render(
          <>
            <LayerRoot scope="column" />
            <LayerScopeProvider scope="column">
              <LayerSurface key="b817" mode="column" z="z-40" source="test.b817">
                <div>817</div>
              </LayerSurface>
            </LayerScopeProvider>
          </>,
        );
      });
      expect((colRoot.querySelector('[data-layer-source="test.b817"]') as HTMLElement).getAttribute('data-column-veil')).toBe('1');
    } finally {
      delete document.documentElement.dataset.chatWide;
    }
  });
});
