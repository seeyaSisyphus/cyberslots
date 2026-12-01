/**
 * shellProfile 纯策略测试：平台分支 + `$SHELL` 合法性 + file/args 分离。
 * 不启动任何 shell，注入 `fileExists` 即可覆盖「存在 / 不存在 / 空值」。
 */
import { describe, expect, it, vi } from 'vitest';

import { resolveShellProfile } from './shellProfile';

describe('resolveShellProfile', () => {
  it('Windows：powershell.exe + -NoLogo -NoProfile（args 独立元素）', () => {
    const profile = resolveShellProfile({ platform: 'win32', env: {} });
    expect(profile).toEqual({ command: 'powershell.exe', args: ['-NoLogo', '-NoProfile'] });
  });

  it('POSIX：合法 $SHELL 优先（fileExists 通过）', () => {
    const fileExists = vi.fn((p: string) => p === '/usr/bin/zsh');
    const profile = resolveShellProfile({
      platform: 'linux',
      env: { SHELL: '/usr/bin/zsh' },
      fileExists,
    });
    expect(profile).toEqual({ command: '/usr/bin/zsh', args: [] });
    expect(fileExists).toHaveBeenCalledWith('/usr/bin/zsh');
  });

  it('POSIX：$SHELL 指向不存在的文件 → /bin/bash', () => {
    const profile = resolveShellProfile({
      platform: 'linux',
      env: { SHELL: '/nonexistent/zsh' },
      fileExists: () => false,
    });
    expect(profile).toEqual({ command: '/bin/bash', args: [] });
  });

  it('POSIX：$SHELL 缺失/空串 → darwin 优先 /bin/zsh，linux 回退 /bin/bash', () => {
    expect(resolveShellProfile({ platform: 'darwin', env: {}, fileExists: () => true })).toEqual({
      command: '/bin/zsh',
      args: [],
    });
    expect(
      resolveShellProfile({ platform: 'darwin', env: {}, fileExists: (p) => p === '/bin/bash' }),
    ).toEqual({
      command: '/bin/bash',
      args: [],
    });
    expect(
      resolveShellProfile({ platform: 'linux', env: { SHELL: '' }, fileExists: () => true }),
    ).toEqual({ command: '/bin/bash', args: [] });
  });

  it('参数与可执行文件分离（不做任何拼接）', () => {
    const profile = resolveShellProfile({ platform: 'win32', env: {} });
    expect(profile.command).not.toContain(' ');
    expect(profile.args).toHaveLength(2);
  });
});
