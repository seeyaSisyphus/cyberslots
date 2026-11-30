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

  it('长下载零 stdout、只有外部字节增长（npm 日志）→ 不被停滞误杀，硬超时仍兜底', async () => {
    // 复现 2026-11-30 opencode 升级场景：520MB 平台包在 440KB/s 下要 ~20 分钟，
    // 全程无 stdout；只有 npm debug 日志持续追加。旧 5 分钟墙钟会在中途误杀。
    // 真计时器例外：停滞/硬超时是本模块被测行为本身，假时钟无法覆盖 killTree 的真实进程等待。
    const started = Date.now();
    const res = await spawnProbeWithProgress(
      { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60_000)'] },
      { timeoutMs: 2_200, stallTimeoutMs: 800, onTick: () => true },
    );
    // 外部进展一直续命 → 不是停滞，而是总上限；且必须等满总上限（证明未被 800ms 停滞杀掉）。
    expect(res.stalled).toBe(false);
    expect(res.timedOut).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(2_000);
  });

  it('外部进展中途停止 → 恢复停滞判定并中止（不是续命一次就永久豁免）', async () => {
    // 真计时器例外：同上，被测对象就是真实时钟上的停滞判定与进程树退出。
    let active = true;
    const started = Date.now();
    const timer = setTimeout(() => { active = false; }, 1_200);
    const res = await spawnProbeWithProgress(
      { command: process.execPath, args: ['-e', 'setTimeout(() => {}, 60_000)'] },
      { timeoutMs: 60_000, stallTimeoutMs: 800, onTick: () => active },
    );
    clearTimeout(timer);
    expect(res.stalled).toBe(true);
    expect(res.timedOut).toBe(true);
    // 1.2s 有进展 + 0.8s 停滞窗，总耗时应远小于 60s 硬上限。
    expect(Date.now() - started).toBeLessThan(20_000);
  });
});
