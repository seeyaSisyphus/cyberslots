import { describe, expect, it } from 'vitest';

import { worktreeIsolateEn, worktreeIsolateZh } from './i18n/worktreeIsolate';
import type { WorktreeBranchNameErrorCode } from './worktreeBranchName';
import {
  isWorktreeBranchNameErrorCode,
  parseWorktreeIsolateError,
  worktreeBranchNameErrorKey,
  worktreeIsolateIneligibleMessageKey,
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
});
