import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ELECTRON_VITE_ENTRY, ENSURE_ELECTRON_ENTRY, parseDevArgs, resolveDevCdpPort, runDev } from '../scripts/dev.mjs';
import { isDirectExecution } from '../scripts/module-main.mjs';
import { resolveDevOutputRoot } from '../electron.vite.config';

/**
 * dev 启动器契约：`npm run dev` / `dev:frozen` 必须在 Windows 与 Linux 上走同一条真实链路。
 *
 * 旧实现把 `chcp 65001>nul&& ... set HMR_OFF=1&& ...` 写在 package.json 里，那是 Windows cmd
 * 语法：Linux 上 chcp/set 不存在，两个入口都起不来。本文件锁四件事：
 *   ① 入口仍是 node_modules 里的真实 JS 文件（不靠 .bin shim / PATH / shell）；
 *   ② ensure-electron 先跑且失败即停（绝不带着缺失的 Electron 运行时启动 electron-vite）；
 *   ③ `--frozen` 只注入 HMR_OFF=1，其余参数原样透传；
 *   ④ 子进程退出码 / 信号原样还原到当前进程。
 */
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

type SpawnResult = { status?: number | null; signal?: string | null; error?: Error };
type SpawnCall = {
  command: string;
  args: string[];
  options: { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: string; shell?: boolean };
};

function fakeSpawn(results: SpawnResult[]): { spawn: (command: string, args: string[], options: SpawnCall['options']) => SpawnResult; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  return {
    calls,
    spawn(command, args, options) {
      calls.push({ command, args, options });
      const next = results.shift();
      if (!next) throw new Error('unexpected extra spawn');
      return next;
    },
  };
}

const quiet = { log: () => {}, error: () => {} };

describe('dev 启动器：真实入口与参数', () => {
  it('入口文件真实存在（不依赖 .bin shim / PATH）', () => {
    expect(existsSync(join(ROOT, ENSURE_ELECTRON_ENTRY))).toBe(true);
    expect(existsSync(join(ROOT, ELECTRON_VITE_ENTRY))).toBe(true);
  });

  it('--frozen 只被自己消费，其余参数原样透传', () => {
    expect(parseDevArgs(['--frozen', '--watch'])).toEqual({ frozen: true, passThrough: ['--watch'] });
    expect(parseDevArgs(['--watch'])).toEqual({ frozen: false, passThrough: ['--watch'] });
  });

  it('★ 先 ensure-electron（--quiet）再 electron-vite dev，且两处都 shell:false', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    const { spawn, calls } = fakeSpawn([{ status: 0 }, { status: 0 }]);

    const outcome = runDev({ root: ROOT, argv: ['--frozen', '--watch'], env, spawn, ...quiet });

    expect(outcome).toMatchObject({ code: 0, signal: null, error: null, stage: 'electron-vite' });
    expect(calls).toHaveLength(2);
    expect(calls[0].args).toEqual([join(ROOT, ENSURE_ELECTRON_ENTRY), '--quiet']);
    expect(calls[1].args).toEqual([
      join(ROOT, ELECTRON_VITE_ENTRY),
      'dev',
      '--watch',
      '--entry',
      join(ROOT, '.dev', 'electron-vite', 'main', 'index.js'),
    ]);
    for (const call of calls) {
      expect(call.command).toBe(process.execPath);
      expect(call.options).toMatchObject({ cwd: ROOT, stdio: 'inherit', shell: false });
    }
  });

  it('★ --frozen 只给 electron-vite 注入 HMR_OFF=1（ensure 与调用方 env 都不被污染）', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    const { spawn, calls } = fakeSpawn([{ status: 0 }, { status: 0 }]);

    runDev({ root: ROOT, argv: ['--frozen'], env, spawn, ...quiet });

    expect(calls[0].options.env).toBe(env);
    expect(calls[0].options.env?.HMR_OFF).toBeUndefined();
    expect(calls[1].options.env).not.toBe(env);
    expect(calls[1].options.env?.HMR_OFF).toBe('1');
    expect(env.HMR_OFF).toBeUndefined();
  });

  it('非 frozen 入口不注入 HMR_OFF（既有行为）', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    const { spawn, calls } = fakeSpawn([{ status: 0 }, { status: 0 }]);

    runDev({ root: ROOT, argv: ['--watch'], env, spawn, ...quiet });

    expect(calls[1].options.env).not.toBe(env);
    expect(calls[1].options.env?.PATH).toBe('/usr/bin');
    expect(calls[1].options.env?.CS_DEV_OUT_DIR).toBe(join(ROOT, '.dev', 'electron-vite'));
    expect(calls[1].options.env?.CS_DEV_APP_ROOT).toBe(ROOT);
    expect(calls[1].options.env?.HMR_OFF).toBeUndefined();
  });

  it('dev 与生产输出目录隔离，Harness 可指定仓外独立目录', () => {
    expect(resolveDevOutputRoot('serve', {}, ROOT)).toBe(join(ROOT, '.dev', 'electron-vite'));
    expect(resolveDevOutputRoot('serve', { CS_DEV_OUT_DIR: '/tmp/cs-harness-profile/out' }, ROOT)).toBe('/tmp/cs-harness-profile/out');
    expect(resolveDevOutputRoot('build', {}, ROOT)).toBeUndefined();
    expect(resolveDevOutputRoot('serve', {}, ROOT, ['preview'])).toBeUndefined();
    expect(() => resolveDevOutputRoot('serve', { CS_DEV_OUT_DIR: 'out' }, ROOT)).toThrow('must be absolute');
    const { spawn, calls } = fakeSpawn([{ status: 0 }, { status: 0 }]);
    runDev({ root: ROOT, argv: ['--frozen'], env: { CS_DEV_OUT_DIR: '/tmp/cs-harness-profile/out' }, spawn, ...quiet });
    expect(calls[1].args).toContain('/tmp/cs-harness-profile/out/main/index.js');
  });

  it('CS_DEV_CDP_PORT 合法端口时仅向 electron-vite dev 透传 --remoteDebuggingPort，非法/已手传则跳过并提示无效端口', () => {
    expect(resolveDevCdpPort({ CS_DEV_CDP_PORT: '9222' }, ['--watch'])).toBe(9222);
    expect(resolveDevCdpPort({ CS_DEV_CDP_PORT: '80' }, [])).toBeNull();
    expect(resolveDevCdpPort({ CS_DEV_CDP_PORT: 'abc' }, [])).toBeNull();
    expect(resolveDevCdpPort({ CS_DEV_CDP_PORT: '9222' }, ['--remoteDebuggingPort=9333'])).toBeNull();
    expect(resolveDevCdpPort({ CS_DEV_CDP_PORT: '9222' }, ['--remote-debugging-port=9333'])).toBeNull();

    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', CS_DEV_CDP_PORT: '9222' };
    const { spawn, calls } = fakeSpawn([{ status: 0 }, { status: 0 }]);
    runDev({ root: ROOT, argv: ['--watch'], env, spawn, ...quiet });
    expect(calls[1].args).toEqual([
      join(ROOT, ELECTRON_VITE_ENTRY),
      'dev',
      '--watch',
      '--entry',
      join(ROOT, '.dev', 'electron-vite', 'main', 'index.js'),
      '--remoteDebuggingPort',
      '9222',
    ]);

    const errors: string[] = [];
    const bad = fakeSpawn([{ status: 0 }, { status: 0 }]);
    runDev({
      root: ROOT,
      argv: ['--watch'],
      env: { PATH: '/usr/bin', CS_DEV_CDP_PORT: '80' },
      spawn: bad.spawn,
      log: () => {},
      error: (msg) => errors.push(String(msg)),
    });
    expect(errors.some((m) => m.includes('CS_DEV_CDP_PORT="80"'))).toBe(true);
  });
});

describe('dev 启动器：失败与结局透传', () => {
  it('★ ensure-electron 退出码非 0 时不得启动 electron-vite', () => {
    const { spawn, calls } = fakeSpawn([{ status: 3 }]);

    const outcome = runDev({ root: ROOT, argv: [], env: {}, spawn, ...quiet });

    expect(calls).toHaveLength(1);
    expect(outcome).toMatchObject({ code: 3, signal: null, error: null, stage: 'ensure-electron' });
  });

  it('★ ensure-electron 被信号终止时同样短路，并保留信号', () => {
    const { spawn, calls } = fakeSpawn([{ status: null, signal: 'SIGTERM' }]);

    const outcome = runDev({ root: ROOT, argv: [], env: {}, spawn, ...quiet });

    expect(calls).toHaveLength(1);
    expect(outcome).toMatchObject({ code: null, signal: 'SIGTERM', error: null, stage: 'ensure-electron' });
  });

  it('★ ensure-electron spawn 失败时短路并保留错误', () => {
    const boom = new Error('spawn EACCES');
    const { spawn, calls } = fakeSpawn([{ status: null, signal: null, error: boom }]);

    const outcome = runDev({ root: ROOT, argv: [], env: {}, spawn, ...quiet });

    expect(calls).toHaveLength(1);
    expect(outcome.stage).toBe('ensure-electron');
    expect(outcome.error).toBe(boom);
  });

  it('electron-vite 退出码原样成为启动器结局', () => {
    const { spawn } = fakeSpawn([{ status: 0 }, { status: 7 }]);

    const outcome = runDev({ root: ROOT, argv: [], env: {}, spawn, ...quiet });

    expect(outcome).toMatchObject({ code: 7, signal: null, error: null, stage: 'electron-vite' });
  });

  it('electron-vite 信号原样成为启动器结局', () => {
    const { spawn } = fakeSpawn([{ status: 0 }, { status: null, signal: 'SIGINT' }]);

    const outcome = runDev({ root: ROOT, argv: [], env: {}, spawn, ...quiet });

    expect(outcome).toMatchObject({ code: null, signal: 'SIGINT', error: null, stage: 'electron-vite' });
  });

  it('★ applyOutcome 真实还原退出码（子进程验证，不让测试进程自己退出）', () => {
    const entry = pathToFileURL(join(ROOT, 'scripts', 'dev.mjs')).href;
    const snippet = `import { applyOutcome } from ${JSON.stringify(entry)}; applyOutcome({ code: 7, signal: null, error: null });`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', snippet], { encoding: 'utf8', timeout: 30_000 });

    expect(result.status).toBe(7);
  });

  it('★ applyOutcome 以同一信号终止自己（POSIX 可观察）', () => {
    if (process.platform === 'win32') return; // Windows 无 POSIX 信号语义，退出码用例已覆盖主路径
    const entry = pathToFileURL(join(ROOT, 'scripts', 'dev.mjs')).href;
    const snippet = `import { applyOutcome } from ${JSON.stringify(entry)}; applyOutcome({ code: null, signal: 'SIGTERM', error: null });`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', snippet], { encoding: 'utf8', timeout: 30_000 });

    expect(result.signal).toBe('SIGTERM');
    expect(result.status).toBeNull();
  });
});

describe('dev 启动器：package.json 接线', () => {
  it('★ dev/dev:frozen 走 scripts/dev.mjs，不再含 Windows 专有 chcp/set/&&', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    for (const name of ['dev', 'dev:frozen']) {
      const script = String(pkg.scripts[name] ?? '');
      expect(script, `${name} 必须走 node scripts/dev.mjs`).toContain('node scripts/dev.mjs');
      expect(script, `${name} 不得再出现 Windows cmd 语法`).not.toMatch(/chcp|\bset\s|&&/u);
    }
    expect(pkg.scripts.dev).toContain('--watch');
    expect(pkg.scripts['dev:frozen']).toContain('--frozen');
    expect(pkg.scripts['dev:frozen']).not.toContain('--watch');
  });
});

/**
 * 入口判定（2026-10-30 修复）：`resolve(argv[1]) === fileURLToPath(import.meta.url)` 在
 * symlink / junction 启动时恒为 false（Node 按 realpath 载入入口、argv[1] 保留链接路径），
 * 于是 `node <链接>/dev.mjs` 与 `npm run test:platform` 经链接调用都会 **exit 0 但零动作**。
 * 这组用例用**真实 symlink 目录 + 真实子进程**验证，不只测函数名。
 */
describe('入口判定：symlink / junction 下不得静默 no-op（module-main）', () => {
  const MODULE_MAIN = join(ROOT, 'scripts', 'module-main.mjs');

  /** 造真实目录 + 一个「入口探针」：仅当判定为直接执行时写标记文件。 */
  function makeProbeRoot(entrySource: string) {
    const base = mkdtempSync(join(tmpdir(), 'cs-module-main-'));
    const realDir = join(base, 'real');
    mkdirSync(realDir);
    writeFileSync(join(realDir, 'entry.mjs'), entrySource);
    return { base, realDir, entry: join(realDir, 'entry.mjs') };
  }

  /** 目录链接：POSIX 用 'dir'，Windows 用 'junction'（不需要管理员权限）。失败返回 false。 */
  function linkDir(target: string, linkPath: string): boolean {
    try {
      symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
      return true;
    } catch {
      return false;
    }
  }

  function linkFile(target: string, linkPath: string): boolean {
    try {
      symlinkSync(target, linkPath);
      return true;
    } catch {
      return false;
    }
  }

  it('★ 经 symlink 目录直接执行 → 入口真的跑（argv[1] 是链接路径、import.meta.url 是真实路径）', (ctx) => {
    const probe = makeProbeRoot(
      [
        "import { writeFileSync } from 'node:fs';",
        `import { isDirectExecution } from ${JSON.stringify(pathToFileURL(MODULE_MAIN).href)};`,
        "if (isDirectExecution(import.meta.url)) writeFileSync(new URL('./ran.marker', import.meta.url), 'ran');",
      ].join('\n'),
    );
    const linkPath = join(probe.base, 'linked');
    try {
      if (!linkDir(probe.realDir, linkPath)) {
        ctx.skip(); // Windows 无 symlink/junction 权限：显式跳过，不假装通过
        return;
      }
      const result = spawnSync(process.execPath, [join(linkPath, 'entry.mjs')], { encoding: 'utf8', timeout: 30_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(join(probe.realDir, 'ran.marker')), '经 symlink 启动的入口没有执行（静默 no-op）').toBe(true);
    } finally {
      rmSync(probe.base, { recursive: true, force: true });
    }
  });

  it('★ 被 import（含经 symlink 路径）时绝不执行入口逻辑', (ctx) => {
    const probe = makeProbeRoot(
      [
        "import { writeFileSync } from 'node:fs';",
        `import { isDirectExecution } from ${JSON.stringify(pathToFileURL(MODULE_MAIN).href)};`,
        "if (isDirectExecution(import.meta.url)) writeFileSync(new URL('./ran.marker', import.meta.url), 'ran');",
      ].join('\n'),
    );
    const linkPath = join(probe.base, 'entry-link.mjs');
    try {
      if (!linkFile(probe.entry, linkPath)) {
        ctx.skip();
        return;
      }
      const snippet = `await import(${JSON.stringify(pathToFileURL(linkPath).href)});`;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', snippet], { encoding: 'utf8', timeout: 30_000 });
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(join(probe.realDir, 'ran.marker')), 'import 触发了入口执行').toBe(false);
    } finally {
      rmSync(probe.base, { recursive: true, force: true });
    }
  });

  it('isDirectExecution 对空 argv1 / 其他脚本返回 false', () => {
    const url = pathToFileURL(join(ROOT, 'scripts', 'dev.mjs')).href;
    expect(isDirectExecution(url, undefined)).toBe(false);
    expect(isDirectExecution(url, '')).toBe(false);
    expect(isDirectExecution(url, join(ROOT, 'scripts', 'test-platform.mjs'))).toBe(false);
    expect(isDirectExecution(url, join(ROOT, 'scripts', 'dev.mjs'))).toBe(true);
  });

  it('★ 两个入口都复用 module-main，不得回到 process.argv[1] 字符串比较', () => {
    for (const rel of ['scripts/dev.mjs', 'scripts/test-platform.mjs']) {
      const src = readFileSync(join(ROOT, rel), 'utf8');
      expect(src, `${rel} 必须 import module-main`).toContain("from './module-main.mjs'");
      expect(src, `${rel} 必须用 isDirectExecution(import.meta.url) 判定入口`).toContain('isDirectExecution(import.meta.url)');
      expect(src, `${rel} 仍有旧的 argv[1] 字符串相等比较`).not.toMatch(/process\.argv\[1\][^\n]*===\s*fileURLToPath/u);
    }
  });
});
