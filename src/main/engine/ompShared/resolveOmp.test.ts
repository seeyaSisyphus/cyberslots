import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, win32 } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { CliResolveFileSystem, CliResolveOptions } from '../../platform/cliExecutable';
import { anchorCandidates, locateNpmAnchor } from '../cliUpdateDiscovery';
import { extractOmpErrorLine, findOmpBinary, isBlockedOmpProvider, resolveOmpCli } from './resolveOmp';

describe('resolveOmpCli — 安装形态（升级定位用）', () => {
  const original = {
    LOCALAPPDATA: process.env.LOCALAPPDATA,
    APPDATA: process.env.APPDATA,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    PATH: process.env.PATH,
    Path: process.env.Path,
  };
  let dir = '';

  const restoreEnv = (key: keyof typeof original): void => {
    if (original[key] === undefined) delete process.env[key];
    else process.env[key] = original[key];
  };

  const isolate = (): string => {
    dir = mkdtempSync(join(tmpdir(), 'cs-omp-install-'));
    process.env.LOCALAPPDATA = join(dir, 'local');
    process.env.APPDATA = join(dir, 'appdata');
    process.env.HOME = join(dir, 'home');
    process.env.USERPROFILE = join(dir, 'home');
    process.env.PATH = dir;
    process.env.Path = dir;
    return dir;
  };

  afterEach(() => {
    restoreEnv('LOCALAPPDATA');
    restoreEnv('APPDATA');
    restoreEnv('HOME');
    restoreEnv('USERPROFILE');
    restoreEnv('PATH');
    restoreEnv('Path');
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('官方安装器落点 %LOCALAPPDATA%\\omp\\omp.exe → native', () => {
    isolate();
    const exe = join(process.env.LOCALAPPDATA!, 'omp', 'omp.exe');
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, '');
    const spec = resolveOmpCli([]);
    expect(spec.command).toBe(exe);
    expect(spec.installType).toBe('native');
  });

  it('用户级 ~/.local/bin/omp（Windows 为 .exe）→ native', () => {
    isolate();
    const bin = join(
      process.env.HOME!,
      '.local',
      'bin',
      process.platform === 'win32' ? 'omp.exe' : 'omp',
    );
    mkdirSync(dirname(bin), { recursive: true });
    writeFileSync(bin, '');
    const spec = resolveOmpCli([]);
    expect(spec.command).toBe(bin);
    expect(spec.installType).toBe('native');
  });

  it('都找不到 → PATH 形态（path）', () => {
    isolate();
    const spec = resolveOmpCli([]);
    expect(spec.command).toBe('omp');
    expect(spec.installType).toBe('path');
  });
});


describe('resolveOmpCli — Windows npm+bun 参数边界', () => {
  const appData = 'C:\\Users\\test\\AppData\\Roaming';
  const npmDir = `${appData}\\npm`;
  const bunCmd = `${npmDir}\\bun.cmd`;
  const ompCmd = `${npmDir}\\omp.cmd`;
  const cliJs = `${npmDir}\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js`;
  const ompManagedRoot = `${npmDir}\\node_modules\\@oh-my-pi\\pi-coding-agent`;
  const savedAppData = process.env.APPDATA;

  afterEach(() => {
    if (savedAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = savedAppData;
  });

  function virtualFs(
    files: Record<string, string | { text?: string; realpath?: string }>,
    platform: NodeJS.Platform = 'win32',
  ): CliResolveFileSystem {
    const keyOf = (filePath: string): string =>
      platform === 'win32' ? win32.normalize(filePath).toLowerCase() : filePath;
    const entries = new Map<string, { path: string; text: string; realpath?: string }>();
    for (const [filePath, entry] of Object.entries(files)) {
      const normalized = typeof entry === 'string' ? { text: entry } : entry;
      entries.set(keyOf(filePath), { path: filePath, text: normalized.text ?? '', realpath: normalized.realpath });
    }
    const lookup = (filePath: string) => entries.get(keyOf(filePath));
    return {
      isFile: (filePath) => lookup(filePath) !== undefined,
      accessExecutable: () => undefined,
      readFile: (filePath) => {
        const hit = lookup(filePath);
        if (!hit) throw new Error(`missing file: ${filePath}`);
        return Buffer.from(hit.text);
      },
      realpath: (filePath) => {
        const hit = lookup(filePath);
        if (!hit) throw new Error(`missing file: ${filePath}`);
        return hit.realpath ?? hit.path;
      },
    };
  }

  function options(
    files: Record<string, string | { text?: string; realpath?: string }>,
    path = 'C:\\empty',
  ): CliResolveOptions {
    return {
      env: { APPDATA: appData, Path: path, PATHEXT: '.EXE;.CMD;.PS1' },
      platform: 'win32',
      fileSystem: virtualFs(files, 'win32'),
    };
  }

  it('bun.cmd 解包到真实 bun.exe 后 shell:false 直跑 cli.js，且升级锚定到 @oh-my-pi/pi-coding-agent 而非 bun', () => {
    process.env.APPDATA = appData;
    const bunExe = `${npmDir}\\node_modules\\bun\\bin\\bun.exe`;
    const prompt = 'first paragraph\n\nsecond paragraph';
    const args = ['--append-system-prompt', prompt, '--session', 'C:\\sessions\\omp session.jsonl'];
    const opts = options({
      [bunCmd]: '"%~dp0\\node_modules\\bun\\bin\\bun.exe" %*\r\n',
      [bunExe]: '',
      [cliJs]: '',
    });
    const spec = resolveOmpCli(args, undefined, opts);
    expect(spec).toMatchObject({
      command: bunExe,
      shell: false,
      installType: 'npm',
      managedRoot: ompManagedRoot,
    });
    expect(spec.args).toEqual([cliJs, ...args]);
    expect(spec.args[2]).toBe(prompt);

    const candidates = anchorCandidates(spec);
    expect(candidates[0]).toBe(ompManagedRoot);
    const anchor = locateNpmAnchor(candidates);
    expect(anchor).toMatchObject({
      prefix: 'C:/Users/test/AppData/Roaming/npm',
      packageName: '@oh-my-pi/pi-coding-agent',
      packageRoot: 'C:/Users/test/AppData/Roaming/npm/node_modules/@oh-my-pi/pi-coding-agent',
    });
    expect(findOmpBinary(undefined, opts)).toBe(cliJs);
  });

  it('omp.cmd 经 PATH 解包到 cli.js 时回填 managedRoot，findOmpBinary 返回 cli.js 且升级锚定不劫持到 bun', () => {
    process.env.APPDATA = appData;
    const bunExe = `${npmDir}\\node_modules\\bun\\bin\\bun.exe`;
    const opts = {
      env: { Path: npmDir, PATHEXT: '.EXE;.CMD' },
      platform: 'win32' as const,
      fileSystem: virtualFs({
        [ompCmd]: '"%~dp0\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js" %*\r\n',
        [bunCmd]: '"%~dp0\\node_modules\\bun\\bin\\bun.exe" %*\r\n',
        [bunExe]: '',
        [cliJs]: '',
      }),
    };
    const spec = resolveOmpCli(['--resume', 'sid'], undefined, opts);
    expect(spec).toMatchObject({
      command: bunExe,
      args: [cliJs, '--resume', 'sid'],
      shell: false,
      installType: 'npm',
      managedRoot: ompManagedRoot,
    });
    expect(locateNpmAnchor(anchorCandidates(spec))?.packageName).toBe('@oh-my-pi/pi-coding-agent');
    expect(findOmpBinary(undefined, opts)).toBe(cliJs);
    // 纵深防御：即使剥掉 managedRoot，anchorCandidates 仍必须把 JS 入口排在 npm bun.exe 之前
    expect(locateNpmAnchor(anchorCandidates({ ...spec, managedRoot: undefined }))?.packageName).toBe(
      '@oh-my-pi/pi-coding-agent',
    );
  });

  it('POSIX 符号链接解包到 node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js 时回填 managedRoot 与 cliPath', () => {
    const posixCli = '/usr/local/lib/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js';
    const posixRoot = '/usr/local/lib/node_modules/@oh-my-pi/pi-coding-agent';
    const opts: CliResolveOptions = {
      env: { PATH: '/usr/local/bin' },
      platform: 'linux',
      fileSystem: virtualFs(
        {
          '/usr/local/bin/omp': { realpath: posixCli },
          '/usr/local/bin/bun': {},
          [posixCli]: {},
        },
        'linux',
      ),
    };
    const spec = resolveOmpCli(['--version'], undefined, opts);
    expect(spec).toMatchObject({
      command: '/usr/local/bin/bun',
      args: [posixCli, '--version'],
      shell: false,
      installType: 'npm',
      managedRoot: posixRoot,
    });
    expect(findOmpBinary(undefined, opts)).toBe(posixCli);
  });

  it('找不到真实 bun.exe 时才保留 bun.cmd 兼容兜底', () => {
    const opts = options({
      [bunCmd]: '@echo off\r\nrem no executable target\r\n',
      [cliJs]: '',
    });
    const spec = resolveOmpCli(['--resume', 'sid'], undefined, opts);
    expect(spec).toMatchObject({ command: bunCmd, shell: true, installType: 'npm', managedRoot: ompManagedRoot });
    expect(spec.args).toEqual([cliJs, '--resume', 'sid']);
    expect(findOmpBinary(undefined, opts)).toBe(cliJs);
  });

  it('bun.cmd 含自定义环境变量（SET CUSTOM=1）时绝不绕过到同目录或 PATH 的 bun.exe', () => {
    const bunExe = `${npmDir}\\node_modules\\bun\\bin\\bun.exe`;
    const siblingBun = `${npmDir}\\bun.exe`;
    const pathBun = 'C:\\bun-path\\bun.exe';
    const opts = options(
      {
        [bunCmd]: '@echo off\r\nSET CUSTOM=1\r\n"%~dp0\\node_modules\\bun\\bin\\bun.exe" %*\r\n',
        [bunExe]: '',
        [siblingBun]: '',
        [pathBun]: '',
        [cliJs]: '',
      },
      'C:\\bun-path',
    );
    const spec = resolveOmpCli(['--resume', 'sid'], undefined, opts);
    expect(spec).toMatchObject({
      command: bunCmd,
      args: [cliJs, '--resume', 'sid'],
      shell: true,
      installType: 'npm',
      managedRoot: ompManagedRoot,
    });
    expect(findOmpBinary(undefined, opts)).toBe(cliJs);

    // 经 omp.cmd 走 resolveOmpEntry 时同样不得绕过 PATH 上优先命中的自定义 bun.cmd
    const pathShimDir = 'C:\\custom-bun';
    const pathBunCmd = `${pathShimDir}\\bun.cmd`;
    const pathSiblingBun = `${pathShimDir}\\bun.exe`;
    const customOmpCmd = 'C:\\tools\\omp.cmd';
    const customCliJs = 'C:\\tools\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js';
    const entryOpts: CliResolveOptions = {
      env: { Path: `${pathShimDir};C:\\tools`, PATHEXT: '.CMD;.EXE' },
      platform: 'win32',
      fileSystem: virtualFs({
        [customOmpCmd]: '"%~dp0\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js" %*\r\n',
        [customCliJs]: '',
        [pathBunCmd]: '@echo off\r\nSET CUSTOM=1\r\n"%~dp0\\bun.exe" %*\r\n',
        [pathSiblingBun]: '',
      }),
    };
    const entrySpec = resolveOmpCli(['--v'], undefined, entryOpts);
    expect(entrySpec).toMatchObject({
      command: customOmpCmd,
      args: ['--v'],
      shell: true,
      installType: 'path',
    });
  });

  it('PATH 上的独立 bun.exe 优先于陈旧的 APPDATA\\npm\\bun.cmd', () => {
    const staleBunExe = `${npmDir}\\node_modules\\bun\\bin\\bun.exe`;
    const pathBunExe = 'C:\\Users\\test\\.bun\\bin\\bun.exe';
    const npmOpts = options(
      {
        [bunCmd]: '"%~dp0\\node_modules\\bun\\bin\\bun.exe" %*\r\n',
        [staleBunExe]: '',
        [pathBunExe]: '',
        [cliJs]: '',
      },
      'C:\\Users\\test\\.bun\\bin',
    );
    const npmSpec = resolveOmpCli(['--resume', 'sid'], undefined, npmOpts);
    expect(npmSpec).toMatchObject({
      command: pathBunExe,
      args: [cliJs, '--resume', 'sid'],
      shell: false,
      installType: 'npm',
      managedRoot: ompManagedRoot,
    });

    const toolsOmpCmd = 'C:\\tools\\omp.cmd';
    const toolsCliJs = 'C:\\tools\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js';
    const pathOpts: CliResolveOptions = {
      env: { APPDATA: appData, Path: 'C:\\Users\\test\\.bun\\bin;C:\\tools', PATHEXT: '.EXE;.CMD' },
      platform: 'win32',
      fileSystem: virtualFs({
        [toolsOmpCmd]: '"%~dp0\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js" %*\r\n',
        [toolsCliJs]: '',
        [bunCmd]: '"%~dp0\\node_modules\\bun\\bin\\bun.exe" %*\r\n',
        [staleBunExe]: '',
        [pathBunExe]: '',
      }),
    };
    const pathSpec = resolveOmpCli(['--v'], undefined, pathOpts);
    expect(pathSpec).toMatchObject({
      command: pathBunExe,
      args: [toolsCliJs, '--v'],
      shell: false,
      installType: 'npm',
      managedRoot: 'C:\\tools\\node_modules\\@oh-my-pi\\pi-coding-agent',
    });
  });

  it('不可解包的 .ps1 经 powershell.exe 启动且 findOmpBinary 返回 .ps1 路径', () => {
    const ps1 = 'C:\\tools\\omp.ps1';
    const opts: CliResolveOptions = {
      env: { Path: 'C:\\tools', PATHEXT: '.EXE;.CMD;.PS1' },
      platform: 'win32',
      fileSystem: virtualFs({ [ps1]: 'Write-Output "custom wrapper"\n' }),
    };
    const spec = resolveOmpCli(['--flag'], undefined, opts);
    expect(spec).toMatchObject({
      command: 'powershell.exe',
      args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, '--flag'],
      shell: false,
      installType: 'path',
    });
    expect(findOmpBinary(undefined, opts)).toBe(ps1);
  });
});

describe('extractOmpErrorLine — Bun 源码噪声中提取根因', () => {
  it('跳过前 7 行 Bun dump，取 ^error: 根因行', () => {
    const stderr = [
      '61929 | `)){let{promise:se,resolve:pe}=Promise.withResolvers()...',
      '61930 | ',
      '61931 | `),source:"user"};return Hpe(w,{id:s.id...',
      '61932 | `);throw new L(`multiple windows match ...',
      '61933 | ${u}`)}return s(l[0])...',
      '61934 | `),loader:"js"}})}})}function Skp(){Fwi()}...',
      '',
      'error: Settings config is invalid: /tmp/x/config.yml (moved to /tmp/x/config.yml.broken-1): SyntaxError: YAML Parse error: Unexpected token',
      '    at #Me (file:///cli.js:61934:38999)',
    ].join('\n');
    const out = extractOmpErrorLine(stderr);
    expect(out).toBe(
      'error: Settings config is invalid: /tmp/x/config.yml (moved to /tmp/x/config.yml.broken-1): SyntaxError: YAML Parse error: Unexpected token',
    );
    expect(out).not.toContain('61929');
    expect(out).not.toContain('file://');
  });

  it('没有 error: 时取最后一个非栈行', () => {
    expect(extractOmpErrorLine('a\n    at foo (file:///x)\nWarning: models.yml validation failed')).toBe(
      'Warning: models.yml validation failed',
    );
  });
});

describe('isBlockedOmpProvider — 切断 google-antigravity 旁路', () => {
  it('拦截 google-antigravity provider 与 slug 前缀，放行常规供应商', () => {
    expect(isBlockedOmpProvider('google-antigravity')).toBe(true);
    expect(isBlockedOmpProvider('GOOGLE-ANTIGRAVITY')).toBe(true);
    expect(isBlockedOmpProvider(undefined, 'google-antigravity/gemini-4-argon')).toBe(true);
    expect(isBlockedOmpProvider('openrouter', 'openrouter/anthropic/claude-sonnet-4')).toBe(false);
    expect(isBlockedOmpProvider('wb', 'wb/kimi-k3.1-pro')).toBe(false);
  });
});
