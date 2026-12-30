import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const probeState = vi.hoisted(() => ({
  specs: [] as Array<{ command: string; args: string[]; env?: Record<string, string | undefined>; shell?: boolean }>,
}));

vi.mock('../npmGlobal', () => ({ newestNpmPackage: () => undefined }));
vi.mock('../spawnProbe', () => ({
  spawnProbe: async (spec: { command: string; args: string[]; env?: Record<string, string | undefined>; shell?: boolean }) => {
    probeState.specs.push({ command: spec.command, args: spec.args, env: spec.env, shell: spec.shell });
    return {
      status: 0,
      stdout: spec.args.includes('auth') ? '{"loggedIn":true,"authMethod":"oauth"}' : '2.1.0 (Claude Code)',
      stderr: '',
    };
  },
}));

import {
  readClaudeSnapshotAsync,
  resetClaudeProbeCache,
  resolveClaudeCliWithOptions,
  resolveCommandOnPath,
  type ClaudeResolveFileSystem,
  type ResolveClaudeOptions,
} from './resolveClaude';

interface VirtualFile {
  text?: string;
  realpath?: string;
  executable?: boolean;
}

function virtualFileSystem(files: Record<string, VirtualFile>, platform: NodeJS.Platform = 'win32'): ClaudeResolveFileSystem {
  const ops = platform === 'win32' ? win32 : undefined;
  const keyOf = (path: string): string => {
    const normalized = ops ? ops.normalize(path) : path;
    return platform === 'win32' ? normalized.toLowerCase() : normalized;
  };
  const entries = new Map<string, { path: string; file: VirtualFile }>();
  for (const [path, file] of Object.entries(files)) entries.set(keyOf(path), { path, file });
  const lookup = (path: string): { path: string; file: VirtualFile } | undefined => entries.get(keyOf(path));
  return {
    isFile: (path) => lookup(path) !== undefined,
    accessExecutable: (path) => {
      if (!lookup(path)?.file.executable) throw new Error(`not executable: ${path}`);
    },
    readFile: (path) => {
      const hit = lookup(path);
      if (!hit) throw new Error(`missing file: ${path}`);
      return Buffer.from(hit.file.text ?? '');
    },
    realpath: (path) => {
      const hit = lookup(path);
      if (!hit) throw new Error(`missing file: ${path}`);
      return hit.file.realpath ?? hit.path;
    },
  };
}

function windowsOptions(files: Record<string, VirtualFile>, path: string, pathExt = '.COM;.EXE;.BAT;.CMD'): ResolveClaudeOptions {
  return {
    env: { Path: path, PATHEXT: pathExt },
    platform: 'win32',
    fileSystem: virtualFileSystem(files),
  };
}

const dirs: string[] = [];
afterEach(() => {
  probeState.specs.length = 0;
  resetClaudeProbeCache();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  // realpath：Windows 的 tmpdir() 可能给 8.3 短名（RUNNER~1），解析侧会实解析，
  // 不先归一化会让「产品输出 vs 测试期望」在同一目录上判成两个字符串。
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'cs-claude-path-')));
  dirs.push(dir);
  return dir;
}

describe('resolveClaudeCli — Windows PATH 直启', () => {
  it('自定义裸命令命中真实 ccode.exe，多行 system prompt 与 resume/add-dir 保持独立 argv', () => {
    const exe = 'C:\\second\\ccode.exe';
    const opts = windowsOptions(
      {
        [exe]: {},
        'C:\\second\\ccode.cmd': { text: '"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*' },
      },
      '"C:\\first path";C:\\second',
      '.CMD;.EXE',
    );
    const prompt = '第一段工具提示\n\n第二段系统提示\r\n第三段';
    const resumeId = '7a1a6f9d-1111-4222-8333-444455556666';
    const args = ['--append-system-prompt', prompt, '--resume', resumeId, '--add-dir', 'D:\\work root'];
    const spec = resolveClaudeCliWithOptions(args, 'ccode', opts);

    // PATHEXT 声明 .CMD 优先，但真实查找必须尊重其顺序；本例用 .CMD;.EXE 验证顺序，
    // 下一用例用常规 .EXE;.CMD 钉住用户机器上的优先级。
    expect(spec.command).toBe('C:\\second\\ccode.cmd');
    expect(spec.shell).toBe(true);

    const exeFirst = windowsOptions(
      {
        [exe]: {},
        'C:\\second\\ccode.cmd': { text: 'SET ANTHROPIC_BASE_URL=https://proxy.invalid\r\n' },
      },
      '"C:\\first path";C:\\second',
      '.EXE;.CMD',
    );
    const direct = resolveClaudeCliWithOptions(args, 'ccode', exeFirst);
    expect(direct).toEqual({
      command: exe,
      args,
      label: exe,
      shell: false,
      installType: 'native',
    });
    expect(direct.args[1]).toBe(prompt);
    expect(direct.args.slice(2, 4)).toEqual(['--resume', resumeId]);
    expect(direct.args.slice(4)).toEqual(['--add-dir', 'D:\\work root']);
  });

  it('PATHEXT 常规顺序优先 exe；无扩展名 POSIX 脚本绝不命中', () => {
    const opts = windowsOptions(
      {
        'C:\\npm\\claude': { text: '#!/bin/sh\n' },
        'C:\\npm\\claude.exe': {},
        'C:\\npm\\claude.cmd': { text: 'exit 1\r\n' },
      },
      'C:\\npm',
    );
    expect(resolveCommandOnPath('claude', opts)).toBe('C:\\npm\\claude.exe');

    const posixOnly = windowsOptions({ 'C:\\npm\\claude': { text: '#!/bin/sh\n' } }, 'C:\\npm');
    expect(resolveCommandOnPath('claude', posixOnly)).toBeUndefined();
  });

  it('npm v1 cmd/ps1 shim 解包 cli.js；v2 shim 解包 bin/claude.exe', () => {
    const cli = 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js';
    const native = 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    const cmd = `@ECHO off\r\nSET dp0=%~dp0\r\nSET "_prog=node"\r\nSET PATHEXT=%PATHEXT:;.JS;=;%\r\n"%_prog%" "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n`;
    const ps1 = `$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent\n& "$basedir/node_modules/@anthropic-ai/claude-code/cli.js" $args\n`;
    const cmdOpts = windowsOptions({ 'C:\\npm\\claude.cmd': { text: cmd }, [cli]: {} }, 'C:\\npm', '.CMD');
    const cmdSpec = resolveClaudeCliWithOptions(['--resume', 'synth-id'], 'claude', cmdOpts);
    expect(cmdSpec.command).toBe(process.execPath);
    expect(cmdSpec.args).toEqual([cli, '--resume', 'synth-id']);
    expect(cmdSpec.shell).toBe(false);
    expect(cmdSpec.installType).toBe('npm');

    const psOpts = windowsOptions({ 'C:\\npm\\claude.ps1': { text: ps1 }, [cli]: {} }, 'C:\\npm', '.PS1');
    const psSpec = resolveClaudeCliWithOptions([], 'claude', psOpts);
    expect(psSpec.command).toBe(process.execPath);
    expect(psSpec.args).toEqual([cli]);
    expect(psSpec.shell).toBe(false);
    expect(psSpec.installType).toBe('npm');

    const nativeCmd = '"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n';
    const v2Opts = windowsOptions({ 'C:\\npm\\claude.cmd': { text: nativeCmd }, [native]: {} }, 'C:\\npm', '.CMD');
    const v2Spec = resolveClaudeCliWithOptions([], 'claude', v2Opts);
    expect(v2Spec).toEqual({ command: native, args: [], label: native, shell: false, installType: 'npm' });

    const pnpmCli = 'C:\\pnpm\\node_modules\\@anthropic-ai\\claude-code\\cli.js';
    const pnpmCmd = '"%~dp0\\..\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n';
    const pnpmOpts = windowsOptions({ 'C:\\pnpm\\bin\\claude.cmd': { text: pnpmCmd }, [pnpmCli]: {} }, 'C:\\pnpm\\bin', '.CMD');
    const pnpmSpec = resolveClaudeCliWithOptions(['--resume', 'synth-id'], 'claude', pnpmOpts);
    expect(pnpmSpec.command).toBe(process.execPath);
    expect(pnpmSpec.args).toEqual([pnpmCli, '--resume', 'synth-id']);
    expect(pnpmSpec.shell).toBe(false);
    expect(pnpmSpec.installType).toBe('npm');
  });

  it('自定义环境或附加参数的包装脚本禁止解包；标准 PowerShell shim 解包失败才回退同目录 exe', () => {
    const wrapper = 'C:\\tools\\ccode.cmd';
    const target = 'C:\\tools\\node_modules\\@anthropic-ai\\claude-code\\cli.js';
    const opts = windowsOptions(
      {
        [wrapper]: { text: `@ECHO off\r\nSET ANTHROPIC_BASE_URL=https://proxy.example\r\nnode "%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n` },
        [target]: {},
      },
      'C:\\tools',
      '.CMD',
    );
    const spec = resolveClaudeCliWithOptions(['--resume', 'synth-id'], 'ccode', opts);
    expect(spec).toEqual({ command: wrapper, args: ['--resume', 'synth-id'], label: wrapper, shell: true, installType: 'path' });

    const flagWrapper = 'C:\\tools\\ccode-flags.cmd';
    const flagExe = 'C:\\tools\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    const flagOpts = windowsOptions(
      {
        [flagWrapper]: { text: '@ECHO off\r\n"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" --settings "C:\\tools\\custom.json" %*\r\n' },
        [flagExe]: {},
      },
      'C:\\tools',
      '.CMD',
    );
    const flagSpec = resolveClaudeCliWithOptions(['--resume', 'synth-id'], 'ccode-flags', flagOpts);
    expect(flagSpec).toEqual({ command: flagWrapper, args: ['--resume', 'synth-id'], label: flagWrapper, shell: true, installType: 'path' });

    const customPs1 = 'C:\\tools\\custom.ps1';
    const customExe = 'C:\\tools\\custom.exe';
    const customPsOpts = windowsOptions(
      {
        [customPs1]: { text: '$env:ANTHROPIC_BASE_URL="https://proxy.example"\n& "$PSScriptRoot\\custom.exe" $args\n' },
        [customExe]: {},
      },
      'C:\\tools',
      '.PS1',
    );
    const customPsSpec = resolveClaudeCliWithOptions([], 'custom', customPsOpts);
    expect(customPsSpec).toEqual({
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', customPs1],
      label: `powershell ${customPs1}`,
      shell: false,
      installType: 'path',
    });

    const ps1 = 'C:\\tools\\claude.ps1';
    const exe = 'C:\\tools\\claude.exe';
    const fallbackOpts = windowsOptions(
      {
        [ps1]: { text: '# standard wrapper without inline node_modules path\n& "$PSScriptRoot\\claude.exe" $args\n' },
        [exe]: {},
      },
      'C:\\tools',
      '.PS1',
    );
    const fallback = resolveClaudeCliWithOptions([], 'claude', fallbackOpts);
    expect(fallback.command).toBe(exe);
    expect(fallback.shell).toBe(false);
  });

  it('含分隔符的不存在路径 shell:false；同名目录不被当作 PATH 可执行文件', () => {
    const missing = resolveClaudeCliWithOptions([], 'D:\\missing\\ccode.exe', windowsOptions({}, 'C:\\tools'));
    expect(missing.shell).toBe(false);

    const root = tempDir();
    mkdirSync(join(root, process.platform === 'win32' ? 'ccode.exe' : 'ccode'));
    expect(resolveCommandOnPath('ccode', { env: { PATH: root }, platform: process.platform })).toBeUndefined();
    expect(
      resolveCommandOnPath('ccode', {
        env: { PATH: '/virtual-bin' },
        platform: 'linux',
        fileSystem: virtualFileSystem({}, 'linux'),
      }),
    ).toBeUndefined();
  });

  it('Windows explicitEntry 剥离外层引号、无扩展名路径探测可执行扩展名，且 nativeCandidates 使用 win32 分隔符', () => {
    const quotedExe = 'C:\\tools\\my dir\\ccode.exe';
    const quotedSpec = resolveClaudeCliWithOptions(
      ['--resume', 'synth-id'],
      `  "${quotedExe}"  `,
      windowsOptions({ [quotedExe]: {} }, ''),
    );
    expect(quotedSpec).toEqual({
      command: quotedExe,
      args: ['--resume', 'synth-id'],
      label: quotedExe,
      shell: false,
      installType: 'native',
    });

    const probedExe = 'C:\\tools\\ccode.exe';
    const probedExeSpec = resolveClaudeCliWithOptions(
      [],
      'C:\\tools\\ccode',
      windowsOptions({ [probedExe]: {} }, ''),
    );
    expect(probedExeSpec).toEqual({
      command: probedExe,
      args: [],
      label: probedExe,
      shell: false,
      installType: 'native',
    });

    const probedPs1 = 'C:\\tools\\ccode-ps.ps1';
    const probedPs1Spec = resolveClaudeCliWithOptions(
      [],
      'C:\\tools\\ccode-ps',
      windowsOptions({ [probedPs1]: { text: '# ps1\n' } }, ''),
    );
    expect(probedPs1Spec).toEqual({
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', probedPs1],
      label: `powershell ${probedPs1}`,
      shell: false,
      installType: 'path',
    });

    const nativeWinExe = 'C:\\Users\\alice\\.local\\bin\\claude.exe';
    const nativeWinSpec = resolveClaudeCliWithOptions(['--version'], undefined, {
      env: {
        PATH: '',
        USERPROFILE: 'C:\\Users\\alice',
        LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      },
      platform: 'win32',
      fileSystem: virtualFileSystem({ [nativeWinExe]: {} }, 'win32'),
    });
    expect(nativeWinSpec).toMatchObject({
      command: nativeWinExe,
      args: ['--version'],
      label: nativeWinExe,
      installType: 'native',
    });
    expect(nativeWinSpec.shell).toBeFalsy();
    expect(nativeWinSpec.command).not.toContain('/');
  });
});

describe('resolveClaudeCli — POSIX 与默认 PATH', () => {
  it('可执行 symlink 展开到 npm cli.js，并以 Node + 参数数组直启（virtualFileSystem 跨平台）', () => {
    const cli = '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js';
    const link = '/usr/local/bin/ccode';
    const fileSystem = virtualFileSystem(
      {
        [link]: { executable: true, realpath: cli },
        [cli]: { executable: true, text: '// synthetic Claude entry\n' },
      },
      'linux',
    );
    const spec = resolveClaudeCliWithOptions(['--resume', 'synth-id'], 'ccode', {
      env: { PATH: '/usr/local/bin' },
      platform: 'linux',
      fileSystem,
    });
    expect(spec.command).toBe(process.execPath);
    expect(spec.args).toEqual([cli, '--resume', 'synth-id']);
    expect(spec.shell).toBe(false);
    expect(spec.installType).toBe('npm');

    const quotedPosixSpec = resolveClaudeCliWithOptions([], `'/opt/claude/bin/claude'`, {
      env: { PATH: '' },
      platform: 'linux',
      fileSystem: virtualFileSystem({ '/opt/claude/bin/claude': { executable: true } }, 'linux'),
    });
    expect(quotedPosixSpec).toEqual({
      command: '/opt/claude/bin/claude',
      args: [],
      label: '/opt/claude/bin/claude',
      shell: false,
      installType: 'native',
    });
  });

  it.skipIf(process.platform === 'win32')('POSIX 真实 symlink 展开到 npm cli.js，并以 Node + 参数数组直启', () => {
    const root = tempDir();
    const bin = join(root, 'bin');
    const cli = join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    mkdirSync(dirname(cli), { recursive: true });
    mkdirSync(bin, { recursive: true });
    writeFileSync(cli, '// synthetic Claude entry\n');
    chmodSync(cli, 0o755);
    const link = join(bin, 'ccode');
    symlinkSync(cli, link);

    const spec = resolveClaudeCliWithOptions(['--resume', 'synth-id'], 'ccode', {
      env: { PATH: bin },
      platform: 'linux',
    });
    expect(spec.command).toBe(process.execPath);
    expect(spec.args).toEqual([cli, '--resume', 'synth-id']);
    expect(spec.shell).toBe(false);
    expect(spec.installType).toBe('npm');
  });

  it('默认 claude 经 PATH 命中真实可执行文件时不再 shell:true', () => {
    const fileSystem = virtualFileSystem({ '/opt/claude/bin/claude': { executable: true } }, 'linux');
    const spec = resolveClaudeCliWithOptions(['--resume', 'synth-id'], undefined, {
      env: { PATH: '/opt/claude/bin' },
      platform: 'linux',
      fileSystem,
    });
    expect(spec).toEqual({
      command: '/opt/claude/bin/claude',
      args: ['--resume', 'synth-id'],
      label: '/opt/claude/bin/claude',
      shell: false,
      installType: 'native',
    });
  });

  it('probeAuthAsync 透传 claudeSpawnEnv 且 buildClaudeSnapshot 对 .ps1 返回真实脚本路径', async () => {
    const root = tempDir();
    const cliJs = join(root, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
    mkdirSync(dirname(cliJs), { recursive: true });
    writeFileSync(cliJs, '// synthetic cli.js\n');

    const prevApiKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const snap = await readClaudeSnapshotAsync(cliJs);
      expect(snap.installed).toBe(true);
      expect(snap.cliPath).toBe(cliJs);
      expect(snap.loggedIn).toBe(true);
      expect(snap.authMethod).toBe('oauth');
      const authProbe = probeState.specs.find((s) => s.args.includes('auth'));
      expect(authProbe?.command).toBe(process.execPath);
      expect(authProbe?.env?.ELECTRON_RUN_AS_NODE).toBe('1');
    } finally {
      if (prevApiKey !== undefined) process.env.ANTHROPIC_API_KEY = prevApiKey;
    }

    const ps1Path = join(root, 'custom.ps1');
    writeFileSync(ps1Path, '# custom wrapper\n');
    resetClaudeProbeCache();
    probeState.specs.length = 0;
    const prevPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const psSnap = await readClaudeSnapshotAsync(ps1Path);
      expect(psSnap.installed).toBe(true);
      expect(psSnap.cliPath).toBe(ps1Path);
    } finally {
      if (prevPlatform) Object.defineProperty(process, 'platform', prevPlatform);
    }
  });
});
