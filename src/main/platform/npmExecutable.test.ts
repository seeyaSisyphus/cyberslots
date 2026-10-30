/**
 * npmExecutable 纯策略测试：平台实际执行形态（不启动任何进程）。
 * 重点钉住契约 408 —— 含空格的 prefix 永远是 argv 里的**单个元素**，
 * 不会经过 shell 拼接；Windows 仅在无 npm-cli.js 的兜底才需要 shell。
 */
import { describe, expect, it } from 'vitest';

import { npmBinaryName, npmShimSuffixes, resolveNpmCommand } from './npmExecutable';

describe('npmBinaryName', () => {
  it('Windows 用 npm.cmd，其余平台用 npm', () => {
    expect(npmBinaryName('win32')).toBe('npm.cmd');
    expect(npmBinaryName('linux')).toBe('npm');
    expect(npmBinaryName('darwin')).toBe('npm');
  });
});

describe('npmShimSuffixes', () => {
  it('Windows 按 .cmd/.ps1/.bat/无后缀顺序；POSIX 只看无后缀', () => {
    expect(npmShimSuffixes('win32')).toEqual(['.cmd', '.ps1', '.bat', '']);
    expect(npmShimSuffixes('linux')).toEqual(['']);
    expect(npmShimSuffixes('darwin')).toEqual(['']);
  });
});

describe('resolveNpmCommand', () => {
  it('有 npm-cli.js：node + 脚本，参数逐元素保留（含空格 prefix 不被拆）', () => {
    const cmd = resolveNpmCommand({
      platform: 'win32',
      npmCliJs: 'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
      nodePath: 'C:\\Program Files\\nodejs\\node.exe',
      args: ['install', '-g', '--prefix', 'C:\\Program Files\\nodejs', 'pkg@latest'],
    });

    expect(cmd).toEqual({
      command: 'C:\\Program Files\\nodejs\\node.exe',
      args: [
        'C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js',
        'install',
        '-g',
        '--prefix',
        'C:\\Program Files\\nodejs',
        'pkg@latest',
      ],
    });
    expect(cmd.shell).toBeUndefined();
    expect(cmd.args.filter((a) => a === 'C:\\Program Files\\nodejs')).toHaveLength(1);
  });

  it('没有 npm-cli.js：Windows 退回 npm.cmd + shell（Node 20.12+ 不能直启 .cmd）', () => {
    expect(resolveNpmCommand({ platform: 'win32', args: ['prefix', '-g'] })).toEqual({
      command: 'npm.cmd',
      args: ['prefix', '-g'],
      shell: true,
    });
  });

  it('没有 npm-cli.js：POSIX 直接 npm，不经 shell', () => {
    const cmd = resolveNpmCommand({ platform: 'linux', args: ['config', 'get', 'registry'] });
    expect(cmd).toEqual({ command: 'npm', args: ['config', 'get', 'registry'] });
    expect(cmd.shell).toBeUndefined();
  });

  it('nodePath 缺省时按平台用 node.exe / node', () => {
    expect(
      resolveNpmCommand({ platform: 'win32', npmCliJs: 'C:\\npm\\npm-cli.js', args: ['prefix', '-g'] }).command,
    ).toBe('node.exe');
    expect(
      resolveNpmCommand({ platform: 'linux', npmCliJs: '/usr/lib/node_modules/npm/bin/npm-cli.js', args: ['prefix', '-g'] })
        .command,
    ).toBe('node');
  });
});
