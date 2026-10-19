/**
 * killEngineTree — terminate an engine CLI child and its whole process
 * tree. Windows 上必须树杀：CLI 的孙进程继承了 Chromium 的 SingletonLock
 * 文件句柄，留下孤儿会让下次启动报 process_singleton_win.cc "Lock file
 * can not be created! Error code: 32"（dev 热重启偶发退出的根因）。
 */

import { spawn, type ChildProcess } from 'node:child_process';

const KILL_GRACE_MS = 3_000;

export function killEngineTree(child: ChildProcess, opts?: { group?: boolean }): void {
  if (child.exitCode !== null || child.killed) return;
  if (process.platform === 'win32' && child.pid) {
    // taskkill 是独立进程，即使本进程随后退出也会完成整棵树的清理。
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      .on('error', () => child.kill());
    return;
  }
  if (opts?.group && child.pid) {
    // POSIX：调用方以 detached:true spawn，子进程是进程组 leader。杀整个组才能
    // 覆盖更新器再 spawn 的 npm/curl 孙进程（只杀直接子进程会留下写文件的孤儿）。
    const signalGroup = (sig: NodeJS.Signals): void => {
      try {
        process.kill(-child.pid!, sig);
      } catch {
        child.kill(sig);
      }
    };
    signalGroup('SIGTERM');
    const killer = setTimeout(() => {
      if (child.exitCode === null) signalGroup('SIGKILL');
    }, KILL_GRACE_MS);
    killer.unref();
    return;
  }
  child.kill();
  const killer = setTimeout(() => {
    if (child.exitCode === null) child.kill('SIGKILL');
  }, KILL_GRACE_MS);
  killer.unref();
}

/**
 * 等被树杀的子进程真正退出。killEngineTree 只是异步派单（Windows taskkill /
 * POSIX signal），返回时进程通常还没死；热重启链路（dispose → 立即重 spawn）
 * 必须串行等死透，否则旧进程仍持有的状态文件锁（codex sqlite state、
 * SingletonLock 句柄）会让新进程启动即败。超时兜底放行，永不悬挂。
 * 注意不能用 child.killed 判死——它只表示信号已发出，不代表进程已退出。
 */
export function awaitEngineTreeExit(child: ChildProcess, timeoutMs = KILL_GRACE_MS): Promise<void> {
  if (child.exitCode !== null) return Promise.resolve();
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
