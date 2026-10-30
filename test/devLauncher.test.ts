import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { ELECTRON_VITE_ENTRY, ENSURE_ELECTRON_ENTRY, parseDevArgs, runDev } from '../scripts/dev.mjs';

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
    expect(calls[1].args).toEqual([join(ROOT, ELECTRON_VITE_ENTRY), 'dev', '--watch']);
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

    expect(calls[1].options.env).toBe(env);
    expect(calls[1].options.env?.HMR_OFF).toBeUndefined();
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
