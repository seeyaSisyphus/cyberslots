/**
 * @vitest-environment jsdom
 *
 * useCopyFeedback（手机端）单测：钉住「成功震动+对勾 / 失败也震动但不对勾 / 不可用不抛」。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from 'vitest';

import { haptics, type HapticNotificationType } from '../services/haptics';
import { useCopyFeedback } from './useCopyFeedback';

let container: HTMLDivElement;
let root: Root;
let api: ReturnType<typeof useCopyFeedback> | null = null;
let writeText: Mock;
let notification: MockInstance<(type: HapticNotificationType) => boolean>;

function Probe(): JSX.Element {
  api = useCopyFeedback(1500);
  return <span />;
}

function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true, writable: true });
}

beforeEach(() => {
  vi.useFakeTimers();
  writeText = vi.fn().mockResolvedValue(undefined);
  setClipboard({ writeText });
  notification = vi.spyOn(haptics, 'notification').mockReturnValue(true);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'clipboard');
});

describe('useCopyFeedback（手机端）', () => {
  it('成功后震动 success 并进入反馈态，到点复位', async () => {
    await act(async () => {
      root.render(<Probe />);
    });
    await act(async () => {
      await api!.copy('hello');
    });
    expect(notification).toHaveBeenCalledWith('success');
    expect(api!.isCopied()).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(api!.isCopied()).toBe(false);
  });

  it('写入失败时震动 error 且**不**进入反馈态（不谎报成功）', async () => {
    writeText.mockRejectedValueOnce(new Error('NotAllowedError'));
    await act(async () => {
      root.render(<Probe />);
    });
    let ok: boolean | undefined;
    await act(async () => {
      ok = await api!.copy('hello');
    });
    expect(ok).toBe(false);
    expect(notification).toHaveBeenCalledWith('error');
    expect(api!.isCopied()).toBe(false);
  });

  it('剪贴板不可用（非安全上下文）时不抛、给出失败反馈', async () => {
    setClipboard(undefined);
    await act(async () => {
      root.render(<Probe />);
    });
    let ok: boolean | undefined;
    await act(async () => {
      ok = await api!.copy('hello');
    });
    expect(ok).toBe(false);
    expect(notification).toHaveBeenCalledWith('error');
    expect(api!.copiedKey).toBeNull();
  });

  it('单槽语义（换键即接棒），且连点两次不被前一个定时器提前掐掉', async () => {
    await act(async () => {
      root.render(<Probe />);
    });
    await act(async () => {
      await api!.copy('plan', 'plan');
    });
    expect(api!.isCopied('plan')).toBe(true);
    expect(api!.isCopied('rebuttal')).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(1000);
      await api!.copy('x', 'rebuttal');
    });
    // 单槽：上一个键的对勾随接棒消失（不是各自独立计时）。
    expect(api!.isCopied('plan')).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(api!.isCopied('rebuttal')).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(900);
    });
    expect(api!.copiedKey).toBeNull();
  });

  it('卸载即清掉挂起的反馈定时器', async () => {
    await act(async () => {
      root.render(<Probe />);
    });
    const baseline = vi.getTimerCount();
    await act(async () => {
      await api!.copy('hello');
    });
    // 前提：反馈定时器确实挂上了（否则下面的判别没有意义）。
    expect(vi.getTimerCount()).toBe(baseline + 1);
    act(() => root.unmount());
    // 判别点：删掉 `useEffect(() => clearTimer, …)` 那一行，这里会停在 baseline + 1。
    expect(vi.getTimerCount()).toBe(baseline);
    root = createRoot(container);
  });
});
