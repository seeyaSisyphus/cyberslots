// @vitest-environment jsdom
/**
 * DialogFrame 统一契约测试：
 * - Esc 走全局 layer 栈（window bubble 单 dispatcher）并 preventDefault
 * - 打开时焦点移入 data-autofocus 元素
 * - 非输入区/非按钮焦点下 Enter 触发 onEnter
 * - Shift+Tab / Tab 在弹窗内循环
 * - 关闭时保留 DOM 播离场动画，动画结束后卸载
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DialogFrame from './DialogFrame';
import { reset } from '../layers/layerStore';
import { expectRootPath, mountWithLayerRoot } from '../layers/testUtils';

const roots: Root[] = [];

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
  vi.useRealTimers();
});

beforeEach(() => {
  reset();
  vi.useFakeTimers();
});

const key = (type: string, init: KeyboardEventInit): KeyboardEvent =>
  new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });

describe('DialogFrame contract', () => {
  it('moves focus to data-autofocus and confirms on Enter', async () => {
    const onClose = vi.fn();
    const onEnter = vi.fn();
    await mount(
      <DialogFrame open onClose={onClose} onEnter={onEnter}>
        <button data-autofocus>ok</button>
        <button>cancel</button>
      </DialogFrame>,
    );
    // DialogFrame 经 OverlaySurface 渲染：window 模式 portal 到 document.body。
    const ok = document.querySelector<HTMLButtonElement>('[data-autofocus]')!;
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    await act(async () => {});
    expect(document.activeElement).toBe(ok);

    dialog.dispatchEvent(key('keydown', { key: 'Enter' }));
    expect(onEnter).toHaveBeenCalledTimes(1);
  });

  it('window bubble 阶段消费 Escape 并保持离场 DOM', async () => {
    const onClose = vi.fn();
    const onEnter = vi.fn();
    const { root } = await mount(
      <DialogFrame open onClose={onClose} onEnter={onEnter}>
        <button data-autofocus>ok</button>
        <button>cancel</button>
      </DialogFrame>,
    );
    const ev = key('keydown', { key: 'Escape' });
    document.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    // 关闭后仍挂载并带离场类，动画计时结束才卸载。
    await act(async () => {
      root.render(
        <DialogFrame open={false} onClose={onClose} onEnter={onEnter}>
          <button data-autofocus>ok</button>
          <button>cancel</button>
        </DialogFrame>,
      );
    });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.className).toContain('modal-scale-out');
    await act(async () => {
      vi.advanceTimersByTime(200);
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('keeps Tab inside the dialog', async () => {
    const onClose = vi.fn();
    await mount(
      <DialogFrame open onClose={onClose}>
        <button data-autofocus>ok</button>
        <button>cancel</button>
      </DialogFrame>,
    );
    const ok = document.querySelector<HTMLButtonElement>('[data-autofocus]')!;
    const cancel = document.querySelectorAll<HTMLButtonElement>('button')[1]!;
    await act(async () => {});
    ok.focus();
    const ev = key('keydown', { key: 'Tab', shiftKey: true });
    ok.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(cancel);
  });

  it('root 路径：无父级 → window root，z-40 面内联 zIndex = 4,000,00x', async () => {
    const h = await mountWithLayerRoot(
      'window',
      <DialogFrame open onClose={() => undefined}>
        <button data-autofocus>ok</button>
      </DialogFrame>,
    );
    const surface = document.body.querySelector('[data-layer-source="dialog.frame"]') as HTMLElement;
    expectRootPath(surface, h.rootEl);
    expect(surface.dataset.layerScope).toBe('window');
    expect(surface.dataset.layerPriority).toBe('40');
    expect(surface.style.zIndex).toBe(
      String(40 * 100000 + Number(surface.dataset.layerSeq)),
    );
    await h.unmount();
  });

  it('root 路径：ChatView 父 C → column root（不被 W root 抢走）', async () => {
    const h = await mountWithLayerRoot(
      'column',
      <DialogFrame open onClose={() => undefined}>
        <button data-autofocus>ok</button>
      </DialogFrame>,
      'column',
    );
    const surface = h.container.querySelector('[data-layer-source="dialog.frame"]') as HTMLElement;
    expectRootPath(surface, h.rootEl);
    expect(surface.dataset.layerScope).toBe('column');
    expect(surface.style.zIndex).toBe(
      String(40 * 100000 + Number(surface.dataset.layerSeq)),
    );
    await h.unmount();
  });
});
