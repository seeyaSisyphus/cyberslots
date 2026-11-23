import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, win32 } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CliResolveFileSystem, CliResolveOptions } from '../platform/cliExecutable';
import type { CliInstallType } from './cliInstallType';
import { antigravitySpawnEnv, resolveAntigravityCli } from './antigravity/resolveAntigravity';
import { claudeSpawnEnv, resolveClaudeCliWithOptions } from './claude/resolveClaude';
import { codexSpawnEnv, resolveCodexCli } from './codex/resolveCodex';
import { resolveDshLaunch } from './dsh/resolveDsh';
import { kimiSpawnEnv, resolveKimiCli } from './kimi/resolveKimi';
import { OmpAdapter } from './omp/OmpAdapter';
import { OmpTransport, type OmpTransportOptions } from './omp/rpcTransport';
import { resolveOmpCli } from './ompShared/resolveOmp';
import { opencodeSpawnEnv, resolveOpencodeCli } from './opencode/resolveOpencode';
import { resolvePiCli } from './pi/resolvePi';
import * as systemNode from './systemNode';
import { clearSystemNodeCache } from './systemNode';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: unknown[]) => spawnMock(...args) };
});
vi.mock('./npmGlobal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./npmGlobal')>();
  return { ...actual, newestNpmPackage: () => undefined, npmNodeModulesRoots: () => [] };
});

interface VirtualFile {
  text?: string;
}

function virtualFileSystem(files: Record<string, VirtualFile>): CliResolveFileSystem {
  const keyOf = (filePath: string): string => win32.normalize(filePath).toLowerCase();
  const entries = new Map<string, { path: string; file: VirtualFile }>();
  for (const [filePath, file] of Object.entries(files)) entries.set(keyOf(filePath), { path: filePath, file });
  const lookup = (filePath: string): { path: string; file: VirtualFile } | undefined => entries.get(keyOf(filePath));
  return {
    isFile: (filePath) => lookup(filePath) !== undefined,
    accessExecutable: () => undefined,
    readFile: (filePath) => {
      const hit = lookup(filePath);
      if (!hit) throw new Error(`missing file: ${filePath}`);
      return Buffer.from(hit.file.text ?? '');
    },
    realpath: (filePath) => {
      const hit = lookup(filePath);
      if (!hit) throw new Error(`missing file: ${filePath}`);
      return hit.path;
    },
  };
}

function windowsOptions(files: Record<string, VirtualFile>, pathEntries = '"C:\\npm"'): CliResolveOptions {
  return {
    env: { Path: pathEntries, PATHEXT: '.EXE;.CMD;.PS1' },
    platform: 'win32',
    fileSystem: virtualFileSystem(files),
  };
}

const PROMPT = 'first paragraph\n\nsecond paragraph with spaces $(id) `id` ; & | %PATH%';

interface LaunchSpec {
  command: string;
  args: string[];
  shell?: boolean;
  installType?: CliInstallType;
  env?: NodeJS.ProcessEnv;
  managedRoot?: string;
  requiresNodeCheck?: boolean;
}

interface EngineCase {
  name: string;
  command: string;
  target: string;
  args: string[];
  promptArg?: string;
  expectedCmdInstallType: CliInstallType;
  resolve: (args: string[], opts: CliResolveOptions) => LaunchSpec;
}

const cases: EngineCase[] = [
  {
    name: 'Claude',
    command: 'claude',
    target: 'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js',
    args: ['--append-system-prompt', PROMPT, '--resume', 'claude session id'],
    promptArg: PROMPT,
    expectedCmdInstallType: 'npm',
    resolve: (args, opts) => resolveClaudeCliWithOptions(args, undefined, opts),
  },
  {
    name: 'Codex',
    command: 'codex',
    target: 'C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js',
    args: ['-c', `developer_instructions=${PROMPT}`, 'resume', 'codex-session-id'],
    promptArg: `developer_instructions=${PROMPT}`,
    expectedCmdInstallType: 'npm',
    resolve: (args, opts) => resolveCodexCli(args, undefined, opts),
  },
  {
    name: 'OMP',
    command: 'omp',
    target: 'C:\\npm\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js',
    args: ['--append-system-prompt', PROMPT, '--session', 'C:\\sessions\\omp session.jsonl'],
    promptArg: PROMPT,
    expectedCmdInstallType: 'npm',
    resolve: (args, opts) => resolveOmpCli(args, undefined, opts),
  },
  {
    name: 'Pi',
    command: 'pi',
    target: 'C:\\npm\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js',
    args: ['--append-system-prompt', PROMPT, '--session', 'C:\\sessions\\pi session.jsonl'],
    promptArg: PROMPT,
    expectedCmdInstallType: 'npm',
    resolve: (args, opts) => resolvePiCli(args, undefined, opts),
  },
  {
    name: 'Kimi',
    command: 'kimi',
    target: 'C:\\npm\\node_modules\\@moonshot-ai\\kimi-code\\dist\\main.mjs',
    args: ['--resume', 'kimi session id'],
    expectedCmdInstallType: 'npm',
    resolve: (args, opts) => resolveKimiCli(args, undefined, opts),
  },
  {
    name: 'Opencode',
    command: 'opencode',
    target: 'C:\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe',
    args: ['serve', '--hostname', '127.0.0.1', '--port', '3080'],
    expectedCmdInstallType: 'npm',
    resolve: (args, opts) => resolveOpencodeCli(args, undefined, opts),
  },
  {
    name: 'DSH',
    command: 'dsh',
    target: 'C:\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js',
    args: ['web', '--port', '3080', '--no-open'],
    expectedCmdInstallType: 'npm',
    resolve: (args, opts) => resolveDshLaunch({}, args, opts),
  },
  {
    name: 'Antigravity',
    command: 'agy',
    target: 'C:\\npm\\node_modules\\agy-cli\\dist\\agy.cjs',
    args: ['acp', '--resume', 'agy session id'],
    expectedCmdInstallType: 'npm',
    resolve: (args, opts) => resolveAntigravityCli(args, undefined, opts),
  },
];

function multiLineNpmCmdShim(relativeTarget: string): string {
  const invoke = /\.exe$/i.test(relativeTarget)
    ? `"%dp0%\\${relativeTarget}" %*`
    : `"%_prog%"  "%dp0%\\${relativeTarget}" %*`;
  return [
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
    `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & ${invoke}`,
    '',
  ].join('\r\n');
}

function optionsFor(
  testCase: EngineCase,
  extension: 'exe' | 'cmd',
  opts: { includeBun?: boolean } = {},
): CliResolveOptions {
  const entry = `C:\\npm\\${testCase.command}.${extension}`;
  const files: Record<string, VirtualFile> = { [entry]: {} };
  if (opts.includeBun !== false) files['C:\\npm\\bun.exe'] = {};
  if (extension === 'cmd') {
    const relative = testCase.target.replace(/^C:\\npm\\/i, '');
    files[entry] = { text: multiLineNpmCmdShim(relative) };
    files[testCase.target] = {};
  }
  return windowsOptions(files);
}

const nodeEnvKeys = ['PI_NODE', 'KIMI_NODE', 'AGY_NODE', 'DSH_NODE', 'OPENCODE_NODE'] as const;
const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  clearSystemNodeCache();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('跨引擎 Windows PATH 启动边界（真实 resolver + 真实多行 cmd-shim）', () => {
  const savedNodeEnv = new Map<string, string | undefined>();
  beforeEach(() => {
    for (const key of nodeEnvKeys) {
      savedNodeEnv.set(key, process.env[key]);
      process.env[key] = process.execPath;
    }
    clearSystemNodeCache();
    spawnMock.mockReset();
  });
  afterEach(() => {
    for (const key of nodeEnvKeys) {
      const previous = savedNodeEnv.get(key);
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    savedNodeEnv.clear();
  });

  it.each(cases)('$name：PATH .exe 以非 shell 数组直传并归类 installType', (testCase) => {
    const spec = testCase.resolve(testCase.args, optionsFor(testCase, 'exe'));
    expect(spec.command).toBe(`C:\\npm\\${testCase.command}.exe`);
    expect(spec.args).toEqual(testCase.args);
    expect(spec.shell).not.toBe(true);
    // resolvePiCli 的 onPath 分支刻意把非 npm 入口归类为 'path'，其余引擎经 classifyEntry 归类为 'native'；resolveDshLaunch 不返回 installType。
    if (testCase.name !== 'DSH') expect(spec.installType).toBe(testCase.name === 'Pi' ? 'path' : 'native');
    if (testCase.promptArg) expect(spec.args).toContain(testCase.promptArg);
  });

  it.each(cases)('$name：标准多行 npm .cmd shim 解包后保持 argv 逐字节保真与 installType', (testCase) => {
    const spec = testCase.resolve(testCase.args, optionsFor(testCase, 'cmd'));
    expect(spec.command).not.toBe(`C:\\npm\\${testCase.command}.cmd`);
    expect(spec.command).not.toMatch(/\.cmd$/i);
    expect(spec.shell).not.toBe(true);
    expect(spec.args.slice(-testCase.args.length)).toEqual(testCase.args);
    if (testCase.promptArg) expect(spec.args).toContain(testCase.promptArg);
    if (testCase.name !== 'DSH') expect(spec.installType).toBe(testCase.expectedCmdInstallType);
    if (testCase.name === 'OMP') expect(spec.command).toBe('C:\\npm\\bun.exe');
  });

  it('pnpm / yarn / .ps1 标准包管理器布局跨引擎解包保真', () => {
    const pnpmTarget = 'C:\\pnpm\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\cli.js';
    const pnpmSpec = resolveClaudeCliWithOptions(
      ['--append-system-prompt', PROMPT],
      undefined,
      windowsOptions(
        {
          'C:\\pnpm\\claude.cmd': { text: '@"%~dp0\\global\\5\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n' },
          [pnpmTarget]: {},
        },
        'C:\\pnpm',
      ),
    );
    expect(pnpmSpec.command).toBe(process.execPath);
    expect(pnpmSpec.args).toEqual([pnpmTarget, '--append-system-prompt', PROMPT]);
    expect(pnpmSpec.installType).toBe('npm');
    expect(pnpmSpec.shell).toBe(false);

    const yarnTarget = 'C:\\Yarn\\Data\\global\\node_modules\\@moonshot-ai\\kimi-code\\dist\\main.mjs';
    const yarnSpec = resolveKimiCli(
      ['acp'],
      undefined,
      windowsOptions(
        {
          'C:\\Yarn\\bin\\kimi.cmd': { text: '@"%~dp0\\..\\Data\\global\\node_modules\\@moonshot-ai\\kimi-code\\dist\\main.mjs" %*\r\n' },
          [yarnTarget]: {},
        },
        'C:\\Yarn\\bin',
      ),
    );
    expect(yarnSpec.args).toEqual([yarnTarget, 'acp']);
    expect(yarnSpec.installType).toBe('npm');
    expect(yarnSpec.shell).toBe(false);

    const psTarget = 'C:\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.exe';
    const psSpec = resolveOpencodeCli(
      ['serve'],
      undefined,
      windowsOptions(
        {
          'C:\\npm\\opencode.ps1': { text: '#!/usr/bin/env pwsh\n& "$PSScriptRoot\\node_modules\\@opencode\\cli\\bin\\opencode.exe" $args\n' },
          [psTarget]: {},
        },
        'C:\\npm',
      ),
    );
    expect(psSpec.command).toBe(psTarget);
    expect(psSpec.args).toEqual(['serve']);
    expect(psSpec.installType).toBe('npm');
    expect(psSpec.shell).toBe(false);
  });
});

describe('真实边界：不屏蔽 *_NODE 与不预埋 bun.exe 的 Electron-as-Node / vendor / 降级链路', () => {
  const saved = new Map<string, string | undefined>();
  const savedElectronVersion = process.versions.electron;
  const envWatch = [...nodeEnvKeys, 'ELECTRON_RUN_AS_NODE'] as const;

  beforeEach(() => {
    for (const key of envWatch) {
      saved.set(key, process.env[key]);
      delete process.env[key];
    }
    clearSystemNodeCache();
    spawnMock.mockReset();
  });

  afterEach(() => {
    for (const key of envWatch) {
      const prev = saved.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    saved.clear();
    if (savedElectronVersion !== undefined) {
      Object.defineProperty(process.versions, 'electron', { value: savedElectronVersion, configurable: true, writable: true });
    } else {
      Reflect.deleteProperty(process.versions, 'electron');
    }
  });

  it('无系统 Node 回退 process.execPath 时，所有 JS 驱动引擎均带 ELECTRON_RUN_AS_NODE=1', () => {
    vi.spyOn(systemNode, 'resolveSystemNode').mockReturnValue(undefined);
    Object.defineProperty(process.versions, 'electron', { value: '44.0.0', configurable: true, writable: true });

    const claudeSpec = resolveClaudeCliWithOptions(
      ['-p'],
      undefined,
      windowsOptions({
        'C:\\npm\\claude.cmd': { text: multiLineNpmCmdShim('node_modules\\@anthropic-ai\\claude-code\\cli.js') },
        'C:\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js': {},
      }),
    );
    expect(claudeSpec.command).toBe(process.execPath);
    expect(claudeSpawnEnv(claudeSpec).ELECTRON_RUN_AS_NODE).toBe('1');

    const opencodeJs = 'C:\\npm\\node_modules\\@opencode\\cli\\bin\\opencode.js';
    const opencodeSpec = resolveOpencodeCli(
      ['serve'],
      undefined,
      windowsOptions({
        'C:\\npm\\opencode.cmd': { text: multiLineNpmCmdShim('node_modules\\@opencode\\cli\\bin\\opencode.js') },
        [opencodeJs]: {},
      }),
    );
    expect(opencodeSpec.command).toBe(process.execPath);
    expect(opencodeSpec.args).toEqual([opencodeJs, 'serve']);
    expect(opencodeSpec.installType).toBe('npm');
    expect(opencodeSpec.env?.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(opencodeSpawnEnv(opencodeSpec).ELECTRON_RUN_AS_NODE).toBe('1');

    const agySpec = resolveAntigravityCli(
      ['acp'],
      undefined,
      windowsOptions({
        'C:\\npm\\agy.cmd': { text: multiLineNpmCmdShim('node_modules\\agy-cli\\dist\\agy.cjs') },
        'C:\\npm\\node_modules\\agy-cli\\dist\\agy.cjs': {},
      }),
    );
    expect(agySpec.command).toBe(process.execPath);
    expect(agySpec.env?.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(antigravitySpawnEnv(agySpec, { HOME: '/slot-2' })).toEqual({
      HOME: '/slot-2',
      ELECTRON_RUN_AS_NODE: '1',
    });

    const dshSpec = resolveDshLaunch(
      {},
      ['web'],
      windowsOptions({
        'C:\\npm\\dsh.cmd': { text: multiLineNpmCmdShim('node_modules\\@deepseek-ai\\dsh\\lib\\bin.js') },
        'C:\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js': {},
      }),
    );
    expect(dshSpec.command).toBe(process.execPath);
    expect(dshSpec.env?.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(dshSpec.requiresNodeCheck).toBe(true);

    const kimiSpec = resolveKimiCli(
      ['acp'],
      undefined,
      windowsOptions({
        'C:\\npm\\kimi.cmd': { text: multiLineNpmCmdShim('node_modules\\@moonshot-ai\\kimi-code\\dist\\main.mjs') },
        'C:\\npm\\node_modules\\@moonshot-ai\\kimi-code\\dist\\main.mjs': {},
      }),
    );
    expect(kimiSpec.command).toBe(process.execPath);
    expect(kimiSpawnEnv(undefined, kimiSpec.command).ELECTRON_RUN_AS_NODE).toBe('1');
  });

  it('Codex vendor exe（managedRoot）与 OMP 缺失 bun.exe 回退边界', () => {
    process.env.ELECTRON_RUN_AS_NODE = '1';
    const target = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    const platformPkg = process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64';
    const codexRoot = 'C:\\npm\\node_modules\\@openai\\codex';
    const vendorExe = `${codexRoot}\\node_modules\\@openai\\${platformPkg}\\vendor\\${target}\\bin\\codex.exe`;
    const codexSpec = resolveCodexCli(
      ['--version'],
      undefined,
      windowsOptions({
        'C:\\npm\\codex.cmd': { text: multiLineNpmCmdShim('node_modules\\@openai\\codex\\bin\\codex.js') },
        [`${codexRoot}\\bin\\codex.js`]: {},
        [vendorExe]: {},
      }),
    );
    expect(codexSpec.command).toBe(vendorExe);
    expect(codexSpec.managedRoot).toBe(codexRoot);
    expect(codexSpec.installType).toBe('npm');
    const codexEnv = codexSpawnEnv(codexSpec.managedRoot, codexSpec.command);
    expect(codexEnv.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(codexEnv.CODEX_MANAGED_PACKAGE_ROOT).toBe(codexRoot);
    expect(codexEnv.CODEX_MANAGED_BY_NPM).toBe('1');

    // 无 bun.exe 时 OMP .cmd shim 诚实回退为 shell:true + installType:'path'，不误判为 npm/native
    const ompFallback = resolveOmpCli(
      ['--mode', 'rpc-ui'],
      undefined,
      windowsOptions({
        'C:\\npm\\omp.cmd': { text: multiLineNpmCmdShim('node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js') },
        'C:\\npm\\node_modules\\@oh-my-pi\\pi-coding-agent\\dist\\cli.js': {},
      }),
    );
    expect(ompFallback).toMatchObject({
      command: 'C:\\npm\\omp.cmd',
      args: ['--mode', 'rpc-ui'],
      shell: true,
      installType: 'path',
    });
  });
});

type FakeStream = EventEmitter & { setEncoding: () => void };
type FakeChild = EventEmitter & {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  killed: boolean;
  stdout: FakeStream;
  stderr: FakeStream;
  stdin: {
    writable: boolean;
    destroyed: boolean;
    write: (chunk: string) => boolean;
    end: () => void;
  };
};

function fakeTransportChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.pid = 408;
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  const stream = (): FakeStream => {
    const value = new EventEmitter() as FakeStream;
    value.setEncoding = () => undefined;
    return value;
  };
  child.stdout = stream();
  child.stderr = stream();
  child.stdin = {
    writable: true,
    destroyed: false,
    write: (chunk) => {
      const frame = JSON.parse(chunk) as { id?: string; type?: string };
      const response =
        frame.type === 'negotiate_protocol'
          ? { type: 'response', id: frame.id, success: true, data: { protocolVersion: 2 } }
          : frame.id
            ? { type: 'response', id: frame.id, success: true, data: {} }
            : undefined;
      if (response) queueMicrotask(() => child.stdout.emit('data', `${JSON.stringify(response)}\n`));
      return true;
    },
    end: () => {
      child.stdin.writable = false;
    },
  };
  return child;
}

describe('OmpTransport 与 OmpAdapter.spawnEngine shell 选项透传', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it.each([
    { provided: true, expected: true },
    { provided: undefined, expected: undefined },
  ])('OmpTransport: shell=$provided 时 spawn 收到 $expected', async ({ provided, expected }) => {
    const child = fakeTransportChild();
    spawnMock.mockReturnValue(child);
    const transport = new OmpTransport({
      command: 'omp',
      args: ['--mode', 'rpc-ui'],
      shell: provided,
      cwd: 'C:\\project',
      env: {},
      onFrame: () => undefined,
      onExit: () => undefined,
    });
    const started = transport.start();
    child.stdout.emit('data', `${JSON.stringify({ type: 'ready', supportedProtocolVersions: [2], maxFrameBytes: 1024 * 1024 })}\n`);
    await started;

    const options = spawnMock.mock.calls[0]?.[2] as { shell?: boolean };
    expect(options.shell).toBe(expected);
    expect(spawnMock.mock.calls[0]?.[1]).toEqual(['--mode', 'rpc-ui']);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await transport.dispose();
  });

  it('OmpAdapter.spawnEngine 经 createOmpTransport 把 resolveOmpCli 的 shell 透传给真实 spawn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cs-omp-adapter-shell-'));
    tempDirs.push(dir);
    const customCmd = join(dir, 'omp-custom.cmd');
    writeFileSync(customCmd, '@echo off\r\nSET CUSTOM_OMP=1\r\necho ok\r\n');
    const nativeExe = join(dir, process.platform === 'win32' ? 'omp.exe' : 'omp');
    writeFileSync(nativeExe, '');

    for (const scenario of [
      { cliPath: customCmd, expectedTransportShell: true, expectedSpawnShell: true },
      { cliPath: nativeExe, expectedTransportShell: false, expectedSpawnShell: undefined },
    ]) {
      spawnMock.mockReset();
      const child = fakeTransportChild();
      spawnMock.mockReturnValue(child);
      const capturedTransportOpts: OmpTransportOptions[] = [];
      const adapter = new OmpAdapter(
        {
          cwd: dir,
          cliPath: scenario.cliPath,
          createTransport: (transportOpts) => {
            capturedTransportOpts.push(transportOpts);
            return new OmpTransport(transportOpts);
          },
        },
        () => undefined,
      );

      const spawnEngine = Reflect.get(adapter, 'spawnEngine') as () => Promise<unknown>;
      const spawning = spawnEngine.call(adapter);
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(1));
      child.stdout.emit(
        'data',
        `${JSON.stringify({ type: 'ready', supportedProtocolVersions: [2], maxFrameBytes: 1024 * 1024 })}\n`,
      );
      await spawning;

      expect(capturedTransportOpts[0]?.shell).toBe(scenario.expectedTransportShell);
      const spawnOpts = spawnMock.mock.calls[0]?.[2] as { shell?: boolean };
      expect(spawnOpts.shell).toBe(scenario.expectedSpawnShell);

      child.exitCode = 0;
      child.emit('exit', 0, null);
      await adapter.dispose();
    }
  });
});
