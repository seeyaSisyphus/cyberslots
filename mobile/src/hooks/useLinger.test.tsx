/**
 * @vitest-environment jsdom
 *
 * useLinger 行为锁定：active 立即显现；结束后驻留 ms 再隐；驻留期重新 active 续期
 * （不隐藏）；active 长间隙反复也不闪隐。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { useLinger, type UseLingerOptions } from './useLinger';

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Probe({ active, ms = 1000, opts }: { active: boolean; ms?: number; opts?: UseLingerOptions }): JSX.Element {
  const visible = useLinger(active, ms, opts);
  return React.createElement('div', null, visible ? 'V' : 'H');
}

function render(active: boolean, opts?: UseLingerOptions, ms = 1000): void {
  act(() => {
    root.render(React.createElement(Probe, { active, ms, opts }));
  });
}

describe('useLinger', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  it('active 时立即可见；结束后驻留 ms 再隐藏', () => {
    render(true);
    expect(host.textContent).toBe('V');
    render(false);
    expect(host.textContent).toBe('V');
    act(() => vi.advanceTimersByTime(999));
    expect(host.textContent).toBe('V');
    act(() => vi.advanceTimersByTime(1));
    expect(host.textContent).toBe('H');
  });

  it('驻留期内重新 active 取消倒计时（续期不闪隐）', () => {
    render(true);
    render(false);
    act(() => vi.advanceTimersByTime(800));
    render(true);
    expect(host.textContent).toBe('V');
    act(() => vi.advanceTimersByTime(5000));
    expect(host.textContent).toBe('V');
    render(false);
    act(() => vi.advanceTimersByTime(1000));
    expect(host.textContent).toBe('H');
  });

  it('从未 active 过保持隐藏', () => {
    render(false);
    act(() => vi.advanceTimersByTime(5000));
    expect(host.textContent).toBe('H');
  });

  it('resetKey 变化立即复位旧会话残留驻留；recentAt 支持按剩余时间展示刚结束的信号', () => {
    render(true, { resetKey: 's1' }, 1000);
    render(false, { resetKey: 's1' }, 1000);
    expect(host.textContent).toBe('V');

    // 切到 s2（无活动）立即清零
    render(false, { resetKey: 's2' }, 1000);
    expect(host.textContent).toBe('H');

    // s3 在 400ms 前刚结束过一次动作 → 按剩余 600ms 驻留
    const now = Date.now();
    render(false, { resetKey: 's3', recentAt: now - 400 }, 1000);
    expect(host.textContent).toBe('V');
    act(() => vi.advanceTimersByTime(599));
    expect(host.textContent).toBe('V');
    act(() => vi.advanceTimersByTime(1));
    expect(host.textContent).toBe('H');

    // 同会话极短脉冲（active 未及渲染即回落 false，但 recentAt 更新为当前时刻）仍保足 1000ms
    const pulseAt = Date.now();
    render(false, { resetKey: 's3', recentAt: pulseAt }, 1000);
    expect(host.textContent).toBe('V');
    act(() => vi.advanceTimersByTime(999));
    expect(host.textContent).toBe('V');
    act(() => vi.advanceTimersByTime(1));
    expect(host.textContent).toBe('H');
  });
});
