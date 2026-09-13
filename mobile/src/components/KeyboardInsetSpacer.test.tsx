/**
 * @vitest-environment jsdom
 *
 * 移动端会话页输入法避让垫高回归：
 * - 以真实布局盒底（body rect bottom）与可视视口底做差，得到剩余键盘遮挡；
 * - Android Chrome / WebAPK 即使 innerHeight / clientHeight 都跟随 visualViewport 缩小，
 *   只要布局盒没有真实重排，仍能算出遮挡高度而不是 0；
 * - resizes-content 生效、布局盒同步收缩时恒为 0，不重复补偿；
 * - offsetTop 已平移部分不重复补偿；收起归零并切换为收起缓动类。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  let mockBodyBottom = 0;
  let originalVisualViewport: PropertyDescriptor | undefined;
  let originalInnerHeight: PropertyDescriptor | undefined;
  let originalClientHeight: PropertyDescriptor | undefined;
  let originalBodyRect: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalVisualViewport = Object.getOwnPropertyDescriptor(window, 'visualViewport');
    originalInnerHeight = Object.getOwnPropertyDescriptor(window, 'innerHeight');
    originalClientHeight = Object.getOwnPropertyDescriptor(document.documentElement, 'clientHeight');
    originalBodyRect = Object.getOwnPropertyDescriptor(document.body, 'getBoundingClientRect');
    mockInnerHeight = FULL_HEIGHT;
    mockClientHeight = FULL_HEIGHT;
    mockBodyBottom = 0;
    Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => mockInnerHeight });
    Object.defineProperty(document.documentElement, 'clientHeight', { configurable: true, get: () => mockClientHeight });
    Object.defineProperty(document.body, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ bottom: mockBodyBottom }) as DOMRect,
    });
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
    restoreProperty(document.body, 'getBoundingClientRect', originalBodyRect);
  });

  const render = async (): Promise<HTMLElement> => {
    await act(async () => root.render(<KeyboardInsetSpacer />));
    return host.firstElementChild as HTMLElement;
  };

  it('布局盒不缩、仅 visualViewport 缩小时按遮挡高度抬起，收起时归零并切换缓动', async () => {
    mockBodyBottom = FULL_HEIGHT;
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

  it('Android Chrome innerHeight 跟随可视视口缩小但布局盒未缩：仍算出遮挡', async () => {
    mockBodyBottom = FULL_HEIGHT;
    const spacer = await render();
    await act(async () => {
      mockInnerHeight = FULL_HEIGHT - 320;
      vv.height = FULL_HEIGHT - 320;
      vv.emit('resize');
    });
    expect(spacer.style.height).toBe('320px');
  });

  it('innerHeight 与 clientHeight 都跟随可视视口缩小但布局盒未缩：依然按 body 盒算出遮挡', async () => {
    mockBodyBottom = FULL_HEIGHT;
    const spacer = await render();
    await act(async () => {
      mockInnerHeight = FULL_HEIGHT - 320;
      mockClientHeight = FULL_HEIGHT - 320;
      vv.height = FULL_HEIGHT - 320;
      vv.emit('resize');
    });
    expect(spacer.style.height).toBe('320px');
  });

  it('resizes-content 生效、布局盒真实收缩时恒为 0，不重复补偿', async () => {
    mockBodyBottom = FULL_HEIGHT;
    const spacer = await render();
    await act(async () => {
      mockInnerHeight = FULL_HEIGHT - 320;
      mockClientHeight = FULL_HEIGHT - 320;
      mockBodyBottom = FULL_HEIGHT - 320;
      vv.height = FULL_HEIGHT - 320;
      vv.emit('resize');
    });
    expect(spacer.style.height).toBe('0px');
  });

  it('offsetTop 已平移的部分不重复补偿', async () => {
    mockBodyBottom = FULL_HEIGHT;
    const spacer = await render();
    await act(async () => {
      vv.height = FULL_HEIGHT - 300;
      vv.offsetTop = 120;
      vv.emit('scroll');
    });
    expect(spacer.style.height).toBe('180px');
  });

  it('只有 window.resize 上报（visualViewport 不派发事件）时同样重算', async () => {
    mockBodyBottom = FULL_HEIGHT;
    const spacer = await render();
    await act(async () => {
      vv.height = FULL_HEIGHT - 320;
      window.dispatchEvent(new Event('resize'));
    });
    expect(spacer.style.height).toBe('320px');
  });

  it('聚焦后补拍几帧：键盘几何在动画尾段才稳定也不漏量', async () => {
    vi.useFakeTimers();
    try {
      mockBodyBottom = FULL_HEIGHT;
      const spacer = await render();
      await act(async () => {
        document.dispatchEvent(new Event('focusin'));
        // 键盘动画中段才拿到稳定几何：只信首帧会低估遮挡
        vv.height = FULL_HEIGHT - 320;
        vi.advanceTimersByTime(200);
      });
      expect(spacer.style.height).toBe('320px');
    } finally {
      vi.useRealTimers();
    }
  });
});
