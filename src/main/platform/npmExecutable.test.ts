/**
 * npmExecutable 纯策略测试：平台实际执行形态与「PATH 上实际那一份 npm」的解析。
 *
 * 重点钉住两条契约：
 *  - 408：含空格的 prefix 永远是 argv 里的**单个元素**，不会经过 shell 拼接；
 *  - PATH 解析必须按 PATH 顺序命中用户实际执行的 npm，绝不从任意 npm 全局根
 *    挑一份旧副本（否则 `npm prefix -g` / registry 读数会错，升级计划随之漂移）。
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import {
  NPM_SHIM_MAX_BYTES,
  npmBinaryName,
  npmPathShimNames,
  npmShimSuffixes,
  resolveNpmCliJs,
  resolveNpmCommand,
} from './npmExecutable';

/** 造一份 POSIX npm 安装：bin/npm shim + lib/node_modules/npm/bin/npm-cli.js。 */
function installPosixNpm(root: string): { binDir: string; cli: string } {
  const cli = join(root, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, '// stub');
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(
    join(binDir, 'npm'),
    '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/../lib/node_modules/npm/bin/npm-cli.js" "$@"\n',
  );
  return { binDir, cli };
}

describe('npmBinaryName / npmShimSuffixes / npmPathShimNames', () => {
  it('Windows 用 npm.cmd，其余平台用 npm', () => {
    expect(npmBinaryName('win32')).toBe('npm.cmd');
    expect(npmBinaryName('linux')).toBe('npm');
    expect(npmBinaryName('darwin')).toBe('npm');
  });

  it('Windows 按 .cmd/.ps1/.bat/无后缀顺序；POSIX 只看无后缀', () => {
    expect(npmShimSuffixes('win32')).toEqual(['.cmd', '.ps1', '.bat', '']);
    expect(npmShimSuffixes('linux')).toEqual(['']);
    expect(npmShimSuffixes('darwin')).toEqual(['']);
  });

  it('PATH 解析的 shim 名单包含 npm.cmd 与无后缀 npm', () => {
    expect(npmPathShimNames('win32')).toContain('npm.cmd');
    expect(npmPathShimNames('win32')).toContain('npm');
    expect(npmPathShimNames('linux')).toEqual(['npm']);
  });
});

describe.skipIf(process.platform === 'win32')('resolveNpmCliJs — PATH 顺序与 npm_execpath', () => {
  it('PATH 两份 npm：选 PATH 第一份，不选后面的副本', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'npm-exec-path-'));
    try {
      const first = installPosixNpm(join(tmp, 'a'));
      const second = installPosixNpm(join(tmp, 'b'));
      const resolution = resolveNpmCliJs({
        platform: 'linux',
        env: { PATH: `${first.binDir}:${second.binDir}` },
      });
      expect(resolution).toEqual({ npmCliJs: first.cli, source: 'path' });
      expect(resolution?.npmCliJs).not.toBe(second.cli);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('POSIX symlink 经 realpath 直接得到 npm-cli.js', () => {
    const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'npm-exec-link-')));
    try {
      const cli = join(tmp, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
      mkdirSync(dirname(cli), { recursive: true });
      writeFileSync(cli, '// stub');
      const binDir = join(tmp, 'bin');
      mkdirSync(binDir, { recursive: true });
      symlinkSync('../lib/node_modules/npm/bin/npm-cli.js', join(binDir, 'npm'));

      const resolution = resolveNpmCliJs({ platform: 'linux', env: { PATH: binDir } });
      expect(resolution).toEqual({ npmCliJs: cli, source: 'path' });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('有效 npm_execpath 优先于 PATH', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'npm-exec-env-'));
    try {
      const fromPath = installPosixNpm(join(tmp, 'path'));
      const execPath = join(tmp, 'custom', 'npm-cli.js');
      mkdirSync(dirname(execPath), { recursive: true });
      writeFileSync(execPath, '// stub');

      const resolution = resolveNpmCliJs({
        platform: 'linux',
        env: { PATH: fromPath.binDir, npm_execpath: execPath },
      });
      expect(resolution).toEqual({ npmCliJs: execPath, source: 'npm_execpath' });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('无效 npm_execpath（缺失/非 npm-cli.js）回退 PATH', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'npm-exec-bad-env-'));
    try {
      const fromPath = installPosixNpm(join(tmp, 'path'));
      const missing = join(tmp, 'missing', 'npm-cli.js');
      expect(
        resolveNpmCliJs({ platform: 'linux', env: { PATH: fromPath.binDir, npm_execpath: missing } }),
      ).toEqual({ npmCliJs: fromPath.cli, source: 'path' });
      expect(
        resolveNpmCliJs({ platform: 'linux', env: { PATH: fromPath.binDir, npm_execpath: join(tmp, 'npm') } }),
      ).toEqual({ npmCliJs: fromPath.cli, source: 'path' });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('显式 prefix 的 npm-cli.js 优先于 npm_execpath 与 PATH', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'npm-exec-prefix-'));
    try {
      const prefix = join(tmp, 'prefix');
      const prefixCli = join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
      mkdirSync(dirname(prefixCli), { recursive: true });
      writeFileSync(prefixCli, '// stub');
      const fromPath = installPosixNpm(join(tmp, 'path'));
      const execPath = join(tmp, 'custom', 'npm-cli.js');
      mkdirSync(dirname(execPath), { recursive: true });
      writeFileSync(execPath, '// stub');

      expect(
        resolveNpmCliJs({
          platform: 'linux',
          prefix,
          env: { PATH: fromPath.binDir, npm_execpath: execPath },
        }),
      ).toEqual({ npmCliJs: prefixCli, source: 'prefix' });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('PATH 第一份 npm 解析不出 CLI 时返回 undefined（不回退到 PATH 更后面的另一份）', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'npm-exec-broken-'));
    try {
      const brokenBin = join(tmp, 'broken', 'bin');
      mkdirSync(brokenBin, { recursive: true });
      writeFileSync(join(brokenBin, 'npm'), '#!/bin/sh\nexec node /usr/bin/npm\n');
      const second = installPosixNpm(join(tmp, 'b'));

      expect(
        resolveNpmCliJs({ platform: 'linux', env: { PATH: `${brokenBin}:${second.binDir}` } }),
      ).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('文本 shim 指向不存在的 npm-cli.js → undefined（不发死路径，也不跳到第二份）', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'npm-exec-dead-cli-'));
    try {
      const brokenBin = join(tmp, 'broken', 'bin');
      mkdirSync(brokenBin, { recursive: true });
      writeFileSync(
        join(brokenBin, 'npm'),
        '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/../lib/node_modules/npm/bin/npm-cli.js" "$@"\n',
      );
      const second = installPosixNpm(join(tmp, 'b'));
      const missingCli = join(tmp, 'broken', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');

      const result = resolveNpmCliJs({
        platform: 'linux',
        env: { PATH: `${brokenBin}:${second.binDir}` },
        fileExists: (p) => p !== missingCli && existsSync(p),
      });
      expect(result).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('完全找不到 npm → undefined（调用方回退平台 shim）', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'npm-exec-none-'));
    try {
      expect(resolveNpmCliJs({ platform: 'linux', env: { PATH: join(tmp, 'empty') } })).toBeUndefined();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('resolveNpmCliJs — Windows .cmd / POSIX 文本 shim 布局', () => {
  it('Windows PATH 两份 npm：仍按 PATH 顺序选第一份', () => {
    const firstDir = 'C:\\first';
    const secondDir = 'C:\\second';
    const firstShim = `${firstDir}\\npm.cmd`;
    const secondShim = `${secondDir}\\npm.cmd`;
    const firstCli = `${firstDir}\\node_modules\\npm\\bin\\npm-cli.js`;
    const secondCli = `${secondDir}\\node_modules\\npm\\bin\\npm-cli.js`;
    const files = new Set([firstShim, secondShim, firstCli, secondCli]);

    const resolution = resolveNpmCliJs({
      platform: 'win32',
      env: { Path: `${firstDir};${secondDir}` },
      fileExists: (p) => files.has(p),
      readTextFile: (p) =>
        p === firstShim || p === secondShim
          ? '"%_prog%"  "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n'
          : undefined,
      realpath: (p) => p,
    });

    expect(resolution).toEqual({ npmCliJs: firstCli, source: 'path' });
    expect(resolution?.npmCliJs).not.toBe(secondCli);
  });

  it('Windows %dp0% 相对布局（%~dp0 同样认），读取面限制在 shim 体积上限', () => {
    const shimDir = 'C:\\Users\\me\\AppData\\Roaming\\npm';
    const shim = `${shimDir}\\npm.cmd`;
    const cli = `${shimDir}\\node_modules\\npm\\bin\\npm-cli.js`;
    const text = '@ECHO off\r\nCALL :find_dp0\r\n"%_prog%"  "%~dp0\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n';
    const readTextFile = vi.fn((path: string, _maxBytes: number) => (path === shim ? text : undefined));

    const resolution = resolveNpmCliJs({
      platform: 'win32',
      env: { Path: shimDir },
      fileExists: (p) => p === shim || p === cli,
      readTextFile,
      realpath: (p) => p,
    });

    expect(resolution).toEqual({ npmCliJs: cli, source: 'path' });
    expect(readTextFile).toHaveBeenCalledWith(shim, NPM_SHIM_MAX_BYTES);
  });

  it('Windows .cmd 含空格路径仍逐字符保留', () => {
    const shimDir = 'C:\\Program Files\\nodejs';
    const shim = `${shimDir}\\npm.cmd`;
    const cli = `${shimDir}\\node_modules\\npm\\bin\\npm-cli.js`;
    const text = 'IF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%"  "%dp0%\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n';

    expect(
      resolveNpmCliJs({
        platform: 'win32',
        env: { Path: shimDir },
        fileExists: (p) => p === shim || p === cli,
        readTextFile: () => text,
        realpath: (p) => p,
      }),
    ).toEqual({ npmCliJs: cli, source: 'path' });
  });

  it('POSIX $basedir 相对布局与绝对路径布局都能解析', () => {
    const shimDir = '/usr/local/bin';
    const shim = `${shimDir}/npm`;
    const cli = '/usr/local/lib/node_modules/npm/bin/npm-cli.js';

    expect(
      resolveNpmCliJs({
        platform: 'linux',
        env: { PATH: shimDir },
        fileExists: (p) => p === shim || p === cli,
        readTextFile: () => '#!/bin/sh\nexec node "$basedir/../lib/node_modules/npm/bin/npm-cli.js" "$@"\n',
        realpath: (p) => p,
      }),
    ).toEqual({ npmCliJs: cli, source: 'path' });

    expect(
      resolveNpmCliJs({
        platform: 'linux',
        env: { PATH: shimDir },
        fileExists: (p) => p === shim || p === cli,
        readTextFile: () => `#!/bin/sh\nexec node ${cli} "$@"\n`,
        realpath: (p) => p,
      }),
    ).toEqual({ npmCliJs: cli, source: 'path' });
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
