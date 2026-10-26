// @vitest-environment jsdom
/**
 * useEscClose × layer 栈 — MF-3 回归锚点。
 *
 * 场景：GlobalSearchDialog（W z-40，layer 栈）在下，WebPermissionDialog
 * （W z-50，legacy useEscClose）在上。按 Esc 必须关权限框、保留背景 layer；
 * 再按一次才关背景 layer。反向（layer 后开）则 layer 先关。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import LayerRoot from './LayerRoot';
import LayerSurface from './LayerSurface';
import { reset } from './layerStore';
import { resetEscapeOrder } from './escapeOrder';
import WebPermissionDialog from '../components/WebPermissionDialog';
import { useAirspaceStore } from '../store/airspaceStore';
import { useOverlayHostStore } from '../store/overlayHostStore';
import { useWebPermissionStore } from '../store/webPermissionStore';

const ASK = {
  requestId: 'req-1',
  sessionId: 's1',
  origin: 'https://example.test',
  permission: 'geolocation',
};

let container: HTMLDivElement;
let root: Root;

function pressEscape(): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  reset();
  resetEscapeOrder();
  useAirspaceStore.getState().clear();
  useOverlayHostStore.setState({ el: null, activeCount: 0 });
  useWebPermissionStore.setState({ pending: null });
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    webPermissionAnswer: vi.fn().mockResolvedValue(undefined),
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
  useWebPermissionStore.setState({ pending: null });
});

describe('useEscClose × layer 栈', () => {
  it('叠在 layer 之上的 legacy 对话框消费 Esc，背景 layer 保持打开', async () => {
    const layerClose = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <LayerSurface mode="window" z="z-40" source="test.backgroundLayer" onEscape={layerClose}>
            <div>background</div>
          </LayerSurface>
          <WebPermissionDialog />
        </>,
      );
    });

    // legacy 对话框晚于 layer 打开 → 它在上面。
    await act(async () => {
      useWebPermissionStore.setState({ pending: ASK });
    });
    expect(document.body.textContent).toContain('位置信息');

    await act(async () => {
      pressEscape();
    });
    expect(useWebPermissionStore.getState().pending).toBeNull();
    expect(layerClose).not.toHaveBeenCalled();

    // 再按一次才关背景 layer。
    await act(async () => {
      pressEscape();
    });
    expect(layerClose).toHaveBeenCalledTimes(1);
  });

  it('layer 晚于 legacy 打开时 layer 先关，legacy 保留', async () => {
    const layerClose = vi.fn();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <WebPermissionDialog />
        </>,
      );
    });
    await act(async () => {
      useWebPermissionStore.setState({ pending: ASK });
    });

    await act(async () => {
      root.render(
        <>
          <LayerRoot scope="window" />
          <WebPermissionDialog />
          <LayerSurface mode="window" z="z-40" source="test.laterLayer" onEscape={layerClose}>
            <div>later</div>
          </LayerSurface>
        </>,
      );
    });

    await act(async () => {
      pressEscape();
    });
    expect(layerClose).toHaveBeenCalledTimes(1);
    expect(useWebPermissionStore.getState().pending).not.toBeNull();
  });
});
