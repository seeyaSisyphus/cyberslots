// @vitest-environment jsdom
/**
 * HtmlPreviewZoom.nested — 预览从嵌套宿主打开时的 scope 继承：
 * - ChatView（column）里 → column root；
 * - ArtifactZoom / SubagentTranscriptModal（window / column 父层）里 → 继承父 scope；
 * - 嵌套 surface 点击遮罩只关自己，不冒泡父层 onClick。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { reset } from '../layers/layerStore';
import { useAirspaceStore } from '../store/airspaceStore';
import LayerRoot from '../layers/LayerRoot';
import { LayerScopeProvider } from '../layers/LayerScope';
import LayerSurface from '../layers/LayerSurface';
import HtmlPreviewZoom from './HtmlPreviewZoom';

let container: HTMLDivElement;
let root: Root | null = null;

async function mount(node: React.ReactNode): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(node);
  });
}

function preview(): HTMLElement {
  const el = document.body.querySelector('.md-html-preview-zoom') as HTMLElement | null;
  expect(el).toBeTruthy();
  return el!;
}

beforeEach(() => {
  reset();
  useAirspaceStore.getState().clear();
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
  document.body.innerHTML = '';
});

describe('HtmlPreviewZoom.nested', () => {
  it('ChatView column 父层：预览落在 column root', async () => {
    await mount(
      <>
        <LayerRoot scope="window" />
        <LayerRoot scope="column" />
        <LayerScopeProvider scope="column">
          <HtmlPreviewZoom url="cs-preview://doc/a" title="HTML 文档" interactiveDoc={false} onClose={() => {}} />
        </LayerScopeProvider>
      </>,
    );
    const columnRoot = container.querySelector('[data-layer-root="column"]') as HTMLElement;
    expect(preview().parentElement).toBe(columnRoot);
    expect(preview().dataset.layerScope).toBe('column');
    expect(preview().dataset.layerPriority).toBe('50');
    expect(preview().dataset.layerLegacy).toBeUndefined();
    expect(preview().style.zIndex).toBe(
      String(50 * 100000 + Number(preview().dataset.layerSeq)),
    );
  });

  it('window 父层（ArtifactZoom 等）：预览提升到 window root，且 seq 高于宿主', async () => {
    await mount(
      <>
        <LayerRoot scope="window" />
        <LayerRoot scope="column" />
        <LayerSurface mode="window" z="z-50" source="race.artifactZoom">
          <HtmlPreviewZoom url="cs-preview://doc/b" title="HTML 文档" interactiveDoc={false} onClose={() => {}} />
        </LayerSurface>
      </>,
    );
    const windowRoot = document.body.querySelector('[data-layer-root="window"]') as HTMLElement;
    expect(preview().parentElement).toBe(windowRoot);
    expect(preview().dataset.layerScope).toBe('window');
    expect(preview().dataset.layerPriority).toBe('50');
    expect(preview().dataset.layerLegacy).toBeUndefined();
    expect(preview().style.zIndex).toBe(
      String(50 * 100000 + Number(preview().dataset.layerSeq)),
    );
    const host = document.body.querySelector('[data-layer-source="race.artifactZoom"]') as HTMLElement;
    expect(Number(preview().dataset.layerSeq)).toBeGreaterThan(Number(host.dataset.layerSeq));
  });

  it('嵌套预览点击遮罩只关预览，不冒泡到宿主 onClick', async () => {
    const hostClick = vi.fn();
    const previewClose = vi.fn();
    await mount(
      <>
        <LayerRoot scope="window" />
        <LayerSurface mode="window" z="z-50" source="test.host" onClick={hostClick}>
          <HtmlPreviewZoom url="cs-preview://doc/c" title="HTML 文档" interactiveDoc={false} onClose={previewClose} />
        </LayerSurface>
      </>,
    );
    await act(async () => {
      preview().click();
    });
    expect(previewClose).toHaveBeenCalledTimes(1);
    expect(hostClick).not.toHaveBeenCalled();
  });

  it('无父级且无 W 父层：fallbackScope=window 走 legacy body fixed（不落 column）', async () => {
    await mount(
      <HtmlPreviewZoom url="cs-preview://doc/d" title="HTML 文档" interactiveDoc={false} onClose={() => {}} />,
    );
    const surface = preview();
    expect(surface.dataset.layerScope).toBe('window');
    expect(surface.dataset.layerLegacy).toBe('1');
    expect(surface.parentElement).toBe(document.body);
    expect(surface.className).toContain('fixed');
    expect(surface.className).toContain('inset-0');
  });
});
