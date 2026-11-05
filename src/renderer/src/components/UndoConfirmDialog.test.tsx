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

import type { UndoPreview } from '@shared/ipc';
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
  // 确认弹窗经 ColumnOverlay → OverlaySurface window 模式 portal 到 body；
  // 进度卡同样 portal 到 body（视口顶部通知层），返回 body 作为查询根。
  return { container: document.body as unknown as HTMLDivElement, root };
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
  });

  it('进度卡挂在视口层（body），不被消息内容平面 isolate 吞掉', async () => {
    const d = deferred<void>();
    // 模拟 ChatView contentRef：消息内容平面 `isolate`（契约 480）。内容内部的
    // z-index 只在本平面内比较 —— 卡片若留在里面，会被同列的 QuestionPin 提问
    // 胶囊与右侧面板按 DOM 顺序盖住（用户反馈的遮挡）。
    const host = document.createElement('div');
    host.className = 'isolate';
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<UndoConfirmDialog preview={PREVIEW} onConfirm={() => d.promise} onClose={() => undefined} />);
    });

    act(() => {
      button(document.body, '确认回退').click();
    });

    const card = document.querySelector<HTMLElement>('[data-airspace-safe="undo-progress-top-center"]');
    expect(card).not.toBeNull();
    expect(host.contains(card)).toBe(false);
    expect(card?.parentElement).toBe(document.body);

    await act(async () => {
      d.resolve();
      await d.promise;
    });
    await act(async () => {
      root.unmount();
    });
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
  });
});

describe('UndoConfirmDialog 回退信任信息', () => {
  it('★ 透出 stale/unknown/skipped/sharedTurn，且确认按钮不被提示阻断', async () => {
    const preview: UndoPreview = {
      files: [
        { path: '/w/stale.ts', name: 'stale.ts', adds: 1, dels: 1, status: 'modified', sessions: 1 },
        { path: '/w/unknown.ts', name: 'unknown.ts', adds: 2, dels: 0, status: 'modified', sessions: 1 },
      ],
      unattributed: 0,
      stale: ['/w/stale.ts'],
      unknown: ['/w/unknown.ts'],
      skipped: { '/w/skip.ts': 'external-after-claim' },
      sharedTurn: true,
    };
    const { container, root } = await mountDialog(
      <UndoConfirmDialog preview={preview} onConfirm={async () => undefined} onClose={() => undefined} />,
    );

    const text = container.textContent ?? '';
    expect(text).toContain('外部已改');
    expect(text).toContain('无法校验');
    expect(text).toContain('不会回退的文件（1）');
    expect(text).toContain('回合外被外部改写');
    expect(text).toContain('该提问属于进行中的回合');

    // 只提示、不阻断：确认按钮仍可点。
    const confirmBtn = button(container, '确认回退');
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });

  it('★ files 为空但 skipped 非空时仍需渲染跳过原因', async () => {
    const preview: UndoPreview = {
      files: [],
      unattributed: 0,
      skipped: { '/w/skip.ts': 'git-invisible' },
    };
    const { container, root } = await mountDialog(
      <UndoConfirmDialog preview={preview} onConfirm={async () => undefined} onClose={() => undefined} />,
    );

    const text = container.textContent ?? '';
    // 全部变更被跳过时不得再声称「没有代码变更」——文案必须与下方跳过清单一致。
    // 退化实现（沿用 undoConfirmNoFiles）必红。
    expect(text).toContain('该提问之后的变更均不会被回退');
    expect(text).not.toContain('该提问之后没有代码变更');
    // 退化实现（只在非空 files 分支渲染 skipped）必红。
    expect(text).toContain('不会回退的文件（1）');
    expect(text).toContain('影子 Git 不可见');
    // 跳过行必须能取回全路径（同名基名 + 单段父目录在深路径下无法区分）。
    // 项目规范禁止新增原生 title，走 <Tip>；退化实现（无 tooltip）必红。
    const skipRow = Array.from(container.querySelectorAll('div'))
      .filter((d) => d.textContent?.includes('skip.ts') && d.textContent?.includes('影子 Git 不可见'))
      .at(-1);
    expect(skipRow).toBeTruthy();
    expect(skipRow?.querySelector('[title]')).toBeNull();
    const tipTrigger = skipRow?.querySelector('span');
    expect(tipTrigger).toBeTruthy();
    await act(async () => {
      tipTrigger!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 450));
    });
    const tooltip = document.body.querySelector('[role="tooltip"]');
    expect(tooltip?.textContent).toContain('/w/skip.ts');

    await act(async () => {
      root.unmount();
    });
  });

  it('★ 30 条 skipped 位于滚动容器内，确认按钮在滚动容器外且可点', async () => {
    const skipped: Record<string, 'git-invisible'> = {};
    for (let i = 0; i < 30; i += 1) skipped[`/w/skip-${i}.ts`] = 'git-invisible';
    const preview: UndoPreview = { files: [], unattributed: 0, skipped };
    const { container, root } = await mountDialog(
      <UndoConfirmDialog preview={preview} onConfirm={async () => undefined} onClose={() => undefined} />,
    );

    const scroll = container.querySelector('[data-testid="undo-dialog-scroll"]') as HTMLElement | null;
    expect(scroll).not.toBeNull();
    expect(scroll?.textContent).toContain('skip-29.ts');
    // 无界静态块会把按钮顶出视口：按钮必须在滚动容器之外。
    const confirmBtn = button(container, '确认回退');
    expect(scroll?.contains(confirmBtn)).toBe(false);
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      root.unmount();
    });
  });
});
