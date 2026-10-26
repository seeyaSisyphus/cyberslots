/**
 * sessionCwdBinding 纯函数测试 —— cwd 绑死引擎（dsh/omp）的 resume 跳过判定：
 * 锚点（engineSessionCwd）与当前 cwd 失配才跳过；同 cwd / 无锚点（旧数据不证否）
 * / 非绑死引擎 / 无恢复目标 一律维持原 resume 尝试。
 */

import { describe, expect, it } from 'vitest';

import { CWD_BOUND_SESSION_ENGINES, cwdBoundResumeBlocked } from './sessionCwdBinding';

describe('sessionCwdBinding.cwdBoundResumeBlocked', () => {
  it('dsh/omp/opencode 锚点与 cwd 失配 → 跳过 resume', () => {
    expect(cwdBoundResumeBlocked({ engine: 'dsh', cwd: 'D:\\src', engineSessionCwd: 'C:\\wt\\task-1' }, 'eid-1')).toBe(true);
    expect(cwdBoundResumeBlocked({ engine: 'omp', cwd: 'D:\\src', engineSessionCwd: 'C:\\wt\\task-1' }, 'eid-1')).toBe(true);
    expect(cwdBoundResumeBlocked({ engine: 'opencode', cwd: 'D:\\src', engineSessionCwd: 'C:\\wt\\task-1' }, 'eid-1')).toBe(true);
  });

  it('锚点与 cwd 一致（正常重启续接）→ 不跳过', () => {
    expect(cwdBoundResumeBlocked({ engine: 'dsh', cwd: 'D:\\src', engineSessionCwd: 'D:\\src' }, 'eid-1')).toBe(false);
    // 大小写/尾斜杠差异按 isSameWorkspacePath 归一（Windows 大小写不敏感；
    // 其余平台用等价的尾斜杠形态验证去尾归一）。
    const cwdA = process.platform === 'win32' ? 'D:\\src\\' : '/tmp/src/';
    const cwdB = process.platform === 'win32' ? 'd:\\src' : '/tmp/src';
    expect(cwdBoundResumeBlocked({ engine: 'omp', cwd: cwdA, engineSessionCwd: cwdB }, 'eid-1')).toBe(false);
  });

  it('★ pi 是 cwd 绑死引擎：会话头 cwd 决定工具目录 → 失配跳过 resume', () => {
    // 官方 `SessionManager.open` 用会话头里的 cwd 运行工具；换目录后 resume 会让
    // read/bash/edit/write 落在旧目录（UI 显示新 cwd），必须跳过并改走种子重播。
    expect(CWD_BOUND_SESSION_ENGINES.has('pi')).toBe(true);
    expect(cwdBoundResumeBlocked({ engine: 'pi', cwd: '/repoB', engineSessionCwd: '/repoA' }, 'eid-1')).toBe(true);
    expect(cwdBoundResumeBlocked({ engine: 'pi', cwd: '/repoA', engineSessionCwd: '/repoA' }, 'eid-1')).toBe(false);
  });

  it('无锚点（旧数据/从未建链成功）不证否 → 不跳过', () => {
    expect(cwdBoundResumeBlocked({ engine: 'dsh', cwd: 'D:\\src' }, 'eid-1')).toBe(false);
  });

  it('无恢复目标 → 不跳过', () => {
    expect(cwdBoundResumeBlocked({ engine: 'dsh', cwd: 'D:\\src', engineSessionCwd: 'C:\\wt' }, undefined)).toBe(false);
  });

  it('非 cwd 绑死引擎失配也不跳过（codex/kimi/claude 全局 id 恢复，实证不受影响）', () => {
    for (const engine of ['codex', 'kimi', 'claude'] as const) {
      expect(cwdBoundResumeBlocked({ engine, cwd: 'D:\\src', engineSessionCwd: 'C:\\wt\\task-1' }, 'eid-1')).toBe(false);
    }
    expect(CWD_BOUND_SESSION_ENGINES.has('codex')).toBe(false);
  });
});
