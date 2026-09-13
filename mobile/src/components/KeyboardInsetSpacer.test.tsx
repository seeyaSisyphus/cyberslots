/**
 * @vitest-environment jsdom
 *
 * 移动端会话页输入法避让垫高回归：
 * - visualViewport 报出键盘遮挡高度时，垫高元素同步加高；
 * - 浏览器已为露出焦点平移 visualViewport（offsetTop > 0）时扣除平移量，不重复补偿；
 * - 键盘收起时高度归零并切换为收起缓动类。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';

import { KeyboardInsetSpacer } from './KeyboardInsetSpacer';

class VisualViewportMock {
  height: number;
  offsetTop = 0;
  private listeners = new Map<string, Set<() => void>>();

  constructor(height: number) {
    this.height = height;
  }

  addEventListener(type: string, cb: () => void): void {
    const set = this.listeners.get(type) ?? new Set<() => void>();
    set.add(cb);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, cb: () => void): void {
    this.listeners.get(type)?.delete(cb);
  }

  emit(type: string): void {
    this.listeners.get(type)?.forEach((cb) => cb());
  }
}

describe('KeyboardInsetSpacer 输入法避让垫高', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let vv: VisualViewportMock;
  let originalVisualViewport: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    vv = new VisualViewportMock(window.innerHeight);
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    if (originalVisualViewport) Object.defineProperty(window, 'visualViewport', originalVisualViewport);
    else delete (window as unknown as { visualViewport?: unknown }).visualViewport;
  });

  const render = async (): Promise<HTMLElement> => {
    await act(async () => root.render(<KeyboardInsetSpacer />));
    return host.firstElementChild as HTMLElement;
  };

  it('键盘弹出时按遮挡高度抬起，收起时归零并切换为收起缓动', async () => {
    const spacer = await render();
    expect(spacer.style.height).toBe('0px');
    expect(spacer.className).toContain('keyboard-inset-in');

    await act(async () => {
      vv.height = window.innerHeight - 320;
      vv.emit('resize');
    });
    expect(spacer.style.height).toBe('320px');
    expect(spacer.className).toContain('keyboard-inset-in');

    await act(async () => {
      vv.height = window.innerHeight;
      vv.emit('resize');
    });
    expect(spacer.style.height).toBe('0px');
    expect(spacer.className).toContain('keyboard-inset-out');
  });

  it('offsetTop 已平移的部分不重复补偿', async () => {
    const spacer = await render();
    await act(async () => {
      vv.height = window.innerHeight - 300;
      vv.offsetTop = 120;
      vv.emit('scroll');
    });
    expect(spacer.style.height).toBe('180px');
  });
});
