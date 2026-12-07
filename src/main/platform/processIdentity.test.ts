/**
 * processIdentity 真实函数用例（契约 203 / BP-RACE-002）。
 *
 * 覆盖 `alive` / `identity` 对自身进程的判定，以及「对一个真实 sleeper 子进程
 * `terminate(pid, identity, { group: false })` 后确实退出」。后者是本模块最重要的
 * 安全属性：PID 复用（身份漂移）时不升级、不误杀。
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { describe, expect, it } from 'vitest';

import { alive, identity, terminate, waitExit } from './processIdentity';

/** 真进程用例预算；满载下 spawn + 3s 宽限可能顶到十几秒（契约 417）。 */
const PROCESS_TIMEOUT_MS = 60_000;

/**
 * Windows 上 `identity` 走 PowerShell + WMI（内部 5s 预算），满载 runner 偶发超时 → undefined，
 * 把「WMI 慢」误判成「身份读不到」（platform lane windows 实测红）。轮询重试到读出身份或预算用尽。
 */
async function identityEventually(pid: number, budgetMs = 15_000): Promise<string | undefined> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    const id = await identity(pid);
    if (id !== undefined || Date.now() >= deadline) return id;
    await new Promise<void>((r) => setTimeout(r, 250));
  }
}

describe('进程身份', () => {
  it('自身进程存活、身份可读', async () => {
    expect(alive(process.pid)).toBe(true);
    await expect(identityEventually(process.pid)).resolves.toBeTruthy();
  });

  it('已退出的进程判死且身份不可读', async () => {
    const child = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore', windowsHide: true });
    await once(child, 'spawn');
    const pid = child.pid!;
    await once(child, 'exit');
    expect(alive(pid)).toBe(false);
    await expect(identity(pid)).resolves.toBeUndefined();
  });

  it('真实 sleeper 单杀（group:false）后进程确实退出', async () => {
    // 刻意非 detached：该进程与测试进程同组，group:false 只杀它自己 ——
    // 若实现退化成组杀，这条用例会把 vitest 自己带走（红）。
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await once(child, 'spawn');
    const pid = child.pid!;
    const childIdentity = await identityEventually(pid);
    expect(childIdentity).toBeTruthy();
    const exited = once(child, 'exit');
    try {
      await terminate(pid, childIdentity!, { group: false });
      await exited;
      if (process.platform !== 'win32') expect(child.signalCode).toBe('SIGTERM');
      expect(alive(pid)).toBe(false);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, PROCESS_TIMEOUT_MS);

  it('身份漂移时 terminate / waitExit 都不发信号（PID 复用防护）', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await once(child, 'spawn');
    const pid = child.pid!;
    const childIdentity = await identityEventually(pid);
    expect(childIdentity).toBeTruthy();
    try {
      await terminate(pid, `${childIdentity}-drifted`, { group: false });
      await waitExit(pid, `${childIdentity}-drifted`, { group: false });
      expect(alive(pid)).toBe(true);
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }, PROCESS_TIMEOUT_MS);
});
