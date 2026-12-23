import { describe, expect, it } from 'vitest';

import { worktreeIsolateEn, worktreeIsolateZh } from './i18n/worktreeIsolate';
import type { WorktreeBranchNameErrorCode } from './worktreeBranchName';
import {
  formatWorktreeResiduesBlock,
  isWorktreeBranchNameErrorCode,
  isWorktreeIsolateCleanlinessBlocked,
  parseWorktreeIsolateError,
  resolvePrecheckAfterLoad,
  shouldCacheWorktreeIsolatePrecheck,
  shouldRecheckAfterIsolateSubmitError,
  shouldWatchWorktreeIsolateRecheck,
  worktreeBranchNameErrorKey,
  worktreeIsolateIneligibleMessageKey,
  worktreeIsolateIneligibleMessageSpec,
  type WorktreeCleanupResidue,
  type WorktreeIsolateIneligibleReason,
} from './worktreeIsolate';

describe('worktreeIsolate i18n key mappers', () => {
  it('穷举映射全部 WorktreeIsolateIneligibleReason 到真实共享 i18n 键', () => {
    const reasons: WorktreeIsolateIneligibleReason[] = [
      'not-eligible',
      'archived',
      'busy',
      'multi-root-unverifiable',
      'not-git',
      'git-probe-failed',
      'shadow-unavailable',
      'has-changes',
    ];
    const mappedKeys = new Set<string>();
    for (const reason of reasons) {
      const key = worktreeIsolateIneligibleMessageKey(reason);
      expect(worktreeIsolateZh[key]).toBeTruthy();
      expect(worktreeIsolateEn[key]).toBeTruthy();
      mappedKeys.add(key);
    }
    expect(mappedKeys.size).toBe(reasons.length);
  });

  it('undefined 与未知运行期 reason 安全回落 worktreeIsolateReasonNotEligible', () => {
    expect(worktreeIsolateIneligibleMessageKey(undefined)).toBe('worktreeIsolateReasonNotEligible');
    expect(
      worktreeIsolateIneligibleMessageKey('toString' as unknown as WorktreeIsolateIneligibleReason),
    ).toBe('worktreeIsolateReasonNotEligible');
    expect(
      worktreeIsolateIneligibleMessageKey('unknown-reason' as unknown as WorktreeIsolateIneligibleReason),
    ).toBe('worktreeIsolateReasonNotEligible');
  });

  it('穷举映射全部 WorktreeBranchNameErrorCode 到真实共享 i18n 键', () => {
    const codes: WorktreeBranchNameErrorCode[] = [
      'whitespace',
      'control-char',
      'invalid-char',
      'leading-dot',
      'leading-dash',
      'leading-slash',
      'trailing-slash',
      'trailing-dot',
      'trailing-lock',
      'double-dot',
      'double-slash',
      'at-brace',
      'slash-dot',
      'bare-at',
      'too-long',
    ];
    const mappedKeys = new Set<string>();
    for (const code of codes) {
      const key = worktreeBranchNameErrorKey(code);
      expect(worktreeIsolateZh[key]).toBeTruthy();
      expect(worktreeIsolateEn[key]).toBeTruthy();
      mappedKeys.add(key);
    }
    expect(mappedKeys.size).toBe(codes.length);
  });

  it('isWorktreeBranchNameErrorCode 仅对合法分支错误码返回 true，拒绝未知值与原型链属性', () => {
    const validCodes: WorktreeBranchNameErrorCode[] = [
      'whitespace',
      'control-char',
      'invalid-char',
      'leading-dot',
      'leading-dash',
      'leading-slash',
      'trailing-slash',
      'trailing-dot',
      'trailing-lock',
      'double-dot',
      'double-slash',
      'at-brace',
      'slash-dot',
      'bare-at',
      'too-long',
    ];
    for (const code of validCodes) {
      expect(isWorktreeBranchNameErrorCode(code)).toBe(true);
      if (isWorktreeBranchNameErrorCode(code)) {
        expect(worktreeIsolateZh[worktreeBranchNameErrorKey(code)]).toBeTruthy();
      }
    }

    for (const invalid of [
      '',
      'unknown',
      'whitespace ',
      'WORKTREE_INVALID_BRANCH',
      'toString',
      'constructor',
      'valueOf',
      'hasOwnProperty',
      '__proto__',
    ]) {
      expect(isWorktreeBranchNameErrorCode(invalid)).toBe(false);
    }
  });
});

describe('isWorktreeIsolateCleanlinessBlocked / watch state machine', () => {
  it('单根 has-changes、git-probe-failed 与多根源脏需前台重查；session-changed 与终态不空转监听', () => {
    const base = { eligible: false, changedCount: 1, nonGitFolders: [], baseBranches: [], sourceDirtyCount: 0 };
    expect(isWorktreeIsolateCleanlinessBlocked({ ...base, reason: 'has-changes' })).toBe(true);
    expect(isWorktreeIsolateCleanlinessBlocked({ ...base, reason: 'git-probe-failed' })).toBe(true);
    expect(isWorktreeIsolateCleanlinessBlocked({ ...base, reason: 'multi-root-unverifiable' })).toBe(true);
    expect(
      isWorktreeIsolateCleanlinessBlocked({
        ...base,
        reason: 'multi-root-unverifiable',
        multiRootBlockKind: 'source-dirty',
      }),
    ).toBe(true);
    expect(
      isWorktreeIsolateCleanlinessBlocked({
        ...base,
        reason: 'multi-root-unverifiable',
        multiRootBlockKind: 'session-changed',
      }),
    ).toBe(false);
    expect(isWorktreeIsolateCleanlinessBlocked({ ...base, reason: 'busy' })).toBe(false);
    expect(isWorktreeIsolateCleanlinessBlocked({ ...base, reason: 'not-git' })).toBe(false);
    expect(isWorktreeIsolateCleanlinessBlocked({ ...base, eligible: true })).toBe(false);
    expect(isWorktreeIsolateCleanlinessBlocked(null)).toBe(false);

    expect(shouldCacheWorktreeIsolatePrecheck({ ...base, eligible: true })).toBe(true);
    expect(shouldCacheWorktreeIsolatePrecheck({ ...base, reason: 'multi-root-unverifiable', multiRootBlockKind: 'session-changed' })).toBe(true);
    expect(shouldCacheWorktreeIsolatePrecheck({ ...base, reason: 'multi-root-unverifiable', multiRootBlockKind: 'source-dirty' })).toBe(false);
    expect(shouldCacheWorktreeIsolatePrecheck({ ...base, reason: 'git-probe-failed' })).toBe(false);
    expect(shouldCacheWorktreeIsolatePrecheck({ ...base, reason: 'busy' })).toBe(false);

    // B1：eligible 遭遇瞬态失败后 fail-closed 置 null，但 retryOnRecheck 保持监听挂载。
    const eligibleState = resolvePrecheckAfterLoad(null, 's1\0', '/a|/b', { ...base, eligible: true, changedCount: 0 });
    expect(shouldWatchWorktreeIsolateRecheck(eligibleState)).toBe(true);
    const failedFromEligible = resolvePrecheckAfterLoad(eligibleState, 's1\0', '/a|/b', null);
    expect(failedFromEligible).toEqual({
      scopeKey: 's1\0',
      rootsSig: '/a|/b',
      precheck: null,
      retryOnRecheck: true,
    });
    expect(shouldWatchWorktreeIsolateRecheck(failedFromEligible)).toBe(true);

    // 阻断态同 rootsSig 瞬态失败保留旧阻断态；rootsSig 变更则清空并保持重试位。
    const dirtyState = resolvePrecheckAfterLoad(null, 's1\0', '/a|/b', {
      ...base,
      reason: 'multi-root-unverifiable',
      multiRootBlockKind: 'source-dirty',
      sourceDirtyCount: 2,
    });
    const failedKeep = resolvePrecheckAfterLoad(dirtyState, 's1\0', '/a|/b', null);
    expect(failedKeep.precheck).toEqual(dirtyState.precheck);
    const failedNewRoot = resolvePrecheckAfterLoad(dirtyState, 's1\0', '/a|/c', null);
    expect(failedNewRoot.precheck).toBeNull();
    expect(failedNewRoot.retryOnRecheck).toBe(true);

    // 终态 session-changed 不再挂重查监听。
    const sessionChanged = resolvePrecheckAfterLoad(null, 's1\0', '/a|/b', {
      ...base,
      reason: 'multi-root-unverifiable',
      multiRootBlockKind: 'session-changed',
    });
    expect(shouldWatchWorktreeIsolateRecheck(sessionChanged)).toBe(false);
  });

  it('worktreeIsolateIneligibleMessageSpec 精确区分多根细类并带源脏数量', () => {
    expect(
      worktreeIsolateIneligibleMessageSpec({
        reason: 'multi-root-unverifiable',
        multiRootBlockKind: 'source-dirty',
        changedCount: 1,
        sourceDirtyCount: 3,
      }),
    ).toEqual({ key: 'worktreeIsolateReasonMultiRootSourceDirty', params: { n: 3 } });
    expect(
      worktreeIsolateIneligibleMessageSpec({
        reason: 'multi-root-unverifiable',
        multiRootBlockKind: 'session-changed',
        changedCount: 2,
        sourceDirtyCount: 0,
      }),
    ).toEqual({ key: 'worktreeIsolateReasonMultiRootSessionChanged' });
    expect(
      worktreeIsolateIneligibleMessageSpec({
        reason: 'git-probe-failed',
        changedCount: 0,
        sourceDirtyCount: 0,
      }),
    ).toEqual({ key: 'worktreeIsolateReasonGitProbeFailed' });
  });
});

describe('parseWorktreeIsolateError', () => {
  it('剥离 Electron IPC 包装与 Error: 前缀并识别 WORKTREE_BRANCH_EXISTS', () => {
    const err = new Error(
      "Error invoking remote method 'worktree:branch-to-worktree': Error: WORKTREE_BRANCH_EXISTS: feat/login",
    );
    expect(parseWorktreeIsolateError(err)).toEqual({
      kind: 'branch-exists',
      message: 'WORKTREE_BRANCH_EXISTS: feat/login',
      branch: 'feat/login',
    });

    const noInnerError = new Error(
      "Error invoking remote method 'worktree:branch-to-worktree': WORKTREE_BRANCH_EXISTS: feat/api",
    );
    expect(parseWorktreeIsolateError(noInnerError)).toEqual({
      kind: 'branch-exists',
      message: 'WORKTREE_BRANCH_EXISTS: feat/api',
      branch: 'feat/api',
    });

    expect(parseWorktreeIsolateError(new Error('WORKTREE_BRANCH_EXISTS:   '))).toEqual({
      kind: 'branch-exists',
      message: 'WORKTREE_BRANCH_EXISTS:',
    });
  });

  it('剥离前缀并识别 WORKTREE_INVALID_BRANCH', () => {
    const err = new Error(
      "Error invoking remote method 'worktree:branch-to-worktree': Error: WORKTREE_INVALID_BRANCH: 分支名包含 ..",
    );
    expect(parseWorktreeIsolateError(err)).toEqual({
      kind: 'invalid-branch',
      message: '分支名包含 ..',
    });

    expect(parseWorktreeIsolateError(new Error('Error: WORKTREE_INVALID_BRANCH: invalid ref'))).toEqual({
      kind: 'invalid-branch',
      message: 'invalid ref',
    });

    expect(parseWorktreeIsolateError(new Error('WORKTREE_INVALID_BRANCH:   '))).toEqual({
      kind: 'invalid-branch',
      message: 'WORKTREE_INVALID_BRANCH:',
    });
  });

  it('支持 RpcError / 普通带 message 对象 / 原始字符串与非 Error 值', () => {
    class FakeRpcError extends Error {
      constructor(public readonly code: number, message: string) {
        super(message);
        this.name = 'RpcError';
      }
    }

    expect(
      parseWorktreeIsolateError(new FakeRpcError(4001, 'WORKTREE_BRANCH_EXISTS: mobile/branch')),
    ).toEqual({
      kind: 'branch-exists',
      message: 'WORKTREE_BRANCH_EXISTS: mobile/branch',
      branch: 'mobile/branch',
    });

    expect(
      parseWorktreeIsolateError({ message: "Error invoking remote method 'x': Error: Error: network timeout" }),
    ).toEqual({
      kind: 'generic',
      message: 'network timeout',
    });

    expect(parseWorktreeIsolateError('Error: plain failure')).toEqual({
      kind: 'generic',
      message: 'plain failure',
    });

    expect(parseWorktreeIsolateError(500)).toEqual({ kind: 'generic', message: '500' });
    expect(parseWorktreeIsolateError(null)).toEqual({ kind: 'generic', message: '' });
    expect(parseWorktreeIsolateError(undefined)).toEqual({ kind: 'generic', message: '' });
  });

  it('识别新机器错误码与强刷判定，并从 IPC 文本与 RPC data.residues 去重提取残留清单', () => {
    const residues: WorktreeCleanupResidue[] = [
      {
        repoRoot: '/repo/a',
        path: '/wt/a',
        branch: 'cs/01',
        stage: 'remove-checkout',
        error: 'EBUSY',
      },
    ];
    const block = formatWorktreeResiduesBlock(residues);
    const ipcParsed = parseWorktreeIsolateError(
      new Error(`WORKTREE_SOURCE_DIRTY: repo b dirty${block}`),
    );
    expect(ipcParsed).toEqual({
      kind: 'source-dirty',
      message: 'repo b dirty',
      residues: ['/wt/a (cs/01) [remove-checkout]'],
    });
    expect(shouldRecheckAfterIsolateSubmitError(ipcParsed)).toBe(true);

    // 手机 RPC 同时带正文区块与 data.residues 时剥离正文区块，仅保留一次结构化清单。
    const rpcParsed = parseWorktreeIsolateError({
      message: `WORKTREE_WORKSPACE_CHANGED: roots changed${block}`,
      data: { residues },
    });
    expect(rpcParsed).toEqual({
      kind: 'workspace-changed',
      message: 'roots changed',
      residues: ['/wt/a (cs/01) [remove-checkout]'],
    });
    expect(shouldRecheckAfterIsolateSubmitError(rpcParsed)).toBe(true);

    const ineligible = parseWorktreeIsolateError(
      new Error('WORKTREE_INELIGIBLE: multi-root-unverifiable: dirty source'),
    );
    expect(ineligible).toEqual({
      kind: 'ineligible',
      reason: 'multi-root-unverifiable',
      message: 'dirty source',
    });
    expect(shouldRecheckAfterIsolateSubmitError(ineligible)).toBe(true);

    const probeFailed = parseWorktreeIsolateError(new Error('WORKTREE_GIT_PROBE_FAILED: timeout'));
    expect(probeFailed).toEqual({ kind: 'git-probe-failed', message: 'timeout' });
    expect(shouldRecheckAfterIsolateSubmitError(probeFailed)).toBe(true);

    const notGit = parseWorktreeIsolateError(new Error('WORKTREE_NOT_GIT: /tmp/x'));
    expect(notGit).toEqual({ kind: 'not-git', message: '/tmp/x' });
    expect(shouldRecheckAfterIsolateSubmitError(notGit)).toBe(true);

    expect(shouldRecheckAfterIsolateSubmitError({ kind: 'branch-exists', message: 'x', branch: 'b' })).toBe(false);
    expect(shouldRecheckAfterIsolateSubmitError({ kind: 'generic', message: 'boom' })).toBe(false);
  });
});
