/**
 * spawnProbe 超时契约：超时后必须等子进程真正退出再 resolve，且不能悬挂。
 * 这直接保护长跑更新器（omp 15 分钟）超时后的 `running` 锁不被提前释放。
 */
import { describe, expect, it } from 'vitest';

import { spawnProbe, spawnProbeWithProgress } from './spawnProbe';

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

describe('spawnProbeWithProgress — 停滞判定与流式输出', () => {
  it('无输出且无外部进展 → stalled=true（远早于硬超时）', async () => {
    const started = Date.now();
    const res = await spawnProbeWithProgress(
      { command: process.execPath, args: ['-e', 'process.stdout.write("start\\n"); setTimeout(() => {}, 60_000)'] },
      { timeoutMs: 20_000, stallTimeoutMs: 800 },
    );
    expect(res.stalled).toBe(true);
    expect(res.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it('onTick 报告外部进展时续命：不被停滞误杀', async () => {
    const res = await spawnProbeWithProgress(
      { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60_000)'] },
      { timeoutMs: 2_500, stallTimeoutMs: 1_200, onTick: () => true },
    );
    expect(res.stalled).toBe(false);
    expect(res.timedOut).toBe(true);
  });

  it('流式输出：onStdout 收到分块，累计 stdout 仍完整', async () => {
    let streamed = '';
    const res = await spawnProbeWithProgress(
      {
        command: process.execPath,
        args: ['-e', 'process.stdout.write("a"); setTimeout(() => process.stdout.write("b"), 50)'],
      },
      { timeoutMs: 10_000, onStdout: (chunk) => { streamed += chunk; } },
    );
    expect(res.stdout).toBe('ab');
    expect(streamed).toBe('ab');
  });
});
