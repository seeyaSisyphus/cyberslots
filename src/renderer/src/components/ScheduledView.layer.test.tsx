// @vitest-environment jsdom
/**
 * ScheduledView.layer — 报障链路的层级契约：
 * - HTML 预览（column）落在 column root（zIndex 55）；
 * - 自动任务（window）落在 window root（zIndex 60），整块在预览之上；
 * - 一次 Esc 只关 window 栈顶（自动任务），预览保留；再按一次才关预览。
 *
 * jsdom 不算 paint order，所以断言 root 的 inline zIndex、surface 的父节点与
 * data-layer-scope；真实视觉顺序仍由真机验收。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { reset } from '../layers/layerStore';
import { useAirspaceStore } from '../store/airspaceStore';
import LayerRoot from '../layers/LayerRoot';
import { LayerScopeProvider } from '../layers/LayerScope';
import HtmlPreviewZoom from './HtmlPreviewZoom';
import ScheduledView from './ScheduledView';

let container: HTMLDivElement;
let root: Root | null = null;

function stubBridge(): void {
  const bridge: Record<string, unknown> = {
    cronList: async () => [],
    cronRunsList: async () => [],
    onCronChanged: () => () => undefined,
    onCronRunsChanged: () => () => undefined,
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(bridge, {
    get: (target, key) => (key in target ? target[key as string] : async () => []),
  });
}

async function mount(node: React.ReactNode): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(node);
  });
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  reset();
  stubBridge();
  useAirspaceStore.getState().clear();
  useChatStore.setState({
    cronOpen: false,
    cronTasks: [],
    cronRuns: [],
    cronListSessionId: null,
    cronAttachSessionId: null,
    cronEditTask: null,
    sessions: [],
  });
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('ScheduledView.layer', () => {
  it('预览在 column root、自动任务在 window root，window 根高于 column 根', async () => {
    useChatStore.setState({ cronOpen: true });
    const onPreviewClose = vi.fn();
    await mount(
      <>
        <LayerRoot scope="window" />
        <LayerRoot scope="column" />
        <LayerScopeProvider scope="column">
          <HtmlPreviewZoom
            url="cs-preview://doc/test"
            title="HTML 文档"
            interactiveDoc={false}
            onClose={onPreviewClose}
          />
        </LayerScopeProvider>
        <ScheduledView />
      </>,
    );

    const windowRoot = document.body.querySelector('[data-layer-root="window"]') as HTMLElement;
    const columnRoot = container.querySelector('[data-layer-root="column"]') as HTMLElement;
    expect(windowRoot).toBeTruthy();
    expect(columnRoot).toBeTruthy();
    expect(windowRoot.style.zIndex).toBe('60');
    expect(columnRoot.style.zIndex).toBe('55');

    const preview = document.body.querySelector('.md-html-preview-zoom') as HTMLElement;
    const scheduled = document.body.querySelector('[data-layer-source="view.scheduled"]') as HTMLElement;
    expect(preview).toBeTruthy();
    expect(scheduled).toBeTruthy();
    expect(preview.parentElement).toBe(columnRoot);
    expect(scheduled.parentElement).toBe(windowRoot);
    expect(Number(windowRoot.style.zIndex)).toBeGreaterThan(Number(columnRoot.style.zIndex));

    // surface 自身的优先级/zIndex：z-50 预览 > z-40 自动任务，且都是 root 路径。
    expect(preview.dataset.layerPriority).toBe('50');
    expect(scheduled.dataset.layerPriority).toBe('40');
    expect(preview.dataset.layerLegacy).toBeUndefined();
    expect(scheduled.dataset.layerLegacy).toBeUndefined();
    expect(preview.style.zIndex).toBe(
      String(50 * 100000 + Number(preview.dataset.layerSeq)),
    );
    expect(scheduled.style.zIndex).toBe(
      String(40 * 100000 + Number(scheduled.dataset.layerSeq)),
    );
    expect(Number(preview.style.zIndex)).toBeGreaterThan(Number(scheduled.style.zIndex));
  });

  it('双开时一次 Esc 只关自动任务，预览保留；第二次才关预览', async () => {
    useChatStore.setState({ cronOpen: true });
    const onPreviewClose = vi.fn();
    await mount(
      <>
        <LayerRoot scope="window" />
        <LayerRoot scope="column" />
        <LayerScopeProvider scope="column">
          <HtmlPreviewZoom
            url="cs-preview://doc/test"
            title="HTML 文档"
            interactiveDoc={false}
            onClose={onPreviewClose}
          />
        </LayerScopeProvider>
        <ScheduledView />
      </>,
    );

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(useChatStore.getState().cronOpen).toBe(false);
    expect(onPreviewClose).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onPreviewClose).toHaveBeenCalledTimes(1);
  });
});
