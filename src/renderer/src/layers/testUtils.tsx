/**
 * layer 测试共享挂载器（仅测试导入，不进生产包）。
 *
 * 生产路径是「App/ChatView 先挂持久 root，用户操作后 surface 再挂」。组件测试
 * 如果只挂 surface，会走 legacy body/host fallback，root 路径（portal 目标、
 * 内联 zIndex、scope 提升、airspace reason）退化时仍全绿（MF-6）。
 *
 * 用法：
 *   const h = await mountWithLayerRoot('window', <DialogFrame .../>);
 *   const h = await mountWithLayerRoot('column', <Lightbox .../>, 'column');
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import LayerRoot from './LayerRoot';
import { LayerScopeProvider } from './LayerScope';

export interface LayerTestHarness {
  container: HTMLDivElement;
  root: Root;
  rootEl: HTMLElement;
  rerender: (node: React.ReactNode) => Promise<void>;
  unmount: () => Promise<void>;
}

export async function mountWithLayerRoot(
  scope: 'window' | 'column',
  node: React.ReactNode,
  parentScope?: 'window' | 'column',
): Promise<LayerTestHarness> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);

  const render = (child: React.ReactNode): React.ReactElement => (
    <>
      <LayerRoot scope={scope} />
      {parentScope ? (
        <LayerScopeProvider scope={parentScope}>{child}</LayerScopeProvider>
      ) : (
        child
      )}
    </>
  );

  // 两拍：先让 root 注册进 layerStore，再挂 surface（生产同序）。
  await act(async () => {
    root.render(<LayerRoot scope={scope} />);
  });
  await act(async () => {
    root.render(render(node));
  });

  const rootEl =
    scope === 'window'
      ? (document.body.querySelector('[data-layer-root="window"]') as HTMLElement)
      : (container.querySelector('[data-layer-root="column"]') as HTMLElement);

  return {
    container,
    root,
    rootEl,
    rerender: async (next: React.ReactNode) => {
      await act(async () => {
        root.render(render(next));
      });
    },
    unmount: async () => {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

/** 断言 surface 走的是 root 路径（不是 legacy fallback）。 */
export function expectRootPath(surface: HTMLElement, rootEl: HTMLElement): void {
  if (!surface) throw new Error('surface 未渲染');
  if (surface.parentElement !== rootEl) {
    throw new Error('surface 没有 portal 到目标 layer root');
  }
  if (surface.dataset.layerLegacy === '1') {
    throw new Error('surface 走了 legacy fallback');
  }
  if (!surface.dataset.layerScope || !surface.dataset.layerPriority || !surface.dataset.layerSeq) {
    throw new Error('surface 缺少 data-layer-scope/priority/seq');
  }
  if (!surface.style.zIndex) throw new Error('surface 缺少内联 zIndex');
}
