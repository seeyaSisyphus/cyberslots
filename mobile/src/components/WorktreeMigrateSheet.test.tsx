/**
 * @vitest-environment jsdom
 *
 * WorktreeMigrateSheet 抽屉组件单测：
 *  - Hug Content 自然包裹（无 min-h-[30vh] 硬编码最小高度）、无 border-b/border-t 硬线、
 *    shrink-0 钉底双按钮、彻底无「携带改动」勾选框、禁遮罩关闭（dismissable=false）；
 *  - 预检展示基准分支与条件提示（sourceDirtyCount / rehomeTrimsContext），不可用态展示对应原因并禁点；
 *  - 非法分支名实时拦截（禁用提交钮 + 行内字段报错），不发 RPC；
 *  - WORKTREE_BRANCH_EXISTS 服务端错误精准映射为行内字段错误，改写输入后清除；
 *  - 成功提交：空串省略 branchName、自定义分支名自动 trim、在途展示 BrandSpinner 并禁按钮、完成后调用 onSuccess。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import WorktreeMigrateSheet from './WorktreeMigrateSheet';
import type { RemoteWorktreeBranchResult } from '../rpc/protocol';
import { useI18nStore } from '../i18n';
import { client } from '../store/remoteStore';

const SID = 'sess-isolate-1';

function makePrecheck(patch: Partial<WorktreeIsolatePrecheck> = {}): WorktreeIsolatePrecheck {
  return {
    eligible: true,
    changedCount: 0,
    nonGitFolders: [],
    baseBranches: ['main'],
    sourceDirtyCount: 0,
    ...patch,
  };
}

function makeSummary(branch = 'cs/1127-a3f9'): RemoteWorktreeBranchResult['session'] {
  return {
    id: 'sess-isolated-new',
    engine: 'codex',
    title: '新隔离会话',
    cwd: '/tmp/wt',
    worktreeBranch: branch,
    status: 'idle',
    chatMode: 'work',
    updatedAt: Date.now(),
  } as RemoteWorktreeBranchResult['session'];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('WorktreeMigrateSheet 抽屉', () => {
  let host: HTMLDivElement;
  let root: Root | null;
  let callSpy: ReturnType<typeof vi.spyOn>;
  let onClose: ReturnType<typeof vi.fn>;
  let onSuccess: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
    onClose = vi.fn();
    onSuccess = vi.fn();
    callSpy = vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'worktree.isolatePrecheck') return makePrecheck();
      if (method === 'worktree.branchToWorktree') {
        return { session: makeSummary(), warnings: [] } satisfies RemoteWorktreeBranchResult;
      }
      return {};
    });
    callSpy.mockClear();
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      await act(async () => {
        r.unmount();
      });
    }
    host.remove();
    vi.restoreAllMocks();
  });

  async function mount(props: Partial<Parameters<typeof WorktreeMigrateSheet>[0]> = {}): Promise<void> {
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <WorktreeMigrateSheet
          open
          sessionId={SID}
          onClose={onClose as () => void}
          onSuccess={onSuccess as (r: RemoteWorktreeBranchResult) => void}
          {...props}
        />,
      );
    });
  }

  async function typeBranch(value: string): Promise<void> {
    const input = host.querySelector('input') as HTMLInputElement | null;
    expect(input).not.toBeNull();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    setter.call(input, value);
    await act(async () => {
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  function btnByText(text: string): HTMLButtonElement | undefined {
    return Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.includes(text));
  }

  it('Hug Content 无最小高度硬编码、无 border-b/t 硬线、钉底双按钮、彻底无「携带改动」勾选框', async () => {
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') {
        return makePrecheck({
          baseBranches: ['main'],
          sourceDirtyCount: 2,
          externalChangedCount: 2,
          rehomeTrimsContext: true,
        });
      }
      return {};
    });

    await mount();

    const html = host.innerHTML;
    expect(html).not.toMatch(/min-h-\[\d/);
    expect(html).not.toContain('border-b');
    expect(host.querySelector('input[type="checkbox"]')).toBeNull();
    expect(host.querySelector('[role="checkbox"]')).toBeNull();
    expect(host.textContent).not.toMatch(/携带|carry/i);

    // 基准分支提示与条件提示行均完整呈现
    expect(host.textContent).toContain('基于当前分支 main');
    expect(host.textContent).toContain('源目录当前有 2 处未提交改动');
    expect(host.textContent).toContain('本会话另有 2 个工作区外文件改动，不受隔离区影响。');
    expect(host.textContent).toContain('摘要窗口交接上下文');

    // 钉底双按钮位于卡片直接子节点 shrink-0 容器中，不在 scroll-body 里
    const cancelBtn = btnByText('取消');
    const runBtn = btnByText('创建并切换');
    expect(cancelBtn).toBeDefined();
    expect(runBtn).toBeDefined();
    expect(cancelBtn?.parentElement?.className).toContain('shrink-0');
    expect(cancelBtn?.parentElement?.className).not.toContain('overflow-y-auto');

    // 禁止点击遮罩误触关闭（dismissable=false）
    const overlay = host.firstElementChild as HTMLElement;
    await act(async () => {
      overlay.click();
    });
    expect(onClose).not.toHaveBeenCalled();

    // 显式点击取消关闭
    await act(async () => {
      cancelBtn!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('非法分支名实时拦截禁用提交并渲染行内报错，改合法后立即解除', async () => {
    await mount();

    const runBtn = btnByText('创建并切换')!;
    expect(runBtn.disabled).toBe(false);

    await typeBranch('bad branch');
    expect(runBtn.disabled).toBe(true);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('不能包含空白字符');

    await act(async () => {
      runBtn.click();
    });
    expect(callSpy).not.toHaveBeenCalledWith('worktree.branchToWorktree', expect.anything(), expect.anything());

    await typeBranch('feat/clean-name');
    expect(runBtn.disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('WORKTREE_BRANCH_EXISTS 映射为分支字段错误并保持抽屉打开，修改输入即清除', async () => {
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') return makePrecheck();
      if (method === 'worktree.branchToWorktree') {
        throw new Error('WORKTREE_BRANCH_EXISTS: feat/taken');
      }
      return {};
    });

    await mount();
    await typeBranch('feat/taken');

    await act(async () => {
      btnByText('创建并切换')!.click();
      await Promise.resolve();
    });

    expect(onSuccess).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('分支「feat/taken」已存在');

    await typeBranch('feat/other');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it('不可用 precheck 时展示对应原因并禁用提交按钮', async () => {
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') {
        return makePrecheck({ eligible: false, reason: 'has-changes', changedCount: 3 });
      }
      return {};
    });

    await mount();

    expect(host.textContent).toContain('本会话有 3 个未提交的文件改动');
    expect(btnByText('创建并切换')?.disabled).toBe(true);
    expect((host.querySelector('input') as HTMLInputElement).disabled).toBe(true);
  });

  it('externalChangedCount 为 0 或省略时不渲染工作区外提示', async () => {
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') return makePrecheck({ externalChangedCount: 0 });
      return {};
    });

    await mount();

    expect(host.textContent).not.toContain('工作区外文件改动');
  });

  it('提交成功：在途显示 BrandSpinner 并禁用关闭与按钮，完成后调用 onSuccess', async () => {
    const d = deferred<RemoteWorktreeBranchResult>();
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') return makePrecheck();
      if (method === 'worktree.branchToWorktree') return d.promise;
      return {};
    });

    await mount();
    await typeBranch('  feat/custom  ');

    await act(async () => {
      btnByText('创建并切换')!.click();
    });

    expect(callSpy).toHaveBeenCalledWith(
      'worktree.branchToWorktree',
      { sessionId: SID, branchName: 'feat/custom' },
      60_000,
    );
    expect(host.textContent).toContain('正在创建隔离区…');
    expect(host.querySelector('svg[aria-label="loading"]')).not.toBeNull();
    expect(btnByText('取消')?.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.disabled).toBe(true);

    // 提交在途时点 X 不可关闭
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="关闭"]')?.click();
    });
    expect(onClose).not.toHaveBeenCalled();

    const result: RemoteWorktreeBranchResult = { session: makeSummary('feat/custom'), warnings: [] };
    await act(async () => {
      d.resolve(result);
      await Promise.resolve();
    });

    expect(onSuccess).toHaveBeenCalledWith(result);
  });

  it('留空分支名提交时省略 branchName 字段', async () => {
    const result: RemoteWorktreeBranchResult = { session: makeSummary('cs/auto-1'), warnings: [] };
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') return makePrecheck();
      if (method === 'worktree.branchToWorktree') return result;
      return {};
    });

    await mount();
    await act(async () => {
      btnByText('创建并切换')!.click();
      await Promise.resolve();
    });

    const branchCall = callSpy.mock.calls.find(([m]: unknown[]) => m === 'worktree.branchToWorktree');
    expect(branchCall).toBeDefined();
    expect(branchCall![1]).toEqual({ sessionId: SID });
    expect('branchName' in (branchCall![1] as Record<string, unknown>)).toBe(false);
    expect(onSuccess).toHaveBeenCalledWith(result);
  });

  it('WORKTREE_INVALID_BRANCH 对已知错误码转中文 i18n，对未知英文机器码回落统一中文提示且不泄漏英文', async () => {
    let errText = 'WORKTREE_INVALID_BRANCH:invalid-char';
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') return makePrecheck();
      if (method === 'worktree.branchToWorktree') throw new Error(errText);
      return {};
    });

    await mount();
    await typeBranch('feat/test');

    await act(async () => {
      btnByText('创建并切换')!.click();
      await Promise.resolve();
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('分支名包含 Git 不允许的特殊字符');

    errText = 'WORKTREE_INVALID_BRANCH:RAW_MACHINE_DETAIL';
    await act(async () => {
      btnByText('创建并切换')!.click();
      await Promise.resolve();
    });
    const fallbackAlert = host.querySelector('[role="alert"]')?.textContent ?? '';
    expect(fallbackAlert).toBe('分支名不符合 Git 规范');
    expect(fallbackAlert).not.toContain('RAW_MACHINE_DETAIL');
    expect(fallbackAlert).not.toContain('WORKTREE_INVALID_BRANCH');
  });

  it('precheck 失败展示 rounded-2xl 错误条与重试按钮，点击重试重新拉取并恢复', async () => {
    let attempt = 0;
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') {
        attempt += 1;
        if (attempt === 1) throw new Error('network down');
        return makePrecheck({ baseBranches: ['', 'release/v1'] });
      }
      return {};
    });

    await mount();
    const errBox = host.querySelector('[role="alert"]');
    expect(errBox?.className).toContain('rounded-2xl');
    expect(errBox?.textContent).toContain('network down');

    const retryBtn = btnByText('重试');
    expect(retryBtn).toBeDefined();

    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
    });

    expect(attempt).toBe(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain('基于当前分支 release/v1');
    expect(host.textContent).not.toContain(' / release/v1');
  });

  it('通用提交失败以 worktreeIsolateFailed 模板包住错误且容器使用 rounded-2xl；带 initialPrecheck 不闪加载条', async () => {
    const precheckDeferred = deferred<WorktreeIsolatePrecheck>();
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') return precheckDeferred.promise;
      if (method === 'worktree.branchToWorktree') throw new Error('disk full');
      return {};
    });

    await mount({ initialPrecheck: makePrecheck({ baseBranches: ['main'] }) });
    expect(host.textContent).not.toContain('正在检查隔离条件…');

    await act(async () => {
      precheckDeferred.resolve(makePrecheck({ baseBranches: ['main'] }));
      await Promise.resolve();
    });

    await act(async () => {
      btnByText('创建并切换')!.click();
      await Promise.resolve();
    });

    const alert = host.querySelector('[role="alert"]');
    expect(alert?.className).toContain('rounded-2xl');
    expect(alert?.textContent).toBe('创建隔离会话失败：disk full');
  });

  it('IME 输入法组合态按 Enter 不误触提交，非组合态按 Enter 才提交', async () => {
    await mount();
    const input = host.querySelector('input')!;

    await act(async () => {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
      Object.defineProperty(ev, 'isComposing', { value: true });
      input.dispatchEvent(ev);
      await Promise.resolve();
    });
    expect(callSpy).not.toHaveBeenCalledWith('worktree.branchToWorktree', expect.anything(), expect.anything());

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await Promise.resolve();
    });
    expect(callSpy).toHaveBeenCalledWith('worktree.branchToWorktree', { sessionId: SID }, 60_000);
  });

  it('v3.1：multiRootBlockKind=source-dirty 展示精确计数、隐藏矛盾提示并配重试按钮；session-changed 无重试按钮', async () => {
    let precheckCall = 0;
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') {
        precheckCall += 1;
        if (precheckCall === 1) {
          return makePrecheck({
            eligible: false,
            reason: 'multi-root-unverifiable',
            multiRootBlockKind: 'source-dirty',
            changedCount: 3,
            sourceDirtyCount: 3,
            externalChangedCount: 1,
            rootCount: 2,
          });
        }
        return makePrecheck({
          eligible: false,
          reason: 'multi-root-unverifiable',
          multiRootBlockKind: 'session-changed',
          changedCount: 1,
          sourceDirtyCount: 0,
          rootCount: 2,
        });
      }
      return {};
    });

    await mount();
    expect(host.textContent).toContain('多目录工作区源目录当前有 3 处未提交改动');
    expect(host.textContent).not.toContain('不会带入隔离区');
    expect(host.textContent).not.toContain('工作区外文件改动');

    const retryBtn = btnByText('重试');
    expect(retryBtn).toBeDefined();
    await act(async () => {
      retryBtn!.click();
      await Promise.resolve();
    });

    expect(host.textContent).toContain('本多目录对话已有工作区内文件改动记录');
    expect(btnByText('重试')).toBeUndefined();
  });

  it('v3.1：submitResidues 单次渲染残留提示且不泄漏 [WORKTREE_RESIDUES] 标记', async () => {
    callSpy.mockImplementation(async (method: string) => {
      if (method === 'worktree.isolatePrecheck') return makePrecheck();
      if (method === 'worktree.branchToWorktree') {
        throw new Error(
          'WORKTREE_SOURCE_DIRTY: /repo-b (1)\n[WORKTREE_RESIDUES]\n/wt/a (feat/x) [remove-checkout]',
        );
      }
      return {};
    });

    await mount();
    await act(async () => {
      btnByText('创建并切换')!.click();
      await Promise.resolve();
    });
    await act(async () => {});

    const text = host.textContent ?? '';
    expect(text).toContain('源目录在创建期间出现未提交改动或分支漂移（/repo-b (1)）');
    expect(text).toContain('设置 → Worktree 隔离');
    expect(text).toContain('/wt/a (feat/x) [remove-checkout]');
    expect(text).not.toContain('[WORKTREE_RESIDUES]');
    expect(text.split('/wt/a')).toHaveLength(2);

    // R2 Minor #1：编辑分支名清除 submitError 后，残留提示仍必须保持可见。
    await typeBranch('feat/retry-after-residue');
    const afterEditText = host.textContent ?? '';
    expect(afterEditText).not.toContain('创建隔离会话失败');
    expect(afterEditText).toContain('设置 → Worktree 隔离');
    expect(afterEditText).toContain('/wt/a (feat/x) [remove-checkout]');
  });
});
