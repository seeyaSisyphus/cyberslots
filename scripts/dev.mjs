#!/usr/bin/env node
/**
 * dev — 跨平台开发入口（`npm run dev` / `npm run dev:frozen` 的唯一实现）。
 *
 * 旧脚本 `chcp 65001>nul&& node scripts/ensure-electron.mjs --quiet&& ... set HMR_OFF=1&& ...`
 * 是 Windows cmd 语法，Linux/macOS 下 chcp/set 不存在，两个入口都起不来。这里改用 Node
 * （spawnSync + shell:false）：
 *   ① 先跑 ensure-electron.mjs --quiet 补齐 Electron 42+ 惰性下载的运行时；
 *   ② 再执行 node_modules 里真实的 electron-vite JS 入口（不依赖 .bin shim / PATH）。
 * `--frozen` 只注入 HMR_OFF=1（electron.vite.config.ts 据此冻结渲染热更新），其余参数原样
 * 透传给 `electron-vite dev`。任一子进程失败/被信号终止时如实透传，且 ensure 失败绝不继续。
 *
 * 用法：
 *   node scripts/dev.mjs --watch      # 对应 npm run dev
 *   node scripts/dev.mjs --frozen     # 对应 npm run dev:frozen
 */
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isDirectExecution } from './module-main.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const ENSURE_ELECTRON_ENTRY = 'scripts/ensure-electron.mjs';
export const ELECTRON_VITE_ENTRY = 'node_modules/electron-vite/bin/electron-vite.js';

/** 拆出本脚本自己的开关：`--frozen` 只控制 HMR_OFF，其余参数全部透传给 electron-vite。 */
export function parseDevArgs(argv = []) {
  return {
    frozen: argv.includes('--frozen'),
    passThrough: argv.filter((arg) => arg !== '--frozen'),
  };
}

/** spawnSync 结果 → 统一的 `{ code, signal, error }`；spawn 失败与信号终止分开表达。 */
export function outcomeOf(result) {
  if (result?.error) return { code: null, signal: null, error: result.error };
  if (result?.signal) return { code: null, signal: result.signal, error: null };
  return { code: typeof result?.status === 'number' ? result.status : 1, signal: null, error: null };
}

/**
 * ensure-electron → electron-vite dev，返回最终结局 `{ code, signal, error, stage }`。
 * 不在此处 process.exit / 发信号，退出码与信号的还原交给 applyOutcome（也便于测试注入）。
 * @param {{
 *   root?: string,
 *   argv?: string[],
 *   env?: Record<string, string | undefined>,
 *   spawn?: (command: string, args: string[], options: object) => { status?: number | null, signal?: string | null, error?: Error },
 *   log?: (...data: any[]) => void,
 *   error?: (...data: any[]) => void,
 * }} [options] `spawn` 是注入点（默认 spawnSync），测试用它替换真实子进程。
 */
export function runDev({
  root = ROOT,
  argv = process.argv.slice(2),
  env = process.env,
  spawn = spawnSync,
  log = console.log,
  error = console.error,
} = {}) {
  const { frozen, passThrough } = parseDevArgs(argv);
  const spawnOptions = { cwd: root, env, stdio: 'inherit', shell: false };

  log(`[dev] 检查 Electron 运行时：node ${ENSURE_ELECTRON_ENTRY} --quiet`);
  const ensure = outcomeOf(spawn(process.execPath, [join(root, ENSURE_ELECTRON_ENTRY), '--quiet'], spawnOptions));
  if (ensure.error || ensure.signal || ensure.code !== 0) {
    if (ensure.error) error(`[dev] 无法执行 ${ENSURE_ELECTRON_ENTRY}：${ensure.error.message}`);
    else if (ensure.signal) error(`[dev] ${ENSURE_ELECTRON_ENTRY} 被信号 ${ensure.signal} 终止，未启动 electron-vite`);
    else error(`[dev] ${ENSURE_ELECTRON_ENTRY} 退出码 ${ensure.code}，未启动 electron-vite`);
    return { ...ensure, stage: 'ensure-electron' };
  }

  const childEnv = frozen ? { ...env, HMR_OFF: '1' } : env;
  const suffix = passThrough.length > 0 ? ` ${passThrough.join(' ')}` : '';
  log(`[dev] electron-vite dev${frozen ? '（HMR_OFF=1）' : ''}${suffix}`);
  const result = outcomeOf(
    spawn(process.execPath, [join(root, ELECTRON_VITE_ENTRY), 'dev', ...passThrough], {
      ...spawnOptions,
      env: childEnv,
    }),
  );
  return { ...result, stage: 'electron-vite' };
}

/** 把子进程结局还原到当前进程：退出码原样、信号原样重发。 */
export function applyOutcome(outcome) {
  if (outcome.error) {
    console.error(`[dev] 失败：${outcome.error.message}`);
    process.exit(1);
  }
  if (outcome.signal) {
    process.kill(process.pid, outcome.signal);
    return;
  }
  process.exit(outcome.code ?? 1);
}

// 入口判定走 module-main：symlink / junction 启动时 argv[1] 是链接路径而 import.meta.url 是
// 真实路径，用字符串相等会让入口静默 no-op（exit 0 但什么也没跑）。被 import 时一律不动。
if (isDirectExecution(import.meta.url)) {
  applyOutcome(runDev());
}
