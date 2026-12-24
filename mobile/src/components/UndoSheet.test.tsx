/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { UndoSheet } from './UndoSheet';
import type { RemoteUndoPreview } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

describe('UndoSheet 移动端回退确认抽屉', () => {
  it('展示受影响文件列表与回退确认流程', async () => {
    useI18nStore.getState().setLocale('zh');
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const preview: RemoteUndoPreview = {
      files: [
        {
          path: 'src/main/index.ts',
          name: 'index.ts',
          adds: 12,
          dels: 3,
          status: 'modified',
          sessions: 1,
        },
      ],
      unattributed: 0,
    };

    await act(async () => {
      root.render(
        <UndoSheet
          open={true}
          promptText="测试提问"
          preview={preview}
          onConfirm={onConfirm}
          onClose={onClose}
        />,
      );
    });

    expect(document.body.textContent).toContain('index.ts');
    expect(document.body.textContent).toContain('+12');
    expect(document.body.textContent).toContain('−3');

    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认回退'),
    );
    expect(confirmBtn).toBeTruthy();

    await act(async () => {
      confirmBtn?.click();
    });

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
    host.remove();
  });

  it('★ 透出 stale/unknown/skipped/sharedTurn，且确认按钮不被提示阻断', async () => {
    useI18nStore.getState().setLocale('zh');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const preview: RemoteUndoPreview = {
      files: [
        { path: 'C:\\w\\stale.ts', name: 'stale.ts', adds: 1, dels: 1, status: 'modified', sessions: 1 },
        { path: 'C:\\w\\unknown.ts', name: 'unknown.ts', adds: 0, dels: 2, status: 'modified', sessions: 1 },
      ],
      unattributed: 0,
      stale: ['C:\\w\\stale.ts'],
      unknown: ['C:\\w\\unknown.ts'],
      skipped: { 'C:\\w\\skip.ts': 'merge-conflict' },
      sharedTurn: true,
    };

    await act(async () => {
      root.render(
        <UndoSheet
          open={true}
          promptText="测试提问"
          preview={preview}
          onConfirm={vi.fn().mockResolvedValue(undefined)}
          onClose={vi.fn()}
        />,
      );
    });

    const text = document.body.textContent ?? '';
    expect(text).toContain('外部已改');
    expect(text).toContain('无法校验');
    expect(text).toContain('不会回退的文件（1）');
    expect(text).toContain('三方合并冲突');
    expect(text).toContain('该提问属于进行中的回合');

    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认回退'),
    ) as HTMLButtonElement | undefined;
    expect(confirmBtn).toBeTruthy();
    expect(confirmBtn?.disabled).toBe(false);

    await act(async () => root.unmount());
    host.remove();
  });

  it('★ files 为空但 skipped 非空时仍渲染跳过区块', async () => {
    useI18nStore.getState().setLocale('zh');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const preview: RemoteUndoPreview = {
      files: [],
      unattributed: 0,
      skipped: { 'C:\\w\\skip.ts': 'git-invisible' },
    };

    await act(async () => {
      root.render(
        <UndoSheet open={true} preview={preview} onConfirm={vi.fn().mockResolvedValue(undefined)} onClose={vi.fn()} />,
      );
    });

    const text = document.body.textContent ?? '';
    // 全部变更被跳过时不得再声称「无代码变更」——文案必须与下方跳过清单一致。
    // 退化实现（沿用 undoConfirmNoFiles）必红。
    expect(text).toContain('此提问之后的变更均不会被回退');
    expect(text).not.toContain('此提问之后无代码变更');
    // 退化实现（只在非空 files 分支渲染 skipped）必红。
    expect(text).toContain('不会回退的文件（1）');
    expect(text).toContain('影子 Git 不可见');
    // 无文件会被回退时主按钮不得再承诺「并撤销变更」（与同屏「均不会被回退」矛盾）。
    // 退化实现（固定渲染 undoConfirmBtn）必红。
    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '确认回退',
    );
    expect(confirmBtn).toBeTruthy();
    expect(document.body.textContent).not.toContain('确认回退并撤销变更');

    await act(async () => root.unmount());
    host.remove();
  });

  it('畸形 skipped（非对象 / Windows 反斜杠键）不崩溃且只显示 basename', async () => {
    useI18nStore.getState().setLocale('zh');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    // 1) skipped 非对象：忽略而不是抛 TypeError。
    await act(async () => {
      root.render(
        <UndoSheet
          open={true}
          preview={{ files: [], unattributed: 0, skipped: [] } as unknown as RemoteUndoPreview}
          onConfirm={vi.fn().mockResolvedValue(undefined)}
          onClose={vi.fn()}
        />,
      );
    });
    expect(document.body.textContent).not.toContain('不会回退的文件');

    // 2) Windows 反斜杠键：显示基名，不得整串路径。
    const raw = 'C:\\work\\dir\\skip.ts';
    await act(async () => {
      root.render(
        <UndoSheet
          open={true}
          preview={{ files: [], unattributed: 0, skipped: { [raw]: 'suspect-only' } }}
          onConfirm={vi.fn().mockResolvedValue(undefined)}
          onClose={vi.fn()}
        />,
      );
    });
    const text = document.body.textContent ?? '';
    expect(text).toContain('skip.ts');
    expect(text).toContain('疑似归属');
    expect(text).not.toContain(raw);

    await act(async () => root.unmount());
    host.remove();
  });

  it('超长 skipped 文件名具备裁剪与换行防溢出保护', async () => {
    useI18nStore.getState().setLocale('zh');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const longName = 'scope-session-8d8e2967-cb12-4de6-b3c8-83842dd8ffbb.json';
    const raw = `/repo/.dev/${longName}`;
    await act(async () => {
      root.render(
        <UndoSheet
          open={true}
          preview={{ files: [], unattributed: 0, skipped: { [raw]: 'git-invisible' } }}
          onConfirm={vi.fn().mockResolvedValue(undefined)}
          onClose={vi.fn()}
        />,
      );
    });

    const baseSpan = Array.from(document.body.querySelectorAll('span')).find(
      (s) => s.textContent === longName,
    );
    expect(baseSpan).toBeTruthy();
    expect(baseSpan?.className).toContain('max-w-full');
    expect(baseSpan?.className).toContain('truncate');

    const pathWrap = baseSpan?.parentElement;
    expect(pathWrap?.className).toContain('overflow-hidden');
    expect(pathWrap?.className).toContain('max-w-full');

    const row = pathWrap?.parentElement;
    expect(row?.className).toContain('flex-wrap');

    const reasonSpan = row?.lastElementChild;
    expect(reasonSpan?.textContent).toBe('影子 Git 不可见');
    expect(reasonSpan?.className).toContain('max-w-full');
    expect(reasonSpan?.className).toContain('break-words');

    await act(async () => root.unmount());
    host.remove();
  });

  it('畸形 preview（{}，旧桌面 null→{} 改写残骸）按无快照渲染、不崩溃', async () => {
    useI18nStore.getState().setLocale('zh');
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const errors: unknown[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      if (args[0] instanceof Error) errors.push(args[0]);
    };
    try {
      await act(async () => {
        root.render(
          <UndoSheet
            open={true}
            promptText="测试提问"
            preview={{} as RemoteUndoPreview}
            onConfirm={vi.fn().mockResolvedValue(undefined)}
            onClose={vi.fn()}
          />,
        );
      });
      // 降级为「无快照」分支（仅消息级回退文案），不抛 TypeError
      expect(document.body.textContent).toContain('未找到此提问的代码快照');
      expect(errors).toEqual([]);
    } finally {
      console.error = origError;
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
