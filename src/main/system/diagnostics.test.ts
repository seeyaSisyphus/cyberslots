/**
 * 诊断触发器的节流与单飞契约（契约 203：每条断言都要能红）。
 *
 * 为什么值得单独测：触发器挂在**持续每 2s 一次**的 onOverload 上（阈值档位下
 * 每一拍都算「已越线」）。少了节流会把磁盘写满；少了单飞会在最需要诊断的时候
 * 并发叠上几份 PowerShell 枚举，把机器推得更狠。
 *
 * 采集链路（两次枚举 + 采样窗 + 差分 + 落盘）用假的 PowerShell 层接管：
 * `execFile` 换成**回调式**替身（`diagnostics.ts` 走 `promisify(execFile)`，
 * Promise 式替身会永久挂起），按调用序返回两帧快照。
 * 采样窗用假计时器推进 —— 真等 1.2s 会让用例变慢且不稳。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-diag-test' },
}));

/** 假 PowerShell：按调用序吐出帧。回调用 `(err, {stdout, stderr})` 形态喂 promisify。 */
const execFile = vi.fn();
vi.mock('node:child_process', () => ({
  execFile: (...args: unknown[]) => execFile(...args),
}));

/** 假 logger：诊断的落盘/告警不该在单测里真写盘，也不该吞掉调用记录。 */
const logWarn = vi.fn();
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: (...a: unknown[]) => logWarn(...a), error: vi.fn() },
  logDir: () => 'C:/tmp/cyberslots-diag-test/logs',
}));

import {
  captureLinuxProcessSnapshot,
  createDiagnosisTrigger,
  parseDarwinPsRows,
  parseDarwinPsTimeTo100ns,
  parseLinuxProcStat,
  parseLinuxProcStatm,
} from './diagnostics';

const SAMPLE_WINDOW_MS = 1200;

const METRICS = {
  cpuPercent: 95,
  memoryPercent: 60,
  thresholdPercent: 80,
  cpuCores: 8,
  totalMemoryBytes: 32 * 1024 ** 3,
};

type Cb = (err: Error | null, res?: { stdout: string; stderr: string }) => void;

/** 一帧快照：本程序主进程 + 引擎子进程 + 一个外部程序。 */
function frame(cpuTime100ns: number): string {
  return JSON.stringify([
    { ProcessId: process.pid, ParentProcessId: 1, Name: 'CyberSlots.exe', WorkingSetSize: 2e8, KernelModeTime: 0, UserModeTime: cpuTime100ns },
    { ProcessId: process.pid + 1, ParentProcessId: process.pid, Name: 'node.exe', WorkingSetSize: 2e9, KernelModeTime: 0, UserModeTime: cpuTime100ns },
    { ProcessId: 4242, ParentProcessId: 1, Name: 'other.exe', WorkingSetSize: 1e8, KernelModeTime: 0, UserModeTime: cpuTime100ns },
  ]);
}

const cbOf = (args: unknown[]): Cb | undefined => args.find((a) => typeof a === 'function') as Cb | undefined;

/** 让在两帧之间交替（CPU 时间前进 1 秒），模拟真实采样窗。 */
function answerWithAlternatingFrames(): void {
  let call = 0;
  execFile.mockImplementation((...args: unknown[]) => {
    call += 1;
    cbOf(args)?.(null, { stdout: call % 2 === 1 ? frame(0) : frame(1e7), stderr: '' });
  });
}

/** 推进微任务（不含计时器）。 */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** 触发一次并跑完整条链：首帧 → 采样窗（假计时器推进）→ 次帧 → 报告。 */
async function fire(trigger: ReturnType<typeof createDiagnosisTrigger>): Promise<void> {
  trigger.onOverload(METRICS);
  await settle();
  vi.advanceTimersByTime(SAMPLE_WINDOW_MS + 50);
  await settle();
}

describe('createDiagnosisTrigger', () => {
  // 采集链本身是 **Windows 专属**（PowerShell 进程枚举，非 win32 直接 return null）。
  // 被测的是节流/单飞/失败退位这些与平台无关的语义，故在任意宿主上按 Windows 语义跑；
  // 不钉平台的话，这组用例在 Linux/macOS 上拿到的是 null 触发器（断言全红且毫无信息）。
  const realPlatform = process.platform;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    vi.useFakeTimers();
    execFile.mockReset();
    logWarn.mockReset();
    answerWithAlternatingFrames();
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
    vi.useRealTimers();
  });

  it('首次越线抓一拍：起两次枚举（采样窗前后的两帧），不额外拉进程来睡', async () => {
    const trigger = createDiagnosisTrigger();
    await fire(trigger);
    expect(execFile).toHaveBeenCalledTimes(2);
    // 结论随日志出口落一条 warn
    expect(logWarn).toHaveBeenCalledWith(
      'system.diag',
      'high load diagnosis captured',
      expect.objectContaining({ verdict: expect.any(String) }),
    );
  });

  it('节流窗口内重复越线不再抓（持续超载每 2s 触发一次，不能每拍都写盘）', async () => {
    const trigger = createDiagnosisTrigger();
    await fire(trigger);
    const afterFirst = execFile.mock.calls.length;
    await fire(trigger);
    await fire(trigger);
    expect(execFile.mock.calls.length).toBe(afterFirst);
  });

  it('节流窗口过后可再抓（用户半小时后仍想看当前现场）', async () => {
    const trigger = createDiagnosisTrigger();
    await fire(trigger);
    const afterFirst = execFile.mock.calls.length;
    vi.setSystemTime(Date.now() + 10 * 60 * 1000 + 1);
    await fire(trigger);
    expect(execFile.mock.calls.length).toBeGreaterThan(afterFirst);
  });

  it('采集在途时忽略新触发（单飞：不在满载机器上并发叠 PowerShell）', async () => {
    // 首帧永不回调 → 锁死在途态
    execFile.mockImplementation(() => {
      /* 不回调，模拟慢枚举 */
    });
    const trigger = createDiagnosisTrigger();
    trigger.onOverload(METRICS);
    await settle();
    expect(execFile).toHaveBeenCalledTimes(1);
    // 关键：推过节流窗，使节流守卫放行 —— 此时唯一的拦截者只能是单飞。
    // 不推时间的话两个守卫都会早退，删掉单飞也照样绿（假保护）。
    vi.setSystemTime(Date.now() + 10 * 60 * 1000 + 1);
    trigger.onOverload(METRICS);
    trigger.onOverload(METRICS);
    await settle();
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('采集失败要退掉节流位（一次瞬时失败不该让接下来 10 分钟都拿不到现场）', async () => {
    execFile.mockImplementation((...args: unknown[]) => {
      cbOf(args)?.(new Error('powershell unavailable'));
    });
    const trigger = createDiagnosisTrigger();
    await fire(trigger);
    const afterFail = execFile.mock.calls.length;
    // 仍在同一节流窗内，但上次失败 → 允许立刻重试
    answerWithAlternatingFrames();
    await fire(trigger);
    expect(execFile.mock.calls.length).toBeGreaterThan(afterFail);
  });

  it('应用内压力与整机告警各有独立节流，但共享同一在飞锁', async () => {
    const trigger = createDiagnosisTrigger();
    await fire(trigger);
    trigger.onAppPressure(METRICS);
    await settle();
    vi.advanceTimersByTime(SAMPLE_WINDOW_MS + 50);
    await settle();
    expect(execFile).toHaveBeenCalledTimes(4);
  });

  it('应用内压力在飞时整机告警共享单飞锁', async () => {
    execFile.mockImplementation(() => undefined);
    const trigger = createDiagnosisTrigger();
    trigger.onAppPressure(METRICS);
    await settle();
    vi.setSystemTime(Date.now() + 10 * 60 * 1000 + 1);
    trigger.onOverload(METRICS);
    await settle();
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('darwin ps 解析时间格式并支持 captureDiagnosis 枚举采集', async () => {
    expect(parseDarwinPsTimeTo100ns('0:01.50')).toBe(15_000_000);
    expect(parseDarwinPsTimeTo100ns('01:02:03')).toBe(3723 * 10_000_000);
    expect(parseDarwinPsTimeTo100ns('1-00:00:01')).toBe(86_401 * 10_000_000);

    const samplePs = (sec: string) =>
      [
        `  ${process.pid}     1  204800 ${sec} /Applications/CyberSlots.app/Contents/MacOS/CyberSlots`,
        `  ${process.pid + 1} ${process.pid} 102400 ${sec} /opt/homebrew/bin/node`,
        `  9999     1  512000 ${sec} /usr/bin/other`,
      ].join('\n');
    expect(parseDarwinPsRows(samplePs('0:01.00'))).toEqual([
      { pid: process.pid, ppid: 1, name: 'CyberSlots', workingSetBytes: 204800 * 1024, cpuTime100ns: 10_000_000 },
      { pid: process.pid + 1, ppid: process.pid, name: 'node', workingSetBytes: 102400 * 1024, cpuTime100ns: 10_000_000 },
      { pid: 9999, ppid: 1, name: 'other', workingSetBytes: 512000 * 1024, cpuTime100ns: 10_000_000 },
    ]);

    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    let call = 0;
    execFile.mockImplementation((...args: unknown[]) => {
      call += 1;
      cbOf(args)?.(null, { stdout: call % 2 === 1 ? samplePs('0:00.00') : samplePs('0:01.00'), stderr: '' });
    });

    const trigger = createDiagnosisTrigger();
    await fire(trigger);
    expect(execFile).toHaveBeenCalledTimes(2);
    expect(execFile.mock.calls[0]![0]).toBe('/bin/ps');
    expect(logWarn).toHaveBeenCalledWith(
      'system.diag',
      'high load diagnosis captured',
      expect.objectContaining({ verdict: expect.any(String) }),
    );
  });
});

describe('Linux /proc process snapshots', () => {
  it('parses jiffies and resident pages without reading command lines', async () => {
    const fields = ['S', '1', '0', '0', '0', '0', '0', '0', '0', '0', '0', '100', '50', '0'];
    expect(parseLinuxProcStat(`123 (cyber slots) ${fields.join(' ')}`)).toEqual({
      pid: 123,
      ppid: 1,
      comm: 'cyber slots',
      cpuTime100ns: 15_000_000,
    });
    expect(parseLinuxProcStatm('100 25 0 0 0 0 0', 4096)).toBe(102_400);
    expect(parseLinuxProcStat('bad')).toBeNull();

    const root = mkdtempSync(join(tmpdir(), 'cs-linux-proc-'));
    try {
      mkdirSync(join(root, '123'));
      writeFileSync(join(root, '123', 'stat'), `123 (cyber slots) ${fields.join(' ')}`);
      writeFileSync(join(root, '123', 'statm'), '100 25 0 0 0 0 0');
      writeFileSync(join(root, '123', 'comm'), 'cyberslots\n');
      if (process.platform !== 'win32') symlinkSync('/tmp/.mount_test/cyberslots (deleted)', join(root, '123', 'exe'));
      mkdirSync(join(root, 'self'));
      const rows = await captureLinuxProcessSnapshot(root, 4096);
      expect(rows).toEqual([{ pid: 123, ppid: 1, name: process.platform === 'win32' ? 'cyber slots' : 'cyberslots', workingSetBytes: 102_400, cpuTime100ns: 15_000_000 }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
