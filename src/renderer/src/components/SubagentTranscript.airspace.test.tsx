// @vitest-environment jsdom
/**
 * SubagentTranscriptModal airspace 回归锚点：
 *
 * dock「网页」tab 的真实页面是主进程 WebContentsView，恒在所有 HTML 之上。
 * 会话内浮层必须经 `ColumnOverlay` portal 进会话列（`absolute inset-0`），
 * 否则裸 `fixed inset-0` 伸进 dock 区会被原生 view 盖住 —— 用户 2026-10-20
 * 报障「展开子代理过程，被内置浏览器挡住了」。
 *
 * 能红自检：把 Modal 外层的 `ColumnOverlay` 换回 `fixed inset-0` 的 div，
 * 第一条用例必红（浮层不再 portal 进宿主，`host.querySelector` 为 null）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SubagentTranscriptModal } from './SubagentTranscript';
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

describe('子代理执行过程大窗 airspace 避让', () => {
  it('有会话列宿主时 portal 进宿主并用 absolute 定位（不被 dock 原生 view 盖住）', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    act(() => useOverlayHostStore.getState().setHost(host));

    const { container } = await mount(
      <SubagentTranscriptModal
        open
        title="子代理"
        status="running"
        entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }]}
        closed={false}
        sessionId="s1"
        onClose={() => undefined}
      />,
    );

    const overlay = host.querySelector('div') as HTMLElement | null;
    expect(overlay, '大窗没有 portal 进会话列宿主').not.toBeNull();
    expect(overlay!.className).toContain('absolute');
    expect(overlay!.className).toContain('inset-0');
    expect(overlay!.className).toContain('z-50');
    expect(host.textContent).toContain('子代理');
    expect(host.textContent).toContain('过程正文');
    // 没有 portal 进宿主 ⇒ 内容留在组件树原位（被 fixed 遮罩覆盖链路）
    expect(container.textContent).not.toContain('过程正文');
  });

  it('无宿主（总控台/测试环境）退化为 fixed 全屏，行为不变', async () => {
    await mount(
      <SubagentTranscriptModal
        open
        title="子代理"
        entries={[]}
        closed
        sessionId="s1"
        onClose={() => undefined}
      />,
    );
    // 无宿主 ⇒ window 模式 portal 到 document.body（fixed 全屏）。
    const overlay = document.querySelector('div.fixed.inset-0') as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(overlay.className).toContain('fixed');
    expect(overlay.className).toContain('inset-0');
  });

  it('遮罩层为纯透明（bg-transparent，契约 289），无 bg-black/40 混浊黑块', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    act(() => useOverlayHostStore.getState().setHost(host));

    await mount(
      <SubagentTranscriptModal
        open
        title="子代理"
        entries={[]}
        closed
        sessionId="s1"
        onClose={() => undefined}
      />,
    );

    const overlay = host.querySelector('div') as HTMLElement | null;
    expect(overlay).not.toBeNull();
    expect(overlay!.className).toContain('bg-transparent');
    expect(overlay!.className).not.toContain('bg-black/');
  });

  it('root 路径：ChatView 父 C 下 portal 到 column root，带 data-layer-* 与内联 zIndex', async () => {
    const h = await mountWithLayerRoot(
      'column',
      <SubagentTranscriptModal
        open
        title="子代理"
        entries={[{ seq: 1, kind: 'text', text: '过程正文', ts: 1 }]}
        closed={false}
        sessionId="s1"
        onClose={() => undefined}
      />,
      'column',
    );
    const surface = h.container.querySelector('[data-layer-scope="column"]') as HTMLElement;
    expectRootPath(surface, h.rootEl);
    expect(surface.dataset.layerPriority).toBe('50');
    expect(surface.style.zIndex).toBe(
      String(50 * 100000 + Number(surface.dataset.layerSeq)),
    );
    expect(surface.textContent).toContain('过程正文');
    await h.unmount();
  });
});
