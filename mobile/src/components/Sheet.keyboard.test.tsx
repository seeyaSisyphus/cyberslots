/**
 * @vitest-environment jsdom
 *
 * Sheet 键盘避让回归（fullHeight 通栏抽屉）：
 * - 放大输入框等 h-[100dvh] 贴底抽屉在「布局视口不缩、仅可视视口缩小」的内核上，
 *   必须同时用 maxHeight 扣掉键盘高度并 marginBottom 抬到键盘上方 —— 二者缺一，
 *   卡片下半屏（输入框尾部与操作行）就压在键盘后面。
 * - interactive-widget=resizes-content 生效（布局盒真实收缩）时补偿必须为 0，绝不二次位移。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';

import { Sheet } from './Sheet';

const FULL_HEIGHT = 844;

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

function restoreProperty(target: object, key: string, descriptor: PropertyDescriptor | undefined): void {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else delete (target as Record<string, unknown>)[key];
}

describe('Sheet 键盘避让', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  let vv: VisualViewportMock;
  let mockClientHeight = FULL_HEIGHT;
  let mockInnerHeight = FULL_HEIGHT;
  let mockBodyBottom = 0;
  const originals: Array<[object, string, PropertyDescriptor | undefined]> = [];

  const capture = (target: object, key: string): void => {
    originals.push([target, key, Object.getOwnPropertyDescriptor(target, key)]);
  };

  beforeEach(() => {
    originals.length = 0;
    capture(window, 'visualViewport');
    capture(window, 'innerHeight');
    capture(document.documentElement, 'clientHeight');
    capture(document.body, 'getBoundingClientRect');
    mockClientHeight = FULL_HEIGHT;
    mockInnerHeight = FULL_HEIGHT;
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
    for (const [target, key, descriptor] of originals.reverse()) restoreProperty(target, key, descriptor);
  });

  const renderSheet = async (fullHeight: boolean): Promise<HTMLElement> => {
    await act(async () => {
      root.render(
        <Sheet open onClose={() => {}} dock fullHeight={fullHeight}>
          <div>内容</div>
        </Sheet>,
      );
    });
    return host.querySelector('.sheet-layer') as HTMLElement;
  };

  it('fullHeight 抽屉：布局盒不缩时同时抬升并扣减高度', async () => {
    mockBodyBottom = FULL_HEIGHT;
    const card = await renderSheet(true);
    expect(card.style.marginBottom).toBe('');

    await act(async () => {
      vv.height = FULL_HEIGHT - 320;
      vv.emit('resize');
    });
    expect(card.style.marginBottom).toBe('320px');
    expect(card.style.maxHeight).toBe('calc(100dvh - 320px)');
  });

  it('fullHeight 抽屉：resizes-content 生效（布局盒同步收缩）时不重复补偿', async () => {
    mockBodyBottom = FULL_HEIGHT;
    const card = await renderSheet(true);
    await act(async () => {
      mockClientHeight = FULL_HEIGHT - 320;
      mockInnerHeight = FULL_HEIGHT - 320;
      mockBodyBottom = FULL_HEIGHT - 320;
      vv.height = FULL_HEIGHT - 320;
      vv.emit('resize');
    });
    expect(card.style.marginBottom).toBe('');
    expect(card.style.maxHeight).toBe('');
  });

  it('半高 dock 抽屉：maxHeight 按 82vh 扣减键盘高度', async () => {
    mockBodyBottom = FULL_HEIGHT;
    const card = await renderSheet(false);
    await act(async () => {
      vv.height = FULL_HEIGHT - 300;
      vv.emit('resize');
    });
    expect(card.style.marginBottom).toBe('300px');
    expect(card.style.maxHeight).toBe('calc(82vh - 300px)');
  });

  it('float 悬浮卡片弹层（审批/提问弹窗）：默认限高 82vh 可滚动，键盘弹起按 82vh 扣减高度', async () => {
    mockBodyBottom = FULL_HEIGHT;
    await act(async () => {
      root.render(
        <Sheet open onClose={() => {}}>
          <div>超长审批内容</div>
        </Sheet>,
      );
    });
    const card = host.querySelector('.sheet-layer') as HTMLElement;
    expect(card.className).toContain('max-h-[82vh]');
    expect(card.className).toContain('overflow-y-auto');
    expect(card.className).toContain('scroll-quiet');

    await act(async () => {
      vv.height = FULL_HEIGHT - 300;
      vv.emit('resize');
    });
    expect(card.style.marginBottom).toBe('300px');
    expect(card.style.maxHeight).toBe('calc(82vh - 300px)');
  });

  it('high 二级高抽屉（契约 91）：遮罩 z-50 顶层压制，卡片 overflow-hidden rounded-t-sheet，键盘弹起按 88vh 扣减', async () => {
    mockBodyBottom = FULL_HEIGHT;
    await act(async () => {
      root.render(
        <Sheet open onClose={() => {}} dock high>
          <div>内容</div>
        </Sheet>,
      );
    });
    const overlay = host.querySelector('.sheet-overlay-in') as HTMLElement;
    const card = host.querySelector('.sheet-layer') as HTMLElement;
    expect(overlay.className).toContain('z-50');
    expect(overlay.className).toContain('bg-black/50');
    expect(card.className).toContain('h-[88vh]');
    expect(card.className).toContain('overflow-hidden');
    expect(card.className).toContain('rounded-t-sheet');
    expect(card.style.height).toBe('88vh');
    expect(card.style.maxHeight).toBe('88vh');

    await act(async () => {
      vv.height = FULL_HEIGHT - 300;
      vv.emit('resize');
    });
    expect(card.style.marginBottom).toBe('300px');
    expect(card.style.height).toBe('calc(88vh - 300px)');
    expect(card.style.maxHeight).toBe('calc(88vh - 300px)');
  });

  it('high 仅传 high 未显式传 dock 时（契约 91 规范）：自动防御性推导为 dock 高抽屉', async () => {
    mockBodyBottom = FULL_HEIGHT;
    await act(async () => {
      root.render(
        <Sheet open onClose={() => {}} high>
          <div>内容</div>
        </Sheet>,
      );
    });
    const overlay = host.querySelector('.sheet-overlay-in') as HTMLElement;
    const card = host.querySelector('.sheet-layer') as HTMLElement;
    expect(card).toBeTruthy();
    expect(overlay.className).toContain('z-50');
    expect(card.className).toContain('overflow-hidden');
    expect(card.className).toContain('rounded-t-sheet');
    expect(card.style.height).toBe('88vh');
    expect(card.style.maxHeight).toBe('88vh');
  });
});
