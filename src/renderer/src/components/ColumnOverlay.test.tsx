// @vitest-environment jsdom
/**
 * ColumnOverlay / overlayHostStore 行为测试：
 * - 无宿主：退化为 fixed 全屏（原行为，总控台等无 dock 场景）
 * - 有宿主：portal 进会话列，改用 absolute 定位（物理避开 dock 网页 tab
 *   的原生 WebContentsView airspace）
 * - onClick 透传（遮罩关闭链路）
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ColumnOverlay from './ColumnOverlay';
import { reset } from '../layers/layerStore';
import { expectRootPath, mountWithLayerRoot } from '../layers/testUtils';
import { useOverlayHostStore } from '../store/overlayHostStore';

const roots: Root[] = [];

beforeEach(() => {
  reset();
});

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

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  act(() => useOverlayHostStore.getState().setHost(null));
});

describe('ColumnOverlay airspace 避让', () => {
  it('无宿主时渲染 fixed 全屏遮罩（原行为退化）', async () => {
    await mount(
      <ColumnOverlay z="z-40" className="flex items-center justify-center">
        <div>card</div>
      </ColumnOverlay>,
    );
    // 无宿主退化为 window 模式：portal 到 document.body（fixed 全屏）。
    const overlay = document.querySelector('div.fixed.inset-0') as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(overlay.className).toContain('fixed');
    expect(overlay.className).toContain('inset-0');
    expect(overlay.className).toContain('z-40');
    expect(overlay.className).toContain('bg-transparent');
  });

  it('有宿主时 portal 进宿主并改用 absolute', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    act(() => useOverlayHostStore.getState().setHost(host));
    const { container } = await mount(
      <ColumnOverlay z="z-50">
        <div>lightbox</div>
      </ColumnOverlay>,
    );
    // 渲染进宿主而非组件容器
    const overlay = host.querySelector('div') as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(overlay.className).toContain('absolute');
    expect(overlay.className).toContain('z-50');
    expect(host.textContent).toContain('lightbox');
    expect(container.textContent).not.toContain('lightbox');
  });

  it('onClick 透传到遮罩层（点空白关闭链路）', async () => {
    const onClick = vi.fn();
    await mount(
      <ColumnOverlay onClick={onClick}>
        <div>card</div>
      </ColumnOverlay>,
    );
    act(() => {
      (document.querySelector('div.fixed.inset-0') as HTMLElement).click();
    });
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('挂载与卸载时维护 overlayHostStore.activeCount 计数', async () => {
    expect(useOverlayHostStore.getState().activeCount).toBe(0);
    const { container, root } = await mount(
      <ColumnOverlay>
        <div>modal</div>
      </ColumnOverlay>,
    );
    expect(useOverlayHostStore.getState().activeCount).toBe(1);

    await act(async () => {
      root.unmount();
    });
    expect(useOverlayHostStore.getState().activeCount).toBe(0);
    container.remove();
  });

  it('root 路径：父 C 下 portal 到 column root，带 data-layer-* 与内联 zIndex', async () => {
    const h = await mountWithLayerRoot(
      'column',
      <ColumnOverlay z="z-50">
        <div>lightbox</div>
      </ColumnOverlay>,
      'column',
    );
    const surface = h.container.querySelector('[data-layer-scope="column"]') as HTMLElement;
    expectRootPath(surface, h.rootEl);
    expect(surface.dataset.layerScope).toBe('column');
    expect(surface.dataset.layerPriority).toBe('50');
    expect(surface.style.zIndex).toBe(
      String(50 * 100000 + Number(surface.dataset.layerSeq)),
    );
    expect(h.container.textContent).toContain('lightbox');
    await h.unmount();
  });
});
