/**
 * @vitest-environment jsdom
 *
 * useDisplayConnState 1.5s 瞬态宽限期单测：
 *  - 冷启动直接透传 connecting/authenticating（不延迟首屏指示）；
 *  - 已 ready 后的 <1.5s 短闪（reconnecting → authenticating → ready）全程保持 ready；
 *  - 超过 1.5s 仍未恢复则露出真实重连态；disconnected 无宽限立即透传。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useRemoteStore } from '../store/remoteStore';
import { RECONNECT_UI_GRACE_MS, useDisplayConnState } from './useConnStateGrace';

const roots: Root[] = [];

function mountProbe(): { getValue: () => string } {
  let latest = '';
  function Probe() {
    latest = useDisplayConnState();
    return null;
  }
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push(root);
  act(() => {
    root.render(<Probe />);
  });
  return { getValue: () => latest };
}

describe('useDisplayConnState', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useRemoteStore.setState({ connState: 'disconnected', connReadyAt: null });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
    vi.useRealTimers();
  });

  it('冷启动从未 ready：connecting / authenticating 立即透传，不加 1.5s 宽限', () => {
    useRemoteStore.setState({ connState: 'connecting', connReadyAt: null });
    const probe = mountProbe();
    expect(probe.getValue()).toBe('connecting');

    act(() => {
      useRemoteStore.setState({ connState: 'authenticating' });
    });
    expect(probe.getValue()).toBe('authenticating');
  });

  it('ready 后的 <1.5s 瞬断抖动（reconnecting → authenticating → ready）全程保持 ready', () => {
    useRemoteStore.setState({ connState: 'ready', connReadyAt: Date.now() });
    const probe = mountProbe();
    expect(probe.getValue()).toBe('ready');

    act(() => {
      useRemoteStore.setState({ connState: 'reconnecting' });
    });
    expect(probe.getValue()).toBe('ready');

    act(() => {
      vi.advanceTimersByTime(600);
      useRemoteStore.setState({ connState: 'authenticating' });
    });
    expect(probe.getValue()).toBe('ready');

    // 切态到 authenticating 不得重置 1.5s 总宽限；但在第 1200ms 回到 ready 应全程无闪烁
    act(() => {
      vi.advanceTimersByTime(600);
      useRemoteStore.setState({ connState: 'ready', connReadyAt: Date.now() });
    });
    expect(probe.getValue()).toBe('ready');

    act(() => {
      vi.advanceTimersByTime(RECONNECT_UI_GRACE_MS);
    });
    expect(probe.getValue()).toBe('ready');
  });

  it('超过 1.5s 仍未恢复则露出真实状态；期间切换状态不延长总宽限', () => {
    useRemoteStore.setState({ connState: 'ready', connReadyAt: Date.now() });
    const probe = mountProbe();

    act(() => {
      useRemoteStore.setState({ connState: 'reconnecting' });
    });
    act(() => {
      vi.advanceTimersByTime(700);
      useRemoteStore.setState({ connState: 'authenticating' });
    });
    expect(probe.getValue()).toBe('ready');

    act(() => {
      vi.advanceTimersByTime(RECONNECT_UI_GRACE_MS - 700);
    });
    expect(probe.getValue()).toBe('authenticating');
  });

  it('disconnected 无宽限立即透传', () => {
    useRemoteStore.setState({ connState: 'ready', connReadyAt: Date.now() });
    const probe = mountProbe();
    act(() => {
      useRemoteStore.setState({ connState: 'reconnecting' });
    });
    expect(probe.getValue()).toBe('ready');

    act(() => {
      useRemoteStore.setState({ connState: 'disconnected', connReadyAt: null });
    });
    expect(probe.getValue()).toBe('disconnected');
  });
});
