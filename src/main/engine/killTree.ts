/**
 * killEngineTree — terminate an engine CLI child and its whole process
 * tree. Windows 上必须树杀：CLI 的孙进程继承了 Chromium 的 SingletonLock
 * 文件句柄，留下孤儿会让下次启动报 process_singleton_win.cc "Lock file
 * can not be created! Error code: 32"（dev 热重启偶发退出的根因）。
 */

import type { ChildProcess } from 'node:child_process';

import { KILL_TREE_GRACE_MS, killProcessTree } from '../platform/processTree';

/**
 * 终止引擎子进程及其整棵进程树。策略本体（taskkill / POSIX 进程组 / 宽限升级）
 * 在 `platform/processTree.ts`；这里只保留既有公开面（函数名、`fn.length` 与
 * `awaitEngineTreeExit` 同文件），调用方无需改动。
 */
export function killEngineTree(child: ChildProcess, opts?: { group?: boolean }): void {
  killProcessTree(child, { group: opts?.group === true });
}

/**
 * 等被树杀的子进程真正退出。killEngineTree 只是异步派单（Windows taskkill /
 * POSIX signal），返回时进程通常还没死；热重启链路（dispose → 立即重 spawn）
 * 必须串行等死透，否则旧进程仍持有的状态文件锁（codex sqlite state、
 * SingletonLock 句柄）会让新进程启动即败。超时兜底放行，永不悬挂。
 * 注意不能用 child.killed 判死——它只表示信号已发出，不代表进程已退出。
 */
export function awaitEngineTreeExit(child: ChildProcess, timeoutMs = KILL_TREE_GRACE_MS): Promise<void> {
  // exitCode / signalCode 在真实 ChildProcess 上初值为 null，但部分 shim 会缺省为
  // undefined —— 必须按 null 归一判定，否则 `undefined !== null` 会误判「已退出」而
  // 在热重启链路里提前放行、让旧进程继续持有状态文件锁。
  if ((child.exitCode ?? null) !== null || (child.signalCode ?? null) !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      child.removeListener('exit', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    child.once('exit', done);
  });
}
