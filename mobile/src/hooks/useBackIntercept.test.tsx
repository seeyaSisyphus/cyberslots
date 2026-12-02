/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';

function SearchReturnHarness({ archived = false, replace = false }: { archived?: boolean; replace?: boolean }): JSX.Element {
  const goBack = useSessionSearchReturn('search-origin', archived);
  return <button type="button" onClick={() => goBack({ replace })}>back</button>;
}

function AdoptHarness(): JSX.Element {
  const [open, setOpen] = useState(true);
  useBackIntercept(open, () => setOpen(false), { modal: 'mobile-search', entryKey: 'return-entry' }, true);
  return <button type="button" onClick={() => setOpen(false)}>close</button>;
}

import { resetBackInterceptForTest, runAfterBackInterceptSettled, useBackIntercept } from './useBackIntercept';
import { useSessionSearchReturn } from '../pages/sessionSearchReturn';
import { useSearchReturnStore } from '../services/searchReturn';


function Harness({ closeAfterNav = false }: { closeAfterNav?: boolean }): JSX.Element {
  const [open, setOpen] = useState(true);
  useBackIntercept(open, () => setOpen(false), { modal: 'back-intercept-test' });

  return (
    <button
      type="button"
      onClick={() => {
        if (closeAfterNav) history.pushState(null, '');
        setOpen(false);
      }}
    >
      close
    </button>
  );
}

describe('useBackIntercept', () => {
  it.each([false, true])('按钮主动后退；已到搜索帧的系统返回不二次后退（archived=%s）', async (archived) => {
    useSearchReturnStore.getState().set({
      surface: archived ? 'mobile-archive' : 'mobile-home', originSessionId: 'search-origin', entryKey: 'return-entry',
      query: 'q', committedQuery: 'q', rawHits: [], filterMode: 'all', collapsedGroups: [], scrollTop: 0,
    });
    history.replaceState(null, '', '#session/search-origin');
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<SearchReturnHarness archived={archived} />));
    await act(async () => host.querySelector('button')!.click());
    expect(backSpy).toHaveBeenCalledTimes(1);
    history.replaceState({ modal: 'mobile-search', entryKey: 'return-entry' }, '', archived ? '#archive' : '#home');
    await act(async () => window.dispatchEvent(new PopStateEvent('popstate')));
    expect(backSpy).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    useSearchReturnStore.getState().set(null);
  });

  it('无快照时保留普通首页返回，不调用 history.back', async () => {
    useSearchReturnStore.getState().set(null);
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<SearchReturnHarness />));
    await act(async () => host.querySelector('button')!.click());
    expect(backSpy).not.toHaveBeenCalled();
    expect(location.hash).toBe('#home');
    await act(async () => root.unmount());
  });

  it('归档删除后的无快照回落 replace 当前会话，不留死会话历史', async () => {
    useSearchReturnStore.getState().set(null);
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const replaceSpy = vi.spyOn(history, 'replaceState');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => root.render(<SearchReturnHarness archived replace />));
    await act(async () => host.querySelector('button')!.click());
    expect(backSpy).not.toHaveBeenCalled();
    expect(replaceSpy).toHaveBeenCalledWith(null, '', '#archive');
    await act(async () => root.unmount());
  });

  it('返场接管匹配的当前帧，不压新历史，关闭只回退一次', async () => {
    history.replaceState({ modal: 'mobile-search', entryKey: 'return-entry' }, '');
    const pushSpy = vi.spyOn(history, 'pushState');
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<AdoptHarness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(pushSpy).not.toHaveBeenCalled();
    await act(async () => {
      host.querySelector('button')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(backSpy).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
  });

  beforeEach(() => {
    resetBackInterceptForTest();
  });

  afterEach(() => {
    document.body.innerHTML = '';
    resetBackInterceptForTest();
    vi.restoreAllMocks();
  });

  it('does not traverse history when a modal is closed after the page navigated away', async () => {
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Harness closeAfterNav />);
      await Promise.resolve();
      await Promise.resolve();
    });

    const beforeClose = history.length;
    await act(async () => {
      host.querySelector('button')!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(backSpy).not.toHaveBeenCalled();
    expect(history.length).toBe(beforeClose + 1);
    await act(async () => {
      root.unmount();
    });
  });

  it('runAfterBackInterceptSettled waits for closing popstate before executing and leaves no stale modal frame', async () => {
    history.replaceState(null, '', '#session/s-origin');
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(history.state).toEqual({ modal: 'back-intercept-test' });

    const settled = vi.fn(() => {
      history.replaceState(null, '', '#session/s-branched');
    });
    await act(async () => {
      host.querySelector('button')!.click();
      runAfterBackInterceptSettled(settled, 180);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(backSpy).toHaveBeenCalledTimes(1);
    expect(settled).not.toHaveBeenCalled();

    // 模拟浏览器完成 history.back()：回到 #session/s-origin 并派发 popstate
    history.replaceState(null, '', '#session/s-origin');
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
    });

    expect(settled).toHaveBeenCalledTimes(1);
    expect(location.hash).toBe('#session/s-branched');
    expect(history.state).toBeNull();
    await act(async () => {
      root.unmount();
    });
  });

  it('runAfterBackInterceptSettled executes immediately when no virtual modal entry exists', () => {
    const fn = vi.fn();
    runAfterBackInterceptSettled(fn, 180);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('runAfterBackInterceptSettled falls back to timeout once when popstate is never dispatched', async () => {
    vi.useFakeTimers();
    try {
      const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<Harness />);
        await Promise.resolve();
        await Promise.resolve();
      });

      const fn = vi.fn();
      await act(async () => {
        host.querySelector('button')!.click();
        runAfterBackInterceptSettled(fn, 180);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(backSpy).toHaveBeenCalledTimes(1);
      expect(fn).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      expect(fn).not.toHaveBeenCalled();

      // P1-1: reconcile() 调 history.back() 时把兜底延长至至少 500ms，200ms 时仍不得抢跑
      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      expect(fn).not.toHaveBeenCalled();

      await act(async () => {
        vi.advanceTimersByTime(350);
      });
      expect(fn).toHaveBeenCalledTimes(1);

      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
      });
      expect(fn).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('runAfterBackInterceptSettled cancel prevents callback on popstate and timeout', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(history, 'back').mockImplementation(() => undefined);
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<Harness />);
        await Promise.resolve();
        await Promise.resolve();
      });

      const fn = vi.fn();
      let cancel = (): void => {};
      await act(async () => {
        host.querySelector('button')!.click();
        cancel = runAfterBackInterceptSettled(fn, 180);
        await Promise.resolve();
        await Promise.resolve();
      });

      cancel();

      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
        vi.advanceTimersByTime(600);
      });

      expect(fn).not.toHaveBeenCalled();

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('P0-1: expectClose=true ignores pre-paint rAF before passive cleanup closes modal and settles cleanly on popstate', async () => {
    vi.useFakeTimers();
    try {
      history.replaceState(null, '', '#session/s1');
      const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
      const rafQueue: FrameRequestCallback[] = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      });

      function ControlledHarness({ open }: { open: boolean }): null {
        useBackIntercept(open, () => undefined, { modal: 'back-intercept-test' });
        return null;
      }

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<ControlledHarness open />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(history.state).toEqual({ modal: 'back-intercept-test' });

      const fn = vi.fn(() => {
        history.replaceState(null, '', '#session/s2');
      });
      runAfterBackInterceptSettled(fn, { expectClose: true });

      // 模拟真实浏览器在 React 18 flushPassiveEffects 之前触发 pre-paint rAF（甚至伴随微任务与短 timer）
      for (const cb of rafQueue.splice(0)) cb(16);
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(50);
      expect(fn).not.toHaveBeenCalled();
      expect(location.hash).toBe('#session/s1');

      // passive cleanup 执行关闭：reconcile() 调用 history.back()
      await act(async () => {
        root.render(<ControlledHarness open={false} />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(backSpy).toHaveBeenCalledTimes(1);
      expect(fn).not.toHaveBeenCalled();

      // popstate 抵达后精确触发一次，且历史栈不残留 #session/s1 或 modal frame
      history.replaceState(null, '', '#session/s1');
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
        await Promise.resolve();
      });
      expect(fn).toHaveBeenCalledTimes(1);
      expect(location.hash).toBe('#session/s2');
      expect(history.state).toBeNull();

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('P1-1: reconcile() issuing history.back() extends fallbackMs from 180ms to at least 500ms', async () => {
    vi.useFakeTimers();
    try {
      history.replaceState(null, '', '#session/s1');
      const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);

      function ControlledHarness({ open }: { open: boolean }): null {
        useBackIntercept(open, () => undefined, { modal: 'back-intercept-test' });
        return null;
      }

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<ControlledHarness open />);
        await Promise.resolve();
        await Promise.resolve();
      });

      const fn = vi.fn(() => {
        history.replaceState(null, '', '#session/s2');
      });
      runAfterBackInterceptSettled(fn, { expectClose: true, fallbackMs: 180 });

      await act(async () => {
        vi.advanceTimersByTime(150);
      });
      expect(fn).not.toHaveBeenCalled();

      // 关闭弹层触发 reconcile() -> suppressPopCount += 1 + history.back()（兜底延至 ≥500ms）
      await act(async () => {
        root.render(<ControlledHarness open={false} />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(backSpy).toHaveBeenCalledTimes(1);
      expect(fn).not.toHaveBeenCalled();

      // 再推进 150ms（累计 300ms > 180ms），仍不得提前兜底触发
      await act(async () => {
        vi.advanceTimersByTime(150);
      });
      expect(fn).not.toHaveBeenCalled();

      history.replaceState(null, '', '#session/s1');
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
        await Promise.resolve();
      });
      expect(fn).toHaveBeenCalledTimes(1);
      expect(location.hash).toBe('#session/s2');

      await act(async () => {
        vi.advanceTimersByTime(600);
      });
      expect(fn).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('expectClose=false (default) waits past rAF + setTimeout(0) before arming and does not fire synchronously inside rAF', async () => {
    vi.useFakeTimers();
    try {
      const rafQueue: FrameRequestCallback[] = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafQueue.push(cb);
        return rafQueue.length;
      });

      function OpenHarness(): null {
        useBackIntercept(true, () => undefined, { modal: 'back-intercept-test' });
        return null;
      }

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<OpenHarness />);
        await Promise.resolve();
        await Promise.resolve();
      });

      const fn = vi.fn();
      runAfterBackInterceptSettled(fn);
      expect(rafQueue).toHaveLength(1);
      expect(fn).not.toHaveBeenCalled();

      // 执行 rAF 回调并排干微任务：由于 post-paint 走 setTimeout(0)，rAF 内不得同步触发
      rafQueue.shift()!(16);
      await Promise.resolve();
      await Promise.resolve();
      expect(fn).not.toHaveBeenCalled();

      // 推进 setTimeout(0) 后置帧即触发
      await act(async () => {
        vi.advanceTimersByTime(0);
      });
      expect(fn).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('Round 3 P1-1: registering runAfterBackInterceptSettled while history.back() is already in flight waits >= 500ms before fallback and settles on popstate', async () => {
    vi.useFakeTimers();
    try {
      history.replaceState(null, '', '#session/s1');
      const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);

      function ControlledHarness({ open }: { open: boolean }): null {
        useBackIntercept(open, () => undefined, { modal: 'approval-sheet' });
        return null;
      }

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<ControlledHarness open />);
        await Promise.resolve();
        await Promise.resolve();
      });

      // 模拟 approval.resolved 先于 RPC 回包到达：reconcile() 已发出 history.back()，suppressPopCount === 1
      await act(async () => {
        root.render(<ControlledHarness open={false} />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(backSpy).toHaveBeenCalledTimes(1);

      const fn = vi.fn(() => {
        history.replaceState(null, '', '#session/s2');
      });
      runAfterBackInterceptSettled(fn, { expectClose: false, fallbackMs: 180 });

      // 推进 300ms（> 180ms）仍不得提前触发兜底
      await act(async () => {
        vi.advanceTimersByTime(300);
      });
      expect(fn).not.toHaveBeenCalled();

      // popstate 抵达后立即执行
      history.replaceState(null, '', '#session/s1');
      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
        await Promise.resolve();
      });
      expect(fn).toHaveBeenCalledTimes(1);
      expect(location.hash).toBe('#session/s2');

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('Round 3 P2-1: buried closed ghost under an active top overlay does not stall settled callback for 180ms', async () => {
    vi.useFakeTimers();
    try {
      const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);

      function StackedHarness({ bottomOpen, topOpen }: { bottomOpen: boolean; topOpen: boolean }): null {
        useBackIntercept(bottomOpen, () => undefined, { modal: 'approval-sheet' });
        useBackIntercept(topOpen, () => undefined, { modal: 'files-sheet' });
        return null;
      }

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<StackedHarness bottomOpen topOpen />);
        await Promise.resolve();
        await Promise.resolve();
      });

      const fn = vi.fn();
      runAfterBackInterceptSettled(fn, { expectClose: true, fallbackMs: 180 });

      // 关闭底层的 approval，顶层 files-sheet 仍在打开 → bottom 留作被压住的幽灵条目，delta === 0，不发 back()
      await act(async () => {
        root.render(<StackedHarness bottomOpen={false} topOpen />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(backSpy).not.toHaveBeenCalled();
      // 不应死等 180ms 兜底，reconcile 完成即可立刻放行
      expect(fn).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('Round 3 P2-2: expectClose=true after entries already drained while suppressPopCount > 0 still arms and flushes on popstate', async () => {
    vi.useFakeTimers();
    try {
      const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);

      function ControlledHarness({ open }: { open: boolean }): null {
        useBackIntercept(open, () => undefined, { modal: 'worktree-isolate' });
        return null;
      }

      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<ControlledHarness open />);
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        root.render(<ControlledHarness open={false} />);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(backSpy).toHaveBeenCalledTimes(1);

      const fn = vi.fn();
      runAfterBackInterceptSettled(fn, { expectClose: true, fallbackMs: 180 });
      expect(fn).not.toHaveBeenCalled();

      await act(async () => {
        window.dispatchEvent(new PopStateEvent('popstate'));
        await Promise.resolve();
      });
      expect(fn).toHaveBeenCalledTimes(1);

      await act(async () => {
        root.unmount();
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('rearmKey re-arms interception on repeated popstate while guard stays active and pops when released', async () => {
    const backSpy = vi.spyOn(history, 'back').mockImplementation(() => undefined);
    const pushSpy = vi.spyOn(history, 'pushState');
    const pageBack = vi.fn();
    window.addEventListener('cyberslots:page-back', pageBack);

    function StickyGuardHarness({ active }: { active: boolean }): JSX.Element {
      const [tick, setTick] = useState(0);
      useBackIntercept(
        active,
        () => setTick((n) => n + 1),
        { modal: 'archive-delete-busy' },
        false,
        tick,
      );
      return <span>{tick}</span>;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(<StickyGuardHarness active />);
        await Promise.resolve();
      });
      expect(pushSpy).toHaveBeenCalledTimes(1);

      // 连续 3 次系统返回：每次都消费并重新压回拦截帧，绝不触发 cyberslots:page-back
      for (let i = 1; i <= 3; i += 1) {
        await act(async () => {
          window.dispatchEvent(new PopStateEvent('popstate'));
          await Promise.resolve();
        });
        expect(host.textContent).toBe(String(i));
        expect(pushSpy).toHaveBeenCalledTimes(i + 1);
      }
      expect(pageBack).not.toHaveBeenCalled();
      expect(backSpy).not.toHaveBeenCalled();

      // 释放拦截后，回收当前重装出的那 1 条虚拟历史记录
      await act(async () => {
        root.render(<StickyGuardHarness active={false} />);
        await Promise.resolve();
      });
      expect(backSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('cyberslots:page-back', pageBack);
      await act(async () => {
        root.unmount();
      });
    }
  });
});
