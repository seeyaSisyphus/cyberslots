// @vitest-environment jsdom
/**
 * UndoConfirmDialog 非阻塞执行回归测试。
 *
 * 背景：确认前是模态确认弹窗；确认后回退事务在后台执行，弹窗立即切换为
 * 右下角进度角标 —— 不再盖住整个程序，用户可以切换其他对话。进度角标可
 * 手动关闭（关闭不等于取消事务）；成功自动关闭；失败留在角标内展示错误。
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

describe('UndoConfirmDialog 非阻塞执行', () => {
  it('确认后不再盖全屏遮罩，进度角标可关闭且不取消后台事务', async () => {
    const d = deferred<void>();
    const onClose = vi.fn();
    const { container, root } = await mountDialog(
      <UndoConfirmDialog preview={PREVIEW} onConfirm={() => d.promise} onClose={onClose} />,
    );

    act(() => {
      button(container, '确认回退').click();
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).toContain('正在回退文件与消息');
    expect(container.textContent).toContain('可切换到其他对话');

    // 执行中关闭进度卡：只隐藏角标，不代表取消事务；后台 promise 继续。
    act(() => {
      (container.querySelector('button') as HTMLButtonElement).click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      d.resolve();
      await d.promise;
    });
    // 成功后不再重复触发 onClose。
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('执行失败时进度角标展示错误，可手动关闭', async () => {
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

    act(() => {
      (container.querySelector('button') as HTMLButtonElement).click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('确认前仍是模态弹窗，取消可关闭', async () => {
    const onClose = vi.fn();
    const { container, root } = await mountDialog(
      <UndoConfirmDialog preview={PREVIEW} onConfirm={() => Promise.resolve()} onClose={onClose} />,
    );

    expect(container.textContent).toContain('确认回退');
    act(() => {
      button(container, '取消').click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it('挂载确认弹窗时遮罩层为纯透明（bg-transparent），无 modal-backdrop 混浊色块', async () => {
    const { container, root } = await mountDialog(
      <UndoConfirmDialog preview={PREVIEW} onConfirm={async () => undefined} onClose={() => undefined} />,
    );
    const overlay = container.querySelector('.bg-transparent') as HTMLElement;
    expect(overlay).not.toBeNull();
    expect(overlay.className).toContain('bg-transparent');
    expect(overlay.className).not.toContain('modal-backdrop');
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });
});
