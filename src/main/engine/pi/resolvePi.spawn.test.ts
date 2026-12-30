/**
 * resolvePi 启动形态回归 —— **真实 spawn**（不是只断言布尔）。
 *
 * R2 审查 P1-1：`shell:true` 会把 args 拼成命令行（Node DEP0190），带空格/换行/
 * shell 元字符的 `--session-dir`、`--append-system-prompt` 会被解释甚至注入。
 * 契约 408 要求：Windows 的 `.cmd/.ps1` 入口必须**解析出 cli.js / 官方启动器后用 node 直接执行**，
 * 参数边界由 argv 数组保证。本文件：
 *   ① 解析 npm / pnpm / PowerShell / 官方托管安装器 shim；
 *   ② 用解析结果**真实 spawn**，把含空格、换行、`$()`、反引号、引号、`%PATH%`、
 *      `; rm -rf` 的参数原样送进子进程，断言 `process.argv` 逐字节相等；
 *   ③ PATH 解析 + 解析失败时抛可行动错误（绝不回落 shell）。
 */

import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const syncSpawnMocks = vi.hoisted(() => ({
  override: undefined as ((...args: unknown[]) => unknown) | undefined,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: (...args: unknown[]) =>
      syncSpawnMocks.override
        ? syncSpawnMocks.override(...args)
        : (actual.spawnSync as (...a: unknown[]) => unknown)(...args),
  };
});

import type { CliResolveFileSystem } from '../../platform/cliExecutable';
import { clearSystemNodeCache } from '../systemNode';
import {
  PI_MIN_VERSION,
  PI_NPM_PACKAGE,
  assertPiProtocolVersion,
  findPiOnPath,
  nodeVersionSupported,
  parsePiShimEntry,
  readPiSnapshotAsync,
  resolvePiCli,
  resolvePiEntry,
} from './resolvePi';
import { summarizeSpawnArgs } from './PiTransport';

// 单测跑在纯 Node 下：`resolveSystemNode` 会排除 `process.execPath`（避免 Electron
// 自带的旧 Node），于是找不到「系统 Node」。用官方逃生门 PI_NODE 指向当前运行时。
const prevPiNode = process.env.PI_NODE;
beforeAll(() => {
  process.env.PI_NODE = process.execPath;
});
afterAll(() => {
  if (prevPiNode === undefined) delete process.env.PI_NODE;
  else process.env.PI_NODE = prevPiNode;
});

/** 临时目录里造一个「假 Pi 包」：cli.js 把收到的 argv 原样打回 stdout。 */
function makeFakePi(): { dir: string; cliJs: string } {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-pi-shim-')));
  const cliJs = join(dir, 'node_modules', ...PI_NPM_PACKAGE.split('/'), 'dist', 'bundle', 'cli.js');
  mkdirSync(join(cliJs, '..'), { recursive: true });
  writeFileSync(
    cliJs,
    "if (process.argv.includes('--version')) process.stdout.write('1.11.0\\n'); else process.stdout.write(JSON.stringify(process.argv.slice(2)) + '\\n');\n",
    'utf8',
  );
  return { dir, cliJs };
}

const MANAGED_CMD_TEXT = [
  '@ECHO off',
  'SETLOCAL',
  'SET "node=node"',
  '"%node%" "%~dp0pi-launcher.js" %*',
  'SET "pi_exit_code=%ERRORLEVEL%"',
  'IF "%pi_exit_code%"=="9009" (',
  '  IF "%node%"=="node" (',
  '    "%SystemRoot%\\System32\\where.exe" /Q node',
  '    IF ERRORLEVEL 1 GOTO node_missing',
  '  ) ELSE IF NOT EXIST "%node%" GOTO node_missing',
  ')',
  'EXIT /B %pi_exit_code%',
  ':node_missing',
  'ECHO Pi could not find Node.js. Install Node.js 22.19.0 or newer, or rerun the installer at https://pi.dev. 1>&2',
  'EXIT /B %pi_exit_code%',
  '',
].join('\r\n');

function windowsVirtualFs(files: Record<string, { text?: string; realpath?: string }>): CliResolveFileSystem {
  const entries = new Map(
    Object.entries(files).map(([filePath, file]) => [win32.normalize(filePath).toLowerCase(), { path: filePath, ...file }]),
  );
  const lookup = (filePath: string) => entries.get(win32.normalize(filePath).toLowerCase());
  return {
    isFile: (filePath) => lookup(filePath) !== undefined,
    accessExecutable: () => undefined,
    readFile: (filePath) => {
      const hit = lookup(filePath);
      if (!hit) throw new Error(`missing file: ${filePath}`);
      return Buffer.from(hit.text ?? '');
    },
    realpath: (filePath) => {
      const hit = lookup(filePath);
      if (!hit) throw new Error(`missing file: ${filePath}`);
      return hit.realpath ?? hit.path;
    },
  };
}

function makeManagedWindowsPi() {
  const bin = 'C:\\Users\\alice\\.pi\\agent\\bin';
  const install = 'C:\\Users\\alice\\.pi\\agent\\install';
  const cmd = win32.join(bin, 'pi.cmd');
  const extensionless = win32.join(bin, 'pi');
  const launcher = win32.join(bin, 'pi-launcher.js');
  const releaseCli = win32.join(
    install,
    'releases',
    '1.11.0',
    'node_modules',
    ...PI_NPM_PACKAGE.split('/'),
    'dist',
    'bundle',
    'cli.js',
  );
  const opts = {
    env: { Path: bin, PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1' },
    platform: 'win32' as const,
    fileSystem: windowsVirtualFs({
      [extensionless]: { text: '#!/bin/sh\nexec node "$(dirname "$0")/pi-launcher.js" "$@"\n' },
      [cmd]: { text: MANAGED_CMD_TEXT },
      [win32.join(bin, 'pi.ps1')]: { text: '& "$PSScriptRoot/pi-launcher.js" $args\n' },
      [launcher]: { text: '// official managed launcher' },
      [win32.join(install, 'current-version')]: { text: '1.11.0\n' },
      [releaseCli]: { text: '// versioned release entry' },
    }),
  };
  return { bin, cmd, extensionless, launcher, opts };
}

function makeManagedPi(): { dir: string; shim: string; launcher: string } {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-pi-managed-')));
  const bin = join(dir, 'bin');
  const install = join(dir, 'install');
  const shim = join(bin, 'pi.cmd');
  const launcher = join(bin, 'pi-launcher.js');
  const cliJs = join(install, 'releases', '1.11.0', 'node_modules', ...PI_NPM_PACKAGE.split('/'), 'dist', 'bundle', 'cli.js');
  mkdirSync(join(cliJs, '..'), { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(shim, MANAGED_CMD_TEXT, 'utf8');
  writeFileSync(join(install, 'current-version'), '1.11.0\n', 'utf8');
  writeFileSync(
    cliJs,
    "if (process.argv.includes('--version')) process.stdout.write('1.11.0\\n'); else process.stdout.write(JSON.stringify(process.argv.slice(2)) + '\\n');\n",
    'utf8',
  );
  writeFileSync(
    launcher,
    [
      "const { readFileSync } = require('node:fs');",
      "const { join } = require('node:path');",
      "const version = readFileSync(join(__dirname, '..', 'install', 'current-version'), 'utf8').trim();",
      `require(join(__dirname, '..', 'install', 'releases', version, 'node_modules', '${PI_NPM_PACKAGE}', 'dist', 'bundle', 'cli.js'));`,
    ].join('\n'),
    'utf8',
  );
  return { dir, shim, launcher };
}

function npmCmdShim(dir: string, cliRel: string): string {
  const shim = join(dir, 'pi.cmd');
  // npm 生成器形态（关键行逐字取自真实 shim）：`"%dp0%\\<rel>" %*`
  writeFileSync(
    shim,
    [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${cliRel}" %*`,
      '',
    ].join('\r\n'),
    'utf8',
  );
  return shim;
}

/** 真实 spawn 解析结果并返回子进程看到的 argv。 */
function spawnArgv(spec: { command: string; args: string[] }): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => (out += d));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => (err += d));
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code !== 0) reject(new Error(`child exited ${code}: ${err}`));
      else resolve(JSON.parse(out.trim()) as string[]);
    });
  });
}

/** 参数保真的「恶劣样本」：空格 / 换行 / shell 元字符 / 引号 / 百分号 / 分号。 */
const HOSTILE_ARGS = [
  '--session-dir',
  '/tmp/pi sessions/with space',
  '--append-system-prompt',
  'line1\nline2 $(touch /tmp/pwned) `id` ; rm -rf / "quoted" %PATH% & | > <',
  '--session',
  '/tmp/pi sessions/sess one.jsonl',
  '--model',
  'anthropic/claude sonnet 4',
];

describe('resolvePi · shim 解析（契约 408，不经 shell）', () => {
  it('npm .cmd shim：解析出 %dp0% 指向的 cli.js', () => {
    const { dir, cliJs } = makeFakePi();
    try {
      const rel = join('node_modules', ...PI_NPM_PACKAGE.split('/'), 'dist', 'bundle', 'cli.js');
      const shim = npmCmdShim(dir, rel);
      expect(parsePiShimEntry(shim)).toBe(cliJs);
      const spec = resolvePiEntry(shim);
      expect(spec).toMatchObject({ args: [cliJs], installType: 'npm' });
      expect(spec).not.toHaveProperty('shell');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pnpm 形态（%~dp0\\..\\lib\\node_modules）与 PowerShell（$basedir）也能解析', () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-pi-pnpm-')));
    try {
      const cliJs = join(base, 'lib', 'node_modules', ...PI_NPM_PACKAGE.split('/'), 'dist', 'bundle', 'cli.js');
      mkdirSync(join(cliJs, '..'), { recursive: true });
      writeFileSync(cliJs, 'x', 'utf8');
      const binDir = join(base, 'bin');
      mkdirSync(binDir, { recursive: true });
      const pnpmShim = join(binDir, 'pi.cmd');
      const rel = join('..', 'lib', 'node_modules', ...PI_NPM_PACKAGE.split('/'), 'dist', 'bundle', 'cli.js');
      writeFileSync(pnpmShim, `"%~dp0\\${rel}" %*`, 'utf8');
      expect(parsePiShimEntry(pnpmShim)).toBe(cliJs);

      const ps1Dir = join(base, 'ps');
      mkdirSync(join(ps1Dir, 'node_modules', ...PI_NPM_PACKAGE.split('/'), 'dist', 'bundle'), { recursive: true });
      const psCli = join(ps1Dir, 'node_modules', ...PI_NPM_PACKAGE.split('/'), 'dist', 'bundle', 'cli.js');
      writeFileSync(psCli, 'x', 'utf8');
      const ps1 = join(ps1Dir, 'pi.ps1');
      writeFileSync(ps1, `#!/usr/bin/env pwsh\n& "$basedir/node_modules/${PI_NPM_PACKAGE}/dist/bundle/cli.js" $args\n`, 'utf8');
      expect(parsePiShimEntry(ps1)).toBe(psCli);
      expect(resolvePiEntry(ps1)).toMatchObject({ args: [psCli] });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('解析不出 cli.js 的 shim：抛可行动错误（绝不回落 shell）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-pi-badshim-'));
    try {
      const shim = join(dir, 'pi.cmd');
      writeFileSync(shim, '@echo off\r\nsomething.exe %*\r\n', 'utf8');
      expect(resolvePiEntry(shim)).toBeUndefined();
      expect(() => resolvePiCli([], shim)).toThrow(/无法解析 Pi 启动入口/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolvePi · 官方托管安装器（issue #45）', () => {
  it('PATH 自动探测选择 pi.cmd，并解析到稳定的 pi-launcher.js', () => {
    const fixture = makeManagedWindowsPi();
    expect(findPiOnPath(fixture.opts.env, fixture.opts)).toBe(fixture.cmd);
    expect(parsePiShimEntry(fixture.cmd, fixture.opts)).toBe(fixture.launcher);
    const spec = resolvePiCli(['--mode', 'rpc'], undefined, fixture.opts);
    expect(spec).toMatchObject({
      command: process.execPath,
      args: [fixture.launcher, '--mode', 'rpc'],
      entry: fixture.cmd,
      installType: 'path',
    });
    expect(spec.shell).not.toBe(true);
  });

  it.each(['pi.cmd', 'pi'] as const)('显式 %s 与自动探测使用同一个稳定启动器', (name) => {
    const fixture = makeManagedWindowsPi();
    const explicit = name === 'pi.cmd' ? fixture.cmd : fixture.extensionless;
    const spec = resolvePiCli(['--version'], explicit, fixture.opts);
    expect(spec).toMatchObject({
      command: process.execPath,
      args: [fixture.launcher, '--version'],
      entry: explicit,
      installType: 'native',
    });
    expect(spec.shell).not.toBe(true);
  });

  it('真实启动官方 launcher：由 current-version 选择 release，argv 逐字节保真', async () => {
    const { dir, shim, launcher } = makeManagedPi();
    try {
      const spec = resolvePiCli(HOSTILE_ARGS, shim);
      expect(spec.args).toEqual([launcher, ...HOSTILE_ARGS]);
      expect(await spawnArgv(spec)).toEqual(HOSTILE_ARGS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('异步设置快照经官方 launcher 返回安装状态与当前版本', async () => {
    const { dir, shim } = makeManagedPi();
    try {
      await expect(readPiSnapshotAsync(shim)).resolves.toMatchObject({
        installed: true,
        cliPath: shim,
        version: '1.11.0',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolvePi · 真实 spawn 参数保真', () => {
  it('★ .cmd shim 解析后真实 spawn：空格/换行/shell 元字符逐字节原样到达子进程', async () => {
    const { dir } = makeFakePi();
    try {
      const rel = join('node_modules', ...PI_NPM_PACKAGE.split('/'), 'dist', 'bundle', 'cli.js');
      const shim = npmCmdShim(dir, rel);
      const spec = resolvePiCli(HOSTILE_ARGS, shim);
      // 启动形态是 node + cli.js：args 里没有任何 shell 拼接（cli.js 后是原样数组）。
      expect(spec.args.slice(1)).toEqual(HOSTILE_ARGS);
      const seen = await spawnArgv(spec);
      expect(seen).toEqual(HOSTILE_ARGS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('★ PATH 入口：findPiOnPath 命中后按入口形态启动，参数仍逐字节保真', async () => {
    const { dir, cliJs } = makeFakePi();
    try {
      // POSIX 形态：bin/pi 指向 cli.js（npm 全局安装的真实布局）；Windows 用 .cmd。
      let entry: string;
      if (process.platform === 'win32') {
        entry = npmCmdShim(dir, join('node_modules', ...PI_NPM_PACKAGE.split('/'), 'dist', 'bundle', 'cli.js'));
      } else {
        const binDir = join(dir, 'bin');
        mkdirSync(binDir, { recursive: true });
        entry = join(binDir, 'pi');
        writeFileSync(entry, `#!/bin/sh\nexec node "${cliJs}" "$@"\n`, 'utf8');
        chmodSync(entry, 0o755);
      }
      const pathDir = join(entry, '..');
      expect(findPiOnPath({ PATH: pathDir })).toBe(entry);
      const spec = resolvePiEntry(entry);
      expect(spec).toBeDefined();
      // POSIX 脚本形态是原生执行；Windows .cmd 形态解析成 node+cli.js —— 两者都 shell:false。
      const argv = await spawnArgv({ command: spec!.command, args: [...spec!.args, ...HOSTILE_ARGS] });
      expect(argv).toEqual(HOSTILE_ARGS);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('PATH 条目带成对引号仍能命中（pathEntriesFor 去引号，顺序不变）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-path-quoted-'));
    try {
      const name = process.platform === 'win32' ? 'pi.cmd' : 'pi';
      const entry = join(dir, name);
      writeFileSync(entry, '');
      expect(findPiOnPath({ PATH: `"${dir}"` })).toBe(entry);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('PiTransport · spawn 日志摘要（不落正文/路径）', () => {
  it('★ 摘要只含参数名/计数/正文长度/会话基名，绝不含 system prompt 与完整路径', () => {
    const args = ['--mode', 'rpc', ...HOSTILE_ARGS];
    const summary = summarizeSpawnArgs(args);
    const text = JSON.stringify(summary);
    expect(summary.flags).toEqual(['--mode', '--session-dir', '--append-system-prompt', '--session', '--model']);
    expect(summary.promptChars).toBe(HOSTILE_ARGS[3]!.length);
    expect(summary.sessionFile).toBe('sess one.jsonl');
    expect(text).not.toContain('line1');
    expect(text).not.toContain('/tmp/pi sessions');
    expect(text).not.toContain('touch /tmp/pwned');
    expect(text).not.toContain('/tmp/pi sessions/with space');
  });
});


describe('resolvePi · 异步配置快照（issue #47）', () => {
  it('Node 版本门与 Pi 版本查询均不调用 spawnSync', async () => {
    const { dir, cliJs } = makeFakePi();
    const shim = npmCmdShim(dir, join('node_modules', ...PI_NPM_PACKAGE.split('/'), 'dist', 'bundle', 'cli.js'));
    clearSystemNodeCache();
    syncSpawnMocks.override = () => {
      throw new Error('async Pi snapshot must not use spawnSync');
    };
    try {
      await expect(readPiSnapshotAsync(shim)).resolves.toMatchObject({
        installed: true,
        cliPath: shim,
        version: '1.11.0',
      });
      expect(parsePiShimEntry(shim)).toBe(cliJs);
    } finally {
      syncSpawnMocks.override = undefined;
      clearSystemNodeCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('resolvePi · Node 版本门与入口类型', () => {
  it('★ nodeVersionSupported：22.19 是下限（22.18 拒绝；带 v 前缀/更高版本放行）', () => {
    expect(nodeVersionSupported('22.18.0')).toBe(false);
    expect(nodeVersionSupported('22.19.0')).toBe(true);
    expect(nodeVersionSupported('v24.20.0')).toBe(true);
    expect(nodeVersionSupported('bogus')).toBe(false);
  });

  /**
   * 支持下限的回归锚点（用户决策：pi 最低支持 1.6.0）。
   *
   * 为什么必须钉：`assertPiProtocolVersion` 只在 `PiAdapter.start()` 里守门，一旦有人
   * 把下限改回 1.4/1.5，产品就会用**未取证**的旧版本跑真实会话（当前全部真机夹具与
   * 观察期认证都是 1.6.0）。反向也钉：下限那一版必须放行，否则升级后连自己都起不来。
   */
  it('★ assertPiProtocolVersion：1.6.0 是下限（1.5.2 拒绝并给升级指引；未知版本放行）', () => {
    expect(PI_MIN_VERSION).toBe('1.6.0');
    expect(() => assertPiProtocolVersion('1.6.0')).not.toThrow();
    expect(() => assertPiProtocolVersion('1.6.1')).not.toThrow();
    expect(() => assertPiProtocolVersion('1.5.2')).toThrow(/1\.6\.0/);
    expect(() => assertPiProtocolVersion('1.4.0')).toThrow(/升级|Upgrade/);
    // 探针失败（undefined）不等于版本旧：放行，由后续协议帧暴露问题。
    expect(() => assertPiProtocolVersion(undefined)).not.toThrow();
  });

  it('★ 显式路径指向目录：给可行动错误（不是 spawn EISDIR）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-pi-dir-'));
    try {
      expect(() => resolvePiCli([], dir)).toThrow(/不是可执行文件/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
