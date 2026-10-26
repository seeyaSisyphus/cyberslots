// @vitest-environment jsdom
/**
 * useLayerTransition — 离场首帧不卸载 LayerSurface（MF-1）。
 *
 * 报障链路：open=false 的首个 render 里 useOverlayTransition 的 mounted 已变
 * false，宿主 `if (!mounted) return null` 会整体卸载 LayerSurface，释放
 * activeCount / airspace reason 并重新分配 seq。本 hook 把「上一拍是打开的」
 * 并进 mounted，保证离场期间 surface 台账与 seq 不变。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LayerRoot from './LayerRoot';
import LayerSurface from './LayerSurface';
import { reset } from './layerStore';
import { useLayerTransition } from './useLayerTransition';
import { MODAL_DURATION } from '../hooks/useOverlayTransition';
import { useAirspaceStore } from '../store/airspaceStore';
import { useOverlayHostStore } from '../store/overlayHostStore';

let container: HTMLDivElement;
let root: Root;

function Host({ open, onEscape }: { open: boolean; onEscape: () => void }): JSX.Element | null {
  const { mounted, stage } = useLayerTransition(open, MODAL_DURATION);
  if (!mounted) return null;
  return (
    <LayerSurface
      mode="window"
      z="z-50"
      active={open}
      mounted={mounted}
      leaving={stage === 'leaving'}
      source="test.layerTransition"
      onEscape={onEscape}
      className={stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}
    >
      <div>host</div>
    </LayerSurface>
  );
}

async function mount(): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <>
        <LayerRoot scope="window" />
        <Host open onEscape={() => undefined} />
      </>,
    );
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  reset();
  useAirspaceStore.getState().clear();
  useOverlayHostStore.setState({ el: null, activeCount: 0 });
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('useLayerTransition', () => {
  it('关闭首帧保持 surface 挂载：reason / activeCount / seq 不归零，200ms 后才释放', async () => {
    await mount();
    const surface = document.body.querySelector('[data-layer-source="test.layerTransition"]') as HTMLElement;
    expect(surface).toBeTruthy();
    const seq = surface.dataset.layerSeq;
    expect(useAirspaceStore.getState().reasons.size).toBe(1);
    expect(useOverlayHostStore.getState().activeCount).toBe(1);

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <Host open={false} onEscape={() => undefined} />
        </>,
      );
    });

    // 离场首帧：surface 仍在、seq 未变、reason/activeCount 未释放。
    const leaving = document.body.querySelector('[data-layer-source="test.layerTransition"]') as HTMLElement;
    expect(leaving).toBeTruthy();
    expect(leaving.dataset.layerSeq).toBe(seq);
    expect(useAirspaceStore.getState().reasons.size).toBe(1);
    expect(useOverlayHostStore.getState().activeCount).toBe(1);
    expect(leaving.className).toContain('overlay-fade-out');
    expect(leaving.style.pointerEvents).toBe('none');

    // 200ms 离场结束才卸载并释放。
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(document.body.querySelector('[data-layer-source="test.layerTransition"]')).toBeNull();
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
    expect(useOverlayHostStore.getState().activeCount).toBe(0);
  });

  it('从未打开过的宿主不挂载、不登记 reason', async () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <Host open={false} onEscape={() => undefined} />
        </>,
      );
    });
    expect(document.body.querySelector('[data-layer-source="test.layerTransition"]')).toBeNull();
    expect(useAirspaceStore.getState().reasons.size).toBe(0);
  });
});
