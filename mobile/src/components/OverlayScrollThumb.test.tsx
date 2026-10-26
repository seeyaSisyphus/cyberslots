/**
 * @vitest-environment jsdom
 */
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { computeOverlayThumbMetrics, OverlayScrollThumb } from './OverlayScrollThumb';

describe('OverlayScrollThumb · 2px 纯浮层自动淡出滚动指示线', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) =>
      window.setTimeout(() => cb(performance.now()), 16),
    );
    vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id));
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('纯几何函数：不足阈值返回 null；长内容限制最小高度 24px 且首尾精确落在安全内缩边界', () => {
    expect(computeOverlayThumbMetrics(0, 410, 400)).toBeNull();

    const top = computeOverlayThumbMetrics(0, 4000, 400);
    expect(top).not.toBeNull();
    // trackLen = 400 - 12 = 388; raw = round(0.1 * 388) = 39
    expect(top).toEqual({ height: 39, y: 6 });

    const bottom = computeOverlayThumbMetrics(3600, 4000, 400);
    expect(bottom).toEqual({ height: 39, y: 400 - 6 - 39 });

    // 极长内容触及最小滑块高地板（24px）
    const huge = computeOverlayThumbMetrics(0, 100_000, 400);
    expect(huge?.height).toBe(24);
  });

  it('挂载在滚动容器外部（pointer-events-none + absolute），滚动显形、停手 600ms 自动淡出，切会话立即隐去', async () => {
    const scrollRef = createRef<HTMLDivElement>();

    function Harness({ sid }: { sid: string }): JSX.Element {
      return (
        <div className="relative">
          <div ref={scrollRef} className="session-scroll no-scrollbar">
            <div />
          </div>
          <OverlayScrollThumb scrollRef={scrollRef} sessionId={sid} />
        </div>
      );
    }

    await act(async () => {
      root.render(<Harness sid="s-1" />);
    });

    const scroller = host.querySelector('.session-scroll') as HTMLDivElement;
    const thumb = host.querySelector('[data-overlay-scroll-thumb]') as HTMLDivElement;
    expect(scroller).toBeTruthy();
    expect(thumb).toBeTruthy();
    // 关键几何契约：指示线不是滚动容器的子节点，且完全禁交互、脱离文档流。
    expect(scroller.contains(thumb)).toBe(false);
    expect(thumb.classList.contains('pointer-events-none')).toBe(true);
    expect(thumb.classList.contains('absolute')).toBe(true);
    expect(thumb.style.opacity).toBe('0');

    Object.defineProperty(scroller, 'clientHeight', { value: 400, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', { value: 800, writable: true, configurable: true });

    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(20);
    });
    expect(thumb.style.opacity).toBe('1');
    expect(thumb.style.transform).toBe('translate3d(0, 161px, 0)');

    // 停滚未满 600ms 仍可见；满 600ms 后自动淡出为 0
    await act(async () => {
      vi.advanceTimersByTime(500);
    });
    expect(thumb.style.opacity).toBe('1');

    await act(async () => {
      vi.advanceTimersByTime(150);
    });
    expect(thumb.style.opacity).toBe('0');

    // 再次滚动点亮后立即切会话 → 不等 600ms 直接归零，防切会话闪烁
    Object.defineProperty(scroller, 'scrollTop', { value: 200, writable: true, configurable: true });
    await act(async () => {
      scroller.dispatchEvent(new Event('scroll'));
      vi.advanceTimersByTime(20);
    });
    expect(thumb.style.opacity).toBe('1');

    await act(async () => {
      root.render(<Harness sid="s-2" />);
    });
    expect(thumb.style.opacity).toBe('0');
  });
});
