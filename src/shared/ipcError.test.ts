import { describe, expect, it } from 'vitest';

import { stripIpcError } from './ipcError';

describe('stripIpcError', () => {
  it('剥离带 Error: 前缀的 Electron IPC 包装', () => {
    const err = new Error("Error invoking remote method 'session:compact': Error: 引擎未就绪");
    expect(stripIpcError(err)).toBe('引擎未就绪');
  });

  it('剥离不带内层 Error: 的 Electron IPC 包装与前后空白', () => {
    const err = new Error("Error invoking remote method 'worktree:manage-remove-checkout':   WORKTREE_CONFIRM_REQUIRED: 脏文件  ");
    expect(stripIpcError(err)).toBe('WORKTREE_CONFIRM_REQUIRED: 脏文件');
  });

  it('保留多行真实错误细节', () => {
    const err = new Error("Error invoking remote method 'data-dir:inspect': Error: 第一行\n第二行");
    expect(stripIpcError(err)).toBe('第一行\n第二行');
  });

  it('无 IPC 包装时原样 trim 后返回，支持非 Error 值', () => {
    expect(stripIpcError(new Error('  磁盘空间不足  '))).toBe('磁盘空间不足');
    expect(stripIpcError("Error invoking remote method 'x':   ")).toBe("Error invoking remote method 'x':");
    expect(stripIpcError('普通字符串错误')).toBe('普通字符串错误');
    expect(stripIpcError(404)).toBe('404');
  });
});
