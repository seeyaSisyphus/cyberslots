// @vitest-environment jsdom
/**
 * UndoConfirmDialog 执行中关闭守卫回归测试。
 *
 * 背景：确认回退后主进程要依次「还原文件 → 截断消息 → 重置引擎」，耗时不可忽略；
 * 旧实现 busy 期间仍允许取消/Esc/遮罩关闭，弹窗虽然消失，回退事务却仍在主进程执行，
 * 用户误以为已经取消。修复后执行中所有关闭路径都被锁住，完成后自动关闭，失败则留在
 * 弹窗内展示错误并可手动关闭。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, describe, expect, it, vi } from 'vitest';

import UndoConfirmDialog from './UndoConfirmDialog';

const PREVIEW = { files: [], unattributed: 0 };

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function mountDialog(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

function button(container: HTMLElement, text: string): HTMLButtonElement {
  const el = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(text));
  if (!el) throw new Error(`button not found: ${text}`);
  return el as HTMLButtonElement;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('UndoConfirmDialog 执行中关闭守卫', () => {
  it('确认后执行期间取消/Esc/遮罩/× 均不能关闭；完成后自动关闭', async () => {
    const d = deferred<void>();
    const onClose = vi.fn();
    const { container, root } = await mountDialog(
      <UndoConfirmDialog preview={PREVIEW} onConfirm={() => d.promise} onClose={onClose} />,
    );

    act(() => {
      button(container, '确认回退').click();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).toContain('不可取消');

    act(() => {
      button(container, '取消').click();
      (container.querySelector('button') as HTMLButtonElement).click(); // × 无文本，是第一个按钮
      (container.firstElementChild as HTMLElement).click(); // 遮罩
    });
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      d.resolve();
      await d.promise;
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('执行失败时保留弹窗展示错误，解锁后可手动关闭', async () => {
    const d = deferred<void>();
    const onClose = vi.fn();
    const { container, root } = await mountDialog(
      <UndoConfirmDialog preview={PREVIEW} onConfirm={() => d.promise} onClose={onClose} />,
    );

    act(() => {
      button(container, '确认回退').click();
    });
    await act(async () => {
      d.reject(new Error('disk exploded'));
      await d.promise.catch(() => undefined);
    });

    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).toContain('回退失败');
    expect(container.textContent).toContain('disk exploded');
    expect(button(container, '确认回退').disabled).toBe(false);

    act(() => {
      button(container, '取消').click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
