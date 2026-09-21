// @vitest-environment jsdom
/**
 * useCopyFeedback 单测（jsdom + fake timers）：钉住
 *  1. 成功才进反馈态、到点复位；
 *  2. 失败**不**进反馈态（迁移前 SettingsRemote 会在失败时假装成功）；
 *  3. 键只决定**谁在对勾**：单槽语义，换键即接棒（同一时刻至多一个反馈态）；
 *  4. 连点两次不会被前一个定时器提前掐掉（迁移前的定时器泄漏症状）；
 *  5. 卸载即清掉挂起的定时器 —— 用挂起定时器数判别。卸载后 setState 在 React 18
 *     已无告警，拿 `console.error` 当判据的用例恒绿、没有判别力（本条此前即如此）。
 *
 * 本仓库不用 @testing-library/react（未安装），统一手搓 createRoot + act。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useCopyFeedback } from './useCopyFeedback';

let container: HTMLDivElement;
let root: Root;
let api: ReturnType<typeof useCopyFeedback> | null = null;
let writeText: ReturnType<typeof vi.fn>;

function Probe(): JSX.Element {
  api = useCopyFeedback(1500);
  return <span />;
}

/** 把 navigator.clipboard 换成给定对象（undefined = 非安全上下文）。 */
function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true, writable: true });
}

beforeEach(() => {
  vi.useFakeTimers();
  writeText = vi.fn().mockResolvedValue(undefined);
  setClipboard({ writeText });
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

describe('useCopyFeedback', () => {
  it('成功后进入反馈态，ms 后自动复位', async () => {
    await act(async () => {
      root.render(<Probe />);
    });
    expect(api!.isCopied()).toBe(false);

    await act(async () => {
      await api!.copy('hello');
    });
    expect(api!.isCopied()).toBe(true);
    expect(api!.copiedKey).toBe('default');

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(api!.isCopied()).toBe(false);
  });

  it('写入失败时不进入反馈态（不再假装成功）', async () => {
    writeText.mockRejectedValueOnce(new Error('NotAllowedError'));
    await act(async () => {
      root.render(<Probe />);
    });
    let ok: boolean | undefined;
    await act(async () => {
      ok = await api!.copy('hello');
    });
    expect(ok).toBe(false);
    expect(api!.isCopied()).toBe(false);
  });

  it('剪贴板不可用（非安全上下文）时不抛且无反馈', async () => {
    setClipboard(undefined);
    await act(async () => {
      root.render(<Probe />);
    });
    let ok: boolean | undefined;
    await act(async () => {
      ok = await api!.copy('hello');
    });
    expect(ok).toBe(false);
    expect(api!.copiedKey).toBeNull();
  });

  it('单槽语义：键只决定谁在对勾，换键即接棒（同一时刻至多一个反馈态）', async () => {
    await act(async () => {
      root.render(<Probe />);
    });
    await act(async () => {
      await api!.copy('answer', 'answer');
    });
    expect(api!.isCopied('answer')).toBe(true);
    expect(api!.isCopied('conclusion')).toBe(false);

    await act(async () => {
      await api!.copy('conclusion', 'conclusion');
    });
    expect(api!.isCopied('conclusion')).toBe(true);
    // 单槽：上一个键的对勾随接棒消失（不是各自独立计时）。
    expect(api!.isCopied('answer')).toBe(false);

    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(api!.copiedKey).toBeNull();
  });

  it('连点两次：后一次反馈不被前一次定时器提前掐掉', async () => {
    await act(async () => {
      root.render(<Probe />);
    });
    await act(async () => {
      await api!.copy('a');
    });
    // 第 1s 再点一次；若旧定时器未清，会在累计 1.5s 处把它掐掉。
    await act(async () => {
      vi.advanceTimersByTime(1000);
      await api!.copy('b');
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
    });
    expect(api!.isCopied()).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(900);
    });
    expect(api!.isCopied()).toBe(false);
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
    // 让 afterEach 的 unmount 幂等
    root = createRoot(container);
  });

  // copyRich 是 hook 对外契约的一半（也是唯一带富降级逻辑的路径）。此前零覆盖，
  // 于是「局部 copyRich 遮蔽了同名 import、体内自调用无限递归」这种阻断级缺陷
  // 能被 typecheck 与其余用例一起放行 —— 先补用例，再修实现。
  describe('copyRich', () => {
    class FakeClipboardItem {
      static last: Record<string, Blob> | null = null;
      constructor(public items: Record<string, Blob>) {
        FakeClipboardItem.last = items;
      }
    }

    beforeEach(() => {
      FakeClipboardItem.last = null;
      (globalThis as { ClipboardItem?: unknown }).ClipboardItem = FakeClipboardItem;
    });

    afterEach(() => {
      Reflect.deleteProperty(globalThis as object, 'ClipboardItem');
    });

    it('富路径成功：写入 text/plain + text/html 并进入反馈态', async () => {
      const write = vi.fn().mockResolvedValue(undefined);
      setClipboard({ write, writeText });
      await act(async () => {
        root.render(<Probe />);
      });
      let ok: boolean | undefined;
      await act(async () => {
        ok = await api!.copyRich({ text: 'T', html: '<b>T</b>' });
      });
      expect(ok).toBe(true);
      expect(write).toHaveBeenCalledTimes(1);
      expect(Object.keys(FakeClipboardItem.last ?? {}).sort()).toEqual(['text/html', 'text/plain']);
      expect(api!.isCopied()).toBe(true);
    });

    it('富写入 reject 时降级纯文本，整体仍算成功', async () => {
      const writeTextFn = vi.fn().mockResolvedValue(undefined);
      setClipboard({ write: vi.fn().mockRejectedValue(new Error('nope')), writeText: writeTextFn });
      await act(async () => {
        root.render(<Probe />);
      });
      let ok: boolean | undefined;
      await act(async () => {
        ok = await api!.copyRich({ text: 'T', html: '<b>T</b>' });
      });
      expect(ok).toBe(true);
      expect(writeTextFn).toHaveBeenCalledWith('T');
      expect(api!.isCopied()).toBe(true);
    });

    it('剪贴板整体不可用时不抛、返回 false 且无反馈', async () => {
      setClipboard(undefined);
      await act(async () => {
        root.render(<Probe />);
      });
      let ok: boolean | undefined;
      await act(async () => {
        ok = await api!.copyRich({ text: 'T' });
      });
      expect(ok).toBe(false);
      expect(api!.copiedKey).toBeNull();
    });
  });

  it('markCopied 供自行完成写入的调用方手动进入反馈态', async () => {
    await act(async () => {
      root.render(<Probe />);
    });
    await act(async () => {
      api!.markCopied('all');
    });
    expect(api!.isCopied('all')).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(1500);
    });
    expect(api!.copiedKey).toBeNull();
  });
});
