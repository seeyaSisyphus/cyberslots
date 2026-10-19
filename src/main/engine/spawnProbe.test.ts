/**
 * spawnProbe 超时契约：超时后必须等子进程真正退出再 resolve，且不能悬挂。
 * 这直接保护长跑更新器（omp 15 分钟）超时后的 `running` 锁不被提前释放。
 */
import { describe, expect, it } from 'vitest';

import { spawnProbe } from './spawnProbe';

describe('spawnProbe — 超时与退出', () => {
  it('正常命令返回 stdout/status', async () => {
    const res = await spawnProbe(
      { command: process.execPath, args: ['-e', 'process.stdout.write("ok")'] },
      10_000,
    );
    expect(res.timedOut).toBe(false);
    expect(res.status).toBe(0);
    expect(res.stdout).toBe('ok');
  });

  it('超时：杀掉子进程后才 resolve（不悬挂、不立即放行）', async () => {
    const started = Date.now();
    const res = await spawnProbe(
      { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60_000)'] },
      250,
    );
    const elapsed = Date.now() - started;
    expect(res.timedOut).toBe(true);
    // 250ms 超时 + 进程退出等待；给足 CI 余量，但必须远小于子进程的 60s。
    expect(elapsed).toBeGreaterThanOrEqual(200);
    expect(elapsed).toBeLessThan(10_000);
  });
});
