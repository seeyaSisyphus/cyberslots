// @vitest-environment jsdom
/**
 * 手机端「已打开文件在磁盘上被删除」的失效契约（与桌面 FilePreview.deleted.test.tsx 同源）。
 *
 * 两个最要命的点：
 *  1. **脏草稿绝不自动丢** —— 探针确认删除后，有未保存改动只进 orphan 态（横幅），
 *     绝不自动关闭；
 *  2. **「放弃并关闭」要真的丢掉** —— 组件卸载时会跑 persistSnapshot 把脏草稿写回
 *     模块级快照表；若不先把 editing/draft 的 ref 同步置空再关，刚被用户丢弃的
 *     草稿会**原地复活**（本文件第二组用例即该缺陷的回归锚点）。
 */

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FilePreviewView } from './FilePreviewView';
import { client, useRemoteStore } from '../../store/remoteStore';
import { useI18nStore } from '../../i18n';
import { useThemeStore } from '../../theme';
import type { PublicSettings } from '../../rpc/protocol';

const DOC = 'line one\nline two\n';

/** 探针入参（RPC 的 params 形状）：只用到 path。 */
const paramPath = (params: unknown): string | undefined =>
  typeof params === 'object' && params !== null ? (params as { path?: string }).path : undefined;

/** 每例固定：磁盘上有 x/a.ts，内容 DOC。over 的值可为常量或 (params) => 结果。 */
function stubClient(over: Record<string, unknown> = {}): void {
  vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown) => {
    if (method in over) {
      const v = over[method];
      return typeof v === 'function' ? (v as (p?: unknown) => unknown)(params) : v;
    }
    if (method === 'fs.read') return { path: 'x/a.ts', text: DOC, truncated: false, ext: 'ts', size: DOC.length };
    if (method === 'fs.gitBase') return { base: null, status: '' };
    return {};
  });
}

/** 「文件已删除、但工作区根仍在」——探针的正确输入形状。
 *  根也没了会被判成网络盘掉线而保守不动（与桌面同源判据），故必须按路径区分。 */
const DELETED_FILE_EXISTS = (params?: unknown): { exists: boolean } => ({
  exists: paramPath(params) !== 'x/a.ts',
});

function resetStores(): void {
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({ settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings });
  useThemeStore.setState({ themeMode: 'light', effectiveTheme: 'light' });
}

async function mount(onRequestClose?: () => void): Promise<{ host: HTMLDivElement; unmount: () => Promise<void> }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      <FilePreviewView sessionId="s-del" path="x/a.ts" root="x" refreshKey={1} onRequestClose={onRequestClose} />,
    );
  });
  await act(async () => {});
  return {
    host,
    unmount: async () => {
      await act(async () => root.unmount());
      host.remove();
    },
  };
}

/** 点「编辑」进入编辑态，再往 textarea 里写脏内容。 */
async function makeDirty(host: HTMLDivElement, text: string): Promise<void> {
  const editBtn = Array.from(host.querySelectorAll('button')).find((b) => b.getAttribute('aria-label') === '编辑');
  expect(editBtn, '应能进入编辑态').toBeTruthy();
  await act(async () => {
    editBtn!.click();
  });
  const ta = host.querySelector('textarea');
  expect(ta, '编辑态应有 textarea').toBeTruthy();
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(ta, text);
    ta!.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetStores();
});

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('手机端 FilePreviewView —— 文件被删除后的失效', () => {
  it('干净预览 + 确认已删除 → 请求父层关闭（并清快照）', async () => {
    const onRequestClose = vi.fn();
    // 读盘失败 + 探针确认文件不在（root 仍在）→ 干净预览应请求父层关闭。
    stubClient({
      'fs.exists': DELETED_FILE_EXISTS,
      'fs.read': () => Promise.reject(new Error('ENOENT')),
    });
    const m = await mount(onRequestClose);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(onRequestClose).toHaveBeenCalled();
    await m.unmount();
  });

  it('文件与 root 同时探不到（网络盘掉线）→ 保守不动，不关闭', async () => {
    const onRequestClose = vi.fn();
    stubClient({
      'fs.exists': { exists: false }, // 连 root 也 false
      'fs.read': () => Promise.reject(new Error('ENOENT')),
    });
    const m = await mount(onRequestClose);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expect(onRequestClose).not.toHaveBeenCalled();
    await m.unmount();
  });
});

describe('手机端 FilePreviewView —— orphan 态的放弃与关闭', () => {
  it('orphan 脏草稿点「放弃并关闭」→ 卸载后草稿不复活（回归：卸载快照写回）', async () => {
    // ---- 第一程：造出脏草稿并让它落进模块级快照表（卸载时写）----
    stubClient();
    const first = await mount();
    await makeDirty(first.host, 'DIRTY-DRAFT-SHOULD-NOT-SURVIVE');
    await first.unmount(); // persistSnapshot 写入快照

    // ---- 第二程：文件已被删除 → 恢复脏草稿并进 orphan 态 ----
    stubClient({
      'fs.exists': DELETED_FILE_EXISTS,
      'fs.read': () => Promise.reject(new Error('ENOENT')),
    });
    const onRequestClose = vi.fn();
    const second = await mount(onRequestClose);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    // 脏 → 不自动关；显示删除横幅。
    expect(onRequestClose).not.toHaveBeenCalled();
    expect(second.host.textContent).toContain('已从磁盘删除');

    // 点「放弃并关闭」
    const discardBtn = Array.from(second.host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('放弃并关闭'),
    );
    expect(discardBtn).toBeTruthy();
    await act(async () => {
      discardBtn!.click();
    });
    expect(onRequestClose).toHaveBeenCalled();
    await second.unmount();

    // ---- 第三程：文件重建后重新打开 → 被放弃的草稿**不得**复活 ----
    stubClient();
    const third = await mount();
    expect(third.host.textContent).not.toContain('DIRTY-DRAFT-SHOULD-NOT-SURVIVE');
    await third.unmount();
  });
});

describe('手机端 FilePreviewView —— 工作区外文件的可读错误', () => {
  it('显示真实绝对路径与安全原因，不泄露占位符或机器码', async () => {
    stubClient({
      'fs.read': () => Promise.reject(new Error('path_outside_workspace')),
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <FilePreviewView
            sessionId="s-outside"
            path="/tmp/analysis.md"
            root="/home/user/project"
            refreshKey={1}
          />,
        );
      });
      await act(async () => {});
      expect(host.textContent).toContain('不在当前对话的工作区内');
      expect(host.textContent).toContain('/tmp/analysis.md');
      expect(host.textContent).not.toContain('{path}');
      expect(host.textContent).not.toContain('path_outside_workspace');
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
