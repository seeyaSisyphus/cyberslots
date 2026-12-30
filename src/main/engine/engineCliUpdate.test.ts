/**
 * engineCliUpdate 单测 —— 锚定判定、状态机与升级执行的回归锚点。
 *
 * 分工：**真机形态**（本机 npm 布局、registry 镜像、真实包根）由
 * `scripts/probe-engine-cli-update.mjs` 覆盖；本文件钉纯逻辑与状态机分支 ——
 * 尤其是那些「真机上恰好不会同时出现」的形态（非 npm 全局根、原生安装、
 * 源码树、抢先通道、忙闸排队、omp 家族共享同一二进制）。
 *
 * 重点钉住的契约：
 *  ① **只升级本程序实际在用的那一份**：锚定到非 npm 全局根时判 unmanaged 拒绝执行
 *    （退回裸 `npm i -g` 会另装一份，要么被遮蔽要么顶替）；原生/PATH 形态只运行
 *    解析结果指向的那个 CLI 自带的更新器。
 *  ② **抢先通道不误报**：current > latest 判 ahead 且不给升级计划（否则点了升级
 *    得到「版本未变」的永久误报）。
 *  ③ **忙则排队**：有在跑会话时入队，且**不得**触碰停进程/更新器；omp 家族
 *    共享同一二进制，任一会话在跑都不能动 exe。
 */

import { makeTestAppSettings } from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

import {
  cancelEngineCliUpdate,
  cancelQueuedEngineCliUpdate,
  computeAllEngineCliPlans,
  computeEngineCliPlan,
  engineCliUpdateProgressSnapshot,
  engineCliUpdateQueued,
  engineCliUpdateRunning,
  engineCliUpdateTerminals,
  flushQueuedEngineCliUpdate,
  npmCacheDirForProbe,
  packageFromShimText,
  phaseFromUpdaterLine,
  resetEngineCliUpdateQueue,
  resetEngineCliUpdateRunning,
  resetEngineCliUpdateStableInfo,
  resetLatestCache,
  resetNpmCacheDirCache,
  resetNpmGlobalPrefixCache,
  resetNpmRegistryCache,
  runEngineCliUpdate,
  setEngineCliUpdateOutcomeListener,
  setEngineCliUpdateProgressListener,
  type EngineCliUpdateDeps,
} from './engineCliUpdate';
import {
  explainDirectDownloadError,
  explainNpmFailure,
  isConnectionTimeoutError,
  parseOmpUpdateCheck,
  rawErrorDetail,
} from './engineCliUpdateParsers';
import { newestNpmDebugLog, npmCacheDir, type NpmDebugLogDiag } from './cliUpdateDiscovery';
import { resetNpmPrefixLocks } from './cliUpdateNpmBackup';
import type { SpawnProbeProgressOptions } from './spawnProbe';
import { NPM_INSTALL_STALL_TIMEOUT_MS, NPM_INSTALL_TIMEOUT_MS } from './cliUpdateState';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { log } from '../log/logger';
import { ENGINE_IDS } from '@shared/engines';
import { type EngineCliUpdateProgress, type PartialEngineMap } from '@shared/types';
import { ENGINE_PLUGINS } from './plugins';

// npmGlobal / 引擎解析器都要打真实文件系统；这里按需 mock 到受控布局。
const npmRoots = vi.hoisted(() => ({ value: [] as string[] }));
vi.mock('./npmGlobal', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./npmGlobal')>();
  return {
    ...actual,
    npmNodeModulesRoots: () => npmRoots.value,
    newestNpmPackage: (rel: string) => {
      for (const _root of npmRoots.value) {
        const hit = actual.newestNpmPackage(rel);
        if (hit) return hit;
      }
      return undefined;
    },
  };
});

// npm debug 日志观测：受控（真机行为由真实安装验证；默认不扫 ~/.npm/_logs，专门的回归用例开启 useActual）。
const npmLogStub = vi.hoisted(() => ({ size: 0, useActual: false }));
vi.mock('./cliUpdateDiscovery', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./cliUpdateDiscovery')>();
  return {
    ...actual,
    newestNpmDebugLog: (sinceMs: number, cacheDir?: string, diagOut?: Parameters<typeof actual.newestNpmDebugLog>[2]) =>
      npmLogStub.useActual
        ? actual.newestNpmDebugLog(sinceMs, cacheDir, diagOut)
        : npmLogStub.size > 0
          ? { path: '/tmp/npm-debug-0.log', size: npmLogStub.size }
          : undefined,
  };
});

// 引擎解析器：受控返回（真机形态由探针覆盖）。
const resolveStub = vi.hoisted(() => ({
  kimi: { command: 'kimi', args: [], shell: true } as Record<string, unknown>,
  codex: { command: 'codex', args: [], shell: true } as Record<string, unknown>,
  opencode: { command: 'opencode', args: [], shell: true } as Record<string, unknown>,
  'omp': { command: 'omp', args: [], shell: true } as Record<string, unknown>,
  claude: { command: 'claude', args: [], shell: true } as Record<string, unknown>,
  antigravity: { command: 'antigravity', args: [], shell: true, installType: 'path' } as Record<string, unknown>,
  dsh: { command: 'dsh', args: [], shell: true, installType: 'path' } as Record<string, unknown>,
}));
vi.mock('./kimi/resolveKimi', () => ({ resolveKimiCli: () => resolveStub.kimi }));
vi.mock('./codex/resolveCodex', () => ({ resolveCodexCli: () => resolveStub.codex }));
vi.mock('./opencode/resolveOpencode', () => ({ resolveOpencodeCli: () => resolveStub.opencode }));
const ompVersionErrorStub = vi.hoisted(() => ({ fn: vi.fn(() => undefined as string | undefined) }));
vi.mock('./ompShared/resolveOmp', () => ({
  resolveOmpCli: () => resolveStub['omp'],
  lastOmpVersionError: () => ompVersionErrorStub.fn(),
}));
vi.mock('./claude/resolveClaude', () => ({ resolveClaudeCli: () => resolveStub.claude }));
vi.mock('./antigravity/resolveAntigravity', () => ({
  resolveAntigravityCli: () => resolveStub.antigravity,
}));
// dsh：只对 npm 全局形态提供升级（next 通道）；源码树形态由 resolver 返回
// node+bin.ts，编排层判 unmanaged。这里与其它解析器一样受控返回。
vi.mock('./dsh/resolveDsh', () => ({ resolveDshCliForUpdate: () => resolveStub.dsh }));

// spawnProbe：npm view / npm 安装 / 引擎更新器子进程的受控应答。
// latest 查询单独记账，升级执行与 self check 继续共用原 stub，避免互相覆盖调用次数。
const spawnProbeStub = vi.hoisted(() => ({ fn: vi.fn() }));
const latestProbeStub = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('./spawnProbe', () => ({
  spawnProbe: (spec: { command: string; args: string[]; shell?: boolean; env?: NodeJS.ProcessEnv }, ...args: unknown[]) => {
    if (spec.args.includes('view')) return latestProbeStub.fn(spec, ...args);
    // v1.3.1 起 npm prefix / config get registry|cache 改走异步 spawnProbe：仍复用
    // spawnSyncStub 的受控应答（与同步 npmCacheDir 同一套 primeNpm 夹具），
    // 避免把一致性查询混进 spawnProbeStub（安装/更新器）的调用计数。
    if (spec.args.includes('prefix') || (spec.args.includes('config') && spec.args.includes('get'))) {
      return Promise.resolve().then(() => {
        const res = spawnSyncStub.fn(spec.command, spec.args, { shell: spec.shell, env: spec.env }) as
          | { stdout?: string; stderr?: string; status?: number | null; error?: unknown }
          | undefined;
        return {
          status: res?.status ?? null,
          stdout: res?.stdout ?? '',
          stderr: res?.stderr ?? '',
          timedOut: false,
          ...(res?.error ? { error: String(res.error) } : {}),
        };
      });
    }
    return spawnProbeStub.fn(spec, ...args);
  },
  spawnProbeWithProgress: (...args: unknown[]) => spawnProbeStub.fn(...args),
}));

// 可续传直连下载：单测里全部受控（真实 Range 语义由 engineResumableDownload.test.ts 覆盖）。
const resumableStub = vi.hoisted(() => ({
  resolveReleaseAsset: vi.fn(),
  probeDownloadSpeed: vi.fn(),
  downloadWithResume: vi.fn(),
  installDownloadedBinary: vi.fn(),
  moveFileWithRetry: vi.fn(),
  partPathFor: (target: string, version: string) => `${target}.${version}.part`,
  backupPathFor: (target: string, version?: string) => `${target}.${version ?? 'previous'}.bak`,
  listUpdateArtifacts: vi.fn(() => [] as string[]),
  adoptVendorTemp: vi.fn(() => undefined as string | undefined),
  removeUpdateArtifacts: vi.fn(),
  pruneTimestampedBackups: vi.fn(),
}));
vi.mock('./engineResumableDownload', () => resumableStub);
// 留痕断言：logger 是程序行为的旁路通道，单测里换成可断言的桩（真实落盘由集成测试覆盖）。
vi.mock('../log/logger', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

// engineConfigs 的版本缓存作废口：观察调用顺序（真实模块会读文件系统，太重）。
const engineConfigsStub = vi.hoisted(() => ({ invalidate: vi.fn() }));
vi.mock('../config/engineConfigs', () => ({
  invalidateEngineConfigVersionCache: () => engineConfigsStub.invalidate(),
}));

// spawnSync：npm prefix -g / npm config get registry 的受控应答。
const spawnSyncStub = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: (...args: unknown[]) => spawnSyncStub.fn(...args) };
});

const PREFIX = 'C:/npm-global';
const NODE_MODULES = `${PREFIX}/node_modules`;

/** 让 `npm prefix -g` 返回受控 prefix、`npm config get registry` 返回受控源。 */
function primeNpm(prefix = PREFIX, registry = 'https://registry.example'): void {
  spawnSyncStub.fn.mockImplementation((cmd: string, args: string[]) => {
    if (args.includes('prefix')) return { stdout: `${prefix}\n`, status: 0 };
    if (args.includes('registry')) return { stdout: `${registry}\n`, status: 0 };
    return { stdout: '', status: 0 };
  });
}

/** 让 npm view 返回指定 latest；失败形态复现私有源的 E401。 */
function primeLatest(version: string | undefined, ok = true): void {
  latestProbeStub.fn.mockResolvedValue({
    status: ok ? 0 : 1,
    stdout: ok ? `${JSON.stringify(version ?? null)}\n` : '',
    stderr: ok ? '' : 'npm error code E401\nnpm error 401 Unauthorized - GET http://registry.example/pkg',
    timedOut: false,
  });
}

/** 按 npm view 实际请求的 dist-tag 返回版本（dsh 的 next 通道用）。 */
function primeDistTags(tags: Record<string, string>): void {
  latestProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
    const requested = spec.args[spec.args.indexOf('view') + 1] ?? '';
    const tag = requested.slice(requested.lastIndexOf('@') + 1);
    return { status: 0, stdout: `${JSON.stringify(tags[tag] ?? null)}\n`, stderr: '', timedOut: false };
  });
}

function expectNoLatestLookup(): void {
  expect(latestProbeStub.fn).not.toHaveBeenCalled();
}

/** 造一份「PATH 上的 npm」：bin 目录 + 该安装自己的 npm-cli.js。
 *  Windows 用 `%~dp0` 相对布局，POSIX 用 `$basedir` 相对布局 —— 与真实 shim 同形。 */
function installPathNpm(root: string): { binDir: string; cli: string } {
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const cli = join(root, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, '// stub');
    writeFileSync(
      join(binDir, 'npm.cmd'),
      '@ECHO off\r\n"%_prog%"  "%~dp0\\..\\node_modules\\npm\\bin\\npm-cli.js" %*\r\n',
    );
    return { binDir, cli };
  }
  const cli = join(root, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, '// stub');
  writeFileSync(
    join(binDir, 'npm'),
    '#!/bin/sh\nexec node "$basedir/../lib/node_modules/npm/bin/npm-cli.js" "$@"\n',
  );
  return { binDir, cli };
}

const settings = makeTestAppSettings({ dshCliPath: '', dshSourceDir: '' });

beforeEach(() => {
  npmRoots.value = [NODE_MODULES];
  // dsh / opencode 的解析形态按用例设置；这里复位到 PATH 缺省，避免跨用例串台。
  resolveStub.dsh = { command: 'dsh', args: [], shell: true, installType: 'path' };
  resolveStub.opencode = { command: 'opencode', args: [], shell: true, installType: 'path' };
  resetLatestCache();
  resetNpmGlobalPrefixCache();
  resetNpmRegistryCache();
  resetNpmCacheDirCache();
  spawnSyncStub.fn.mockReset();
  latestProbeStub.fn.mockReset();
  spawnProbeStub.fn.mockReset();
  engineConfigsStub.invalidate.mockReset();
  ompVersionErrorStub.fn.mockReset().mockReturnValue(undefined);
  resetEngineCliUpdateQueue();
  resetEngineCliUpdateStableInfo();
  resetEngineCliUpdateRunning();
  resetNpmPrefixLocks();
  npmLogStub.size = 0;
  npmLogStub.useActual = false;
  setEngineCliUpdateOutcomeListener(undefined);
  setEngineCliUpdateProgressListener(undefined);
  resumableStub.resolveReleaseAsset.mockReset();
  resumableStub.probeDownloadSpeed.mockReset();
  resumableStub.downloadWithResume.mockReset();
  resumableStub.installDownloadedBinary.mockReset();
  resumableStub.moveFileWithRetry.mockReset().mockImplementation(async (from: string, to: string) => {
    renameSync(from, to);
  });
  resumableStub.listUpdateArtifacts.mockReset().mockReturnValue([]);
  resumableStub.adoptVendorTemp.mockReset().mockReturnValue(undefined);
  resumableStub.removeUpdateArtifacts.mockReset();
  resumableStub.pruneTimestampedBackups.mockReset();
  // 默认：元数据不可用 → 任何原生形态都回退更新器（不误触发直连）。
  resumableStub.resolveReleaseAsset.mockRejectedValue(new Error('metadata unavailable'));
  // 默认：npm 安装成功。
  spawnProbeStub.fn.mockResolvedValue({ status: 0, stdout: 'added 1 package', stderr: '', timedOut: false });
  primeNpm();
});

/** 从共用 stub 的调用表里取 npm **安装**那次的流式选项。
 *  运行时收窄：`args.includes('install')` + 第二参是对象（spawnProbe 的纯毫秒签名被排除）。 */
function installOptionsOf(calls: unknown[][]): SpawnProbeProgressOptions {
  for (const call of calls) {
    const [spec, second] = call;
    if (typeof spec !== 'object' || spec === null) continue;
    if (!('args' in spec) || !Array.isArray(spec.args) || !spec.args.includes('install')) continue;
    if (typeof second !== 'object' || second === null) continue;
    // 到这一步就是 spawnProbeWithProgress 的选项对象（spawnProbe 的第二参是 number）。
    return second as SpawnProbeProgressOptions;
  }
  throw new Error('npm install 调用未找到');
}

describe('packageFromShimText — 从 npm shim 文本反查包名', () => {
  it('Windows .cmd 形态（node_modules\\<pkg>\\...）', () => {
    const cmd = 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*';
    expect(packageFromShimText(cmd)).toBe('@deepseek-ai/dsh');
  });

  it('POSIX 形态（node_modules/<pkg>/...）', () => {
    expect(packageFromShimText('#!/bin/sh\nexec node "$basedir/../lib/node_modules/opencode-ai/bin/opencode" "$@"')).toBe(
      'opencode-ai',
    );
  });

  it('非 scoped 包', () => {
    expect(packageFromShimText('"%dp0%\\node_modules\\some-cli\\cli.js"')).toBe('some-cli');
  });

  it('认不出返回 undefined（不猜）', () => {
    expect(packageFromShimText('#!/bin/sh\necho hello')).toBeUndefined();
  });
});

describe('parseOmpUpdateCheck — 原生频道的检查真源', () => {
  it('有新版：当前/目标都从更新器输出取（不是 npm registry）', () => {
    expect(parseOmpUpdateCheck('Current version: 18.8.7\nNew version available: 18.12.2\n')).toEqual({
      current: '18.8.7',
      latest: '18.12.2',
      hasUpdate: true,
    });
  });

  it('已最新：输出 Already up to date → hasUpdate false', () => {
    expect(parseOmpUpdateCheck('Current version: 18.12.2\nAlready up to date.\n')).toEqual({
      current: '18.12.2',
      latest: '18.12.2',
      hasUpdate: false,
    });
  });

  it('剥掉 ANSI 颜色后再匹配', () => {
    expect(
      parseOmpUpdateCheck('\u001b[2mCurrent version: 1.0.0\u001b[0m\n\u001b[36mNew version available: 2.0.0\u001b[0m\n'),
    ).toEqual({ current: '1.0.0', latest: '2.0.0', hasUpdate: true });
  });

  it('容忍 v 前缀（只保留裸版本号）', () => {
    expect(parseOmpUpdateCheck('Current version: v1.0.0\nNew version available: v2.0.0')).toEqual({
      current: '1.0.0',
      latest: '2.0.0',
      hasUpdate: true,
    });
  });

  it('认不出返回 undefined（不编造目标）', () => {
    expect(parseOmpUpdateCheck('GitHub API rate limited')).toBeUndefined();
  });

  it('否定句（Not up to date）不得误判成已最新', () => {
    expect(parseOmpUpdateCheck('Not up to date')).toBeUndefined();
  });

  it('真机状态符号（✔ Already up to date）必须识别为已最新', () => {
    expect(parseOmpUpdateCheck('Current version: 18.12.2\n✔ Already up to date\n')).toEqual({
      current: '18.12.2',
      latest: '18.12.2',
      hasUpdate: false,
    });
  });
});

describe('explainNpmFailure — 镜像未同步的读法', () => {
  const mirror = 'https://registry.npmmirror.com';
  /** 2026-11-10 真机现场：主包 2.2.7 到了，postinstall 里二次 npm 装的平台包没到。 */
  const postinstallStderr = [
    'npm error code 1',
    'npm error path /home/x/.npm-global/lib/node_modules/@opencode/cli',
    'npm error command sh -c node ./postinstall.mjs',
    'npm error npm error code ETARGET',
    'npm error npm error notarget No matching version found for @opencode/cli-linux-x64@2.2.7.',
    'npm error npm error notarget In most cases you or one of your dependencies are requesting',
  ].join('\n');

  it('缺的是平台子包 + 非官方源 → 结论 + 可直接执行的官方源命令', () => {
    const hint = explainNpmFailure({
      stderr: postinstallStderr,
      registry: mirror,
      packageName: '@opencode/cli',
      target: '2.2.7',
      prefix: '/home/x/.npm-global',
      allowScripts: '@opencode/cli',
    });
    expect(hint).toBeDefined();
    // 必须点名缺的那个包与版本 —— 只说「安装失败」，用户无法判断该等还是该换源。
    expect(hint).toContain('@opencode/cli-linux-x64@2.2.7');
    expect(hint).toContain(mirror);
    // 命令要能直接粘：官方源 + 同一 prefix + allow-scripts（npm 11.19 拦 postinstall）。
    expect(hint).toContain('npm_config_registry=https://registry.npmjs.org');
    expect(hint).toContain('--prefix "/home/x/.npm-global"');
    expect(hint).toContain('--allow-scripts=@opencode/cli');
    expect(hint).toContain('@opencode/cli@2.2.7');
  });

  it('官方源 / 缺的就是安装目标本身 / 不是 notarget → 不下结论', () => {
    expect(
      explainNpmFailure({
        stderr: postinstallStderr,
        registry: 'https://registry.npmjs.org',
        packageName: '@opencode/cli',
      }),
    ).toBeUndefined();
    expect(
      explainNpmFailure({
        stderr: 'notarget No matching version found for @opencode/cli@9.9.9.',
        registry: mirror,
        packageName: '@opencode/cli',
      }),
    ).toBeUndefined();
    expect(
      explainNpmFailure({
        stderr: 'npm error EACCES: permission denied',
        registry: mirror,
        packageName: '@opencode/cli',
      }),
    ).toBeUndefined();
  });
});

describe('computeEngineCliPlan — 状态判定', () => {
  it('落后 → outdated 且给出计划（from/to/prefix/packageRoot）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const { info, plan } = await computeEngineCliPlan({
      engine: 'kimi',
      settings,
      currentVersion: '1.0.0',
      force: true,
    });
    expect(info.state).toBe('outdated');
    expect(info.channel).toBe('npm');
    expect(info.latest).toBe('2.0.0');
    expect(plan).toMatchObject({
      engine: 'kimi',
      package: '@moonshot-ai/kimi-code',
      from: '1.0.0',
      to: '2.0.0',
      prefix: PREFIX,
    });
    expect(plan!.command).toContain('--prefix');
  });

  it('相等 → current 且不给计划', async () => {
    primeLatest('1.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const { info, plan } = await computeEngineCliPlan({ engine: 'kimi', settings, currentVersion: '1.0.0', force: true });
    expect(info.state).toBe('current');
    expect(plan).toBeUndefined();
  });

  it('本机领先（抢先/预发布通道）→ ahead 且不给计划（绝不误报可更新）', async () => {
    primeLatest('1.0.0');
    resolveStub.claude = { command: `${NODE_MODULES}/@anthropic-ai/claude-code/cli.js`, args: [] };
    const { info, plan } = await computeEngineCliPlan({
      engine: 'claude',
      settings,
      currentVersion: '2.0.0',
      force: true,
    });
    expect(info.state).toBe('ahead');
    expect(plan).toBeUndefined();
  });

  it('★ omp 已锚定但 CLI 起不来 → unknown + 根因（绝不写「未安装」）', async () => {
    // 真机事故：omp 18.14.0 要求 Bun >= 1.4.4，旧 Bun 下 `omp --version` 退出 1。
    // 包确实装着（锚点在 npm 全局根），旧逻辑却因 current 缺失判成 not-installed。
    primeLatest('18.14.0');
    resolveStub['omp'] = {
      command: `${NODE_MODULES}/@oh-my-pi/pi-coding-agent/dist/cli.js`,
      args: [],
    };
    ompVersionErrorStub.fn.mockReturnValue(
      'error: Bun runtime must be >= 1.4.4 (found v1.4.3). Please upgrade: bun upgrade',
    );
    const { info, plan } = await computeEngineCliPlan({
      engine: 'omp',
      settings,
      currentVersion: undefined,
      force: true,
    });
    expect(info.state).toBe('unknown');
    expect(info.current).toBeUndefined();
    expect(info.reason).toContain('Bun runtime');
    expect(plan).toBeUndefined();
  });

  it('current 已探测但 latest 查询 401 → check-failed + HTTP 401，不误报未安装或可更新', async () => {
    primeLatest(undefined, false);
    resolveStub.codex = { command: `${NODE_MODULES}/@openai/codex/bin/codex.js`, args: [] };
    const { info, plan } = await computeEngineCliPlan({ engine: 'codex', settings, currentVersion: '1.0.0', force: true });
    expect(info.state).toBe('check-failed');
    expect(info.current).toBe('1.0.0');
    expect(info.reason).toContain('HTTP 401');
    expect(plan).toBeUndefined();
  });

  it('latest 失败摘要随负缓存保留，非强制重读不会退化成笼统未知', async () => {
    primeLatest(undefined, false);
    resolveStub.codex = { command: `${NODE_MODULES}/@openai/codex/bin/codex.js`, args: [] };
    const input = { engine: 'codex', settings, currentVersion: '1.0.0' } as const;
    const first = await computeEngineCliPlan({ ...input, force: true });
    const second = await computeEngineCliPlan({ ...input, force: false });
    expect(latestProbeStub.fn).toHaveBeenCalledTimes(1);
    expect(first.info.state).toBe('check-failed');
    expect(second.info).toMatchObject({ state: 'check-failed', current: '1.0.0', reason: first.info.reason });
  });

  it('锚定到非 npm 全局根（pnpm/nvm）→ unmanaged 拒绝执行（红线①）', async () => {
    // 包在一个**不是** `npm prefix -g` 的根里（模拟 pnpm global / nvm）。
    npmRoots.value = ['C:/other-prefix/node_modules'];
    primeLatest('9.9.9');
    resolveStub.opencode = { command: 'C:/other-prefix/node_modules/@opencode/cli/bin/opencode.exe', args: [] };
    const { info, plan } = await computeEngineCliPlan({
      engine: 'opencode',
      settings,
      currentVersion: '1.0.0',
      force: true,
    });
    expect(info.state).toBe('unmanaged');
    expect(info.channel).toBe('npm-external');
    expect(info.reason).toBeTruthy();
    expect(plan).toBeUndefined();
  });

  it('Windows 形态 npm 根：大小写/分隔符不同仍锚定（Linux 宿主同样成立）', async () => {
    npmRoots.value = ['C:/npm-global/node_modules'];
    primeLatest('2.0.0');
    resolveStub.kimi = { command: 'c:/NPM-GLOBAL/node_modules/@moonshot-ai/kimi-code/dist/main.mjs', args: [] };
    const { info, plan } = await computeEngineCliPlan({
      engine: 'kimi',
      settings,
      currentVersion: '1.0.0',
      force: true,
    });
    expect(info.state).toBe('outdated');
    expect(plan?.prefix).toBe(PREFIX);
  });

  it('UNC 形态入口不再被绝对性判据漏掉', async () => {
    npmRoots.value = ['\\\\server\\share\\npm-global\\node_modules'];
    primeNpm('\\\\server\\share\\npm-global');
    primeLatest('2.0.0');
    resolveStub.kimi = {
      command: '\\\\server\\share\\npm-global\\node_modules\\@moonshot-ai\\kimi-code\\dist\\main.mjs',
      args: [],
    };
    const { info, plan } = await computeEngineCliPlan({
      engine: 'kimi',
      settings,
      currentVersion: '1.0.0',
      force: true,
    });
    expect(info.state).toBe('outdated');
    expect(plan?.prefix).toBe('//server/share/npm-global');
  });

  it.skipIf(process.platform === 'win32')('POSIX npm 根：大小写不同不是同一安装（不得无条件小写）', async () => {
    const lower = join(tmpdir(), `cs-npm-case-${process.pid}`);
    npmRoots.value = [`${lower}/node_modules`];
    primeNpm(lower);
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${lower.toUpperCase()}/node_modules/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const { info, plan } = await computeEngineCliPlan({
      engine: 'kimi',
      settings,
      currentVersion: '1.0.0',
      force: true,
    });
    expect(info.state).toBe('unmanaged');
    expect(plan).toBeUndefined();
  });

  it('PATH 形态且找不到 npm shim → delegated（委托自带更新器，不再死胡同）', async () => {
    primeLatest('9.9.9');
    resolveStub['omp'] = { command: 'omp', args: [], shell: true, installType: 'path' };
    const { info, plan, exec } = await computeEngineCliPlan({
      engine: 'omp',
      settings,
      currentVersion: '1.0.0',
      force: true,
    });
    expect(info.state).toBe('delegated');
    expect(info.channel).toBe('path');
    expect(info.updateMethod).toBe('self');
    expect(info.updateCommand).toBe('omp update');
    expect(plan).toMatchObject({ method: 'self', from: '1.0.0' });
    // PATH 形态必须保留 resolver 的 shell 开关，否则 Windows 上裸命令名起不来。
    expect(exec).toMatchObject({ method: 'self', command: 'omp', args: ['update'], shell: true });
    expectNoLatestLookup();
  });

  it('PATH 形态且没有版本读数 → unmanaged（不谎报「未安装」，也不贸然升级）', async () => {
    resolveStub.opencode = { command: 'opencode', args: [], shell: true, installType: 'path' };
    const { info, plan } = await computeEngineCliPlan({
      engine: 'opencode',
      settings,
      currentVersion: undefined,
      force: true,
    });
    expect(info.state).toBe('unmanaged');
    expect(info.channel).toBe('path');
    expect(info.reason).toBeTruthy();
    expect(plan).toBeUndefined();
  });

  it.each(['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'pi'] as const)(
    '%s：installed=false 且无版本读数 → not-installed（不再落 unmanaged / 不再输出「无法确认安装状态」）',
    async (engine) => {
      const { info, plan } = await computeEngineCliPlan({
        engine,
        settings,
        currentVersion: undefined,
        installed: false,
        force: true,
      });
      expect(info.state).toBe('not-installed');
      expect(info.current).toBeUndefined();
      expect(info.channel).toBe('unknown');
      // 「无法确认安装状态」这类原因小字必须消失：安装态已知，不是「无法确认」。
      expect(info.reason).toBeUndefined();
      expect(plan).toBeUndefined();
      // 安装态已知：不该为了猜状态再打一次 registry。
      expectNoLatestLookup();
    },
  );

  it('installed=false 但有探测根因（omp 的 Bun 版本门）→ 不判未安装，保留根因', async () => {
    resolveStub['omp'] = { command: 'C:/Users/x/.local/bin/omp.exe', args: [], installType: 'native' };
    ompVersionErrorStub.fn.mockReturnValue('error: Bun runtime must be >= 1.4.4 (found v1.4.3)');
    spawnProbeStub.fn.mockResolvedValue({
      status: 1,
      stdout: '',
      stderr: 'error: Bun runtime must be >= 1.4.4 (found v1.4.3)',
      timedOut: false,
    });
    const { info } = await computeEngineCliPlan({
      engine: 'omp',
      settings,
      currentVersion: undefined,
      installed: false,
      force: true,
    });
    expect(info.state).not.toBe('not-installed');
    expect(info.reason).toContain('Bun runtime');
  });

  it('installed=false 但快照仍带版本 → 以更强的「探到了版本」为准', async () => {
    resolveStub['omp'] = { command: `${NODE_MODULES}/@oh-my-pi/pi-coding-agent/dist/cli.js`, args: [] };
    primeLatest('18.14.0');
    const { info } = await computeEngineCliPlan({
      engine: 'omp',
      settings,
      currentVersion: '18.2.8',
      installed: false,
      force: true,
    });
    expect(info.state).not.toBe('not-installed');
    expect(info.current).toBe('18.2.8');
  });

  it('computeAllEngineCliPlans 把快照读数里的 installed=false 透传给计划层', async () => {
    const readings: PartialEngineMap<{ installed: boolean }> = {
      kimi: { installed: false },
      codex: { installed: false },
      opencode: { installed: false },
      omp: { installed: false },
      claude: { installed: false },
      dsh: { installed: false },
      pi: { installed: false },
      antigravity: { installed: false },
    };
    const plans = await computeAllEngineCliPlans(settings, readings, false);
    // 自定义 ACP（acp）的 CLI 由用户自管、无 cliSpec，不进 CLI 升级面；其余 8 台逐台出计划。
    const cliEngines = ENGINE_IDS.filter((id) => ENGINE_PLUGINS[id].cliSpec !== undefined);
    expect(cliEngines).toHaveLength(8);
    expect(plans).toHaveLength(cliEngines.length);
    for (const plan of plans) expect(plan.state).toBe('not-installed');
    expectNoLatestLookup();
  });

  it('自定义 JS 入口（源码检出）→ unmanaged，不把用户 checkout 交给它自己的 update', async () => {
    resolveStub.claude = {
      command: process.execPath,
      args: ['/home/x/src/claude-code/cli.js'],
      installType: 'native',
    };
    const { info, plan } = await computeEngineCliPlan({
      engine: 'claude',
      settings,
      currentVersion: '2.1.296',
      force: true,
    });
    expect(info.state).toBe('unmanaged');
    expect(info.reason).toContain('JS');
    expect(plan).toBeUndefined();
  });

  it('绝对 .cmd shim（自定义 claudeCliPath）→ 反查 npm 全局根，仍走 npm 链路', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cli-shim-'));
    try {
      const prefix = join(tmp, 'npm-global');
      const nodeModules = join(prefix, 'node_modules');
      const pkgRoot = join(nodeModules, '@anthropic-ai', 'claude-code');
      mkdirSync(join(pkgRoot, 'bin'), { recursive: true });
      writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ version: '2.1.296' }));
      const shim = join(prefix, 'claude.cmd');
      writeFileSync(
        shim,
        '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.js" %*',
      );
      npmRoots.value = [nodeModules];
      primeNpm(prefix);
      primeLatest('2.2.0');
      resolveStub.claude = { command: shim, args: [], installType: 'path' };
      const { info, plan } = await computeEngineCliPlan({
        engine: 'claude',
        settings,
        currentVersion: '2.1.296',
        force: true,
      });
      expect(info.state).toBe('outdated');
      expect(info.channel).toBe('npm');
      expect(plan?.method).toBe('npm');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('omp 原生 exe 安装 → 以自带更新器 check 为准（目标不取 npm registry）', async () => {
    // 2026-10-14 事故：omp 官方 Windows 安装器落 %LOCALAPPDATA%\omp\omp.exe（原生分发，
    // 走自带更新器）。2026-10-19 起不再只报「手动」：check 输出决定是否有新版与目标版本，
    // 且**绝不**用 npm registry 的 latest 当原生频道目标。
    primeLatest('9.9.9');
    resolveStub['omp'] = {
      command: 'C:/Users/x/AppData/Local/omp/omp.exe',
      args: [],
      label: 'omp (native)',
      installType: 'native',
    };
    spawnProbeStub.fn.mockResolvedValueOnce({
      status: 0,
      stdout: 'Current version: 18.2.8\nNew version available: 18.12.2\n',
      stderr: '',
      timedOut: false,
    });
    const { info, plan, exec } = await computeEngineCliPlan({
      engine: 'omp',
      settings,
      currentVersion: '18.2.8',
      force: true,
    });
    expect(info.state).toBe('outdated');
    expect(info.channel).toBe('native');
    expect(info.latest).toBe('18.12.2');
    expect(info.updateMethod).toBe('self');
    expect(info.anchorEntry).toBe('C:/Users/x/AppData/Local/omp/omp.exe');
    expect(plan).toMatchObject({ method: 'self', from: '18.2.8', to: '18.12.2' });
    expect(exec).toMatchObject({
      method: 'self',
      command: 'C:/Users/x/AppData/Local/omp/omp.exe',
      args: ['update'],
    });
    // 关键：原生频道不查 npm registry（两条分发不一定同源）。
    expectNoLatestLookup();
  });

  it('omp 原生安装 check 显示已最新 → current 且不给计划', async () => {
    resolveStub['omp'] = {
      command: 'C:/Users/x/AppData/Local/omp/omp.exe',
      args: [],
      installType: 'native',
    };
    spawnProbeStub.fn.mockResolvedValueOnce({
      status: 0,
      stdout: 'Current version: 18.12.2\nAlready up to date.\n',
      stderr: '',
      timedOut: false,
    });
    const { info, plan } = await computeEngineCliPlan({
      engine: 'omp',
      settings,
      currentVersion: '18.12.2',
      force: true,
    });
    expect(info.state).toBe('current');
    expect(plan).toBeUndefined();
    expectNoLatestLookup();
  });

  it('自带更新器 check 成功结果按 TTL 过期（不是永久缓存）', async () => {
    resolveStub['omp'] = {
      command: 'C:/Users/x/AppData/Local/omp/omp.exe',
      args: [],
      installType: 'native',
    };
    spawnProbeStub.fn.mockResolvedValue({
      status: 0,
      stdout: 'Current version: 1.0.0\nNew version available: 2.0.0\n',
      stderr: '',
      timedOut: false,
    });
    const input = { engine: 'omp' as const, settings, currentVersion: '1.0.0', force: false };
    await computeEngineCliPlan(input);
    await computeEngineCliPlan(input);
    expect(spawnProbeStub.fn).toHaveBeenCalledTimes(1);
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 11 * 60_000);
    try {
      await computeEngineCliPlan(input);
      expect(spawnProbeStub.fn).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('omp 原生安装 check 失败 → delegated（仍可显式委托更新）', async () => {
    resolveStub['omp'] = {
      command: 'C:/Users/x/AppData/Local/omp/omp.exe',
      args: [],
      installType: 'native',
    };
    spawnProbeStub.fn.mockResolvedValueOnce({ status: 1, stdout: '', stderr: 'rate limited', timedOut: false });
    const { info, plan } = await computeEngineCliPlan({
      engine: 'omp',
      settings,
      currentVersion: '18.2.8',
      force: true,
    });
    expect(info.state).toBe('delegated');
    expect(plan?.method).toBe('self');
    expectNoLatestLookup();
    // 必须真的跑了 check（否则「跳过 check」也会得到 delegated，测试会假绿）。
    expect(spawnProbeStub.fn).toHaveBeenCalledWith(
      expect.objectContaining({ args: ['update', '--check'] }),
      expect.any(Number),
    );
  });

  it('claude 原生安装 → delegated/native 且执行 claude update（不再误报「经 PATH 解析」）', async () => {
    resolveStub.claude = {
      command: 'C:/Users/x/.local/bin/claude.exe',
      args: [],
      installType: 'native',
    };
    const { info, plan, exec } = await computeEngineCliPlan({
      engine: 'claude',
      settings,
      currentVersion: '2.1.296',
      force: true,
    });
    expect(info.state).toBe('delegated');
    expect(info.channel).toBe('native');
    expect(info.reason).toBeUndefined();
    expect(info.updateMethod).toBe('self');
    expect(plan).toMatchObject({ method: 'self', from: '2.1.296' });
    expect(exec).toMatchObject({ method: 'self', command: 'C:/Users/x/.local/bin/claude.exe', args: ['update'] });
    expectNoLatestLookup();
  });

  it('opencode install script 原生/PATH 形态 → delegated 且执行 opencode upgrade', async () => {
    resolveStub.opencode = { command: '/home/x/.opencode/bin/opencode', args: [], installType: 'native' };
    const native = await computeEngineCliPlan({
      engine: 'opencode',
      settings,
      currentVersion: '2.0.26',
      force: true,
    });
    expect(native.info.state).toBe('delegated');
    expect(native.info.channel).toBe('native');
    expect(native.exec).toMatchObject({ command: '/home/x/.opencode/bin/opencode', args: ['upgrade'] });

    resolveStub.opencode = { command: 'opencode', args: [], shell: true, installType: 'path' };
    const path = await computeEngineCliPlan({
      engine: 'opencode',
      settings,
      currentVersion: '2.0.26',
      force: true,
    });
    expect(path.info.state).toBe('delegated');
    expect(path.info.channel).toBe('path');
    expect(path.plan?.method).toBe('self');
  });

  it('opencode 桌面版内置 sidecar（bundled）→ unmanaged/unknown，无历史回滚目标，不查 registry 也不跑升级命令', async () => {
    const bundledCli = '/Applications/OpenCode.app/Contents/Resources/opencode-cli';
    const historyDir = mkdtempSync(join(tmpdir(), 'cs-oc-bundled-hist-'));
    try {
      writeFileSync(
        join(historyDir, 'engine-cli-history.json'),
        JSON.stringify({
          version: 1,
          engines: {
            opencode: { previousVersion: '2.5.0', upgradedTo: '2.6.6', rolledBackFrom: '2.7.0' },
          },
        }),
      );
      resolveStub.opencode = { command: bundledCli, args: [], shell: false, installType: 'bundled' };
      const res = await computeEngineCliPlan({
        engine: 'opencode',
        settings,
        currentVersion: '2.6.6',
        force: true,
        historyDir,
      });
      expect(res.info.state).toBe('unmanaged');
      expect(res.info.channel).toBe('unknown');
      expect(res.info.anchorEntry).toBe(bundledCli);
      expect(res.info.updateMethod).toBeUndefined();
      expect(res.info.rollbackTargets).toBeUndefined();
      expect(res.info.reason).toContain('桌面客户端');
      expect(res.plan).toBeUndefined();
      expect(res.exec).toBeUndefined();
      expectNoLatestLookup();
      expect(spawnProbeStub.fn).not.toHaveBeenCalled();

      const stopEngine = vi.fn(async () => undefined);
      const outcome = await runEngineCliUpdate('opencode', settings, {
        gate: { busySessions: () => 0, stopEngine },
        readCurrent: async () => '2.6.6',
        markerDir: historyDir,
      });
      expect(outcome.ok).toBe(false);
      expect(outcome.code).toBe('not-upgradable');
      expect(outcome.message).toContain('桌面客户端');
      expect(stopEngine).not.toHaveBeenCalled();
      expectNoLatestLookup();
      expect(spawnProbeStub.fn).not.toHaveBeenCalled();
    } finally {
      rmSync(historyDir, { recursive: true, force: true });
    }
  });

  it('dsh 源码树形态：不代管用户 git 检出（unmanaged，不打 registry）', async () => {
    resolveStub.dsh = {
      command: 'node',
      args: ['--import', 'tsx/esm', 'D:/src/dsh/apps/cli/src/bin.ts'],
      installType: 'native',
    };
    primeDistTags({ next: '0.2.2-rc.1' });
    const { info, plan } = await computeEngineCliPlan({
      engine: 'dsh',
      settings: { ...settings, dshSourceDir: 'D:/src/dsh' },
      currentVersion: '1.0.0',
      force: true,
    });
    expect(info.state).toBe('unmanaged');
    expect(plan).toBeUndefined();
    // 源码树 = 自定义 JS 入口：连 registry 都不该打。
    expectNoLatestLookup();
    expect(info.reason).toContain('源码检出');
  });

  it('dsh npm 形态：走 next 通道（latest 是旧 rc），目标钉版本且 allow-scripts 覆盖原生依赖', async () => {
    resolveStub.dsh = { command: `${NODE_MODULES}/@deepseek-ai/dsh/lib/bin.js`, args: [], installType: 'npm' };
    primeNpm(PREFIX);
    // 真机 registry 形态：latest 反而停在 0.2.1-rc.5，rc 发布在 next。
    primeDistTags({ latest: '0.2.1-rc.5', next: '0.2.2-rc.1' });
    const { info, plan } = await computeEngineCliPlan({
      engine: 'dsh',
      settings,
      currentVersion: '0.2.2-alpha.2',
      force: true,
    });
    expect(info).toMatchObject({
      state: 'outdated',
      channel: 'npm',
      current: '0.2.2-alpha.2',
      latest: '0.2.2-rc.1',
    });
    expect(plan).toMatchObject({ method: 'npm', to: '0.2.2-rc.1', package: '@deepseek-ai/dsh' });
    expect(plan?.command).toContain('@deepseek-ai/dsh@0.2.2-rc.1');
    expect(plan?.command).toContain(
      '--allow-scripts=@deepseek-ai/dsh,@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs',
    );
    const args = (latestProbeStub.fn.mock.calls[0]![0] as { args: string[] }).args;
    expect(args.slice(args.indexOf('view'))).toEqual(['view', '@deepseek-ai/dsh@next', 'version', '--json']);
  });

  it('dsh 绝不按 registry latest 降级：next 也低于当前时判 ahead、不给计划', async () => {
    resolveStub.dsh = { command: `${NODE_MODULES}/@deepseek-ai/dsh/lib/bin.js`, args: [], installType: 'npm' };
    primeNpm(PREFIX);
    primeDistTags({ latest: '0.2.1-rc.5', next: '0.2.2-rc.1' });
    const { info, plan } = await computeEngineCliPlan({
      engine: 'dsh',
      settings,
      currentVersion: '0.2.2-rc.2',
      force: true,
    });
    expect(info.state).toBe('ahead');
    expect(plan).toBeUndefined();
  });

  it('latest 查询交给 npm view（registry 与 npmrc 认证由 npm 自己读取）', async () => {
    primeNpm(PREFIX, 'https://registry.npmmirror.com');
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    await computeEngineCliPlan({ engine: 'kimi', settings, currentVersion: '1.0.0', force: true });
    const args = (latestProbeStub.fn.mock.calls[0]![0] as { args: string[] }).args;
    expect(args.slice(args.indexOf('view'))).toEqual(['view', '@moonshot-ai/kimi-code@latest', 'version', '--json']);
    expect(args).not.toContain('--registry');
  });

  it('配置独立 engineUpdateRegistry → npm view 传 --registry=<url>，空串保持不传且 info.registry 透出真实源', async () => {
    primeNpm(PREFIX, 'https://nexus.internal/repository/npm-group');
    primeLatest('2.7.3');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };

    const customSettings = makeTestAppSettings({
      dshCliPath: '',
      dshSourceDir: '',
      engineUpdateRegistry: 'https://registry.npmjs.org/',
    });
    const custom = await computeEngineCliPlan({ engine: 'kimi', settings: customSettings, currentVersion: '2.7.2', force: true });
    const customViewArgs = (latestProbeStub.fn.mock.calls[0]![0] as { args: string[] }).args;
    expect(customViewArgs).toContain('--registry=https://registry.npmjs.org');
    expect(custom.info.registry).toBe('https://registry.npmjs.org');
    expect(custom.plan?.registry).toBe('https://registry.npmjs.org');
    expect(custom.plan?.command).toContain('--registry=https://registry.npmjs.org');

    // 空串 = 完全跟随 npmrc，argv 不得出现 --registry
    const defaultRes = await computeEngineCliPlan({ engine: 'kimi', settings, currentVersion: '2.7.2', force: false });
    const defaultViewArgs = (latestProbeStub.fn.mock.calls[1]![0] as { args: string[] }).args;
    expect(defaultViewArgs.some((a) => a.startsWith('--registry'))).toBe(false);
    expect(defaultRes.info.registry).toBe('https://nexus.internal/repository/npm-group');
    expect(defaultRes.plan?.registry).toBeUndefined();
    expect(defaultRes.plan?.command).not.toContain('--registry');
  });

  it('latest 缓存按 registry 隔离：切源后即使 force=false 也不读旧源成功/失败缓存', async () => {
    resolveStub.codex = { command: `${NODE_MODULES}/@openai/codex/bin/codex.js`, args: [] };
    // 源 A（npmrc 默认）查失败 → 写入 10 分钟负缓存
    primeNpm(PREFIX, 'https://nexus.internal/repository/npm-group');
    primeLatest(undefined, false);
    const fromDefault = await computeEngineCliPlan({ engine: 'codex', settings, currentVersion: '0.171.0', force: false });
    expect(fromDefault.info.state).toBe('check-failed');
    expect(latestProbeStub.fn).toHaveBeenCalledTimes(1);

    // 切到源 B（官方源）：即使 force=false 也必须重查，不能被源 A 的负缓存短路
    primeLatest('0.172.0', true);
    const officialSettings = makeTestAppSettings({ dshCliPath: '', dshSourceDir: '', engineUpdateRegistry: 'https://registry.npmjs.org' });
    const fromOfficial = await computeEngineCliPlan({ engine: 'codex', settings: officialSettings, currentVersion: '0.171.0', force: false });
    expect(latestProbeStub.fn).toHaveBeenCalledTimes(2);
    expect(fromOfficial.info.state).toBe('outdated');
    expect(fromOfficial.info.latest).toBe('0.172.0');

    // 再读同一源 B（force=false）：命中 B 的正缓存
    const cachedOfficial = await computeEngineCliPlan({ engine: 'codex', settings: officialSettings, currentVersion: '0.171.0', force: false });
    expect(latestProbeStub.fn).toHaveBeenCalledTimes(2);
    expect(cachedOfficial.info.latest).toBe('0.172.0');
  });

  it('陈旧镜像导致 ahead → 透出 registry 与解释原因（区分镜像滞后 vs 官方源）', async () => {
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    primeNpm(PREFIX, 'https://nexus.internal/repository/npm-group');
    primeLatest('0.38.0');
    const mirrorAhead = await computeEngineCliPlan({ engine: 'kimi', settings, currentVersion: '2.7.2', force: true });
    expect(mirrorAhead.info.state).toBe('ahead');
    expect(mirrorAhead.info.registry).toBe('https://nexus.internal/repository/npm-group');
    expect(mirrorAhead.info.reason).toContain('nexus.internal');
    expect(mirrorAhead.info.reason).toMatch(/尚未同步|behind upstream/);
    expect(mirrorAhead.plan).toBeUndefined();

    // 官方源上本机更高（如预发布）：点明源 host，不误说成镜像未同步
    primeLatest('2.7.1');
    const officialSettings = makeTestAppSettings({ dshCliPath: '', dshSourceDir: '', engineUpdateRegistry: 'https://registry.npmjs.org' });
    const officialAhead = await computeEngineCliPlan({ engine: 'kimi', settings: officialSettings, currentVersion: '2.7.2', force: true });
    expect(officialAhead.info.state).toBe('ahead');
    expect(officialAhead.info.registry).toBe('https://registry.npmjs.org');
    expect(officialAhead.info.reason).toContain('registry.npmjs.org');
    expect(officialAhead.info.reason).not.toMatch(/尚未同步|behind upstream/);
  });

  it('手编非法 engineUpdateRegistry 在执行前仍收敛为空串（防参数注入直达 argv）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const tampered = { ...settings, engineUpdateRegistry: 'https://evil.example --allow-scripts=bad' };
    const { info, plan } = await computeEngineCliPlan({ engine: 'kimi', settings: tampered, currentVersion: '1.0.0', force: true });
    const viewArgs = (latestProbeStub.fn.mock.calls[0]![0] as { args: string[] }).args;
    expect(viewArgs.some((a) => a.startsWith('--registry'))).toBe(false);
    expect(info.registry).toBe('https://registry.example');
    expect(plan?.registry).toBeUndefined();
  });

  it('scoped 包名与 dist-tag 作为同一个 argv 直传（不拼 shell / 不改造成 URL）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    await computeEngineCliPlan({ engine: 'kimi', settings, currentVersion: '1.0.0', force: true });
    const args = (latestProbeStub.fn.mock.calls[0]![0] as { args: string[] }).args;
    expect(args).toContain('@moonshot-ai/kimi-code@latest');
    expect(args).not.toContain('@moonshot-ai%2Fkimi-code');
  });

  it('npm prefix 探测失败（npm 不可用）→ 一律判 unmanaged（装不了就不动）', async () => {
    spawnSyncStub.fn.mockReturnValue({ stdout: '', status: 1 });
    primeLatest('9.9.9');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const { info, plan } = await computeEngineCliPlan({ engine: 'kimi', settings, currentVersion: '1.0.0', force: true });
    expect(info.state).toBe('unmanaged');
    // 探测失败不得伪装成「装在非 npm 全局根」：渠道未知，原因要指向 npm 本身，
    // 否则用户会去折腾安装位置，而真正该修的是 npm（同一事实两套说法）。
    expect(info.channel).toBe('unknown');
    expect(info.reason).toContain('无法读取 npm 全局根');
    expect(info.reason).not.toContain('安装位置不在 npm 全局根');
    expect(plan).toBeUndefined();
  });

  it('显式「检查更新」重探 npm 全局根：修好 npm 后不再永久判不可升级', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    // 首屏（非 force）：npm prefix 探测失败，失败结果被进程级缓存。
    spawnSyncStub.fn.mockReturnValue({ stdout: '', status: 1 });
    const cold = await computeAllEngineCliPlans(settings, { kimi: { version: '1.0.0' } }, false);
    expect(cold.find((v) => v.engine === 'kimi')).toMatchObject({ state: 'unmanaged' });

    // 用户修好 npm 后点「检查更新」（force）：必须真的重探，而不是继续用失败缓存。
    primeNpm(PREFIX);
    const warm = await computeAllEngineCliPlans(settings, { kimi: { version: '1.0.0' } }, true);
    expect(warm.find((v) => v.engine === 'kimi')).toMatchObject({
      state: 'outdated',
      current: '1.0.0',
      latest: '2.0.0',
    });
  });
});

describe('runEngineCliUpdate — 忙闸与执行顺序', () => {
  const deps = (over: Partial<EngineCliUpdateDeps> = {}): EngineCliUpdateDeps => ({
    gate: { busySessions: () => 0, stopEngine: vi.fn(async () => undefined) },
    readCurrent: vi.fn(async () => '2.0.0'),
    ...over,
  });

  it('忙 → 入队等空闲（不打断回合、不停引擎、不跑 npm）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const stopEngine = vi.fn(async () => undefined);
    const d = deps({ gate: { busySessions: () => 2, stopEngine }, readCurrent: async () => '1.0.0' });
    const res = await runEngineCliUpdate('kimi', settings, d);
    expect(res.ok).toBe(false);
    expect(res.queued).toBe(true);
    expect(res.blockers).toBe(2);
    // 关键：排队**不得**触碰引擎进程，也不得跑 npm（回合还在跑）。
    expect(stopEngine).not.toHaveBeenCalled();
    expect(spawnProbeStub.fn).not.toHaveBeenCalled();
    expect(engineCliUpdateQueued()).toContain('kimi');
  });

  it('用户入口认证闸：latest 未认证时钉到最高已认证版本（不再一律拒绝）', async () => {
    // 新语义：latest 未认证 ≠ 拒绝升级。能钉版本（npm）时应升到「不高于 latest 的最高已认证版本」，
    // 否则「只升已认证版本」会变成永久红灯 —— 这正是 registry latest 跑在认证前面的常态。
    const certTable = ENGINE_CERTIFIED_VERSIONS as { claude?: readonly string[] };
    const original = certTable.claude;
    certTable.claude = ['2.1.331'];
    try {
      primeLatest('9.9.9');
      resolveStub.claude = { command: `${NODE_MODULES}/@anthropic-ai/claude-code/cli.js`, args: [] };
      const stopEngine = vi.fn(async () => undefined);
      const readCurrent = vi.fn().mockResolvedValueOnce('2.1.300').mockResolvedValue('2.1.331');
      const d = deps({ gate: { busySessions: () => 0, stopEngine }, readCurrent });
      const res = await runEngineCliUpdate('claude', settings, d, { enforceCertification: true });
      expect(res.code).not.toBe('uncertified');
      expect(res.to).toBe('2.1.331');
      // npm 安装第二参是流式选项（停滞窗 + 硬上限 + onTick），不再是裸毫秒数。
      expect(spawnProbeStub.fn).toHaveBeenCalledWith(
        expect.objectContaining({ args: expect.arrayContaining(['@anthropic-ai/claude-code@2.1.331']) }),
        expect.objectContaining({ timeoutMs: NPM_INSTALL_TIMEOUT_MS, stallTimeoutMs: NPM_INSTALL_STALL_TIMEOUT_MS }),
      );
    } finally {
      certTable.claude = original;
    }

    // 用户显式「仍要升级」→ 目标是 registry latest（不静默改成认证旧版）。
    // 由 resolveUpdateTarget 单测覆盖（allowUncertified → to=latest）；这里只钉
    // 「严格模式不再把 latest 未认证当拒绝」这一条行为变化。
  });

  it('外部实例在跑 → 拒绝升级（busy / external-instance），不停引擎、不跑 npm、有 warn 留痕', async () => {
    // 外部 adopt 的 kimi web 不在本程序进程树里：停引擎停不掉它，替换包文件会动到
    // 用户正在用的那份 CLI（表现：版本表显示新版、用户手里的 server 还是旧代码）。
    primeLatest('2.5.3');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const stopEngine = vi.fn(async () => undefined);
    const d = deps({
      gate: { busySessions: () => 0, stopEngine, externalRunning: () => true },
      readCurrent: async () => '2.5.0',
    });
    vi.mocked(log.warn).mockClear();
    const res = await runEngineCliUpdate('kimi', settings, d, {
      enforceCertification: true,
      allowUncertified: true,
    });
    expect(res.code).toBe('busy');
    expect(res.reason).toBe('external-instance');
    expect(stopEngine).not.toHaveBeenCalled();
    expect(spawnProbeStub.fn).not.toHaveBeenCalled();
    // 留痕：拒绝分支必须可诊断（用户报「升级被挡」时能确认是 external 闸而非别的原因），
    // 且只带引擎/版本摘要，不带任何路径或用户内容。
    const blocked = vi
      .mocked(log.warn)
      .mock.calls.filter((c) => c[0] === 'engine.update' && String(c[1]).includes('external host instance'));
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.[2]).toMatchObject({ engine: 'kimi', from: '2.5.0', to: '2.5.3' });
    // 文案中性化：不再断言「你手动启动的」这一可能为假的前提（两种语言都不许留旧措辞）。
    expect(res.message).not.toContain('你手动启动的外部实例');
    expect(res.message).not.toContain('An external instance of this engine is running');
    expect(String(res.message)).toMatch(/本次运行之外启动|outside this run/);
  });

  it('用户入口认证闸：没有可钉的已认证版本 → 未认证目标拒绝升级，且不停引擎/不跑 npm', async () => {
    // latest 低于所有已认证版本（异常 registry）或清单为空时，退回 latest 交给认证闸拦截。
    primeLatest('2.4.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const stopEngine = vi.fn(async () => undefined);
    const d = deps({ gate: { busySessions: () => 0, stopEngine }, readCurrent: async () => '2.3.0' });
    const res = await runEngineCliUpdate('kimi', settings, d, { enforceCertification: true });
    expect(res.code).toBe('uncertified');
    expect(res.ok).toBe(false);
    expect(res.to).toBe('2.4.0');
    expect(stopEngine).not.toHaveBeenCalled();
    expect(spawnProbeStub.fn).not.toHaveBeenCalled();
  });

  it('认证清单内版本放行：2.5.0 目标不触发 uncertified（真实谓词，非测试专用分支）', async () => {
    // 这里临时改写清单内容，
    // 验证的是生产谓词 needsCertification 的放行分支；finally 恢复，避免污染其他用例。
    const original = ENGINE_CERTIFIED_VERSIONS.kimi;
    (ENGINE_CERTIFIED_VERSIONS as { kimi?: readonly string[] }).kimi = ['2.5.0'];
    try {
      primeLatest('2.5.0');
      resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
      const stopEngine = vi.fn(async () => undefined);
      const d = deps({ gate: { busySessions: () => 0, stopEngine }, readCurrent: async () => '2.4.0' });
      const res = await runEngineCliUpdate('kimi', settings, d, { enforceCertification: true });
      expect(res.code).not.toBe('uncertified');
      expect(stopEngine).toHaveBeenCalled();
    } finally {
      (ENGINE_CERTIFIED_VERSIONS as { kimi?: readonly string[] }).kimi = original;
    }
  });

  it('kimi 原生 delegated（目标版本未知）→ enforceCertification 必须 uncertified', async () => {
    // 原生形态没有 check-only 通道：plan.to 为 undefined。旧逻辑 `certified === false`
    // 会漏掉这种「查不到目标」的形态，等于给认证闸留了一条暗门。
    resolveStub.kimi = { command: '/opt/kimi/bin/kimi', args: [], installType: 'native' };
    const stopEngine = vi.fn(async () => undefined);
    const d = deps({ gate: { busySessions: () => 0, stopEngine }, readCurrent: async () => '2.5.0' });
    const res = await runEngineCliUpdate('kimi', settings, d, { enforceCertification: true });
    expect(res.code).toBe('uncertified');
    expect(res.to).toBeUndefined();
    expect(stopEngine).not.toHaveBeenCalled();
    // 认证闸在破坏性动作之前收口：连更新器都不该跑。
    expect(spawnProbeStub.fn).not.toHaveBeenCalled();
  });

  it('omp check 失败（目标版本未知）→ enforceCertification 必须 uncertified', async () => {
    resolveStub['omp'] = {
      command: 'C:/Users/x/AppData/Local/omp/omp.exe',
      args: [],
      installType: 'native',
    };
    spawnProbeStub.fn.mockResolvedValueOnce({
      status: 1,
      stdout: '',
      stderr: 'rate limited',
      timedOut: false,
    });
    const stopEngine = vi.fn(async () => undefined);
    const d = deps({ gate: { busySessions: () => 0, stopEngine }, readCurrent: async () => '18.2.8' });
    const res = await runEngineCliUpdate('omp', settings, d, { enforceCertification: true });
    expect(res.code).toBe('uncertified');
    expect(res.to).toBeUndefined();
    expect(stopEngine).not.toHaveBeenCalled();
    // 必须真的跑过 check（否则「跳过 check」也会得到 to=undefined，测试会假绿）。
    expect(spawnProbeStub.fn).toHaveBeenCalledWith(
      expect.objectContaining({ args: ['update', '--check'] }),
      expect.any(Number),
    );
  });

  it('未建立认证清单的引擎不因目标版本未知被误拦', async () => {
    // `certified === undefined` 表示「该引擎还没有认证体系」，与「有清单但版本未知」
    // 是两件事：前者保持原行为，否则无清单引擎会被认证闸整体锁死。
    // claude 已有认证清单（2.1.322），所以本用例临时摘掉该键来复现「无体系」形态；
    // 用完必须逐字还原，避免污染同文件后续用例。
    const certTable = ENGINE_CERTIFIED_VERSIONS as { claude?: readonly string[] };
    const original = certTable.claude;
    delete certTable.claude;
    try {
      resolveStub.claude = { command: '/opt/claude/bin/claude', args: [], installType: 'native' };
      const stopEngine = vi.fn(async () => undefined);
      const d = deps({ gate: { busySessions: () => 0, stopEngine }, readCurrent: async () => '2.1.0' });
      const res = await runEngineCliUpdate('claude', settings, d, { enforceCertification: true });
      expect(res.code).not.toBe('uncertified');
      expect(stopEngine).toHaveBeenCalled();
    } finally {
      certTable.claude = original;
    }
  });

  it('latest 未认证但存在已认证更高版本 → 目标/显示命令/argv 三者都钉到已认证版本', async () => {
    const original = ENGINE_CERTIFIED_VERSIONS.kimi;
    (ENGINE_CERTIFIED_VERSIONS as { kimi?: readonly string[] }).kimi = ['2.5.2'];
    try {
      primeLatest('2.5.3');
      resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
      const { info, plan } = await computeEngineCliPlan({
        engine: 'kimi',
        settings,
        currentVersion: '2.5.0',
        force: true,
      });
      // 关键负例：回退成「普通引擎恒返回 latest」→ 这里会变成 2.5.3，用例红。
      expect(plan?.to).toBe('2.5.2');
      expect(info.updateCommand).toContain('@moonshot-ai/kimi-code@2.5.2');

      const calls: Array<{ args: string[] }> = [];
      spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
        calls.push(spec);
        return { status: 0, stdout: '', stderr: '', timedOut: false };
      });
      const readCurrent = vi.fn().mockResolvedValueOnce('2.5.0').mockResolvedValue('2.5.2');
      const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent }));
      expect(res.ok).toBe(true);
      expect(res.to).toBe('2.5.2');
      expect(calls).toHaveLength(1);
      // 显示命令与实际 argv 同源：两边都必须是钉住的 2.5.2。
      expect(calls[0]!.args.at(-1)).toBe('@moonshot-ai/kimi-code@2.5.2');
      expect(info.updateCommand).toContain(calls[0]!.args.at(-1)!);
    } finally {
      (ENGINE_CERTIFIED_VERSIONS as { kimi?: readonly string[] }).kimi = original;
    }
  });

  it('allowUncertified：装后不再撤销用户选择（未认证也不回滚）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const calls: Array<{ args: string[] }> = [];
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      calls.push(spec);
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    });
    const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
    const res = await runEngineCliUpdate(
      'kimi',
      settings,
      deps({ readCurrent }),
      { enforceCertification: true, allowUncertified: true },
    );
    expect(res.ok).toBe(true);
    // 只有一次安装，没有回滚（回滚会再 spawn 一次 npm）。
    expect(calls).toHaveLength(1);
    expect(res.rolledBack).toBeUndefined();
  });

  it('装后落到未认证版本 → uncertified-after-install 回滚（保留稳定 reason）', async () => {
    const original = ENGINE_CERTIFIED_VERSIONS.kimi;
    (ENGINE_CERTIFIED_VERSIONS as { kimi?: readonly string[] }).kimi = ['2.0.0'];
    try {
      primeLatest('2.0.0');
      resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
      const calls: Array<{ args: string[] }> = [];
      spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
        calls.push(spec);
        return { status: 0, stdout: '', stderr: '', timedOut: false };
      });
      // 计划目标 2.0.0（已认证），装后回读却是别处遮蔽的 9.9.9（未认证）。
      const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('9.9.9');
      const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent }), {
        enforceCertification: true,
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe('uncertified');
      expect(res.reason).toBe('uncertified-after-install');
      expect(res.rolledBack).toBe(true);
      expect(calls).toHaveLength(2);
      expect(calls[1]!.args.at(-1)).toBe('@moonshot-ai/kimi-code@1.0.0');
    } finally {
      (ENGINE_CERTIFIED_VERSIONS as { kimi?: readonly string[] }).kimi = original;
    }
  });

  it('安装后 readCurrent 抛错 → 外层 catch 仍回滚，保留原失败类', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    spawnProbeStub.fn.mockResolvedValue({ status: 0, stdout: '', stderr: '', timedOut: false });
    const readCurrent = vi
      .fn()
      .mockResolvedValueOnce('1.0.0')
      .mockRejectedValueOnce(new Error('probe boom'));
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('npm-failed');
    expect(res.reason).toBe('upgrade-threw');
    expect(res.message).toContain('probe boom');
    expect(res.rolledBack).toBe(true);
    expect(spawnProbeStub.fn).toHaveBeenCalledTimes(2);
  });

  it('已是最新 → not-outdated，且不停引擎', async () => {
    primeLatest('1.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const stopEngine = vi.fn(async () => undefined);
    const d = deps({ gate: { busySessions: () => 0, stopEngine }, readCurrent: async () => '1.0.0' });
    const res = await runEngineCliUpdate('kimi', settings, d);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('not-outdated');
    expect(stopEngine).not.toHaveBeenCalled();
  });

  it('check-failed / not-installed 不得伪装成 not-outdated（否则 UI 会静默吞掉原因）', async () => {
    // current 已探测、latest 查询失败 → check-failed，原因必须随结果保留。
    primeLatest(undefined, false);
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const checkFailed = await runEngineCliUpdate(
      'kimi',
      settings,
      deps({ readCurrent: async () => '1.0.0' }),
    );
    expect(checkFailed.code).toBe('not-upgradable');
    expect(checkFailed.message).toContain('HTTP 401');

    // PATH 形态且没有版本读数 → unmanaged。
    resolveStub.opencode = { command: 'opencode', args: [], shell: true, installType: 'path' };
    const notInstalled = await runEngineCliUpdate(
      'opencode',
      settings,
      deps({ readCurrent: async () => undefined }),
    );
    expect(notInstalled.code).toBe('not-upgradable');
  });

  it('成功路径：停引擎 → npm 锚定安装 → 校验版本', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const order: string[] = [];
    const stopEngine = vi.fn(async () => {
      order.push('stop');
    });
    spawnProbeStub.fn.mockImplementation(async () => {
      order.push('npm');
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    });
    // 第一次读（算计划）是旧版本，第二次读（校验）是新版本。
    const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
    const d = deps({ gate: { busySessions: () => 0, stopEngine }, readCurrent });
    const res = await runEngineCliUpdate('kimi', settings, d);
    expect(res).toMatchObject({ ok: true, engine: 'kimi', from: '1.0.0', to: '2.0.0' });
    // 停引擎必须发生在 npm 之前（Windows 文件锁：引擎持 exe 句柄时 npm 写不进去）。
    expect(order).toEqual(['stop', 'npm']);
    // 升级成功绝不触发回滚（spawn 只有正向安装这一次）。
    expect(spawnProbeStub.fn).toHaveBeenCalledTimes(1);
    expect(res.rolledBack).toBeUndefined();
    expect(res.rollbackError).toBeUndefined();
  });

  it('★ 升级后读不到版本 → 失败（不能把起不来的 CLI 报成成功）', async () => {
    // 真机事故：omp npm 包升到 18.14.0，Bun 仍是 1.4.3，升级后 `omp --version`
    // 退出 1。旧逻辑在 after 为空时跳过校验、回 ok:true，用户随后只看到「未安装」。
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue(undefined);
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('version-unchanged');
    expect(res.message).toContain('无法读取版本');
  });

  it('委托更新成功路径：check → 停引擎 → 自带更新器 → 校验版本', async () => {
    resolveStub['omp'] = {
      command: 'C:/Users/x/AppData/Local/omp/omp.exe',
      args: [],
      installType: 'native',
    };
    const order: string[] = [];
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      if (spec.args.includes('--check')) {
        order.push('check');
        return {
          status: 0,
          stdout: 'Current version: 1.0.0\nNew version available: 2.0.0\n',
          stderr: '',
          timedOut: false,
        };
      }
      order.push('update');
      return { status: 0, stdout: 'Updated', stderr: '', timedOut: false };
    });
    const stopEngine = vi.fn(async (e: string) => {
      order.push(`stop:${e}`);
    });
    // 第一次读（算计划）是旧版本，第二次读（校验）是新版本。
    const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
    const d = deps({ gate: { busySessions: () => 0, stopEngine }, readCurrent });
    const res = await runEngineCliUpdate('omp', settings, d);
    expect(res).toMatchObject({ ok: true, engine: 'omp', from: '1.0.0', to: '2.0.0' });
    // check 只读不安装，可以在停引擎之前；真正执行更新器必须在停引擎之后。
    // 更新器必须在停引擎之后执行。
    expect(order).toEqual(['check', 'stop:omp', 'update']);
    expect(stopEngine).toHaveBeenCalledWith('omp');
    const updateSpec = spawnProbeStub.fn.mock.calls.at(-1)![0] as {
      command: string;
      args: string[];
      env: NodeJS.ProcessEnv;
    };
    expect(updateSpec.command).toBe('C:/Users/x/AppData/Local/omp/omp.exe');
    expect(updateSpec.args).toEqual(['update']);
    // omp update 按 PATH 反查自身二进制：必须把解析到的 exe 目录前置。
    const pathKey = Object.keys(updateSpec.env).find((k) => k.toLowerCase() === 'path')!;
    expect(updateSpec.env[pathKey]!.startsWith('C:/Users/x/AppData/Local/omp')).toBe(true);
  });

  it('没有 check 能力的原生安装：直接委托更新器，版本不变也算成功（它自己知道是否已最新）', async () => {
    resolveStub.claude = {
      command: 'C:/Users/x/.local/bin/claude.exe',
      args: [],
      installType: 'native',
    };
    spawnProbeStub.fn.mockResolvedValueOnce({
      status: 0,
      stdout: 'Claude Code is up to date',
      stderr: '',
      timedOut: false,
    });
    // 版本未变：没有 check 目标时不得误报 version-unchanged。
    const readCurrent = vi.fn(async () => '2.1.296');
    const res = await runEngineCliUpdate('claude', settings, deps({ readCurrent }));
    expect(res).toMatchObject({ ok: true, engine: 'claude', from: '2.1.296', to: '2.1.296' });
    const updateSpec = spawnProbeStub.fn.mock.calls.at(-1)![0] as { command: string; args: string[] };
    expect(updateSpec.command).toBe('C:/Users/x/.local/bin/claude.exe');
    expect(updateSpec.args).toEqual(['update']);
  });

  it('无目标版本 + agy 真机文案「You are already on the latest version.」→ 成功且版本不变', async () => {
    resolveStub.antigravity = { command: '/home/x/.local/bin/agy', args: [], installType: 'native' };
    spawnProbeStub.fn.mockResolvedValueOnce({
      status: 0,
      stdout: 'You are already on the latest version.\n',
      stderr: '',
      timedOut: false,
    });
    const readCurrent = vi.fn(async () => '1.5.4');
    const res = await runEngineCliUpdate('antigravity', settings, deps({ readCurrent }));
    // `ok + from === to` 是渲染层给「更新器已执行，版本仍为 x」回执的唯一判据；
    // 主进程**不**据此宣称「已是最新」（静默退出 0 不等于已最新）。
    expect(res).toMatchObject({ ok: true, engine: 'antigravity', from: '1.5.4', to: '1.5.4' });
    expect(res).not.toHaveProperty('upToDate');
  });

  it('没有 check 目标但更新器明确要求手动升级 → updater-manual（不谎报成功）', async () => {
    resolveStub.kimi = { command: '/opt/homebrew/bin/kimi', args: [], installType: 'native' };
    spawnProbeStub.fn.mockResolvedValueOnce({
      status: 0,
      stdout: 'To update manually, run: brew upgrade kimi\n',
      stderr: '',
      timedOut: false,
    });
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '2.1.1' }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('updater-manual');
    expect(res.message).toContain('manually');
  });

  it('没有版本读数时，更新器明确要求手动升级仍报 updater-manual（不静默成功）', async () => {
    resolveStub.claude = { command: 'C:/Users/x/.local/bin/claude.exe', args: [], installType: 'native' };
    spawnProbeStub.fn.mockResolvedValueOnce({
      status: 0,
      stdout: 'Updates are disabled by your administrator. Please upgrade manually.\n',
      stderr: '',
      timedOut: false,
    });
    const res = await runEngineCliUpdate(
      'claude',
      settings,
      deps({ readCurrent: async () => undefined }),
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('updater-manual');
    expect(res.message).toContain('disabled');
  });

  it('启动失败（spawn ENOENT）→ 回传 res.error 而不是「退出码 null」', async () => {
    resolveStub.kimi = { command: '/missing/kimi', args: [], installType: 'native' };
    spawnProbeStub.fn.mockResolvedValueOnce({
      status: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      error: 'spawn /missing/kimi ENOENT',
    });
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '2.1.1' }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('updater-failed');
    expect(res.message).toContain('ENOENT');
  });

  it('自带更新器非 0 退出 → updater-failed 且回传输出尾部', async () => {
    resolveStub['omp'] = {
      command: 'C:/Users/x/AppData/Local/omp/omp.exe',
      args: [],
      installType: 'native',
    };
    spawnProbeStub.fn
      .mockResolvedValueOnce({
        status: 0,
        stdout: 'Current version: 1.0.0\nNew version available: 2.0.0\n',
        stderr: '',
        timedOut: false,
      })
      .mockResolvedValueOnce({ status: 1, stdout: '', stderr: 'download failed\nsha mismatch', timedOut: false });
    const res = await runEngineCliUpdate('omp', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('updater-failed');
    expect(res.message).toContain('sha mismatch');
  });

  it('自带更新器超时 → updater-timeout（不悬挂，且与普通失败区分）', async () => {
    resolveStub['omp'] = {
      command: 'C:/Users/x/AppData/Local/omp/omp.exe',
      args: [],
      installType: 'native',
    };
    spawnProbeStub.fn
      .mockResolvedValueOnce({
        status: 0,
        stdout: 'Current version: 1.0.0\nNew version available: 2.0.0\n',
        stderr: '',
        timedOut: false,
      })
      .mockResolvedValueOnce({ status: null, stdout: '', stderr: '', timedOut: true });
    const res = await runEngineCliUpdate('omp', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('updater-timeout');
    expect(res.message).toBeTruthy();
  });

  it('npm 非 0 退出 → npm-failed 且回传 stderr 末尾', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    spawnProbeStub.fn.mockResolvedValueOnce({ status: 1, stdout: '', stderr: 'npm ERR! EPERM\nline2', timedOut: false });
    const d = deps({ readCurrent: async () => '1.0.0' });
    const res = await runEngineCliUpdate('kimi', settings, d);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('npm-failed');
    expect(res.message).toContain('EPERM');
  });

  it('npm 超时 → npm-failed（不悬挂），且已 spawn 的安装超时同样触发回滚', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    // 第一次安装超时；回滚用默认成功应答（beforeEach）。
    spawnProbeStub.fn.mockResolvedValueOnce({ status: null, stdout: '', stderr: '', timedOut: true });
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('npm-failed');
    expect(res.rolledBack).toBe(true);
    expect(spawnProbeStub.fn).toHaveBeenCalledTimes(2);
    const rollback = spawnProbeStub.fn.mock.calls[1]![0] as { args: string[] };
    expect(rollback.args.at(-1)).toBe('@moonshot-ai/kimi-code@1.0.0');
  });

  it('npm 安装改走停滞超时：stallTimeoutMs 生效、硬上限放宽、onTick 产出 via=npm 进度', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const events: EngineCliUpdateProgress[] = [];
    setEngineCliUpdateProgressListener((p) => events.push(p));
    // 首读旧版、装后读新版：恒定读数会在计划阶段就判 not-outdated，根本走不到安装。
    const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
    let opts: SpawnProbeProgressOptions | undefined;
    let ticked = 0;
    // 在**安装进行中**触发 onTick（真机上由 spawnProbe 每 1s 调一次）。
    // 升级结束后再调是无效的：finally 的 endProgress 已关闭进度账本。
    spawnProbeStub.fn.mockImplementation(async (spec: unknown, second?: unknown) => {
      const args = typeof spec === 'object' && spec !== null && 'args' in spec ? spec.args : undefined;
      if (!Array.isArray(args) || !args.includes('install')) {
        return { status: 0, stdout: '', stderr: '', timedOut: false };
      }
      opts = installOptionsOf([[spec, second]]);
      npmLogStub.size = 4_096;
      // 越过 emitProgress 的 200ms 同 phase 节流窗（编排层刚 force 推过 installing）。
      // 用假时钟推进读数，不做真实等待；spawnProbe 已 mock，无真计时器依赖。
      vi.useFakeTimers();
      try {
        vi.advanceTimersByTime(250);
        ticked = opts.onTick?.() === true ? 1 : 0;
      } finally {
        vi.useRealTimers();
      }
      return { status: 0, stdout: 'added 1 package', stderr: '', timedOut: false };
    });
    await runEngineCliUpdate('kimi', settings, deps({ readCurrent }));
    // npm 安装必须带停滞窗与 onTick：旧实现是纯 spawnProbe(5min)，无进度、误杀慢下载。
    expect(opts).toBeDefined();
    expect(opts!.stallTimeoutMs).toBe(NPM_INSTALL_STALL_TIMEOUT_MS);
    expect(opts!.timeoutMs).toBe(NPM_INSTALL_TIMEOUT_MS);
    expect(ticked).toBe(1);
    // 观测到日志增长 → 推送 via=npm 的活动进度（含 startedAt 代次标识）。
    // 注意取**带字节数**那条：编排层进入安装时还 force 推过一条无字节的 installing。
    const progressed = events.find((e) => e.phase === 'installing' && e.via === 'npm' && e.receivedBytes != null);
    expect(progressed).toBeDefined();
    expect(progressed?.receivedBytes).toBe(4_096);
    expect(progressed?.startedAt).toBeGreaterThan(0);
    // 日志量不是下载量：绝不给 totalBytes（UI 据此不画百分比）。
    expect(progressed?.totalBytes).toBeUndefined();
    // 日志没再增长 → 无进展，不续命（停滞判据依赖这个 false）。
    expect(opts!.onTick?.()).toBe(false);
  });

  it('npm 停滞中止（stalled）→ 文案点名「无进展/日志无新增」，不是笼统墙钟超时', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    spawnProbeStub.fn.mockResolvedValueOnce({ status: null, stdout: '', stderr: '', timedOut: true, stalled: true });
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(res.code).toBe('npm-failed');
    expect(res.message).toMatch(/无任何进展|no progress/);
  });

  it('升级终态进入账本：设置页重挂载后能从快照恢复失败原因与在途进度', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    spawnProbeStub.fn.mockResolvedValueOnce({ status: null, stdout: '', stderr: '', timedOut: true });
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(res.ok).toBe(false);
    const terminal = engineCliUpdateTerminals().kimi;
    // 终态带原因 + endedAt 时序锚点：重挂载实例据此补回失败卡，不再无声回到 Update。
    expect(terminal?.code).toBe('npm-failed');
    expect(terminal?.message).toBeTruthy();
    expect(terminal?.endedAt).toBeGreaterThan(0);
    // 收尾后在途进度账本必须清空，否则快照会把「进行中」复活。
    expect(engineCliUpdateProgressSnapshot().kimi).toBeUndefined();
  });

  it('新一次升级开始时清掉上一轮终态：旧失败卡不得盖住进行中状态', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    spawnProbeStub.fn.mockResolvedValueOnce({ status: null, stdout: '', stderr: '', timedOut: true });
    await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(engineCliUpdateTerminals().kimi?.code).toBe('npm-failed');
    // 第二次发起（成功路径）→ 旧终态立即清除，progress 重新建立代次。
    const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
    await runEngineCliUpdate('kimi', settings, deps({ readCurrent }));
    expect(engineCliUpdateTerminals().kimi?.ok).toBe(true);
    expect(engineCliUpdateTerminals().kimi?.code).toBeUndefined();
  });

  it('命令成功但版本未变 → version-unchanged（被别处遮蔽，如实上报）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    // 升级前后都读到旧版本（被别处安装遮蔽）。
    const d = deps({ readCurrent: async () => '1.0.0' });
    const res = await runEngineCliUpdate('kimi', settings, d);
    expect(res.ok).toBe(false);
    expect(res.code).toBe('version-unchanged');
    expect(res.message).toContain('1.0.0');
  });

  it('npm 安装成功但版本未变 → 自动回滚到升级前的确切版本，code 仍为 version-unchanged', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const calls: Array<{ command: string; args: string[] }> = [];
    spawnProbeStub.fn.mockImplementation(async (spec: { command: string; args: string[] }) => {
      calls.push(spec);
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    });
    // 升级前后都读到 1.0.0：命令成功但版本没变（被别处安装遮蔽）。
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('version-unchanged');
    expect(res.rolledBack).toBe(true);
    expect(res.rollbackError).toBeUndefined();
    expect(calls).toHaveLength(2);
    const forward = calls[0]!;
    const rollback = calls[1]!;
    expect(forward.args.at(-1)).toBe('@moonshot-ai/kimi-code@2.0.0');
    // 回滚钉到升级前读到的确切版本，绝不复用 latest / dist-tag。
    expect(rollback.args.at(-1)).toBe('@moonshot-ai/kimi-code@1.0.0');
    // 复用同一 npm 可执行文件、prefix 与 --allow-scripts 口径。
    expect(rollback.command).toBe(forward.command);
    expect(rollback.args[rollback.args.indexOf('--prefix') + 1]).toBe(PREFIX);
    expect(rollback.args).toContain('--allow-scripts=@moonshot-ai/kimi-code');
  });

  it('dsh 自动回滚钉到确切 from 版本（next dist-tag 只用于正向升级）', async () => {
    resolveStub.dsh = { command: `${NODE_MODULES}/@deepseek-ai/dsh/lib/bin.js`, args: [], installType: 'npm' };
    primeNpm(PREFIX);
    primeDistTags({ latest: '0.2.1-rc.5', next: '0.2.2-rc.1' });
    const calls: Array<{ args: string[] }> = [];
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      calls.push(spec);
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    });
    const res = await runEngineCliUpdate('dsh', settings, deps({ readCurrent: async () => '0.2.2-alpha.2' }));
    expect(res.code).toBe('version-unchanged');
    expect(res.rolledBack).toBe(true);
    expect(calls).toHaveLength(2);
    // 正向仍按 next 通道钉到本次查到的版本；回滚只能回到 from 的确切版本。
    expect(calls[0]!.args.at(-1)).toBe('@deepseek-ai/dsh@0.2.2-rc.1');
    expect(calls[1]!.args.at(-1)).toBe('@deepseek-ai/dsh@0.2.2-alpha.2');
  });

  it('npm 安装失败且已执行过 spawn → 触发回滚；回滚也失败 → rollbackError 且原 code/message 保留', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const calls: Array<{ args: string[] }> = [];
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      calls.push(spec);
      if (calls.length === 1) {
        return { status: 1, stdout: '', stderr: 'npm ERR! EPERM install failed', timedOut: false };
      }
      return { status: 1, stdout: '', stderr: 'npm ERR! E404 rollback package missing', timedOut: false };
    });
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('npm-failed');
    expect(res.message).toContain('EPERM');
    expect(res.rolledBack).toBeUndefined();
    expect(res.rollbackError).toContain('E404');
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args.at(-1)).toBe('@moonshot-ai/kimi-code@1.0.0');
  });

  it('忙闸入队 → 不 spawn 安装，也不触发回滚', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const res = await runEngineCliUpdate(
      'kimi',
      settings,
      deps({
        gate: { busySessions: () => 2, stopEngine: vi.fn(async () => undefined) },
        readCurrent: async () => '1.0.0',
      }),
    );
    expect(res.queued).toBe(true);
    expect(spawnProbeStub.fn).not.toHaveBeenCalled();
    expect(res.rolledBack).toBeUndefined();
    expect(res.rollbackError).toBeUndefined();
  });

  it('计划阶段变忙 → 入队，npm 未执行，不回滚', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    let releaseLookup!: () => void;
    latestProbeStub.fn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLookup = () =>
            resolve({ status: 0, stdout: '"2.0.0"\n', stderr: '', timedOut: false });
        }),
    );
    let busy = 0;
    const stopEngine = vi.fn(async () => undefined);
    const first = runEngineCliUpdate(
      'kimi',
      settings,
      deps({ gate: { busySessions: () => busy, stopEngine }, readCurrent: async () => '1.0.0' }),
    );
    await vi.waitFor(() => expect(latestProbeStub.fn).toHaveBeenCalled());
    busy = 1;
    releaseLookup();
    const res = await first;
    expect(res.queued).toBe(true);
    expect(stopEngine).not.toHaveBeenCalled();
    expect(spawnProbeStub.fn).not.toHaveBeenCalled();
    expect(res.rolledBack).toBeUndefined();
  });

  it('用户取消（计划期）→ cancelled，npm 未执行，不回滚', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    let releaseLookup!: () => void;
    latestProbeStub.fn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLookup = () =>
            resolve({ status: 0, stdout: '"2.0.0"\n', stderr: '', timedOut: false });
        }),
    );
    const first = runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '1.0.0' }));
    await vi.waitFor(() => expect(latestProbeStub.fn).toHaveBeenCalled());
    expect(cancelEngineCliUpdate('kimi')).toBe(true);
    releaseLookup();
    const res = await first;
    expect(res).toMatchObject({ ok: false, code: 'cancelled' });
    expect(spawnProbeStub.fn).not.toHaveBeenCalled();
    expect(res.rolledBack).toBeUndefined();
    expect(res.rollbackError).toBeUndefined();
  });

  it('自带更新器失败且无上一版本备份 → 不盲动、不跑 npm 回滚，rollbackError=unsupported', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cli-update-self-nobak-'));
    try {
      const target = join(tmp, 'claude.exe');
      writeFileSync(target, 'broken-new');
      resolveStub.claude = { command: target, args: [], installType: 'native' };
      const calls: Array<{ args: string[] }> = [];
      spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
        calls.push(spec);
        return { status: 1, stdout: '', stderr: 'download failed', timedOut: false };
      });
      const res = await runEngineCliUpdate('claude', settings, deps({ readCurrent: async () => '2.1.296' }));
      expect(res.code).toBe('updater-failed');
      expect(res.rolledBack).toBeUndefined();
      expect(res.rollbackError).toBe('unsupported');
      // 只跑了更新器本身；没有 npm install / npm 回滚。
      expect(calls).toHaveLength(1);
      expect(calls.some((c) => c.args.includes('install'))).toBe(false);
      expect(existsSync(`${target}.2.1.296.bak`)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('自带更新器失败且存在上一版本备份 → 恢复备份并标记 rolledBack（不跑 npm）', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cli-update-self-bak-'));
    try {
      const target = join(tmp, 'claude.exe');
      writeFileSync(target, 'broken-new');
      writeFileSync(`${target}.2.1.296.bak`, 'old-good');
      resolveStub.claude = { command: target, args: [], installType: 'native' };
      const calls: Array<{ args: string[] }> = [];
      spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
        calls.push(spec);
        return { status: 1, stdout: '', stderr: 'download failed', timedOut: false };
      });
      const res = await runEngineCliUpdate('claude', settings, deps({ readCurrent: async () => '2.1.296' }));
      expect(res.code).toBe('updater-failed');
      expect(res.rolledBack).toBe(true);
      expect(res.rollbackError).toBeUndefined();
      expect(readFileSync(target, 'utf8')).toBe('old-good');
      expect(calls.some((c) => c.args.includes('install'))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('安装参数锚定 prefix 且 --allow-scripts 为 = 形式（npm 11.19+ 默认拦脚本）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
    await runEngineCliUpdate('kimi', settings, deps({ readCurrent }));
    const spec = spawnProbeStub.fn.mock.calls.at(-1)![0] as { args: string[] };
    expect(spec.args).toContain('--prefix');
    expect(spec.args[spec.args.indexOf('--prefix') + 1]).toBe(PREFIX);
    // 必须是单个 `=` 形式参数：拆成两个会被当成 flag 的值吞掉包名。
    expect(spec.args).toContain('--allow-scripts=@moonshot-ai/kimi-code');
    expect(spec.args.at(-1)).toBe('@moonshot-ai/kimi-code@2.0.0');
    expect(spec.args.some((a) => a.startsWith('--registry'))).toBe(false);
  });

  it('配置独立 engineUpdateRegistry → npm install 与失败回滚均带同一 --registry=<url>，explainNpmFailure 按生效源判断', async () => {
    primeNpm(PREFIX, 'https://nexus.internal/repository/npm-group');
    primeLatest('2.4.1');
    resolveStub.opencode = { command: `${NODE_MODULES}/@opencode/cli/bin/opencode.exe`, args: [] };
    const officialSettings = makeTestAppSettings({
      dshCliPath: '',
      dshSourceDir: '',
      engineUpdateRegistry: 'https://registry.npmjs.org',
    });
    const calls: Array<{ args: string[] }> = [];
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      calls.push(spec);
      if (calls.length === 1) {
        return {
          status: 1,
          stdout: '',
          stderr: 'npm error code ETARGET\nnpm error notarget No matching version found for @opencode/cli-linux-x64@2.4.1.',
          timedOut: false,
        };
      }
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    });
    const res = await runEngineCliUpdate('opencode', officialSettings, deps({ readCurrent: async () => '2.3.2' }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('npm-failed');
    // 正向安装与自动回滚都必须携带同一个 --registry，且不误报镜像未同步（生效源就是官方源）
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args).toContain('--registry=https://registry.npmjs.org');
    expect(calls[0]!.args.at(-1)).toBe('@opencode/cli@2.4.1');
    expect(calls[1]!.args).toContain('--registry=https://registry.npmjs.org');
    expect(calls[1]!.args.at(-1)).toBe('@opencode/cli@2.3.2');
    expect(res.message).not.toContain('nexus.internal');
  });

  it('npm 执行走 `node <npm-cli.js>` 形态（含空格 prefix 不被 shell 拆分）', async () => {
    // 2026-10-14 事故：`npm.cmd` + `shell:true` 下 cmd.exe 把含空格的 prefix
    // （`C:/Program Files/nodejs`）拆成多个 argv slot → npm 把多余参数当 GitHub 仓库
    // → git ls-remote → exit 128。修复：数组参数直传 spawn、以 node 跑 npm 自身 CLI。
    // 本测试造真实临时布局（resolveNpmCliJs 走真实 existsSync），钉住执行形态。
    const tmp = mkdtempSync(join(tmpdir(), 'cli-update-'));
    try {
      mkdirSync(join(tmp, 'node_modules', '@moonshot-ai', 'kimi-code', 'dist'), { recursive: true });
      const npmCliJs = join(tmp, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      mkdirSync(dirname(npmCliJs), { recursive: true });
      writeFileSync(npmCliJs, '// stub');
      npmRoots.value = [join(tmp, 'node_modules')];
      primeNpm(tmp);
      primeLatest('2.0.0');
      resolveStub.kimi = {
        command: join(tmp, 'node_modules', '@moonshot-ai', 'kimi-code', 'dist', 'main.mjs'),
        args: [],
      };
      const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
      await runEngineCliUpdate('kimi', settings, deps({ readCurrent }));
      const spec = spawnProbeStub.fn.mock.calls.at(-1)![0] as { command: string; args: string[]; shell?: boolean };
      // 不经 shell、不用 npm.cmd：这两个正是 argv 被拆分的入口。
      expect(spec.shell).not.toBe(true);
      expect(spec.command).not.toBe('npm.cmd');
      expect(spec.command).not.toBe('npm');
      // npm 自身 CLI 以脚本形态直传（第一个参数），安装参数逐元素独立紧随其后。
      expect(spec.args[0]).toBe(npmCliJs);
      expect(spec.args[1]).toBe('install');
      expect(spec.args[spec.args.indexOf('--prefix') + 1]).toBe(tmp.replace(/\\/g, '/'));
      expect(spec.args.at(-1)).toBe('@moonshot-ai/kimi-code@2.0.0');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('PATH 两份 npm：prefix/registry/install 都选 PATH 第一份，忽略全局根旧副本', async () => {
    // 回归锚点：prefix 未知时只许用用户 PATH 上实际执行的 npm。旧实现会从
    // npmNodeModulesRoots() 里随手挑一份 npm-cli.js，可能拿到 PATH 之外的旧 npm，
    // 让 `npm prefix -g` / registry 读数与升级计划漂移。
    const tmp = mkdtempSync(join(tmpdir(), 'cli-update-path-'));
    const savedPath = process.env.PATH;
    const savedExecPath = process.env.npm_execpath;
    try {
      const first = installPathNpm(join(tmp, 'first'));
      const second = installPathNpm(join(tmp, 'second'));
      const staleCli = join(tmp, 'stale', 'node_modules', 'npm', 'bin', 'npm-cli.js');
      mkdirSync(dirname(staleCli), { recursive: true });
      writeFileSync(staleCli, '// stale');

      const prefix = join(tmp, 'prefix');
      mkdirSync(join(prefix, 'node_modules', '@moonshot-ai', 'kimi-code', 'dist'), { recursive: true });
      // 刻意不在 prefix 下放 npm 自身：安装阶段也必须落回 PATH 解析。
      npmRoots.value = [join(prefix, 'node_modules'), join(tmp, 'stale', 'node_modules')];
      primeNpm(prefix);
      primeLatest('2.0.0');
      resolveStub.kimi = {
        command: join(prefix, 'node_modules', '@moonshot-ai', 'kimi-code', 'dist', 'main.mjs'),
        args: [],
      };
      process.env.PATH = [first.binDir, second.binDir].join(process.platform === 'win32' ? ';' : ':');
      delete process.env.npm_execpath;

      const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
      await runEngineCliUpdate('kimi', settings, deps({ readCurrent }));

      const calls = spawnSyncStub.fn.mock.calls as [string, string[], { shell?: boolean }?][];
      const prefixCall = calls.find(([, args]) => args.includes('prefix'));
      const registryCall = calls.find(([, args]) => args.includes('config'));
      expect(prefixCall?.[1][0]).toBe(first.cli);
      expect(registryCall?.[1][0]).toBe(first.cli);
      expect(prefixCall?.[1][0]).not.toBe(second.cli);
      expect(prefixCall?.[1][0]).not.toBe(staleCli);

      const spec = spawnProbeStub.fn.mock.calls.at(-1)![0] as { command: string; args: string[]; shell?: boolean };
      expect(spec.shell).not.toBe(true);
      expect(spec.args[0]).toBe(first.cli);
      expect(spec.args[0]).not.toBe(staleCli);
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      if (savedExecPath === undefined) delete process.env.npm_execpath;
      else process.env.npm_execpath = savedExecPath;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prefix 含空格且 PATH/npm_execpath 都找不到 npm-cli：安装拒绝 shell，返回 npm-failed', async () => {
    // 契约 408 的安装侧红线：安装参数含用户 prefix，解析不到 npm-cli.js 时
    // **不得**把参数交给 Windows npm.cmd + shell:true（含空格 prefix 会被 cmd.exe
    // 拆成多个 argv slot）。prefix/registry 的常量查询仍允许平台 shim 兜底。
    const tmp = mkdtempSync(join(tmpdir(), 'cli update unsafe install-'));
    const savedPath = process.env.PATH;
    const savedExecPath = process.env.npm_execpath;
    try {
      const staleCli = join(tmp, 'stale', 'node_modules', 'npm', 'bin', 'npm-cli.js');
      mkdirSync(dirname(staleCli), { recursive: true });
      writeFileSync(staleCli, '// stale');
      const emptyBin = join(tmp, 'empty-bin');
      mkdirSync(emptyBin, { recursive: true });

      const prefix = join(tmp, 'prefix');
      expect(prefix).toContain(' ');
      mkdirSync(join(prefix, 'node_modules', '@moonshot-ai', 'kimi-code', 'dist'), { recursive: true });
      // prefix 下刻意不放 npm-cli.js；stale 全局根也不得被选中。
      npmRoots.value = [join(prefix, 'node_modules'), join(tmp, 'stale', 'node_modules')];
      primeNpm(prefix);
      primeLatest('2.0.0');
      resolveStub.kimi = {
        command: join(prefix, 'node_modules', '@moonshot-ai', 'kimi-code', 'dist', 'main.mjs'),
        args: [],
      };
      process.env.PATH = emptyBin;
      delete process.env.npm_execpath;

      const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
      const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent }));

      // prefix/registry 的常量参数仍走平台 shim 兜底（这部分不是用户路径）。
      const fallbackCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      const calls = spawnSyncStub.fn.mock.calls as [string, string[], { shell?: boolean }?][];
      const prefixCall = calls.find(([, args]) => args.includes('prefix'));
      const registryCall = calls.find(([, args]) => args.includes('config'));
      expect(prefixCall?.[0]).toBe(fallbackCommand);
      expect(registryCall?.[0]).toBe(fallbackCommand);
      expect(prefixCall?.[1][0]).toBe('prefix');
      expect(prefixCall?.[2]?.shell).toBe(process.platform === 'win32' ? true : undefined);

      // 安装阶段不得 spawn 任何进程，尤其不得把含空格 prefix 交给 shell。
      expect(spawnProbeStub.fn).not.toHaveBeenCalled();
      expect(res.ok).toBe(false);
      expect(res.code).toBe('npm-failed');
      expect(res.message).toMatch(/npm-cli\.js/);
      expect(res.message).toMatch(/PATH/);
      expect(res.message).toMatch(/未执行安装|was not run/);
      // 从未 spawn 安装进程：包文件没被动过，自动回滚也必须保持关闭。
      expect(res.rolledBack).toBeUndefined();
      expect(res.rollbackError).toBeUndefined();
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      if (savedExecPath === undefined) delete process.env.npm_execpath;
      else process.env.npm_execpath = savedExecPath;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('安装 prefix 含空格：本地 npm-cli 逐参数直传，prefix 保持单个 argv slot', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'cli update space-'));
    try {
      expect(tmp).toContain(' ');
      mkdirSync(join(tmp, 'node_modules', '@moonshot-ai', 'kimi-code', 'dist'), { recursive: true });
      const npmCliJs = join(tmp, 'node_modules', 'npm', 'bin', 'npm-cli.js');
      mkdirSync(dirname(npmCliJs), { recursive: true });
      writeFileSync(npmCliJs, '// stub');
      npmRoots.value = [join(tmp, 'node_modules')];
      primeNpm(tmp);
      primeLatest('2.0.0');
      resolveStub.kimi = {
        command: join(tmp, 'node_modules', '@moonshot-ai', 'kimi-code', 'dist', 'main.mjs'),
        args: [],
      };
      const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
      await runEngineCliUpdate('kimi', settings, deps({ readCurrent }));

      const spec = spawnProbeStub.fn.mock.calls.at(-1)![0] as { command: string; args: string[]; shell?: boolean };
      const prefixArg = spec.args.indexOf('--prefix');
      expect(spec.shell).not.toBe(true);
      expect(spec.args[0]).toBe(npmCliJs);
      expect(prefixArg).toBeGreaterThan(-1);
      expect(spec.args[prefixArg + 1]).toBe(tmp.replace(/\\/g, '/'));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('计划阶段（registry/check 在途）并发 → 第二次直接 busy，不重复停进程', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    let releaseLookup!: () => void;
    latestProbeStub.fn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLookup = () =>
            resolve({ status: 0, stdout: '"2.0.0"\n', stderr: '', timedOut: false });
        }),
    );
    const stopEngine = vi.fn(async () => undefined);
    const d = deps({ gate: { busySessions: () => 0, stopEngine }, readCurrent: async () => '1.0.0' });
    const first = runEngineCliUpdate('kimi', settings, d);
    await vi.waitFor(() => expect(latestProbeStub.fn).toHaveBeenCalled());
    const second = await runEngineCliUpdate('kimi', settings, d);
    expect(second.code).toBe('busy');
    expect(stopEngine).not.toHaveBeenCalled();
    releaseLookup();
    await first;
  });

  it('计划期间新起回合 → 停引擎前复查忙闸，改为排队（不打断新回合）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    let busy = 0;
    let releaseLookup!: () => void;
    latestProbeStub.fn.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseLookup = () =>
            resolve({ status: 0, stdout: '"2.0.0"\n', stderr: '', timedOut: false });
        }),
    );
    const stopEngine = vi.fn(async () => undefined);
    const d = deps({
      gate: { busySessions: () => busy, stopEngine },
      readCurrent: async () => '1.0.0',
    });
    const first = runEngineCliUpdate('kimi', settings, d);
    await vi.waitFor(() => expect(latestProbeStub.fn).toHaveBeenCalled());
    busy = 1;
    releaseLookup();
    const res = await first;
    expect(res.queued).toBe(true);
    expect(stopEngine).not.toHaveBeenCalled();
  });

  it('同引擎并发 → 第二次直接 busy（不重复停进程/安装）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    spawnProbeStub.fn.mockImplementationOnce(async () => {
      await gate;
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    });
    const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
    const d = deps({ readCurrent });
    const first = runEngineCliUpdate('kimi', settings, d);
    // 等第一个进入 running（npm 已在途）。
    await vi.waitFor(() => expect(spawnProbeStub.fn).toHaveBeenCalled());
    const second = await runEngineCliUpdate('kimi', settings, d);
    expect(second.code).toBe('busy');
    release();
    await expect(first).resolves.toMatchObject({ ok: true });
  });

  it('升级进行中重算版本表 → 回放升级前的稳定读数（不被替换期瞬时探针带偏）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    // 升级开始前的权威读数（包目录尚在）：可更新 1.0.0 → 2.0.0。
    const before = await computeAllEngineCliPlans(settings, { kimi: { version: '1.0.0' } }, false);
    expect(before.find((v) => v.engine === 'kimi')).toMatchObject({
      state: 'outdated',
      current: '1.0.0',
      latest: '2.0.0',
    });

    // 让 npm 安装挂在「包目录正被替换」的长窗口里（真机上此时锚点/版本都探不到）。
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    spawnProbeStub.fn.mockImplementation(async (spec: { args?: string[] }) => {
      if (spec.args?.includes('--check')) {
        return { status: 0, stdout: 'Already up to date.', stderr: '', timedOut: false };
      }
      await gate;
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    });
    const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
    const updating = runEngineCliUpdate('kimi', settings, deps({ readCurrent }));
    await vi.waitFor(() => expect(spawnProbeStub.fn).toHaveBeenCalled());
    expect(engineCliUpdateRunning()).toContain('kimi');

    // 替换窗口内：kimi 只剩裸命令名（npm 包目录/锚点暂时不可见）。
    resolveStub.kimi = { command: 'kimi', args: [], shell: true, installType: 'path' };
    const during = await computeAllEngineCliPlans(settings, { kimi: {} }, true);
    // 必须回放升级前的读数，而不是「未安装 / 无法自动升级」。
    expect(during.find((v) => v.engine === 'kimi')).toMatchObject({
      state: 'outdated',
      current: '1.0.0',
      latest: '2.0.0',
    });

    release();
    await expect(updating).resolves.toMatchObject({ ok: true });
    // 收尾后 running 必须清空（渲染层的「升级中」才能落下去）。
    expect(engineCliUpdateRunning()).not.toContain('kimi');
  });

  it('直接升级的终态也广播（设置页重挂载后靠它把「升级中」落下去）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const outcomes: Array<{ ok: boolean; engine?: string }> = [];
    setEngineCliUpdateOutcomeListener((o) => outcomes.push({ ok: o.ok, engine: o.engine }));
    const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent }));
    expect(res.ok).toBe(true);
    expect(outcomes).toEqual([{ ok: true, engine: 'kimi' }]);
  });

  it('失败/超时终态也广播（用户实测的 omp npm 超时路径）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    spawnProbeStub.fn.mockResolvedValue({ status: null, stdout: '', stderr: '', timedOut: true });
    const outcomes: Array<{ ok: boolean; code?: string; engine?: string }> = [];
    setEngineCliUpdateOutcomeListener((o) => outcomes.push({ ok: o.ok, code: o.code, engine: o.engine }));
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(res.ok).toBe(false);
    // 只在 ok 时广播会让重挂载实例永远停在「升级中」——失败同样必须是终态。
    expect(outcomes).toEqual([{ ok: false, code: 'npm-failed', engine: 'kimi' }]);
  });

  it('not-outdated 也广播（重挂载实例据此把行从升级中落回已最新）', async () => {
    primeLatest('1.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const outcomes: Array<{ ok: boolean; code?: string }> = [];
    setEngineCliUpdateOutcomeListener((o) => outcomes.push({ ok: o.ok, code: o.code }));
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(res.code).toBe('not-outdated');
    expect(outcomes).toEqual([{ ok: false, code: 'not-outdated' }]);
  });

  it('没有预读快照时，升级计划也会建立稳定回放（不被替换窗口带偏）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    resetEngineCliUpdateStableInfo();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    spawnProbeStub.fn.mockImplementation(async (spec: { args?: string[] }) => {
      if (spec.args?.includes('--check')) {
        return { status: 0, stdout: 'Already up to date.', stderr: '', timedOut: false };
      }
      await gate;
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    });
    const updating = runEngineCliUpdate(
      'kimi',
      settings,
      deps({ readCurrent: vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0') }),
    );
    // 等到 npm 安装真正在途：计划已完成，core 的 stableInfo.set 已执行。
    await vi.waitFor(() => expect(spawnProbeStub.fn).toHaveBeenCalled());
    // 替换窗口内：解析只剩裸命令名，实时重算会判 unmanaged。
    resolveStub.kimi = { command: 'kimi', args: [], shell: true, installType: 'path' };
    const during = await computeAllEngineCliPlans(settings, { kimi: {} }, true);
    expect(during.find((v) => v.engine === 'kimi')).toMatchObject({
      state: 'outdated',
      current: '1.0.0',
      latest: '2.0.0',
    });
    release();
    await updating;
  });

  it('失败路径也作废 cliVersionProbe（否则「未安装」会留 5 分钟）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    // 用真实探测实例验缓存语义（与成功路径同一套 readDirect 捷径，不 spawn）。
    const probeMod = await import('./cliVersionProbe');
    let direct = '1.0.0';
    const probe = probeMod.createCliVersionProbe<void>({
      resolve: () => ({ command: 'noop', args: [] }),
      timeoutMs: 1_000,
      parse: () => undefined,
      readDirect: () => direct,
    });
    expect(probe.version(undefined)).toBe('1.0.0');
    direct = '2.0.0';
    // 成功结果是永久缓存：失败收尾必须作废它。
    expect(probe.version(undefined)).toBe('1.0.0');
    spawnProbeStub.fn.mockResolvedValue({ status: null, stdout: '', stderr: '', timedOut: true });
    await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(probe.version(undefined)).toBe('2.0.0');
  });

  it('queued 也广播（重挂载实例据此切到排队中）；busy 不广播', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const outcomes: Array<{ ok: boolean; code?: string }> = [];
    setEngineCliUpdateOutcomeListener((o) => outcomes.push({ ok: o.ok, code: o.code }));
    // 忙闸：有会话在跑 → 入队（queued）。这是 running→queued 的状态变化，
    // 重挂载实例只有收到它才能从「升级中」切到「排队中」并拿到取消入口。
    const queued = await runEngineCliUpdate(
      'kimi',
      settings,
      deps({ gate: { busySessions: () => 1, stopEngine: vi.fn(async () => undefined) }, readCurrent: async () => '1.0.0' }),
    );
    expect(queued.queued).toBe(true);
    expect(outcomes).toEqual([{ ok: false, code: undefined }]);

    // 手动起一次升级占住 running → 第二次点按回 busy，不广播。
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    spawnProbeStub.fn.mockImplementation(async (spec: { args?: string[] }) => {
      if (spec.args?.includes('--check')) {
        return { status: 0, stdout: 'Already up to date.', stderr: '', timedOut: false };
      }
      await gate;
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    });
    const manual = runEngineCliUpdate(
      'kimi',
      settings,
      deps({ readCurrent: vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0') }),
    );
    await vi.waitFor(() => expect(spawnProbeStub.fn).toHaveBeenCalled());
    const busy = await runEngineCliUpdate('kimi', settings, deps());
    expect(busy.code).toBe('busy');
    // busy（重复点击）不是状态变化，不得再广播。
    expect(outcomes).toHaveLength(1);
    release();
    await manual;
    expect(outcomes).toEqual([
      { ok: false, code: undefined },
      { ok: true, code: undefined },
    ]);
  });

  it('升级成功后作废版本探测缓存（否则界面版本号永远不变）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    // 用**真实**探测实例验行为（spy 拦不到 ESM 静态绑定）。走 `readDirect` 捷径：
    // 它不 spawn（本文件把 spawnSync/spawnProbe 都 mock 了），正好只验缓存语义。
    const probeMod = await import('./cliVersionProbe');
    let direct = '1.0.0';
    const probe = probeMod.createCliVersionProbe<void>({
      resolve: () => ({ command: 'noop', args: [] }),
      timeoutMs: 1_000,
      parse: () => undefined,
      readDirect: () => direct,
    });
    expect(probe.version(undefined)).toBe('1.0.0');
    direct = '2.0.0';
    // 成功结果是**永久缓存**：不作废就永远读旧值（这正是「升级成功但版本号不变」的成因）。
    expect(probe.version(undefined)).toBe('1.0.0');

    const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
    await runEngineCliUpdate('kimi', settings, deps({ readCurrent }));
    // 升级路径已作废全部探测缓存 → 重新探测拿到新值。
    expect(probe.version(undefined)).toBe('2.0.0');
  });

  it('codex/kimi 的 versionCache 也必须在**校验前**作废（否则成功升级被误报 version-unchanged）', async () => {
    // 这条钉住一个真实时序 bug：engineConfigs 的 versionCache 若只在 IPC handler 里
    // 「成功后」清，就晚于本模块的升级后校验 —— 校验读到旧版本 → 误报失败。
    // 用模块 mock 观察调用顺序（ESM 静态绑定 spy 拦不到，模块 mock 可以）。
    primeLatest('2.0.0');
    resolveStub.codex = { command: `${NODE_MODULES}/@openai/codex/bin/codex.js`, args: [] };
    const order: string[] = [];
    engineConfigsStub.invalidate.mockImplementation(() => {
      order.push('invalidate');
    });
    const readCurrent = vi.fn(async () => {
      order.push('readCurrent');
      // 第一次读 = 算计划（旧版本）；之后 = 校验（新版本）。
      return order.filter((o) => o === 'readCurrent').length === 1 ? '1.0.0' : '2.0.0';
    });
    const res = await runEngineCliUpdate('codex', settings, deps({ readCurrent }));
    expect(res.ok).toBe(true);
    expect(res.to).toBe('2.0.0');
    // 契约：作废必须发生在**校验那次读**之前（顺序 = [read(plan), invalidate, read(verify)]）。
    expect(order).toEqual(['readCurrent', 'invalidate', 'readCurrent']);
  });

  it('升级失败/超时也作废版本缓存（替换窗口的瞬时「未安装」不能留 5 分钟）', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    // npm 硬超时：升级没成功，但包目录已经被动过 —— 期间探到的失败读数必须作废。
    spawnProbeStub.fn.mockResolvedValue({ status: null, stdout: '', stderr: '', timedOut: true });
    engineConfigsStub.invalidate.mockClear();
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(res.ok).toBe(false);
    expect(res.code).toBe('npm-failed');
    expect(engineConfigsStub.invalidate).toHaveBeenCalled();
  });

  it('已是最新（计划阶段就收口，未动文件）→ 不作废版本缓存（避免无谓重探）', async () => {
    primeLatest('1.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    engineConfigsStub.invalidate.mockClear();
    const res = await runEngineCliUpdate('kimi', settings, deps({ readCurrent: async () => '1.0.0' }));
    expect(res.code).toBe('not-outdated');
    expect(engineConfigsStub.invalidate).not.toHaveBeenCalled();
  });
});

describe('排队收口（flushQueuedEngineCliUpdate）', () => {
  const deps = (over: Partial<EngineCliUpdateDeps> = {}): EngineCliUpdateDeps => ({
    gate: { busySessions: () => 0, stopEngine: vi.fn(async () => undefined) },
    readCurrent: vi.fn(async () => '2.0.0'),
    ...over,
  });

  const armKimi = (): void => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
  };

  it('忙时入队 → 空闲后 flush 自动执行并回报结果', async () => {
    armKimi();
    // 先忙（入队）。
    let busy = 2;
    const d = deps({
      gate: { busySessions: () => busy, stopEngine: vi.fn(async () => undefined) },
      readCurrent: vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0'),
    });
    await runEngineCliUpdate('kimi', settings, d);
    expect(engineCliUpdateQueued()).toContain('kimi');
    // 入队本身也会广播（让重挂载实例切到排队中）；这里只关心 flush 的终态。
    const outcomes: Array<{ ok: boolean; to?: string }> = [];
    setEngineCliUpdateOutcomeListener((o) => outcomes.push({ ok: o.ok, to: o.to }));
    // 仍忙 → flush 保留排队项，不执行。
    await flushQueuedEngineCliUpdate('kimi', settings, d);
    expect(engineCliUpdateQueued()).toContain('kimi');
    expect(spawnProbeStub.fn).not.toHaveBeenCalled();
    // 回合收尾（空闲）→ flush 自动执行。
    busy = 0;
    await flushQueuedEngineCliUpdate('kimi', settings, d);
    expect(engineCliUpdateQueued()).not.toContain('kimi');
    expect(spawnProbeStub.fn).toHaveBeenCalled();
    expect(outcomes).toEqual([{ ok: true, to: '2.0.0' }]);
  });

  it('取消排队后 flush 不再执行', async () => {
    armKimi();
    const d = deps({ gate: { busySessions: () => 1, stopEngine: vi.fn(async () => undefined) } });
    await runEngineCliUpdate('kimi', settings, d);
    expect(engineCliUpdateQueued()).toContain('kimi');
    expect(cancelQueuedEngineCliUpdate('kimi')).toBe(true);
    expect(cancelQueuedEngineCliUpdate('kimi')).toBe(false);
    // 空闲后 flush：无排队项 → 不动引擎。
    const idle = deps();
    await flushQueuedEngineCliUpdate('kimi', settings, idle);
    expect(spawnProbeStub.fn).not.toHaveBeenCalled();
  });

  it('未排队的引擎 flush 是空操作（不会误升级）', async () => {
    armKimi();
    await flushQueuedEngineCliUpdate('kimi', settings, deps());
    expect(spawnProbeStub.fn).not.toHaveBeenCalled();
  });

  it('flush 期间仍忙（别的会话又起来）→ 保留排队项等下次', async () => {
    armKimi();
    let busy = 1;
    const d = deps({ gate: { busySessions: () => busy, stopEngine: vi.fn(async () => undefined) } });
    await runEngineCliUpdate('kimi', settings, d);
    busy = 3;
    await flushQueuedEngineCliUpdate('kimi', settings, d);
    expect(engineCliUpdateQueued()).toContain('kimi');
    expect(spawnProbeStub.fn).not.toHaveBeenCalled();
  });

  it('已有手动升级在跑 → flush 保留排队项，不误报「已有升级在进行中」', async () => {
    armKimi();
    // ① 先入队（引擎忙）。
    const busyDeps = deps({ gate: { busySessions: () => 1, stopEngine: vi.fn(async () => undefined) } });
    await runEngineCliUpdate('kimi', settings, busyDeps);
    expect(engineCliUpdateQueued()).toContain('kimi');
    // ② 手动起一次升级占住 running（模拟用户对另一处直接点了升级）。
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    spawnProbeStub.fn.mockImplementationOnce(async () => {
      await gate;
      return { status: 0, stdout: '', stderr: '', timedOut: false };
    });
    const manual = runEngineCliUpdate(
      'kimi',
      settings,
      deps({ readCurrent: vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0') }),
    );
    await vi.waitFor(() => expect(spawnProbeStub.fn).toHaveBeenCalled());
    // ③ flush：running 非空 → 保留排队项（不得把「已有升级在进行中」当失败上报）。
    const outcomes: Array<{ ok: boolean }> = [];
    setEngineCliUpdateOutcomeListener((o) => outcomes.push({ ok: o.ok }));
    await flushQueuedEngineCliUpdate('kimi', settings, deps());
    expect(engineCliUpdateQueued()).toContain('kimi');
    expect(outcomes).toEqual([]);
    release();
    await manual;
  });
});

describe('phaseFromUpdaterLine — 更新器输出 → 阶段', () => {
  it('识别 omp 的三段稳定文案，并剥掉 ANSI 颜色', () => {
    expect(phaseFromUpdaterLine('Downloading omp-windows-x64.exe…')).toBe('downloading');
    expect(phaseFromUpdaterLine('\u001b[2mVerified sha256:abc\u001b[0m')).toBe('verifying');
    expect(phaseFromUpdaterLine('Installing update...')).toBe('installing');
    // 收尾行不改变阶段（成功终态由主进程统一发 done）。
    expect(phaseFromUpdaterLine('Restart omp to use the new version')).toBeUndefined();
    expect(phaseFromUpdaterLine('some unrelated log line')).toBeUndefined();
  });
});

describe('可续传直连：慢网接管 / 断点续传 / 进度', () => {
  const deps = (over: Partial<EngineCliUpdateDeps> = {}): EngineCliUpdateDeps => ({
    gate: { busySessions: () => 0, stopEngine: vi.fn(async () => undefined) },
    readCurrent: vi.fn(async () => '18.2.8'),
    ...over,
  });
  const SIZE = 224_254_976;
  /** 原生 CLI 是几十~几百 MB 的二进制：`isPlainNativeBinary` 会拒绝小文件（shim）。 */
  const makeNativeTarget = (path: string): void => {
    writeFileSync(path, 'old');
    truncateSync(path, 2 * 1024 * 1024);
  };
  const ASSET = {
    url: 'https://github.com/can1357/oh-my-pi/releases/download/v18.12.6/omp-windows-x64.exe',
    size: SIZE,
    digest: 'a'.repeat(64),
    version: '18.12.6',
    name: 'omp-windows-x64.exe',
  };
  let tmp = '';

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cs-cli-direct-'));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  /** omp 原生 exe + check 报 18.2.8 → 18.12.6。 */
  function armNativeOmp(target: string): void {
    resolveStub['omp'] = { command: target, args: [], installType: 'native' };
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      if (spec.args.includes('--check')) {
        return {
          status: 0,
          stdout: 'Current version: 18.2.8\nNew version available: 18.12.6\n',
          stderr: '',
          timedOut: false,
        };
      }
      return { status: 0, stdout: 'updated', stderr: '', timedOut: false };
    });
  }

  it('慢网（预计超过更新器自带 15 分钟上限）→ 直连下载，不跑更新器', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    armNativeOmp(target);
    resumableStub.resolveReleaseAsset.mockResolvedValue(ASSET);
    // 224MB / 200KB/s ≈ 18.7 分钟 > 15 分钟的 80% → 接管。
    resumableStub.probeDownloadSpeed.mockResolvedValue({ bytesPerSec: 200_000, sampleBytes: 524_288 });
    resumableStub.downloadWithResume.mockResolvedValue({ receivedBytes: SIZE, totalBytes: SIZE, resumedFrom: 0 });
    resumableStub.installDownloadedBinary.mockResolvedValue(undefined);

    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const res = await runEngineCliUpdate('omp', settings, deps({ readCurrent }));
    expect(res).toMatchObject({ ok: true, engine: 'omp', from: '18.2.8', to: '18.12.6' });
    // 更新器只跑了 --check，没有跑 `update`。
    const updateCalls = spawnProbeStub.fn.mock.calls.filter((c) => {
      const args = (c[0] as { args: string[] }).args;
      return args.length === 1 && args[0] === 'update';
    });
    expect(updateCalls).toHaveLength(0);
    expect(resumableStub.downloadWithResume).toHaveBeenCalledTimes(1);
    expect(resumableStub.installDownloadedBinary).toHaveBeenCalledTimes(1);
  });

  it('已有分片 → 直接续传，不再测速', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    writeFileSync(`${target}.18.12.6.part`, Buffer.alloc(1024));
    armNativeOmp(target);
    resumableStub.resolveReleaseAsset.mockResolvedValue(ASSET);
    resumableStub.downloadWithResume.mockResolvedValue({ receivedBytes: SIZE, totalBytes: SIZE, resumedFrom: 1024 });
    resumableStub.installDownloadedBinary.mockResolvedValue(undefined);

    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const res = await runEngineCliUpdate('omp', settings, deps({ readCurrent }));
    expect(res.ok).toBe(true);
    expect(resumableStub.probeDownloadSpeed).not.toHaveBeenCalled();
    expect(resumableStub.downloadWithResume).toHaveBeenCalledWith(
      expect.objectContaining({ partPath: `${target}.18.12.6.part` }),
    );
  });

  it('更新器超时且留下分片 → 接管续传补完（不从头下）', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    armNativeOmp(target);
    // 预检拿不到元数据 → 先让更新器下；失败后 force 再取一次 → 成功接管。
    resumableStub.resolveReleaseAsset
      .mockRejectedValueOnce(new Error('metadata unavailable'))
      .mockResolvedValue(ASSET);
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      if (spec.args.includes('--check')) {
        return {
          status: 0,
          stdout: 'Current version: 18.2.8\nNew version available: 18.12.6\n',
          stderr: '',
          timedOut: false,
        };
      }
      return { status: null, stdout: '', stderr: '', timedOut: true };
    });
    const adopted = join(tmp, 'omp.exe.123.456.0.new');
    writeFileSync(adopted, Buffer.alloc(2048));
    resumableStub.adoptVendorTemp.mockReturnValue(adopted);
    resumableStub.downloadWithResume.mockResolvedValue({ receivedBytes: SIZE, totalBytes: SIZE, resumedFrom: 2048 });
    resumableStub.installDownloadedBinary.mockResolvedValue(undefined);

    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const res = await runEngineCliUpdate('omp', settings, deps({ readCurrent }));
    expect(res.ok).toBe(true);
    expect(resumableStub.downloadWithResume).toHaveBeenCalledTimes(1);
    // 厂商分片被改名成本模块的稳定续传路径（真实 rename）。
    expect(existsSync(`${target}.18.12.6.part`)).toBe(true);
  });

  it('已有厂商 .new（99.7% 分片）→ 第一次点升级就接管续传（不测速/不跑更新器）', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    armNativeOmp(target);
    resumableStub.resolveReleaseAsset.mockResolvedValue(ASSET);
    const leftover = join(tmp, 'omp.exe.111.222.0.new');
    writeFileSync(leftover, Buffer.alloc(4096));
    resumableStub.adoptVendorTemp.mockReturnValue(leftover);
    resumableStub.downloadWithResume.mockResolvedValue({ receivedBytes: SIZE, totalBytes: SIZE, resumedFrom: 4096 });
    resumableStub.installDownloadedBinary.mockResolvedValue(undefined);

    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const res = await runEngineCliUpdate('omp', settings, deps({ readCurrent }));
    expect(res.ok).toBe(true);
    // 有现成分片 → 不测速、不跑更新器，直接续传。
    expect(resumableStub.probeDownloadSpeed).not.toHaveBeenCalled();
    const updateCalls = spawnProbeStub.fn.mock.calls.filter((c) => {
      const args = (c[0] as { args: string[] }).args;
      return args.length === 1 && args[0] === 'update';
    });
    expect(updateCalls).toHaveLength(0);
    expect(existsSync(`${target}.18.12.6.part`)).toBe(true);
  });

  it('网络探测期间新起会话 → 入队等待，不停引擎', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    armNativeOmp(target);
    resumableStub.resolveReleaseAsset.mockResolvedValue(ASSET);
    let releaseProbe!: (v: { bytesPerSec: number; sampleBytes: number }) => void;
    resumableStub.probeDownloadSpeed.mockImplementation(
      () =>
        new Promise((r) => {
          releaseProbe = r;
        }),
    );
    let busy = 0;
    const stopEngine = vi.fn(async () => undefined);
    const gate = { busySessions: () => busy, stopEngine };
    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const running = runEngineCliUpdate('omp', settings, deps({ gate, readCurrent }));
    await vi.waitFor(() => expect(resumableStub.probeDownloadSpeed).toHaveBeenCalled());
    busy = 1;
    releaseProbe({ bytesPerSec: 200_000, sampleBytes: 1 });
    const res = await running;
    expect(res).toMatchObject({ queued: true, blockers: 1 });
    expect(stopEngine).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('目标是指向包管理器安装的 symlink → 不走直连', async () => {
    const real = join(tmp, 'real-omp');
    makeNativeTarget(real);
    const link = join(tmp, 'omp');
    symlinkSync(real, link);
    resolveStub['omp'] = { command: link, args: [], installType: 'native' };
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      if (spec.args.includes('--check')) {
        return {
          status: 0,
          stdout: 'Current version: 18.2.8\nNew version available: 18.12.6\n',
          stderr: '',
          timedOut: false,
        };
      }
      return { status: 0, stdout: 'updated', stderr: '', timedOut: false };
    });
    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const res = await runEngineCliUpdate('omp', settings, deps({ readCurrent }));
    expect(res.ok).toBe(true);
    expect(resumableStub.resolveReleaseAsset).not.toHaveBeenCalled();
    expect(resumableStub.installDownloadedBinary).not.toHaveBeenCalled();
  });

  it('计划期取消 + 期间变忙 → 返回 cancelled，不得入队', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    armNativeOmp(target);
    let releaseCheck!: (v: unknown) => void;
    spawnProbeStub.fn.mockImplementation((spec: { args: string[] }) => {
      if (spec.args.includes('--check')) {
        return new Promise((r) => {
          releaseCheck = r;
        });
      }
      return Promise.resolve({ status: 0, stdout: 'updated', stderr: '', timedOut: false });
    });
    let busy = 0;
    const gate = { busySessions: () => busy, stopEngine: vi.fn(async () => undefined) };
    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const running = runEngineCliUpdate('omp', settings, deps({ gate, readCurrent }));
    await vi.waitFor(() => expect(spawnProbeStub.fn).toHaveBeenCalled());
    expect(cancelEngineCliUpdate('omp')).toBe(true);
    busy = 1;
    releaseCheck({
      status: 0,
      stdout: 'Current version: 18.2.8\nNew version available: 18.12.6\n',
      stderr: '',
      timedOut: false,
    });
    const res = await running;
    expect(res).toMatchObject({ ok: false, code: 'cancelled' });
    expect(engineCliUpdateQueued()).not.toContain('omp');
  });

  it('安装阶段拒绝取消（避免制造没有 CLI 的状态）', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    armNativeOmp(target);
    resumableStub.resolveReleaseAsset.mockResolvedValue(ASSET);
    resumableStub.probeDownloadSpeed.mockResolvedValue({ bytesPerSec: 200_000, sampleBytes: 1 });
    resumableStub.downloadWithResume.mockResolvedValue({ receivedBytes: SIZE, totalBytes: SIZE, resumedFrom: 0 });
    let releaseInstall!: () => void;
    resumableStub.installDownloadedBinary.mockImplementation(
      () =>
        new Promise<void>((r) => {
          releaseInstall = r;
        }),
    );
    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const running = runEngineCliUpdate('omp', settings, deps({ readCurrent }));
    await vi.waitFor(() => expect(resumableStub.installDownloadedBinary).toHaveBeenCalled());
    expect(cancelEngineCliUpdate('omp')).toBe(false);
    releaseInstall();
    const res = await running;
    expect(res.ok).toBe(true);
  });

  it('进度监听器抛错不影响升级（旁路信号）', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    armNativeOmp(target);
    resumableStub.resolveReleaseAsset.mockResolvedValue(ASSET);
    resumableStub.probeDownloadSpeed.mockResolvedValue({ bytesPerSec: 200_000, sampleBytes: 1 });
    resumableStub.downloadWithResume.mockResolvedValue({ receivedBytes: SIZE, totalBytes: SIZE, resumedFrom: 0 });
    resumableStub.installDownloadedBinary.mockResolvedValue(undefined);
    setEngineCliUpdateProgressListener(() => {
      throw new Error('renderer gone');
    });
    try {
      const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
      const res = await runEngineCliUpdate('omp', settings, deps({ readCurrent }));
      expect(res.ok).toBe(true);
    } finally {
      setEngineCliUpdateProgressListener(undefined);
    }
  });

  it('停滞超时按引擎能力分档：omp 2 分钟、静默更新器 10 分钟', async () => {
    resolveStub['omp'] = { command: 'C:/x/omp.exe', args: [], installType: 'native' };
    spawnProbeStub.fn.mockResolvedValue({
      status: 0,
      stdout: 'Current version: 1.0.0\nNew version available: 2.0.0\n',
      stderr: '',
      timedOut: false,
    });
    const ompPlan = await computeEngineCliPlan({
      engine: 'omp',
      settings,
      currentVersion: '1.0.0',
      force: true,
    });
    expect(ompPlan.exec?.stallTimeoutMs).toBe(2 * 60_000);

    resolveStub.claude = { command: 'C:/x/claude.exe', args: [], installType: 'native' };
    const claudePlan = await computeEngineCliPlan({
      engine: 'claude',
      settings,
      currentVersion: '2.0.0',
      force: true,
    });
    expect(claudePlan.exec?.stallTimeoutMs).toBe(10 * 60_000);
  });

  it('更新器自身 15 分钟上限：错误信息必须点名，不冒充本程序超时', async () => {
    // 目标不存在 → 不满足直连条件（只验证失败文案）。
    resolveStub['omp'] = { command: 'C:/nonexistent/omp.exe', args: [], installType: 'native' };
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      if (spec.args.includes('--check')) {
        return {
          status: 0,
          stdout: 'Current version: 18.2.8\nNew version available: 18.12.6\n',
          stderr: '',
          timedOut: false,
        };
      }
      return {
        status: 1,
        stdout: 'Downloading omp-windows-x64.exe…\nUpdate failed: Error: Timed out downloading release binary after 15 minutes\n',
        stderr: '',
        timedOut: false,
      };
    });
    const res = await runEngineCliUpdate(
      'omp',
      settings,
      deps({ readCurrent: vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.2.8') }),
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe('updater-failed');
    expect(res.message).toMatch(/更新器自身的 15 分钟|updater's own 15-minute/);
  });

  it('直连下载推送进度：downloading(direct) → verifying → installing → done', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    armNativeOmp(target);
    resumableStub.resolveReleaseAsset.mockResolvedValue(ASSET);
    resumableStub.probeDownloadSpeed.mockResolvedValue({ bytesPerSec: 200_000, sampleBytes: 524_288 });
    resumableStub.downloadWithResume.mockResolvedValue({ receivedBytes: SIZE, totalBytes: SIZE, resumedFrom: 0 });
    resumableStub.installDownloadedBinary.mockResolvedValue(undefined);
    const events: EngineCliUpdateProgress[] = [];
    setEngineCliUpdateProgressListener((p) => events.push(p));

    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    await runEngineCliUpdate('omp', settings, deps({ readCurrent }));
    const phases = events.map((e) => e.phase);
    expect(phases).toContain('stopping');
    expect(phases).toContain('downloading');
    expect(events.find((e) => e.phase === 'downloading')?.via).toBe('direct');
    expect(phases).toContain('verifying');
    expect(phases).toContain('installing');
    expect(phases).toContain('done');
    // 每条进度都带引擎标识（渲染层按引擎挂行）。
    expect(events.every((e) => e.engine === 'omp')).toBe(true);
  });

  it('取消更新器：不得自动回退到直连（取消要真的停下）', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    armNativeOmp(target);
    // 预检拿不到元数据 → 先跑更新器；取消后即便能接管也不许接管。
    resumableStub.resolveReleaseAsset.mockRejectedValue(new Error('no metadata'));
    spawnProbeStub.fn.mockImplementation(
      async (spec: { args: string[] }, opts?: { onSpawn?: (child: unknown, kill: () => void) => void }) => {
        if (spec.args.includes('--check')) {
          return {
            status: 0,
            stdout: 'Current version: 18.2.8\nNew version available: 18.12.6\n',
            stderr: '',
            timedOut: false,
          };
        }
        return new Promise((resolve) => {
          opts?.onSpawn?.(null, () => resolve({ status: null, stdout: '', stderr: '', timedOut: false }));
        });
      },
    );
    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const running = runEngineCliUpdate('omp', settings, deps({ readCurrent }));
    await vi.waitFor(() => expect(spawnProbeStub.fn).toHaveBeenCalledTimes(2));
    expect(cancelEngineCliUpdate('omp')).toBe(true);
    const res = await running;
    expect(res).toMatchObject({ ok: false, code: 'cancelled' });
    expect(resumableStub.downloadWithResume).not.toHaveBeenCalled();
  });

  it('取消更新器：已下载分片被接管为续传分片（下次不用从 0 开始）', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    armNativeOmp(target);
    resumableStub.resolveReleaseAsset.mockResolvedValue(ASSET);
    // 测速很快 → 先走更新器（默认路径）。
    resumableStub.probeDownloadSpeed.mockResolvedValue({ bytesPerSec: 10 * 1024 * 1024, sampleBytes: 524_288 });
    const adopted = join(tmp, 'omp.exe.111.222.0.new');
    writeFileSync(adopted, Buffer.alloc(4096));
    // 预检时还没有分片（走更新器）；更新器下载中产生的分片在取消时才被接管。
    resumableStub.adoptVendorTemp.mockReturnValueOnce(undefined).mockReturnValue(adopted);
    spawnProbeStub.fn.mockImplementation(
      async (spec: { args: string[] }, opts?: { onSpawn?: (child: unknown, kill: () => void) => void }) => {
        if (spec.args.includes('--check')) {
          return {
            status: 0,
            stdout: 'Current version: 18.2.8\nNew version available: 18.12.6\n',
            stderr: '',
            timedOut: false,
          };
        }
        return new Promise((resolve) => {
          opts?.onSpawn?.(null, () => resolve({ status: null, stdout: '', stderr: '', timedOut: false }));
        });
      },
    );
    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const running = runEngineCliUpdate('omp', settings, deps({ readCurrent }));
    await vi.waitFor(() => expect(spawnProbeStub.fn).toHaveBeenCalledTimes(2));
    expect(cancelEngineCliUpdate('omp')).toBe(true);
    const res = await running;
    expect(res).toMatchObject({ ok: false, code: 'cancelled', resumable: true, partialBytes: 4096 });
    expect(existsSync(`${target}.18.12.6.part`)).toBe(true);
  });

  it('取消正在进行的直连下载：返回 cancelled 且保留续传标记', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    writeFileSync(`${target}.18.12.6.part`, Buffer.alloc(1024));
    armNativeOmp(target);
    resumableStub.resolveReleaseAsset.mockResolvedValue(ASSET);
    resumableStub.downloadWithResume.mockImplementation(
      ({ signal }: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const running = runEngineCliUpdate('omp', settings, deps({ readCurrent }));
    await vi.waitFor(() => expect(resumableStub.downloadWithResume).toHaveBeenCalled());
    expect(cancelEngineCliUpdate('omp')).toBe(true);
    const res = await running;
    expect(res).toMatchObject({ ok: false, code: 'cancelled', resumable: true });
  });
});

describe('排队留痕（C2）：忙闸明细与复查限频', () => {
  // 本 describe 自带 deps 工厂（外层那个 `deps` 只在上一个 describe 作用域内）。
  const depsOf = (over: Partial<EngineCliUpdateDeps> = {}): EngineCliUpdateDeps => ({
    gate: { busySessions: () => 0, stopEngine: vi.fn(async () => undefined) },
    readCurrent: vi.fn(async () => '2.0.0'),
    ...over,
  });
  const queuedLogs = () =>
    vi.mocked(log.info).mock.calls.filter((c) => c[1] === 'engine CLI upgrade queued (engine busy)');
  const stillBlockedLogs = () =>
    vi.mocked(log.info).mock.calls.filter((c) => c[1] === 'queued engine CLI upgrade still blocked');

  beforeEach(() => {
    vi.mocked(log.info).mockClear();
  });

  it('入队日志带挡路明细（id/状态/原因），且不含会话标题等用户内容', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    const blockersDetail = vi.fn(() => [
      { sessionId: 's-run', status: 'running', reasons: ['running' as const, 'turn-open' as const] },
      { sessionId: 's-bg', status: 'idle', archived: true, reasons: ['background' as const] },
    ]);
    const d = depsOf({
      gate: { busySessions: () => 2, blockersDetail, stopEngine: vi.fn(async () => undefined) },
      readCurrent: async () => '1.0.0',
    });
    const res = await runEngineCliUpdate('kimi', settings, d);
    expect(res).toMatchObject({ ok: false, queued: true, blockers: 2 });
    // 明细与计数同源：一次入队必须问过明细口
    expect(blockersDetail).toHaveBeenCalledWith('kimi');
    const [entry] = queuedLogs();
    expect(entry?.[2]).toMatchObject({
      engine: 'kimi',
      blockers: 2,
      blockedBy: [
        { sessionId: 's-run', status: 'running', reasons: ['running', 'turn-open'] },
        { sessionId: 's-bg', status: 'idle', archived: true, reasons: ['background'] },
      ],
    });
    // 会话标题属用户内容，日志只允许 id/状态/原因
    expect(JSON.stringify(entry?.[2])).not.toContain('title');
  });

  it('复查仍忙：首次立即留痕，10 分钟内限频，超窗再留痕（waitedMs/rechecks 递增且不碰引擎）', async () => {
    vi.useFakeTimers();
    try {
      primeLatest('2.0.0');
      resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
      const gate = {
        busySessions: () => 1,
        blockersDetail: () => [{ sessionId: 's1', status: 'running', reasons: ['running' as const] }],
        stopEngine: vi.fn(async () => undefined),
      };
      const d = depsOf({ gate, readCurrent: async () => '1.0.0' });
      await runEngineCliUpdate('kimi', settings, d);
      expect(engineCliUpdateQueued()).toEqual(['kimi']);
      vi.mocked(log.info).mockClear();

      // 复查 #1：仍忙 → 必须留痕（原实现零日志，事故只能靠断点问出挡路会话）
      await flushQueuedEngineCliUpdate('kimi', settings, d);
      expect(stillBlockedLogs()).toHaveLength(1);
      expect(stillBlockedLogs()[0]?.[2]).toMatchObject({
        engine: 'kimi',
        blockers: 1,
        rechecks: 1,
        waitedMs: 0,
        blockedBy: [{ sessionId: 's1', status: 'running', reasons: ['running'] }],
      });

      // 复查 #2：10 分钟窗口内限频，不再重复刷屏
      await flushQueuedEngineCliUpdate('kimi', settings, d);
      expect(stillBlockedLogs()).toHaveLength(1);

      // 复查 #3：超窗 → 再留痕，等待时长与复查次数如实上涨
      vi.advanceTimersByTime(10 * 60_000 + 1);
      await flushQueuedEngineCliUpdate('kimi', settings, d);
      expect(stillBlockedLogs()).toHaveLength(2);
      expect(stillBlockedLogs()[1]?.[2]).toMatchObject({ rechecks: 3, waitedMs: 10 * 60_000 + 1 });

      // 排队项仍在、引擎一次都没被碰过
      expect(engineCliUpdateQueued()).toEqual(['kimi']);
      expect(gate.stopEngine).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('B1 回归：npmGlobalPrefix 探测失败在短 TTL 过后自动失效，且 runEngineCliUpdate 不吃旧失败缓存', async () => {
    vi.useFakeTimers();
    try {
      primeLatest('2.0.0');
      resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };

      // 首次非 force 检查：npm prefix -g 失败
      spawnSyncStub.fn.mockReturnValue({ stdout: '', status: 1 });
      const cold = await computeAllEngineCliPlans(settings, { kimi: { version: '1.0.0' } }, false);
      expect(cold.find((v) => v.engine === 'kimi')?.state).toBe('unmanaged');

      // npm 随后恢复：
      primeNpm(PREFIX);

      // 1) 同批/短 TTL（<10s）内 non-force 避免重复卡死主线程；超过 10s 后即使 non-force 也能自动恢复
      vi.advanceTimersByTime(10_001);
      const recovered = await computeAllEngineCliPlans(settings, { kimi: { version: '1.0.0' } }, false);
      expect(recovered.find((v) => v.engine === 'kimi')?.state).toBe('outdated');

      // 2) 失败缓存还在 10s TTL 内时直接点「升级」（runEngineCliUpdate），内部会先重探 prefix 并正常完成升级
      resetNpmGlobalPrefixCache();
      spawnSyncStub.fn.mockReturnValue({ stdout: '', status: 1 });
      const coldAgain = await computeAllEngineCliPlans(settings, { kimi: { version: '1.0.0' } }, false);
      expect(coldAgain.find((v) => v.engine === 'kimi')?.state).toBe('unmanaged');
      primeNpm(PREFIX);
      const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
      const updated = await runEngineCliUpdate('kimi', settings, depsOf({ readCurrent }));
      expect(updated).toMatchObject({ ok: true, from: '1.0.0', to: '2.0.0' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('B2 回归：停滞升级自动回滚成功后作废并重探版本，首次冷启动超时可重试恢复且不留死缓存', async () => {
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };
    // 正向安装 stalled 超时，自动回滚（第二次 spawnProbeStub）成功
    spawnProbeStub.fn
      .mockResolvedValueOnce({ status: null, stdout: '', stderr: '', timedOut: true, stalled: true })
      .mockResolvedValueOnce({ status: 0, stdout: 'added 1 package', stderr: '', timedOut: false });

    const probeMod = await import('./cliVersionProbe');
    let calls = 0;
    const probe = probeMod.createCliVersionProbe<void>({
      resolve: () => ({ command: 'noop', args: [] }),
      timeoutMs: 1_000,
      parse: () => undefined,
      // 模拟回滚前返回 1.0.0；回滚后首次探测瞬时失败（undefined），第二次重探恢复 1.0.0
      readDirect: () => {
        calls++;
        if (calls === 1) return '1.0.0';
        if (calls === 2) return undefined;
        return '1.0.0';
      },
    });
    const readCurrent = vi.fn(async () => probe.version(undefined));
    const res = await runEngineCliUpdate('kimi', settings, depsOf({ readCurrent }));
    expect(res.ok).toBe(false);
    expect(res.rolledBack).toBe(true);
    // 回滚收尾已预热并通过重试拿到恢复后的版本（而不是把首次 undefined 写进 5min 失败缓存）
    expect(probe.hasFailure()).toBe(false);
    expect(probe.peek()).toBe('1.0.0');
  });
});

describe('npmCacheDir 优先级 / 自定义 cache 日志观测 / 分型诊断', () => {
  const depsOf = (over: Partial<EngineCliUpdateDeps> = {}): EngineCliUpdateDeps => ({
    gate: { busySessions: () => 0, stopEngine: vi.fn(async () => undefined) },
    readCurrent: vi.fn(async () => '1.0.0'),
    ...over,
  });

  const savedCacheEnv = process.env.npm_config_cache;
  const savedUpperCacheEnv = process.env.NPM_CONFIG_CACHE;
  let tmp = '';

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cs-npm-cache-'));
    delete process.env.npm_config_cache;
    delete process.env.NPM_CONFIG_CACHE;
    resetNpmCacheDirCache();
    vi.mocked(log.warn).mockClear();
  });

  afterEach(() => {
    if (savedCacheEnv === undefined) delete process.env.npm_config_cache;
    else process.env.npm_config_cache = savedCacheEnv;
    if (savedUpperCacheEnv === undefined) delete process.env.NPM_CONFIG_CACHE;
    else process.env.NPM_CONFIG_CACHE = savedUpperCacheEnv;
    resetNpmCacheDirCache();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('优先级：npm_config_cache 环境变量 → npm config get cache（缓存且可作废）→ 回退 ~/.npm', () => {
    spawnSyncStub.fn.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('cache')) return { stdout: '/custom/from-npmrc\n', status: 0 };
      return { stdout: '', status: 0 };
    });

    // 1. 无 env 时读 `npm config get cache`，并缓存结果（第二次不再 spawnSync）。
    expect(npmCacheDir()).toBe('/custom/from-npmrc');
    expect(npmCacheDir()).toBe('/custom/from-npmrc');
    const cacheCalls = spawnSyncStub.fn.mock.calls.filter(([, a]) => Array.isArray(a) && a.includes('cache'));
    expect(cacheCalls).toHaveLength(1);

    // 2. 作废后重新探测，能拿到更新后的配置。
    spawnSyncStub.fn.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('cache')) return { stdout: '/custom/updated-npmrc\n', status: 0 };
      return { stdout: '', status: 0 };
    });
    expect(npmCacheDirForProbe()).toBe('/custom/updated-npmrc');

    // 3. npm_config_cache 环境变量优先于 npm config get cache。
    process.env.npm_config_cache = '/env/override-cache';
    expect(npmCacheDir()).toBe('/env/override-cache');
    delete process.env.npm_config_cache;

    // 4. `npm config get cache` 失败或返回 null/undefined 时回退 `~/.npm`（且失败短 TTL 后可恢复）。
    vi.useFakeTimers();
    try {
      resetNpmCacheDirCache();
      spawnSyncStub.fn.mockReturnValue({ stdout: 'null\n', status: 0 });
      expect(npmCacheDir()).toBe(join(homedir(), '.npm'));

      spawnSyncStub.fn.mockReturnValue({ stdout: '/custom/recovered\n', status: 0 });
      // 10s 内走失败缓存，不重打。
      expect(npmCacheDir()).toBe(join(homedir(), '.npm'));
      vi.advanceTimersByTime(10_001);
      expect(npmCacheDir()).toBe('/custom/recovered');
    } finally {
      vi.useRealTimers();
    }
  });

  it('自定义 .npmrc cache 目录：onTick 真实读到 <cache>/_logs/*-debug-0.log 增长并续命（不再被 2 分钟误杀）', async () => {
    const customCache = join(tmp, 'custom-npm-cache');
    const logsDir = join(customCache, '_logs');
    mkdirSync(logsDir, { recursive: true });
    npmLogStub.useActual = true;

    spawnSyncStub.fn.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('prefix')) return { stdout: `${PREFIX}\n`, status: 0 };
      if (args.includes('registry')) return { stdout: 'https://registry.example\n', status: 0 };
      if (args.includes('cache')) return { stdout: `${customCache}\n`, status: 0 };
      return { stdout: '', status: 0 };
    });
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };

    const logFile = join(logsDir, '2026-12-15T02_00_00_000Z-debug-0.log');
    const events: EngineCliUpdateProgress[] = [];
    setEngineCliUpdateProgressListener((p) => events.push(p));

    let tick1 = false;
    let tick2 = false;
    spawnProbeStub.fn.mockImplementationOnce(async (spec: { args: string[] }, second: unknown) => {
      const opts = installOptionsOf([[spec, second]]);
      writeFileSync(logFile, '0 verbose cli start\n');
      vi.useFakeTimers();
      try {
        vi.advanceTimersByTime(250);
        tick1 = opts.onTick?.() === true;
        writeFileSync(logFile, '0 verbose cli start\n1 http fetch GET 200 tarball\n'.repeat(10));
        vi.advanceTimersByTime(250);
        tick2 = opts.onTick?.() === true;
      } finally {
        vi.useRealTimers();
      }
      return { status: 0, stdout: 'added 1 package', stderr: '', timedOut: false };
    });

    const readCurrent = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('2.0.0');
    const res = await runEngineCliUpdate('kimi', settings, depsOf({ readCurrent }));
    expect(res).toMatchObject({ ok: true, from: '1.0.0', to: '2.0.0' });
    expect(tick1).toBe(true);
    expect(tick2).toBe(true);
    const npmEvents = events.filter((e) => e.phase === 'installing' && e.via === 'npm' && e.receivedBytes != null);
    expect(npmEvents.length).toBeGreaterThanOrEqual(2);
    expect(npmEvents.at(-1)!.receivedBytes).toBeGreaterThan(npmEvents[0]!.receivedBytes!);
  });

  it('找不到 _logs 目录时分别记录 logs-dir-missing 诊断，不笼统归因 registry mirror', async () => {
    const customCache = join(tmp, 'missing-logs-cache');
    mkdirSync(customCache, { recursive: true }); // 刻意不建 _logs
    npmLogStub.useActual = true;

    spawnSyncStub.fn.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('prefix')) return { stdout: `${PREFIX}\n`, status: 0 };
      if (args.includes('registry')) return { stdout: 'https://registry.example\n', status: 0 };
      if (args.includes('cache')) return { stdout: `${customCache}\n`, status: 0 };
      return { stdout: '', status: 0 };
    });
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };

    spawnProbeStub.fn
      .mockImplementationOnce(async (spec: { args: string[] }, second: unknown) => {
        const opts = installOptionsOf([[spec, second]]);
        opts.onTick?.();
        return { status: null, stdout: '', stderr: '', timedOut: true, stalled: true };
      })
      .mockResolvedValueOnce({ status: 0, stdout: 'added 1 package', stderr: '', timedOut: false });

    const res = await runEngineCliUpdate('kimi', settings, depsOf());
    expect(res.ok).toBe(false);
    expect(res.code).toBe('npm-failed');
    expect(res.message).toContain(join(customCache, '_logs'));
    expect(res.message).not.toMatch(/registry mirror is likely unresponsive|通常是镜像无响应/);

    const diagWarns = vi.mocked(log.warn).mock.calls.filter((c) => String(c[1]).includes('debug logs directory missing'));
    expect(diagWarns).toHaveLength(1);
    expect(diagWarns[0]?.[2]).toMatchObject({
      cacheDir: customCache,
      logsDir: join(customCache, '_logs'),
    });
    const timeoutWarn = vi.mocked(log.warn).mock.calls.find((c) => c[1] === 'engine CLI upgrade timed out');
    expect(timeoutWarn?.[2]).toMatchObject({
      npmLogStatus: 'logs-dir-missing',
      npmCacheDir: customCache,
      npmLogsDir: join(customCache, '_logs'),
    });
  });

  it('_logs 存在但无 debug 日志文件时分别记录 no-debug-log 诊断，不笼统归因 registry mirror', async () => {
    const customCache = join(tmp, 'empty-logs-cache');
    const logsDir = join(customCache, '_logs');
    mkdirSync(logsDir, { recursive: true });
    npmLogStub.useActual = true;

    spawnSyncStub.fn.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('prefix')) return { stdout: `${PREFIX}\n`, status: 0 };
      if (args.includes('registry')) return { stdout: 'https://registry.example\n', status: 0 };
      if (args.includes('cache')) return { stdout: `${customCache}\n`, status: 0 };
      return { stdout: '', status: 0 };
    });
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };

    spawnProbeStub.fn
      .mockImplementationOnce(async (spec: { args: string[] }, second: unknown) => {
        const opts = installOptionsOf([[spec, second]]);
        opts.onTick?.();
        return { status: null, stdout: '', stderr: '', timedOut: true, stalled: true };
      })
      .mockResolvedValueOnce({ status: 0, stdout: 'added 1 package', stderr: '', timedOut: false });

    const res = await runEngineCliUpdate('kimi', settings, depsOf());
    expect(res.ok).toBe(false);
    expect(res.code).toBe('npm-failed');
    expect(res.message).toContain(logsDir);
    expect(res.message).not.toMatch(/registry mirror is likely unresponsive|通常是镜像无响应/);

    const diagWarns = vi.mocked(log.warn).mock.calls.filter((c) => String(c[1]).includes('no npm debug log file found'));
    expect(diagWarns).toHaveLength(1);
    expect(diagWarns[0]?.[2]).toMatchObject({ cacheDir: customCache, logsDir });
    const timeoutWarn = vi.mocked(log.warn).mock.calls.find((c) => c[1] === 'engine CLI upgrade timed out');
    expect(timeoutWarn?.[2]).toMatchObject({ npmLogStatus: 'no-debug-log', npmLogsDir: logsDir });
  });

  it('自动回退（rollbackNpmInstall）复用同一套 cache 探测与停滞诊断（不报 npm exited with code null）', async () => {
    const customCache = join(tmp, 'rollback-cache');
    mkdirSync(customCache, { recursive: true });
    npmLogStub.useActual = true;

    spawnSyncStub.fn.mockImplementation((_cmd: string, args: string[]) => {
      if (args.includes('prefix')) return { stdout: `${PREFIX}\n`, status: 0 };
      if (args.includes('registry')) return { stdout: 'https://registry.example\n', status: 0 };
      if (args.includes('cache')) return { stdout: `${customCache}\n`, status: 0 };
      return { stdout: '', status: 0 };
    });
    primeLatest('2.0.0');
    resolveStub.kimi = { command: `${NODE_MODULES}/@moonshot-ai/kimi-code/dist/main.mjs`, args: [] };

    // 正向失败 → 自动回退执行，回退也发生停滞超时
    spawnProbeStub.fn
      .mockResolvedValueOnce({ status: 1, stdout: '', stderr: 'E500', timedOut: false })
      .mockImplementationOnce(async (spec: { args: string[] }, second: unknown) => {
        const opts = installOptionsOf([[spec, second]]);
        opts.onTick?.();
        return { status: null, stdout: '', stderr: '', timedOut: true, stalled: true };
      });

    const res = await runEngineCliUpdate('kimi', settings, depsOf());
    expect(res.ok).toBe(false);
    expect(res.rolledBack).toBeUndefined();
    expect(res.rollbackError).toBeTruthy();
    expect(res.rollbackError).not.toContain('code null');
    expect(res.rollbackError).toContain(join(customCache, '_logs'));
  });

  it('newestNpmDebugLog 可直接区分 logs-dir-missing 与 no-debug-log', () => {
    npmLogStub.useActual = true;
    const missing = join(tmp, 'no-such-dir');
    const diag1: NpmDebugLogDiag = { cacheDir: '', logsDir: '' };
    expect(newestNpmDebugLog(Date.now(), missing, diag1)).toBeUndefined();
    expect(diag1.issue).toBe('logs-dir-missing');

    const emptyCache = join(tmp, 'has-logs-dir');
    mkdirSync(join(emptyCache, '_logs'), { recursive: true });
    const diag2: NpmDebugLogDiag = { cacheDir: '', logsDir: '' };
    expect(newestNpmDebugLog(Date.now(), emptyCache, diag2)).toBeUndefined();
    expect(diag2.issue).toBe('no-debug-log');
  });
});

describe('OMP 可续传直连下载：0 字节连接超时重试 / 回退 / 原始错误日志 / 用户可读提示', () => {
  const depsOf = (over: Partial<EngineCliUpdateDeps> = {}): EngineCliUpdateDeps => ({
    gate: { busySessions: () => 0, stopEngine: vi.fn(async () => undefined) },
    readCurrent: vi.fn(async () => '18.2.8'),
    ...over,
  });
  const SIZE = 331_378_944;
  const makeNativeTarget = (path: string): void => {
    writeFileSync(path, 'old');
    truncateSync(path, 2 * 1024 * 1024);
  };
  const ASSET = {
    url: 'https://github.com/can1357/oh-my-pi/releases/download/v18.12.6/omp-windows-x64.exe',
    size: SIZE,
    digest: 'a'.repeat(64),
    version: '18.12.6',
    name: 'omp-windows-x64.exe',
  };
  let tmp = '';

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cs-omp-timeout-'));
    vi.mocked(log.warn).mockClear();
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function armNativeOmp(target: string): void {
    resolveStub['omp'] = { command: target, args: [], installType: 'native' };
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      if (spec.args.includes('--check')) {
        return {
          status: 0,
          stdout: 'Current version: 18.2.8\nNew version available: 18.12.6\n',
          stderr: '',
          timedOut: false,
        };
      }
      return { status: 0, stdout: 'updated', stderr: '', timedOut: false };
    });
  }

  it('0 字节连接超时（net::ERR_CONNECTION_TIMED_OUT）：自动重试一次并成功', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    armNativeOmp(target);
    resumableStub.resolveReleaseAsset.mockResolvedValue(ASSET);
    resumableStub.probeDownloadSpeed.mockResolvedValue({ bytesPerSec: 200_000, sampleBytes: 524_288 });
    resumableStub.downloadWithResume
      .mockRejectedValueOnce(new TypeError('net::ERR_CONNECTION_TIMED_OUT'))
      .mockResolvedValueOnce({ receivedBytes: SIZE, totalBytes: SIZE, resumedFrom: 0 });
    resumableStub.installDownloadedBinary.mockResolvedValue(undefined);

    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const res = await runEngineCliUpdate('omp', settings, depsOf({ readCurrent }));
    expect(res).toMatchObject({ ok: true, engine: 'omp', from: '18.2.8', to: '18.12.6' });
    expect(resumableStub.downloadWithResume).toHaveBeenCalledTimes(2);
    // 重试日志保留原始错误文本
    const retryLog = vi
      .mocked(log.warn)
      .mock.calls.find((c) => String(c[1]).includes('0-byte connection timeout; retrying once'));
    expect(retryLog?.[2]).toMatchObject({ engine: 'omp', error: 'net::ERR_CONNECTION_TIMED_OUT' });
  });

  it('0 字节连接超时重试仍失败时，主直连路径回退到厂商 updater 并成功', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    armNativeOmp(target);
    resumableStub.resolveReleaseAsset.mockResolvedValue(ASSET);
    resumableStub.probeDownloadSpeed.mockResolvedValue({ bytesPerSec: 200_000, sampleBytes: 524_288 });
    resumableStub.downloadWithResume
      .mockRejectedValueOnce(new TypeError('net::ERR_CONNECTION_TIMED_OUT'))
      .mockRejectedValueOnce(new TypeError('net::ERR_CONNECTION_TIMED_OUT'));

    const readCurrent = vi.fn().mockResolvedValueOnce('18.2.8').mockResolvedValue('18.12.6');
    const res = await runEngineCliUpdate('omp', settings, depsOf({ readCurrent }));
    expect(res).toMatchObject({ ok: true, engine: 'omp', from: '18.2.8', to: '18.12.6' });
    expect(resumableStub.downloadWithResume).toHaveBeenCalledTimes(2);
    const updateCalls = spawnProbeStub.fn.mock.calls.filter((c) => {
      const args = (c[0] as { args: string[] }).args;
      return args.length === 1 && args[0] === 'update';
    });
    expect(updateCalls).toHaveLength(1);
    const failLog = vi.mocked(log.warn).mock.calls.find((c) => c[1] === 'resumable direct download failed');
    expect(failLog?.[2]).toMatchObject({
      engine: 'omp',
      partialBytes: 0,
      totalBytes: SIZE,
      error: 'net::ERR_CONNECTION_TIMED_OUT',
    });
    expect(failLog?.[3]).toBeInstanceOf(Error);
  });

  it('厂商 updater 失败后兜底直连也遇到 0 字节连接超时 → 日志记录原始错误、界面给出用户可读说明（不暴露 net::ERR_* 且不死循环）', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    resolveStub['omp'] = { command: target, args: [], installType: 'native' };
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      if (spec.args.includes('--check')) {
        return {
          status: 0,
          stdout: 'Current version: 18.2.8\nNew version available: 18.12.6\n',
          stderr: '',
          timedOut: false,
        };
      }
      return { status: 1, stdout: '', stderr: 'vendor download failed', timedOut: false };
    });
    // 预检取不到元数据 → 先走厂商更新器；厂商失败后 force 获取到元数据 → 兜底直连
    resumableStub.resolveReleaseAsset
      .mockRejectedValueOnce(new Error('metadata unavailable'))
      .mockResolvedValue(ASSET);
    resumableStub.downloadWithResume.mockRejectedValue(new TypeError('net::ERR_CONNECTION_TIMED_OUT'));

    const res = await runEngineCliUpdate('omp', settings, depsOf());
    expect(res.ok).toBe(false);
    expect(res.code).toBe('download-failed');
    expect(resumableStub.downloadWithResume).toHaveBeenCalledTimes(2);
    expect(res.message).not.toContain('net::ERR_CONNECTION_TIMED_OUT');
    expect(res.message).toMatch(/超时|Timed out/i);

    const failLog = vi.mocked(log.warn).mock.calls.find((c) => c[1] === 'resumable direct download failed');
    expect(failLog?.[2]).toMatchObject({
      engine: 'omp',
      partialBytes: 0,
      totalBytes: SIZE,
      error: 'net::ERR_CONNECTION_TIMED_OUT',
    });
  });

  it('已有部分分片（partialBytes > 0）遇连接超时：不盲目回退更新器、保留分片且提示可继续', async () => {
    const target = join(tmp, 'omp.exe');
    makeNativeTarget(target);
    writeFileSync(`${target}.18.12.6.part`, Buffer.alloc(4096));
    armNativeOmp(target);
    resumableStub.resolveReleaseAsset.mockResolvedValue(ASSET);
    resumableStub.downloadWithResume.mockRejectedValueOnce(new TypeError('net::ERR_CONNECTION_TIMED_OUT'));

    const res = await runEngineCliUpdate('omp', settings, depsOf());
    expect(res.ok).toBe(false);
    expect(res.code).toBe('download-failed');
    expect(res.resumable).toBe(true);
    expect(res.partialBytes).toBe(4096);
    expect(resumableStub.downloadWithResume).toHaveBeenCalledTimes(1);
    const updateCalls = spawnProbeStub.fn.mock.calls.filter((c) => {
      const args = (c[0] as { args: string[] }).args;
      return args.length === 1 && args[0] === 'update';
    });
    expect(updateCalls).toHaveLength(0);
    expect(res.message).not.toContain('net::ERR_CONNECTION_TIMED_OUT');
    expect(res.message).toMatch(/保留|resume/i);
  });

  it('rawErrorDetail / isConnectionTimeoutError / explainDirectDownloadError 覆盖 Chromium 与 Node fetch 错误', () => {
    const agg = Object.assign(new Error('fetch failed'), {
      cause: Object.assign(new Error(''), {
        errors: [Object.assign(new Error('connect ETIMEDOUT 203.0.113.4:443'), { code: 'ETIMEDOUT' })],
      }),
    });
    expect(rawErrorDetail(agg)).toContain('ETIMEDOUT');
    expect(isConnectionTimeoutError(agg)).toBe(true);
    expect(isConnectionTimeoutError(new TypeError('net::ERR_CONNECTION_TIMED_OUT'))).toBe(true);

    for (const raw of [
      'net::ERR_CONNECTION_TIMED_OUT',
      'net::ERR_PROXY_CONNECTION_FAILED',
      'net::ERR_NAME_NOT_RESOLVED',
      'net::ERR_CONNECTION_RESET',
      'net::ERR_UNKNOWN_FOO',
    ]) {
      const friendly = explainDirectDownloadError('omp', raw, 0);
      expect(friendly).not.toContain('net::ERR_');
      expect(friendly.length).toBeGreaterThan(8);
    }
  });
});

describe('npm 同 prefix 并发串行化与半拆回退本地离线恢复（2026-12-15 故障回归）', () => {
  let tmp = '';
  let nodeModules = '';
  const savedPath = process.env.PATH;

  const depsOf = (over: Partial<EngineCliUpdateDeps> = {}): EngineCliUpdateDeps => ({
    gate: { busySessions: () => 0, stopEngine: vi.fn(async () => undefined) },
    readCurrent: vi.fn(async () => '0.3.0-rc.2'),
    ...over,
  });

  function setupNpmPkg(pkgName: string, version: string, binName: string): { pkgRoot: string; shim: string } {
    const pkgRoot = join(nodeModules, ...pkgName.split('/'));
    mkdirSync(join(pkgRoot, 'lib'), { recursive: true });
    writeFileSync(
      join(pkgRoot, 'package.json'),
      JSON.stringify({ name: pkgName, version, bin: { [binName]: './lib/bin.js' } }),
    );
    writeFileSync(join(pkgRoot, 'lib', 'bin.js'), `#!/usr/bin/env node\nconsole.log('${version}');\n`);
    const shim =
      process.platform === 'win32' ? join(tmp, `${binName}.cmd`) : join(tmp, 'bin', binName);
    mkdirSync(dirname(shim), { recursive: true });
    if (process.platform === 'win32') {
      writeFileSync(shim, `@ECHO off\r\nnode "${pkgRoot}\\lib\\bin.js"\r\n`);
    } else {
      rmSync(shim, { force: true });
      symlinkSync(join(pkgRoot, 'lib', 'bin.js'), shim);
    }
    return { pkgRoot, shim };
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'cli-npm-prefix-mutex-'));
    nodeModules = process.platform === 'win32' ? join(tmp, 'node_modules') : join(tmp, 'lib', 'node_modules');
    mkdirSync(nodeModules, { recursive: true });
    npmRoots.value = [nodeModules];
    const { binDir } = installPathNpm(tmp);
    process.env.PATH = `${binDir}${delimiter}${savedPath ?? ''}`;
    primeNpm(tmp);
  });

  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    rmSync(tmp, { recursive: true, force: true });
  });

  it('共用同一 npm prefix 的 dsh 与 codex 并发发起升级 → 严格 FIFO 串行执行，不同时动 node_modules', async () => {
    const dshPkg = setupNpmPkg('@deepseek-ai/dsh', '0.2.2-rc.5', 'dsh');
    const codexPkg = setupNpmPkg('@openai/codex', '1.0.0', 'codex');
    resolveStub.dsh = { command: join(dshPkg.pkgRoot, 'lib', 'bin.js'), args: [], installType: 'npm' };
    resolveStub.codex = { command: join(codexPkg.pkgRoot, 'lib', 'bin.js'), args: [], installType: 'npm' };
    primeDistTags({ next: '0.3.0-rc.2', latest: '9.9.9' });

    let activeNpm = 0;
    let maxActiveNpm = 0;
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });

    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      const target =
        spec.args.find((a) => !a.startsWith('-') && (a.startsWith('@deepseek-ai/dsh@') || a.startsWith('@openai/codex@'))) ??
        'unknown';
      order.push(`start:${target}`);
      activeNpm += 1;
      maxActiveNpm = Math.max(maxActiveNpm, activeNpm);
      if (target.startsWith('@deepseek-ai/dsh@')) {
        await firstGate;
      }
      activeNpm -= 1;
      order.push(`end:${target}`);
      return { status: 0, stdout: 'added 1 package', stderr: '', timedOut: false };
    });

    const dshRead = vi.fn().mockResolvedValueOnce('0.2.2-rc.5').mockResolvedValue('0.3.0-rc.2');
    const codexRead = vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('9.9.9');

    const pDsh = runEngineCliUpdate('dsh', settings, depsOf({ readCurrent: dshRead }), { allowUncertified: true });
    const pCodex = runEngineCliUpdate('codex', settings, depsOf({ readCurrent: codexRead }), { allowUncertified: true });

    await vi.waitFor(() => expect(order).toEqual(['start:@deepseek-ai/dsh@0.3.0-rc.2']));
    // 第二个引擎必须仍在等 prefix 锁，绝不可在第一个结束前 spawn npm
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['start:@deepseek-ai/dsh@0.3.0-rc.2']);

    releaseFirst();
    const [rDsh, rCodex] = await Promise.all([pDsh, pCodex]);
    expect(rDsh.ok).toBe(true);
    expect(rCodex.ok).toBe(true);
    expect(maxActiveNpm).toBe(1);
    expect(order).toEqual([
      'start:@deepseek-ai/dsh@0.3.0-rc.2',
      'end:@deepseek-ai/dsh@0.3.0-rc.2',
      'start:@openai/codex@9.9.9',
      'end:@openai/codex@9.9.9',
    ]);
  });

  it('排队等待同 prefix 锁期间取消第二个引擎升级 → 立即收口为 cancelled，不执行其 npm 安装', async () => {
    const dshPkg = setupNpmPkg('@deepseek-ai/dsh', '0.2.2-rc.5', 'dsh');
    const codexPkg = setupNpmPkg('@openai/codex', '1.0.0', 'codex');
    resolveStub.dsh = { command: join(dshPkg.pkgRoot, 'lib', 'bin.js'), args: [], installType: 'npm' };
    resolveStub.codex = { command: join(codexPkg.pkgRoot, 'lib', 'bin.js'), args: [], installType: 'npm' };
    primeDistTags({ next: '0.3.0-rc.2', latest: '9.9.9' });

    let releaseDsh!: () => void;
    const dshGate = new Promise<void>((r) => {
      releaseDsh = r;
    });
    const installed: string[] = [];
    spawnProbeStub.fn.mockImplementation(async (spec: { args: string[] }) => {
      const target =
        spec.args.find((a) => !a.startsWith('-') && (a.startsWith('@deepseek-ai/dsh@') || a.startsWith('@openai/codex@'))) ??
        '';
      installed.push(target);
      if (target.startsWith('@deepseek-ai/dsh@')) await dshGate;
      return { status: 0, stdout: 'added 1 package', stderr: '', timedOut: false };
    });

    const pDsh = runEngineCliUpdate(
      'dsh',
      settings,
      depsOf({ readCurrent: vi.fn().mockResolvedValueOnce('0.2.2-rc.5').mockResolvedValue('0.3.0-rc.2') }),
      { allowUncertified: true },
    );
    const pCodex = runEngineCliUpdate(
      'codex',
      settings,
      depsOf({ readCurrent: vi.fn().mockResolvedValueOnce('1.0.0').mockResolvedValue('9.9.9') }),
      { allowUncertified: true },
    );

    await vi.waitFor(() => expect(installed).toEqual(['@deepseek-ai/dsh@0.3.0-rc.2']));
    await vi.waitFor(() => expect(engineCliUpdateRunning()).toContain('codex'));
    expect(cancelEngineCliUpdate('codex')).toBe(true);

    const codexRes = await pCodex;
    expect(codexRes).toMatchObject({ ok: false, engine: 'codex', code: 'cancelled' });

    releaseDsh();
    const dshRes = await pDsh;
    expect(dshRes.ok).toBe(true);
    expect(installed).toEqual(['@deepseek-ai/dsh@0.3.0-rc.2']);
  });

  it('npm 升级超时并在 Arborist reify 半途中留下半拆目录 + .dsh-* + 丢 shim → 自动回退离线完整恢复（零二次 npm 调用）', async () => {
    const dshPkg = setupNpmPkg('@deepseek-ai/dsh', '0.2.2-rc.5', 'dsh');
    resolveStub.dsh = { command: join(dshPkg.pkgRoot, 'lib', 'bin.js'), args: [], installType: 'npm' };
    primeDistTags({ next: '0.3.0-rc.2', latest: '0.2.1' });

    spawnProbeStub.fn.mockImplementation(async () => {
      // 模拟日志里的破坏：docs/ 残留 + package.json/lib 移进 .dsh-a1B2c3D4 + bin shim 删除
      mkdirSync(join(dshPkg.pkgRoot, 'docs'), { recursive: true });
      writeFileSync(join(dshPkg.pkgRoot, 'docs', 'only-docs-left.md'), 'broken');
      rmSync(join(dshPkg.pkgRoot, 'package.json'));
      rmSync(join(dshPkg.pkgRoot, 'lib'), { recursive: true, force: true });
      mkdirSync(join(dirname(dshPkg.pkgRoot), '.dsh-a1B2c3D4'), { recursive: true });
      rmSync(dshPkg.shim, { force: true });
      return { status: null, stdout: '', stderr: '', timedOut: true, stalled: true };
    });

    const outcome = await runEngineCliUpdate(
      'dsh',
      settings,
      depsOf({ readCurrent: vi.fn().mockResolvedValue('0.2.2-rc.5') }),
    );

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe('npm-failed');
    expect(outcome.rolledBack).toBe(true);
    // 离线本地快照直接恢复，无需（也不能再次）联网执行第二次 npm install
    expect(spawnProbeStub.fn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(join(dshPkg.pkgRoot, 'package.json'), 'utf8')).version).toBe('0.2.2-rc.5');
    expect(readFileSync(join(dshPkg.pkgRoot, 'lib', 'bin.js'), 'utf8')).toContain('0.2.2-rc.5');
    expect(existsSync(dshPkg.shim)).toBe(true);
    expect(existsSync(join(dirname(dshPkg.pkgRoot), '.dsh-a1B2c3D4'))).toBe(false);
    expect(existsSync(join(dshPkg.pkgRoot, 'docs', 'only-docs-left.md'))).toBe(false);
  });
});
