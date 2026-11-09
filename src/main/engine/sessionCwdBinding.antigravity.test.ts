/**
 * antigravity 的 cwd 绑定回归锚点。
 *
 * AntigravityAdapter 的 ACP `session/load` 以会话创建时的 cwd 作为 sessionParams
 * 工作区；worktree 合流回源 / 迁移换目录后 resume 旧 conversationId 会让工具继续
 * 钉在旧目录（UI 显示新 cwd，静默错位）。故 antigravity 必须与 dsh/omp/opencode/
 * pi/qoder 同列：锚点（engineSessionCwd）与当前 cwd 失配时跳过 resume，改走
 * 「新会话 + contextSeed 重播」。
 */

import { describe, expect, it } from 'vitest';

import { CWD_BOUND_SESSION_ENGINES, cwdBoundResumeBlocked } from './sessionCwdBinding';

describe('sessionCwdBinding · antigravity', () => {
  it('★ antigravity 是 cwd 绑死引擎：锚点与当前 cwd 失配 → 跳过 resume', () => {
    expect(CWD_BOUND_SESSION_ENGINES.has('antigravity')).toBe(true);
    expect(
      cwdBoundResumeBlocked(
        { engine: 'antigravity', cwd: '/repo', engineSessionCwd: '/repo/.cyberslots-worktrees/wt-1' },
        'conversation-1',
      ),
    ).toBe(true);
  });

  it('同 cwd（正常重启续接）→ 不跳过', () => {
    expect(
      cwdBoundResumeBlocked(
        { engine: 'antigravity', cwd: '/repo', engineSessionCwd: '/repo' },
        'conversation-1',
      ),
    ).toBe(false);
  });

  it('无锚点（旧数据 / 从未建链成功）/ 无恢复目标 → 维持原 resume 尝试', () => {
    expect(cwdBoundResumeBlocked({ engine: 'antigravity', cwd: '/repo' }, 'conversation-1')).toBe(false);
    expect(
      cwdBoundResumeBlocked(
        { engine: 'antigravity', cwd: '/repo', engineSessionCwd: '/wt' },
        undefined,
      ),
    ).toBe(false);
  });
});
