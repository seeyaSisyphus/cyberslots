/**
 * @vitest-environment jsdom
 *
 * edge-to-edge 键盘避让（VirtualKeyboard API）回归：
 * - 页面绘制到系统栏之下（env(safe-area-inset-top) > 0）时接管 overlaysContent，
 *   键盘弹出既不缩布局视口也不缩可视视口也能拿到真实高度；
 * - 普通模式（无安全区）绝不接管，交回 Chrome 原生 resizes-content；
 * - 最后一个订阅者卸载时归还控制权（overlaysContent = false）。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';

import { KeyboardInsetSpacer } from './KeyboardInsetSpacer';

class VirtualKeyboardMock {
  overlaysContent = false;
  boundingRect = { height: 0 } as DOMRectReadOnly;
  private listeners = new Map<string, Set<() => void>>();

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

  setHeight(height: number): void {
    this.boundingRect = { height } as DOMRectReadOnly;
    this.emit('geometrychange');
  }
}

describe('KeyboardInsetSpacer · edge-to-edge 键盘几何（VirtualKeyboard API）', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let vk: VirtualKeyboardMock;
  let topInsetPx = '0px';
  let originalGetComputedStyle: typeof window.getComputedStyle;
  let originalVirtualKeyboard: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalGetComputedStyle = window.getComputedStyle;
    originalVirtualKeyboard = Object.getOwnPropertyDescriptor(navigator, 'virtualKeyboard');
    topInsetPx = '0px';
    // statusBarOverlayInset() 通过探测元素的 env(safe-area-inset-top) 判定 edge-to-edge
    window.getComputedStyle = ((el: Element) => ({ paddingTop: topInsetPx, getPropertyValue: () => '' }) as unknown as CSSStyleDeclaration) as typeof window.getComputedStyle;
    vk = new VirtualKeyboardMock();
    Object.defineProperty(navigator, 'virtualKeyboard', { configurable: true, value: vk });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    window.getComputedStyle = originalGetComputedStyle;
    if (originalVirtualKeyboard) Object.defineProperty(navigator, 'virtualKeyboard', originalVirtualKeyboard);
    else delete (navigator as unknown as Record<string, unknown>).virtualKeyboard;
  });

  it('edge-to-edge（有安全区）下接管 overlaysContent，并按 keyboard geometry 垫高', async () => {
    topInsetPx = '28px';
    let spacer!: HTMLElement;
    await act(async () => {
      root.render(<KeyboardInsetSpacer />);
    });
    spacer = host.firstElementChild as HTMLElement;
    expect(vk.overlaysContent).toBe(true);
    expect(spacer.style.height).toBe('0px');
    // 接管标记落到 <html>：CSS 据此关掉垫高缓动（直接跟随内核按帧推送的几何）
    expect(document.documentElement.dataset.kbTakeover).toBe('1');

    await act(async () => {
      vk.setHeight(320);
    });
    expect(spacer.style.height).toBe('320px');

    await act(async () => {
      vk.setHeight(0);
    });
    expect(spacer.style.height).toBe('0px');
  });

  it('卸载后归还控制权（overlaysContent = false）', async () => {
    topInsetPx = '28px';
    await act(async () => {
      root.render(<KeyboardInsetSpacer />);
    });
    expect(vk.overlaysContent).toBe(true);
    await act(async () => {
      root.unmount();
    });
    expect(vk.overlaysContent).toBe(false);
    expect(document.documentElement.dataset.kbTakeover).toBeUndefined();
    root = createRoot(host); // 供 afterEach 再卸载
  });

  it('普通模式（无安全区）不接管，交回 Chrome 原生 resizes-content', async () => {
    topInsetPx = '0px';
    await act(async () => {
      root.render(<KeyboardInsetSpacer />);
    });
    expect(vk.overlaysContent).toBe(false);
    await act(async () => {
      vk.setHeight(320);
    });
    expect((host.firstElementChild as HTMLElement).style.height).toBe('0px');
  });
});
