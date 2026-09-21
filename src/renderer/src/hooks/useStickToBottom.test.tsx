// @vitest-environment jsdom
/**
 * useStickToBottom —— 「内容不满一屏复位贴底」回归（2026-09-20 修）。
 *
 * 缺陷：BrowserPanel / ComputerPanel 复用的本 hook 缺 ChatView 私有实现里的
 * 「不满一屏」分支。用户先上滚离底（atBottom=false），随后列表清空 / 切换显示范围
 * 使内容短于视口 —— 此时置 scrollTop 不产生滚动事件、atBottom 永无机会纠正，
 * 「回到底部」按钮会悬在无可滚动的列表上且点了没反应。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useStickToBottom } from './useStickToBottom';

let container: HTMLDivElement;
let root: Root;
let api: ReturnType<typeof useStickToBottom> | null = null;
let roCallbacks: Array<() => void> = [];

/** jsdom 无 ResizeObserver：捕获回调供用例手动触发（hook 内不依赖布局计算）。 */
class ResizeObserverStub {
  constructor(cb: () => void) {
    roCallbacks.push(cb);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function Probe(): JSX.Element {
  api = useStickToBottom([1, 2, 3], 'k');
  return (
    <div ref={api.scrollRef} onScroll={api.onScroll}>
      <div ref={api.contentRef} />
    </div>
  );
}

/** 给滚动容器装上 jsdom 不提供的布局度量。 */
function geo(el: HTMLElement, scrollHeight: number, clientHeight: number, scrollTop = 0): void {
  Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true });
  Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true });
  Object.defineProperty(el, 'scrollTop', { value: scrollTop, writable: true, configurable: true });
}

beforeEach(() => {
  vi.useFakeTimers();
  roCallbacks = [];
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver = ResizeObserverStub;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('useStickToBottom', () => {
  it('上滚离底后内容收缩到不足一屏 → 复位贴底（本次修复的缺陷）', async () => {
    await act(async () => {
      root.render(<Probe />);
    });
    // 越过 resetKey 的 500ms switchGuard 窗口，否则离底判定会被屏蔽
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    const scroller = container.firstChild as HTMLElement;
    geo(scroller, 1000, 200, 500);

    // 用户上滚离底
    await act(async () => {
      api!.onScroll();
    });
    expect(api!.atBottom).toBe(false);

    // 内容收缩到不足一屏 → ResizeObserver 触发，应就地复位贴底
    geo(scroller, 120, 200, 0);
    await act(async () => {
      for (const cb of roCallbacks) cb();
    });
    expect(api!.atBottom).toBe(true);
  });

  it('仍在贴底态时 ResizeObserver 逐帧贴底（既有行为不回归）', async () => {
    await act(async () => {
      root.render(<Probe />);
    });
    const scroller = container.firstChild as HTMLElement;
    geo(scroller, 1000, 200, 0);

    await act(async () => {
      for (const cb of roCallbacks) cb();
    });
    expect(api!.atBottom).toBe(true);
    expect(scroller.scrollTop).toBe(1000);
  });
});
