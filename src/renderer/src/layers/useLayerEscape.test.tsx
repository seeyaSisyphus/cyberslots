// @vitest-environment jsdom
/**
 * useLayerEscape — window bubble 单 dispatcher：一次 Esc 只关栈顶，W > C。
 */

import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useLayerEscape } from './useLayerEscape';

let container: HTMLDivElement;
let root: Root | null = null;

function Harness({
  a,
  b,
  onA,
  onB,
}: {
  a: boolean;
  b: boolean;
  onA: () => void;
  onB: () => void;
}): JSX.Element {
  // 同 seq / 同 priority，且 window 先注册（id 更小）：只有 scope rank 能让 W 赢。
  useLayerEscape(b, onB, { scope: 'window', priority: 40, seq: 1 });
  useLayerEscape(a, onA, { scope: 'column', priority: 40, seq: 1 });
  return <div>harness</div>;
}

async function mount(node: React.ReactNode): Promise<void> {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(node);
  });
}

function pressEscape(options: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...options });
  window.dispatchEvent(event);
  return event;
}

beforeEach(() => {
  document.body.innerHTML = '';
});

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = null;
});

describe('useLayerEscape', () => {
  it('双开时只关 window 栈顶，column 层不响应', async () => {
    const onA = vi.fn();
    const onB = vi.fn();
    await mount(<Harness a b onA={onA} onB={onB} />);
    await act(async () => {
      pressEscape();
    });
    expect(onB).toHaveBeenCalledTimes(1);
    expect(onA).not.toHaveBeenCalled();
  });

  it('window 层关闭后 column 层成为栈顶', async () => {
    const onA = vi.fn();
    const onB = vi.fn();
    await mount(<Harness a b={false} onA={onA} onB={onB} />);
    await act(async () => {
      pressEscape();
    });
    expect(onA).toHaveBeenCalledTimes(1);
    expect(onB).not.toHaveBeenCalled();
  });

  it('defaultPrevented 的 Esc 不再被全局消费', async () => {
    const onA = vi.fn();
    await mount(<Harness a b={false} onA={onA} onB={() => {}} />);
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    event.preventDefault();
    window.dispatchEvent(event);
    expect(onA).not.toHaveBeenCalled();
  });

  it('StrictMode 双挂载只注册一个栈顶', async () => {
    const onA = vi.fn();
    await mount(
      <StrictMode>
        <Harness a b={false} onA={onA} onB={() => {}} />
      </StrictMode>,
    );
    await act(async () => {
      pressEscape();
    });
    expect(onA).toHaveBeenCalledTimes(1);
  });
});
