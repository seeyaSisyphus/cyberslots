import { describe, expect, it } from 'vitest';
import { FsBrowseError } from '../fs/browse';
import { UntrustedWorkspaceError } from '../trust/trustService';
import { WorktreeError } from '../worktree/WorktreeService';
import { AppCodedError, appErr, appOk, toRemoteError } from './appResult';

describe('appResult & toRemoteError', () => {
  it('appOk / appErr 返回标准判别联合结构', () => {
    expect(appOk({ id: '1' })).toEqual({ ok: true, value: { id: '1' } });
    expect(appErr('skill-manager-off', 'disabled')).toEqual({
      ok: false,
      code: 'skill-manager-off',
      error: 'disabled',
    });
    expect(appErr('merge-conflict', 'conflict', { files: ['a.ts'] })).toEqual({
      ok: false,
      code: 'merge-conflict',
      error: 'conflict',
      data: { files: ['a.ts'] },
    });
  });

  it('4009：映射 busy / undoing / conflict / merge-conflict / race-invalid-state', () => {
    for (const code of ['busy', 'undoing', 'conflict', 'merge-conflict', 'race-invalid-state'] as const) {
      expect(toRemoteError(new AppCodedError(code, code))).toEqual({ code: 4009, message: code });
    }
  });

  it('4011 / 4030：映射 locked、untrusted-workspace 与 sidechat-guard', () => {
    expect(toRemoteError(new AppCodedError('locked', 'locked'))).toEqual({ code: 4011, message: 'locked' });
    expect(toRemoteError(new AppCodedError('untrusted-workspace', 'untrusted'))).toEqual({
      code: 4011,
      message: 'untrusted',
    });
    expect(toRemoteError(new AppCodedError('sidechat-guard', 'read only'))).toEqual({
      code: 4030,
      message: 'read only',
    });
    // 线上 UntrustedWorkspaceError 带 engine/cwd 时保留 4030 workspace_untrusted 以匹配移动端弹窗协议。
    expect(toRemoteError(new UntrustedWorkspaceError('codex', '/repo'))).toEqual({
      code: 4030,
      message: 'workspace_untrusted',
      data: { engine: 'codex', cwd: '/repo' },
    });
  });

  it('-32602：映射 invalid-params / WORKTREE_* / FsBrowseError / skill-manager-off / manager-off', () => {
    expect(toRemoteError(new AppCodedError('invalid-params', 'invalid_params: kind'))).toEqual({
      code: -32602,
      message: 'invalid_params: kind',
    });
    expect(toRemoteError(new WorktreeError('MERGE_NOT_READY', 'dirty changes'))).toEqual({
      code: -32602,
      message: 'WORKTREE_MERGE_NOT_READY: dirty changes',
    });
    const residues = [
      {
        repoRoot: '/repo/a',
        path: '/wt/a',
        branch: 'cs/01',
        stage: 'remove-checkout' as const,
        error: 'EBUSY',
      },
    ];
    const longMsg = `failed ${'x'.repeat(200)}😀${'y'.repeat(1400)}`;
    const mappedWithResidues = toRemoteError(new WorktreeError('CREATE_FAILED', longMsg, residues));
    expect(mappedWithResidues.code).toBe(-32602);
    expect(mappedWithResidues.message.length).toBeLessThanOrEqual(1500);
    expect(mappedWithResidues.data).toEqual({ residues });
    expect(toRemoteError(new FsBrowseError('dir_not_found', 'dir_not_found'))).toEqual({
      code: -32602,
      message: 'dir_not_found',
    });
    expect(toRemoteError(new AppCodedError('skill-manager-off', 'skill-manager-off'))).toEqual({
      code: -32602,
      message: 'skill-manager-off',
    });
    expect(toRemoteError(new AppCodedError('manager-off', 'manager-off'))).toEqual({
      code: -32602,
      message: 'manager-off',
    });
  });

  it('4004 / 幂等透传 / -32603 兜底', () => {
    expect(toRemoteError(new AppCodedError('not-found', 'session_not_found'))).toEqual({
      code: 4004,
      message: 'session_not_found',
    });
    expect(toRemoteError({ code: 4005, message: 'not_busy' })).toEqual({
      code: 4005,
      message: 'not_busy',
    });
    expect(toRemoteError(new Error('boom'))).toEqual({
      code: -32603,
      message: 'boom',
    });
  });
});
