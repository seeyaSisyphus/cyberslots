/**
 * @vitest-environment jsdom
 *
 * 移动端会话页输入法避让垫高回归：
 * - 布局视口不缩、仅 visualViewport 缩小时，垫高元素按遮挡高度加高；
 * - Android Chrome / WebAPK 的 window.innerHeight 会跟随 visualViewport 一起缩小，
 *   此时必须以 document.documentElement.clientHeight（布局视口）为基准计算，不能算成 0；
 * - resizes-content 生效（clientHeight 同步收缩）时恒为 0，不重复补偿；
 * - offsetTop 已平移部分不重复补偿；收起归零并切换为收起缓动类。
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

const FULL_HEIGHT = 844;

function restoreProperty(target: object, key: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else delete (target as Record<string, unknown>)[key];
}

describe('KeyboardInsetSpacer 输入法避让垫高', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let vv: VisualViewportMock;
  let mockInnerHeight = FULL_HEIGHT;
  let mockClientHeight = FULL_HEIGHT;
  let originalVisualViewport: PropertyDescriptor | undefined;
  let originalInnerHeight: PropertyDescriptor | undefined;
  let originalClientHeight: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    originalClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight');
    mockInnerHeight = FULL_HEIGHT;
    mockClientHeight = FULL_HEIGHT;
    Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => mockInnerHeight });
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, get: () => mockClientHeight });
    vv = new VisualViewportMock(FULL_HEIGHT);
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: vv });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    restoreProperty(window, 'visualViewport', originalVisualViewport);
    restoreProperty(window, 'innerHeight', originalInnerHeight);
    restoreProperty(document.documentElement, 'clientHeight', originalClientHeight);
  });

  const render = async (): Promise<HTMLElement> => {
    await act(async () => root.render(<KeyboardInsetSpacer />));
    return host.firstElementChild as HTMLElement;
  };

  it('布局视口不缩、仅 visualViewport 缩小时按遮挡高度抬起，收起时归零并切换缓动', async () => {
    const spacer = await render();
    expect(spacer.style.height).toBe('0px');
    expect(spacer.className).toContain('keyboard-inset-in');

    await act(async () => {
      vv.height = FULL_HEIGHT - 320;
      vv.emit('resize');
    });
    expect(spacer.style.height).toBe('320px');
    expect(spacer.className).toContain('keyboard-inset-in');

    await act(async () => {
      vv.height = FULL_HEIGHT;
      vv.emit('resize');
    });
    expect(spacer.style.height).toBe('0px');
    expect(spacer.className).toContain('keyboard-inset-out');
  });

  it('Android Chrome innerHeight 跟随可视视口缩小但布局视口未缩：仍按 clientHeight 算出遮挡', async () => {
    const spacer = await render();
    await act(async () => {
      mockInnerHeight = FULL_HEIGHT - 320;
      vv.height = FULL_HEIGHT - 320;
      vv.emit('resize');
    });
    expect(spacer.style.height).toBe('320px');
  });

  it('resizes-content 生效、clientHeight 同步收缩时恒为 0，不重复补偿', async () => {
    const spacer = await render();
    await act(async () => {
      mockInnerHeight = FULL_HEIGHT - 320;
      mockClientHeight = FULL_HEIGHT - 320;
      vv.height = FULL_HEIGHT - 320;
      vv.emit('resize');
    });
    expect(spacer.style.height).toBe('0px');
  });

  it('offsetTop 已平移的部分不重复补偿', async () => {
    const spacer = await render();
    await act(async () => {
      mockInnerHeight = FULL_HEIGHT - 300;
      vv.height = FULL_HEIGHT - 300;
      vv.offsetTop = 120;
      vv.emit('scroll');
    });
    expect(spacer.style.height).toBe('180px');
  });
});
