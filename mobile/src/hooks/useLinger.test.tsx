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

import { useLinger } from './useLinger';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Probe({ active, ms = 1000 }: { active: boolean; ms?: number }): JSX.Element {
  const visible = useLinger(active, ms);
  return React.createElement('div', null, visible ? 'V' : 'H');
}

function render(active: boolean): void {
  act(() => {
    root.render(React.createElement(Probe, { active }));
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
});
