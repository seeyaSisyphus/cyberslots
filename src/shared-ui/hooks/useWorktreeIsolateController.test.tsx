/**
 * @vitest-environment jsdom
 */
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';
import {
  useWorktreeIsolateController,
  type UseWorktreeIsolateControllerOptions,
} from './useWorktreeIsolateController';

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Api = ReturnType<typeof useWorktreeIsolateController<{ id: string }>>;

function Harness(
  props: Partial<UseWorktreeIsolateControllerOptions<{ id: string }>> & { onReady: (api: Api) => void },
) {
  const { onReady, ...rest } = props;
  const api = useWorktreeIsolateController({
    open: true,
    sessionId: 's1',
    loadPrecheck: async () => makePrecheck(),
    submitBranch: async () => ({ id: 'new-1' }),
    ...rest,
  });
  useEffect(() => {
    onReady(api);
  });
  return null;
}

const flush = () =>
  act(async () => {
    await Promise.resolve();
  });

describe('useWorktreeIsolateController', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('open 为 false 时不请求；false→true 自动拉取 precheck 并随 sessionId 切换重置状态', async () => {
    const loadPrecheck = vi
      .fn<(sid: string) => Promise<WorktreeIsolatePrecheck>>()
      .mockResolvedValueOnce(makePrecheck({ baseBranches: ['main'] }))
      .mockResolvedValueOnce(makePrecheck({ eligible: false, reason: 'has-changes', changedCount: 3 }));
    let api!: Api;

    await act(async () => {
      root.render(<Harness open={false} sessionId="s1" loadPrecheck={loadPrecheck} onReady={(a) => (api = a)} />);
    });
    expect(loadPrecheck).not.toHaveBeenCalled();
    expect(api.loadingPrecheck).toBe(false);
    expect(api.canSubmit).toBe(false);

    await act(async () => {
      root.render(<Harness open={true} sessionId="s1" loadPrecheck={loadPrecheck} onReady={(a) => (api = a)} />);
    });
    expect(loadPrecheck).toHaveBeenCalledWith('s1');
    expect(api.precheck?.baseBranches).toEqual(['main']);
    expect(api.canSubmit).toBe(true);

    act(() => {
      api.setBranchName('feat/dirty');
    });
    expect(api.branchName).toBe('feat/dirty');

    await act(async () => {
      root.render(<Harness open={true} sessionId="s2" loadPrecheck={loadPrecheck} onReady={(a) => (api = a)} />);
    });
    expect(loadPrecheck).toHaveBeenCalledWith('s2');
    expect(api.branchName).toBe('');
    expect(api.precheck?.eligible).toBe(false);
    expect(api.precheck?.reason).toBe('has-changes');
    expect(api.canSubmit).toBe(false);
  });

  it('陈旧 nonce 守卫：切会话或手动 reloadPrecheck 时丢弃迟到响应', async () => {
    const d1 = deferred<WorktreeIsolatePrecheck>();
    const d2 = deferred<WorktreeIsolatePrecheck>();
    const d3 = deferred<WorktreeIsolatePrecheck>();
    const loadPrecheck = vi
      .fn<(sid: string) => Promise<WorktreeIsolatePrecheck>>()
      .mockReturnValueOnce(d1.promise)
      .mockReturnValueOnce(d2.promise)
      .mockReturnValueOnce(d3.promise);
    let api!: Api;

    await act(async () => {
      root.render(<Harness open={true} sessionId="s1" loadPrecheck={loadPrecheck} onReady={(a) => (api = a)} />);
    });
    expect(api.loadingPrecheck).toBe(true);

    await act(async () => {
      root.render(<Harness open={true} sessionId="s2" loadPrecheck={loadPrecheck} onReady={(a) => (api = a)} />);
    });

    // s1 迟到响应到达，必须被丢弃
    await act(async () => {
      d1.resolve(makePrecheck({ baseBranches: ['stale-s1'] }));
      await Promise.resolve();
    });
    expect(api.precheck).toBeNull();
    expect(api.loadingPrecheck).toBe(true);

    // s2 正常响应到达
    await act(async () => {
      d2.resolve(makePrecheck({ baseBranches: ['fresh-s2'] }));
      await Promise.resolve();
    });
    expect(api.precheck?.baseBranches).toEqual(['fresh-s2']);
    expect(api.loadingPrecheck).toBe(false);

    // reloadPrecheck 再触发一次，若被关闭则迟到回包也忽略
    act(() => {
      api.reloadPrecheck();
    });
    expect(api.loadingPrecheck).toBe(true);

    await act(async () => {
      root.render(<Harness open={false} sessionId="s2" loadPrecheck={loadPrecheck} onReady={(a) => (api = a)} />);
    });
    await act(async () => {
      d3.resolve(makePrecheck({ baseBranches: ['after-close'] }));
      await Promise.resolve();
    });
    expect(api.precheck?.baseBranches).toEqual(['fresh-s2']);
    expect(api.loadingPrecheck).toBe(false);
  });

  it('precheck 加载失败清掉旧 precheck 并暴露 precheckError，reloadPrecheck 可恢复', async () => {
    const loadPrecheck = vi
      .fn<(sid: string) => Promise<WorktreeIsolatePrecheck>>()
      .mockRejectedValueOnce(new Error("Error invoking remote method 'worktree:isolate-precheck': Error: boom"))
      .mockResolvedValueOnce(makePrecheck({ baseBranches: ['recovered'] }));
    let api!: Api;

    await act(async () => {
      root.render(
        <Harness
          open={true}
          sessionId="s1"
          initialPrecheck={makePrecheck()}
          loadPrecheck={loadPrecheck}
          onReady={(a) => (api = a)}
        />,
      );
    });
    expect(api.precheck).toBeNull();
    expect(api.precheckError).toBe('boom');
    expect(api.canSubmit).toBe(false);

    await act(async () => {
      api.reloadPrecheck();
      await Promise.resolve();
    });
    expect(api.precheckError).toBeNull();
    expect(api.precheck?.baseBranches).toEqual(['recovered']);
    expect(api.canSubmit).toBe(true);
  });

  it('实时非法分支名拦截，且编辑输入后立即清除错误与服务端报错', async () => {
    const submitBranch = vi.fn(async () => ({ id: 'new-1' }));
    let api!: Api;

    await act(async () => {
      root.render(<Harness open={true} sessionId="s1" submitBranch={submitBranch} onReady={(a) => (api = a)} />);
    });

    act(() => {
      api.setBranchName('bad branch');
    });
    expect(api.branchValidation).toEqual({ ok: false, code: 'whitespace' });
    expect(api.branchFieldError).toEqual({ kind: 'validation', code: 'whitespace' });
    expect(api.canSubmit).toBe(false);

    let res: { id: string } | null = null;
    await act(async () => {
      res = await api.submit();
    });
    expect(res).toBeNull();
    expect(submitBranch).not.toHaveBeenCalled();

    act(() => {
      api.setBranchName('feat/clean');
    });
    expect(api.branchValidation).toEqual({ ok: true, normalized: 'feat/clean' });
    expect(api.branchFieldError).toBeNull();
    expect(api.canSubmit).toBe(true);
  });

  it('精准归类 WORKTREE_BRANCH_EXISTS / WORKTREE_INVALID_BRANCH / generic 错误，并在修改输入时清除', async () => {
    const onError = vi.fn();
    const submitBranch = vi
      .fn<(req: { sessionId: string; branchName?: string }) => Promise<{ id: string }>>()
      .mockRejectedValueOnce(
        new Error("Error invoking remote method 'worktree:branch-to-worktree': Error: WORKTREE_BRANCH_EXISTS: feat/taken"),
      )
      .mockRejectedValueOnce(new Error('WORKTREE_INVALID_BRANCH: disallowed ref'))
      .mockRejectedValueOnce(new Error('Error: disk full'));
    let api!: Api;

    await act(async () => {
      root.render(
        <Harness
          open={true}
          sessionId="s1"
          submitBranch={submitBranch}
          onError={onError}
          onReady={(a) => (api = a)}
        />,
      );
    });

    act(() => {
      api.setBranchName('feat/taken');
    });
    await act(async () => {
      expect(await api.submit()).toBeNull();
    });
    expect(api.branchFieldError).toEqual({ kind: 'exists', branch: 'feat/taken' });
    expect(api.submitError).toBeNull();
    expect(onError).toHaveBeenCalledTimes(1);

    // 修改输入清除服务端 exists 错误
    act(() => {
      api.setBranchName('feat/other');
    });
    expect(api.branchFieldError).toBeNull();

    await act(async () => {
      expect(await api.submit()).toBeNull();
    });
    expect(api.branchFieldError).toEqual({ kind: 'invalid', message: 'disallowed ref' });
    expect(api.submitError).toBeNull();
    expect(onError).toHaveBeenCalledTimes(2);

    // 修改输入清除服务端 invalid 错误后触发 generic 错误
    act(() => {
      api.setBranchName('feat/ok');
    });
    expect(api.branchFieldError).toBeNull();

    await act(async () => {
      expect(await api.submit()).toBeNull();
    });
    expect(api.branchFieldError).toBeNull();
    expect(api.submitError).toBe('disk full');
    expect(onError).toHaveBeenCalledTimes(3);

    // 再次编辑输入清除 generic submitError
    act(() => {
      api.setBranchName('feat/retry');
    });
    expect(api.submitError).toBeNull();
  });

  it('提交并发防重、空串省略 branchName、成功回调与卸载忽略迟到回包', async () => {
    const d1 = deferred<{ id: string }>();
    const d2 = deferred<{ id: string }>();
    const onSuccess = vi.fn();
    const onError = vi.fn();
    const submitBranch = vi
      .fn<(req: { sessionId: string; branchName?: string }) => Promise<{ id: string }>>()
      .mockReturnValueOnce(d1.promise)
      .mockReturnValueOnce(d2.promise);
    let api!: Api;

    await act(async () => {
      root.render(
        <Harness
          open={true}
          sessionId="s1"
          submitBranch={submitBranch}
          onSuccess={onSuccess}
          onError={onError}
          onReady={(a) => (api = a)}
        />,
      );
    });

    // 空分支名省略 branchName 字段
    act(() => {
      api.setBranchName('   ');
    });

    let p1!: Promise<{ id: string } | null>;
    let p2!: Promise<{ id: string } | null>;
    await act(async () => {
      p1 = api.submit();
      p2 = api.submit();
    });
    expect(submitBranch).toHaveBeenCalledTimes(1);
    expect(submitBranch).toHaveBeenCalledWith({ sessionId: 's1' });
    expect(api.submitting).toBe(true);
    expect(api.canSubmit).toBe(false);
    expect(await p2).toBeNull();

    await act(async () => {
      d1.resolve({ id: 'created-1' });
      expect(await p1).toEqual({ id: 'created-1' });
    });
    expect(api.submitting).toBe(false);
    expect(onSuccess).toHaveBeenCalledWith({ id: 'created-1' });

    // 带裁剪分支名提交并在卸载后收到错误，不触发 onError
    act(() => {
      api.setBranchName('  feat/custom  ');
    });
    let p3!: Promise<{ id: string } | null>;
    await act(async () => {
      p3 = api.submit();
    });
    expect(submitBranch).toHaveBeenLastCalledWith({ sessionId: 's1', branchName: 'feat/custom' });

    await act(async () => {
      root.unmount();
    });
    d2.reject(new Error('late error after unmount'));
    await flush();
    expect(await p3).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it('P1-3：submitting 在途时调用 reloadPrecheck 直接拦截，不发请求也不污染状态', async () => {
    const loadPrecheck = vi
      .fn<(sid: string) => Promise<WorktreeIsolatePrecheck>>()
      .mockResolvedValue(makePrecheck({ baseBranches: ['main'] }));
    const submitDef = deferred<{ id: string }>();
    const submitBranch = vi.fn(() => submitDef.promise);
    let api!: Api;

    await act(async () => {
      root.render(
        <Harness
          open={true}
          sessionId="s1"
          loadPrecheck={loadPrecheck}
          submitBranch={submitBranch}
          onReady={(a) => (api = a)}
        />,
      );
    });
    expect(loadPrecheck).toHaveBeenCalledTimes(1);

    let submitPromise!: Promise<{ id: string } | null>;
    await act(async () => {
      submitPromise = api.submit();
    });
    expect(api.submitting).toBe(true);

    act(() => {
      api.reloadPrecheck();
    });
    expect(loadPrecheck).toHaveBeenCalledTimes(1);
    expect(api.loadingPrecheck).toBe(false);

    await act(async () => {
      submitDef.resolve({ id: 'created-guard' });
      await submitPromise;
    });
    expect(api.submitting).toBe(false);

    // 提交结束后恢复允许 reloadPrecheck
    await act(async () => {
      api.reloadPrecheck();
      await Promise.resolve();
    });
    expect(loadPrecheck).toHaveBeenCalledTimes(2);
  });

  it('P1-3：loadPrecheck 同步抛错时也能走 finally 复位 loadingPrecheck 并允许重试恢复', async () => {
    const loadPrecheck = vi
      .fn<(sid: string) => Promise<WorktreeIsolatePrecheck>>()
      .mockImplementationOnce(() => {
        throw new Error('sync precheck throw');
      })
      .mockResolvedValueOnce(makePrecheck({ baseBranches: ['recovered-sync'] }));
    let api!: Api;

    await act(async () => {
      root.render(
        <Harness
          open={true}
          sessionId="s1"
          loadPrecheck={loadPrecheck}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await flush();

    expect(api.loadingPrecheck).toBe(false);
    expect(api.precheck).toBeNull();
    expect(api.precheckError).toBe('sync precheck throw');
    expect(api.canSubmit).toBe(false);

    await act(async () => {
      api.reloadPrecheck();
      await Promise.resolve();
    });
    await flush();

    expect(api.loadingPrecheck).toBe(false);
    expect(api.precheckError).toBeNull();
    expect(api.precheck?.baseBranches).toEqual(['recovered-sync']);
    expect(api.canSubmit).toBe(true);
  });

  it('open 但缺 sessionId 时清空 precheck/分支/错误且不拉取；关闭态 reloadPrecheck 与 submit 为空操作', async () => {
    const loadPrecheck = vi.fn(async () => makePrecheck());
    const submitBranch = vi.fn(async () => ({ id: 'new-1' }));
    let api!: Api;

    await act(async () => {
      root.render(
        <Harness open={true} sessionId="s1" loadPrecheck={loadPrecheck} submitBranch={submitBranch} onReady={(a) => (api = a)} />,
      );
    });
    await flush();
    expect(api.canSubmit).toBe(true);

    // 先造出分支草稿与服务端错误，验证缺 sessionId 时一并清空
    act(() => {
      api.setBranchName('feat/x');
    });
    await act(async () => {
      submitBranch.mockRejectedValueOnce(new Error('disk full'));
      expect(await api.submit()).toBeNull();
    });
    expect(api.submitError).toBe('disk full');
    expect(api.branchName).toBe('feat/x');

    await act(async () => {
      root.render(
        <Harness open={true} sessionId={null} loadPrecheck={loadPrecheck} submitBranch={submitBranch} onReady={(a) => (api = a)} />,
      );
    });
    expect(loadPrecheck).toHaveBeenCalledTimes(1);
    expect(api.precheck).toBeNull();
    expect(api.precheckError).toBeNull();
    expect(api.branchName).toBe('');
    expect(api.branchFieldError).toBeNull();
    expect(api.submitError).toBeNull();
    expect(api.canSubmit).toBe(false);

    // 关闭态：reloadPrecheck / submit 都不得发起请求
    await act(async () => {
      root.render(
        <Harness open={false} sessionId="s1" loadPrecheck={loadPrecheck} submitBranch={submitBranch} onReady={(a) => (api = a)} />,
      );
    });
    act(() => {
      api.reloadPrecheck();
    });
    expect(loadPrecheck).toHaveBeenCalledTimes(1);
    await act(async () => {
      expect(await api.submit()).toBeNull();
    });
    expect(submitBranch).toHaveBeenCalledTimes(1);
  });

  it('precheck 不合格时 submit 直接拒绝；关闭后迟到的 precheck 失败与提交成功回包都被丢弃', async () => {
    // 1) precheck 不合格：submit 直接返回 null，不调用 submitBranch
    const ineligible = vi.fn(async () =>
      makePrecheck({ eligible: false, reason: 'has-changes', changedCount: 2 }),
    );
    const submitBranch = vi.fn(async () => ({ id: 'should-not-happen' }));
    let api!: Api;
    await act(async () => {
      root.render(
        <Harness open={true} sessionId="s1" loadPrecheck={ineligible} submitBranch={submitBranch} onReady={(a) => (api = a)} />,
      );
    });
    await flush();
    expect(api.precheck?.eligible).toBe(false);
    act(() => {
      api.setBranchName('feat/x');
    });
    await act(async () => {
      expect(await api.submit()).toBeNull();
    });
    expect(submitBranch).not.toHaveBeenCalled();

    // 2) precheck 迟到失败但对话框已关闭：错误回包被 nonce 守卫丢弃
    const failDef = deferred<WorktreeIsolatePrecheck>();
    const lateFail = vi.fn(() => failDef.promise);
    await act(async () => {
      root.render(
        <Harness open={true} sessionId="s2" loadPrecheck={lateFail} submitBranch={submitBranch} onReady={(a) => (api = a)} />,
      );
    });
    expect(api.loadingPrecheck).toBe(true);
    await act(async () => {
      root.render(
        <Harness open={false} sessionId="s2" loadPrecheck={lateFail} submitBranch={submitBranch} onReady={(a) => (api = a)} />,
      );
    });
    await act(async () => {
      failDef.reject(new Error('late precheck failure'));
      await Promise.resolve();
    });
    expect(api.precheckError).toBeNull();
    expect(api.loadingPrecheck).toBe(false);

    // 3) 提交成功但回包到达前已关闭：不得触发 onSuccess
    const okDef = deferred<{ id: string }>();
    const lateSubmit = vi.fn(() => okDef.promise);
    const onSuccess = vi.fn();
    await act(async () => {
      root.render(
        <Harness
          open={true}
          sessionId="s3"
          loadPrecheck={async () => makePrecheck()}
          submitBranch={lateSubmit}
          onSuccess={onSuccess}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await flush();
    expect(api.canSubmit).toBe(true);
    let pending!: Promise<{ id: string } | null>;
    await act(async () => {
      pending = api.submit();
    });
    expect(api.submitting).toBe(true);
    await act(async () => {
      root.render(
        <Harness
          open={false}
          sessionId="s3"
          loadPrecheck={async () => makePrecheck()}
          submitBranch={lateSubmit}
          onSuccess={onSuccess}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await act(async () => {
      okDef.resolve({ id: 'late-ok' });
      expect(await pending).toBeNull();
    });
    expect(onSuccess).not.toHaveBeenCalled();
    expect(api.submitting).toBe(false);
  });

  it('v3.1 B2：提交抛 WORKTREE_SOURCE_DIRTY 并带残留区块时，finally 触发预检重查且保留 submitError 与 submitResidues', async () => {
    const loadPrecheck = vi
      .fn<(sid: string) => Promise<WorktreeIsolatePrecheck>>()
      .mockResolvedValueOnce(makePrecheck({ baseBranches: ['main'], rootCount: 2 }))
      .mockResolvedValueOnce(
        makePrecheck({
          eligible: false,
          reason: 'multi-root-unverifiable',
          multiRootBlockKind: 'source-dirty',
          changedCount: 1,
          sourceDirtyCount: 1,
          rootCount: 2,
        }),
      );
    const submitBranch = vi.fn(async () => {
      throw new Error(
        'WORKTREE_SOURCE_DIRTY: /repo-b (1)\n[WORKTREE_RESIDUES]\n/wt/a (feat/x) [remove-checkout]',
      );
    });
    let api!: Api;

    await act(async () => {
      root.render(
        <Harness
          open={true}
          sessionId="s-b2"
          loadPrecheck={loadPrecheck}
          submitBranch={submitBranch}
          onReady={(a) => (api = a)}
        />,
      );
    });
    await flush();
    expect(loadPrecheck).toHaveBeenCalledTimes(1);
    expect(api.canSubmit).toBe(true);

    await act(async () => {
      expect(await api.submit()).toBeNull();
    });
    await flush();

    // finally 复位 submittingRef 后发起二次重查，不得被旧 submittingRef 短路。
    expect(loadPrecheck).toHaveBeenCalledTimes(2);
    expect(api.submitting).toBe(false);
    expect(api.precheck?.eligible).toBe(false);
    expect(api.precheck?.multiRootBlockKind).toBe('source-dirty');
    expect(api.submitError).toBe('/repo-b (1)');
    expect(api.submitErrorKind).toBe('source-dirty');
    expect(api.submitResidues).toEqual(['/wt/a (feat/x) [remove-checkout]']);

    // R1 Minor #5：编辑分支名清除 submitError，但不得静默抹掉残留路径警告。
    act(() => {
      api.setBranchName('feat/another');
    });
    expect(api.submitError).toBeNull();
    expect(api.submitErrorKind).toBeNull();
    expect(api.submitResidues).toEqual(['/wt/a (feat/x) [remove-checkout]']);
  });
});
