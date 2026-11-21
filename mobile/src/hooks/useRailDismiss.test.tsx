/**
 * @vitest-environment jsdom
 *
 * useRailDismiss / useAsyncRailDismiss 行为锁定（契约 203：每个出口都有用例）。
 *
 * 判别力来源（不使用 `console.error` 当判据 —— React 18.3 已移除「卸载后 setState」
 * 告警，那种断言恒真）：定时器清理一律用 `vi.getTimerCount()` 核对；异步版另外核对
 * 挂起 Promise 的 resolve 值，证明「没落库」与「没谎报」是同一件事。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  RAIL_DISMISS_ANIM_MS,
  useAsyncRailDismiss,
  useRailDismiss,
} from './useRailDismiss';
import type { AsyncRailDismissOptions, RailDismissOptions } from './useRailDismiss';

let host: HTMLDivElement;
let root: Root | null = null;
let syncApi: ReturnType<typeof useRailDismiss> | null = null;
let asyncApi: ReturnType<typeof useAsyncRailDismiss> | null = null;

function SyncProbe(props: RailDismissOptions): JSX.Element {
  const api = useRailDismiss(props);
  syncApi = api;
  return <span data-testid="rail-state">{api.dismissing ? 'dismissing' : 'idle'}</span>;
}

function AsyncProbe(props: AsyncRailDismissOptions): JSX.Element {
  const api = useAsyncRailDismiss(props);
  asyncApi = api;
  return <span data-testid="rail-state">{api.dismissing ? 'dismissing' : 'idle'}</span>;
}

function renderSync(props: RailDismissOptions): void {
  act(() => root!.render(<SyncProbe {...props} />));
}

function renderAsync(props: AsyncRailDismissOptions): void {
  act(() => root!.render(<AsyncProbe {...props} />));
}

function unmount(): void {
  if (root === null) return;
  const current = root;
  root = null;
  act(() => current.unmount());
}

function railState(): string | null {
  return host.querySelector('[data-testid="rail-state"]')?.textContent ?? null;
}

beforeEach(() => {
  vi.useFakeTimers();
  syncApi = null;
  asyncApi = null;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  unmount();
  host.remove();
  vi.useRealTimers();
});

describe('常量与同步版 useRailDismiss', () => {
  it('离场动画时长钉死 210ms', () => {
    expect(RAIL_DISMISS_ANIM_MS).toBe(210);
  });

  it('点击后 dismissing=true；满 210ms 签名未变 → onCommit、dismissing=false', () => {
    const onCommit = vi.fn();
    renderSync({ signature: 'sig-a', onCommit, onUndo: vi.fn() });
    expect(railState()).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);

    act(() => syncApi!.handleDismiss());
    expect(syncApi!.dismissing).toBe(true);
    expect(railState()).toBe('dismissing');
    expect(vi.getTimerCount()).toBe(1);

    // 动画窗口未满不落库（210 而不是「立即」）。
    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS - 1);
    });
    expect(onCommit).not.toHaveBeenCalled();
    expect(syncApi!.dismissing).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith('sig-a');
    expect(syncApi!.dismissing).toBe(false);
    expect(railState()).toBe('idle');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('签名变更打断：210ms 内 signature 改变 → dismissing 立刻 false，到点不调用 onCommit', () => {
    const onCommit = vi.fn();
    const onUndo = vi.fn();
    renderSync({ signature: 'sig-a', onCommit, onUndo });
    act(() => syncApi!.handleDismiss());
    expect(syncApi!.dismissing).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    // 清单 / 待办 / 赛马态势真推进：离场态派生自签名，立即自动解除。
    renderSync({ signature: 'sig-b', onCommit, onUndo });
    expect(syncApi!.dismissing).toBe(false);
    expect(railState()).toBe('idle');
    // 旧定时器仍在飞：到点由 latestSigRef 复核拦下。
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    expect(onCommit).not.toHaveBeenCalled();
    expect(syncApi!.dismissing).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolveCommitKey 返回自定义键 → onCommit 收到动态算出的键', () => {
    const onCommit = vi.fn();
    const resolveCommitKey = vi.fn((clickedSig: string) => `plan:${clickedSig}:turn-7`);
    renderSync({ signature: 'sig-a', onCommit, onUndo: vi.fn(), resolveCommitKey });
    act(() => syncApi!.handleDismiss());
    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });

    expect(resolveCommitKey).toHaveBeenCalledWith('sig-a');
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith('plan:sig-a:turn-7');
  });

  it('resolveCommitKey 返回 null → 中止落库且复位', () => {
    const onCommit = vi.fn();
    renderSync({
      signature: 'sig-a',
      onCommit,
      onUndo: vi.fn(),
      resolveCommitKey: () => null,
    });
    act(() => syncApi!.handleDismiss());
    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });

    expect(onCommit).not.toHaveBeenCalled();
    expect(syncApi!.dismissing).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('撤销打断：清定时器、到点不落库、调用 onUndo', () => {
    const onCommit = vi.fn();
    const onUndo = vi.fn();
    renderSync({ signature: 'sig-a', onCommit, onUndo });
    act(() => syncApi!.handleDismiss());
    expect(vi.getTimerCount()).toBe(1);

    act(() => syncApi!.handleUndoDismiss());
    expect(vi.getTimerCount()).toBe(0);
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(syncApi!.dismissing).toBe(false);

    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('组件卸载清理：210ms 内 unmount → 定时器清零、不调用 onCommit', () => {
    const onCommit = vi.fn();
    renderSync({ signature: 'sig-a', onCommit, onUndo: vi.fn() });
    act(() => syncApi!.handleDismiss());
    // 前提：定时器确实挂上了（否则下面的判别没有意义）。
    expect(vi.getTimerCount()).toBe(1);

    unmount();
    // 判别点：删掉卸载 cleanup 的 cancelPending，这里会停在 1。
    expect(vi.getTimerCount()).toBe(0);

    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('resetKey（切会话）清理：同一签名也取消旧定时器、不调用 onCommit', () => {
    const onCommit = vi.fn();
    const onUndo = vi.fn();
    // 故意保持 signature 不变：证明取消来自 resetKey，而不是「签名变化」这条派生路径。
    renderSync({ signature: 'sig-a', resetKey: 'session-1', onCommit, onUndo });
    act(() => syncApi!.handleDismiss());
    expect(vi.getTimerCount()).toBe(1);

    renderSync({ signature: 'sig-a', resetKey: 'session-2', onCommit, onUndo });
    expect(vi.getTimerCount()).toBe(0);
    expect(syncApi!.dismissing).toBe(false);

    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('disabled 时不排定时器、不落库', () => {
    const onCommit = vi.fn();
    renderSync({ signature: 'sig-a', disabled: true, onCommit, onUndo: vi.fn() });
    act(() => syncApi!.handleDismiss());

    expect(syncApi!.dismissing).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('空签名（无行条内容）时不排定时器、不落库', () => {
    const onCommit = vi.fn();
    renderSync({ signature: '', onCommit, onUndo: vi.fn() });
    act(() => syncApi!.handleDismiss());

    expect(syncApi!.dismissing).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('点击瞬间同步调用 onBeforeDismiss（如立即收起展开态）', () => {
    const onBeforeDismiss = vi.fn();
    renderSync({ signature: 'sig-a', onCommit: vi.fn(), onUndo: vi.fn(), onBeforeDismiss });
    act(() => syncApi!.handleDismiss());
    expect(onBeforeDismiss).toHaveBeenCalledTimes(1);
  });
});

describe('异步结算版 useAsyncRailDismiss', () => {
  it('正常落库：Promise resolve true、调用 onCommit、复位', async () => {
    const onCommit = vi.fn();
    renderAsync({ signature: 'sig-a', onCommit, onUndo: vi.fn() });
    expect(vi.getTimerCount()).toBe(0);

    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });
    expect(asyncApi!.dismissing).toBe(true);
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    await expect(result!).resolves.toBe(true);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith('sig-a');
    expect(asyncApi!.dismissing).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('签名变更打断：210ms 内 signature 改变 → 立即复位且 Promise resolve false', async () => {
    const onCommit = vi.fn();
    const onUndo = vi.fn();
    renderAsync({ signature: 'sig-a', onCommit, onUndo });
    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });
    expect(asyncApi!.dismissing).toBe(true);

    renderAsync({ signature: 'sig-b', onCommit, onUndo });
    expect(asyncApi!.dismissing).toBe(false);
    expect(railState()).toBe('idle');
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    await expect(result!).resolves.toBe(false);
    expect(onCommit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolveCommitKey 返回 null → Promise resolve false 且不落库', async () => {
    const onCommit = vi.fn();
    renderAsync({
      signature: 'sig-a',
      onCommit,
      onUndo: vi.fn(),
      resolveCommitKey: () => null,
    });
    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });
    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });

    await expect(result!).resolves.toBe(false);
    expect(onCommit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('撤销打断：清定时器、Promise resolve false、调用 onUndo', async () => {
    const onCommit = vi.fn();
    const onUndo = vi.fn();
    renderAsync({ signature: 'sig-a', onCommit, onUndo });
    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });
    expect(vi.getTimerCount()).toBe(1);

    act(() => asyncApi!.handleUndoDismiss());
    // 判别点：删掉撤销里的 cancelPending 定时器清理，这里会停在 1。
    expect(vi.getTimerCount()).toBe(0);
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(asyncApi!.dismissing).toBe(false);

    await expect(result!).resolves.toBe(false);
    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('组件卸载清理：210ms 内 unmount → Promise resolve false、定时器清零、不落库', async () => {
    const onCommit = vi.fn();
    renderAsync({ signature: 'sig-a', onCommit, onUndo: vi.fn() });
    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });
    expect(vi.getTimerCount()).toBe(1);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
    await expect(result!).resolves.toBe(false);

    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('resetKey（切会话）清理：同一签名也取消旧定时器并 resolve false', async () => {
    const onCommit = vi.fn();
    const onUndo = vi.fn();
    renderAsync({ signature: 'sig-a', resetKey: 'session-1', onCommit, onUndo });
    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });
    expect(vi.getTimerCount()).toBe(1);

    renderAsync({ signature: 'sig-a', resetKey: 'session-2', onCommit, onUndo });
    expect(vi.getTimerCount()).toBe(0);
    expect(asyncApi!.dismissing).toBe(false);
    await expect(result!).resolves.toBe(false);

    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('上一笔未结算时再次触发：旧 Promise resolve false（不悬空），新一笔正常落库', async () => {
    const onCommit = vi.fn();
    const onUndo = vi.fn();
    renderAsync({ signature: 'sig-a', onCommit, onUndo });
    let first: Promise<boolean>;
    act(() => {
      first = asyncApi!.handleDismiss();
    });
    expect(vi.getTimerCount()).toBe(1);

    // 签名推进 → 离场态自动解除，但旧定时器仍在飞。
    renderAsync({ signature: 'sig-b', onCommit, onUndo });
    expect(asyncApi!.dismissing).toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    let second: Promise<boolean>;
    act(() => {
      second = asyncApi!.handleDismiss();
    });
    await expect(first!).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(1); // 只剩新一笔
    expect(asyncApi!.dismissing).toBe(true);

    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    await expect(second!).resolves.toBe(true);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith('sig-b');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('离场态中重复触发：新调用 resolve false，且不打断在飞的一笔', async () => {
    const onCommit = vi.fn();
    renderAsync({ signature: 'sig-a', onCommit, onUndo: vi.fn() });
    let first: Promise<boolean>;
    act(() => {
      first = asyncApi!.handleDismiss();
    });
    let second: Promise<boolean>;
    act(() => {
      second = asyncApi!.handleDismiss();
    });

    await expect(second!).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    await expect(first!).resolves.toBe(true);
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it('onCommit 抛错：Promise resolve false，错误留痕而不上抛成 window.onerror', async () => {
    const onCommit = vi.fn(() => {
      throw new Error('store write failed');
    });
    renderAsync({ signature: 'sig-a', onCommit, onUndo: vi.fn() });
    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });

    expect(() => {
      act(() => {
        vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
      });
    }).not.toThrow();
    await expect(result!).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resolveCommitKey 抛错：同样 resolve false，定时器与 Promise 都不悬空', async () => {
    renderAsync({
      signature: 'sig-a',
      resolveCommitKey: () => {
        throw new Error('bad plan');
      },
      onCommit: vi.fn(),
      onUndo: vi.fn(),
    });
    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });
    expect(() => {
      act(() => {
        vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
      });
    }).not.toThrow();
    await expect(result!).resolves.toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('onBeforeDismiss 抛错：不排定时器、不残留 rail-row-out，Promise resolve false', async () => {
    renderAsync({
      signature: 'sig-a',
      onBeforeDismiss: () => {
        throw new Error('before failed');
      },
      onCommit: vi.fn(),
      onUndo: vi.fn(),
    });
    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });
    await expect(result!).resolves.toBe(false);
    expect(asyncApi!.dismissing).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('signature 为 null 时不排定时器，Promise resolve false', async () => {
    const onCommit = vi.fn();
    renderAsync({ signature: null, onCommit, onUndo: vi.fn() });
    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });

    expect(asyncApi!.dismissing).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await expect(result!).resolves.toBe(false);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('disabled 时不排定时器，Promise resolve false', async () => {
    const onCommit = vi.fn();
    renderAsync({ signature: 'sig-a', disabled: true, onCommit, onUndo: vi.fn() });
    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });

    expect(asyncApi!.dismissing).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await expect(result!).resolves.toBe(false);
    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    expect(onCommit).not.toHaveBeenCalled();
  });

  it('窗口内 disabled 由 false 变为 true：即使签名未变也中止落库且 resolve false', async () => {
    const onCommit = vi.fn();
    renderAsync({ signature: 'sig-a', disabled: false, onCommit, onUndo: vi.fn() });
    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });
    expect(asyncApi!.dismissing).toBe(true);

    renderAsync({ signature: 'sig-a', disabled: true, onCommit, onUndo: vi.fn() });
    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });

    await expect(result!).resolves.toBe(false);
    expect(onCommit).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('落库后切会话再点撤销：仍调用触发关闭那一刻的会话 onUndo，不误清当前会话', async () => {
    const undoS1 = vi.fn();
    const undoS2 = vi.fn();
    const onCommit = vi.fn();
    renderAsync({ signature: 'sig-a', resetKey: 'session-1', onCommit, onUndo: undoS1 });
    let result: Promise<boolean>;
    act(() => {
      result = asyncApi!.handleDismiss();
    });
    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    await expect(result!).resolves.toBe(true);

    renderAsync({ signature: 'sig-b', resetKey: 'session-2', onCommit, onUndo: undoS2 });
    act(() => asyncApi!.handleUndoDismiss());
    expect(undoS1).toHaveBeenCalledTimes(1);
    expect(undoS2).not.toHaveBeenCalled();
  });

  it('新 attempt 尚未落库时撤销旧 Toast：仍调用旧会话 onUndo，不覆盖成新会话', async () => {
    const undoS1 = vi.fn();
    const undoS2 = vi.fn();
    renderAsync({ signature: 'sig-a', resetKey: 'session-1', onCommit: vi.fn(), onUndo: undoS1 });
    let first: Promise<boolean>;
    act(() => {
      first = asyncApi!.handleDismiss();
    });
    act(() => {
      vi.advanceTimersByTime(RAIL_DISMISS_ANIM_MS);
    });
    await expect(first!).resolves.toBe(true);

    renderAsync({ signature: 'sig-b', resetKey: 'session-2', onCommit: vi.fn(), onUndo: undoS2 });
    let second: Promise<boolean>;
    act(() => {
      second = asyncApi!.handleDismiss();
    });
    act(() => asyncApi!.handleUndoDismiss());

    expect(undoS1).toHaveBeenCalledTimes(1);
    expect(undoS2).not.toHaveBeenCalled();
    await expect(second!).resolves.toBe(false);
  });
});
