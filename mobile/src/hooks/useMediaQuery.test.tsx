/**
 * @vitest-environment jsdom
 *
 * useMediaQuery 行为锁定：初始值取当前匹配；change 事件驱动更新；
 * 无 matchMedia 环境（jsdom 原生）安全降级 false。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { useMediaQuery } from './useMediaQuery';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Listener = () => void;

function mockMql(initial: boolean): { matches: boolean; addEventListener: (t: string, cb: Listener) => void; removeEventListener: (t: string, cb: Listener) => void; fire: (next: boolean) => void } {
  const listeners = new Set<Listener>();
  const mql = {
    matches: initial,
    addEventListener: (_t: string, cb: Listener) => listeners.add(cb),
    removeEventListener: (_t: string, cb: Listener) => listeners.delete(cb),
    fire(next: boolean) {
      mql.matches = next;
      listeners.forEach((cb) => cb());
    },
  };
  return mql;
}

function Probe(): JSX.Element {
  const v = useMediaQuery('(orientation: landscape)');
  return React.createElement('div', null, v ? 'L' : 'P');
}

describe('useMediaQuery', () => {
  const original = window.matchMedia;
  let mql: ReturnType<typeof mockMql>;
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    mql = mockMql(false);
    window.matchMedia = vi.fn().mockReturnValue(mql) as unknown as typeof window.matchMedia;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    window.matchMedia = original;
  });

  it('初始值 + change 事件驱动更新', () => {
    act(() => root.render(React.createElement(Probe)));
    expect(host.textContent).toBe('P');
    act(() => mql.fire(true));
    expect(host.textContent).toBe('L');
    act(() => mql.fire(false));
    expect(host.textContent).toBe('P');
  });

  it('无 matchMedia 环境安全降级 false', () => {
    window.matchMedia = undefined as unknown as typeof window.matchMedia;
    act(() => root.render(React.createElement(Probe)));
    expect(host.textContent).toBe('P');
  });
});
