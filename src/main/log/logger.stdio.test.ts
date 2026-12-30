/**
 * 日志系统 stdio 熔断（EPIPE 自激循环）回归锚点。
 *
 * 事故：2026-10-01 父进程管道断开后，`console.log` 在同步流上抛 EPIPE；
 * 异常逃出日志系统 → `uncaughtException` 处理器又记一条日志 → 又抛 → 自激。
 * 实测单文件一夜 1,153,226 条 / 951MB（`logs/main-2026-10-01.jsonl`），
 * 且 `appendFileSync` 同步写盘把主进程拖成满核。
 *
 * 本用例锁死三条不变量：
 *   1. mirror 的 console 出口永不外抛（管道断开不能反过来炸业务链路）；
 *   2. 首次失败后**永久熔断**，不再对 console 做任何尝试
 *      （否则每条日志仍要付一次抛异常的开销，只是不再传播 —— 依然满核）；
 *   3. 熔断**不影响文件落盘**（该记的日志一条不少）。
 *
 * 熔断位是模块级永久状态（进程内管道断开不可恢复），故每个用例都经
 * `vi.resetModules()` 拿一份全新 logger 实例，避免用例间互相污染。
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

const written: { file: string; line: string }[] = [];
let consoleAttempts = 0;

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-logger-epipe-test' },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    appendFileSync: (file: string, line: string) => {
      written.push({ file: String(file), line: String(line) });
    },
    existsSync: () => true,
    mkdirSync: () => undefined,
    readdirSync: () => [],
    unlinkSync: () => undefined,
    lstatSync: () => ({ isFile: () => true }),
  };
});

type LoggerModule = typeof import('./logger');

/** 拿一份全新的 logger（熔断位归零）。 */
async function freshLogger(): Promise<LoggerModule> {
  vi.resetModules();
  return import('./logger');
}

/** 让 console 的每个出口都像「管道已断开」那样同步抛 EPIPE。 */
function breakStdio(): void {
  const epipe = (): never => {
    consoleAttempts += 1;
    const err = new Error('EPIPE: broken pipe, write') as NodeJS.ErrnoException;
    err.code = 'EPIPE';
    throw err;
  };
  vi.spyOn(console, 'log').mockImplementation(epipe);
  vi.spyOn(console, 'warn').mockImplementation(epipe);
  vi.spyOn(console, 'error').mockImplementation(epipe);
}

describe('日志系统 — stdio 熔断（EPIPE 自激循环回归）', () => {
  beforeEach(() => {
    written.length = 0;
    consoleAttempts = 0;
    vi.restoreAllMocks();
  });

  it('管道断开时 log.error 不外抛（EPIPE 绝不逃出日志系统）', async () => {
    const { log } = await freshLogger();
    breakStdio();
    expect(() => log.error('app.error', 'uncaught exception', undefined, new Error('boom'))).not.toThrow();
  });

  it('管道断开时 log.info / warn / debug 同样不外抛', async () => {
    const { log } = await freshLogger();
    breakStdio();
    expect(() => {
      log.info('session', 'x');
      log.warn('session', 'y');
      log.debug('session', 'z');
    }).not.toThrow();
  });

  it('首次失败后熔断：后续日志不再尝试 console（杜绝满核空转）', async () => {
    const { log } = await freshLogger();
    breakStdio();

    log.info('session', 'first'); // 熔断在这一条
    const afterFirst = consoleAttempts;
    expect(afterFirst).toBeGreaterThan(0);

    for (let i = 0; i < 50; i++) log.info('session', `after-${i}`);
    // 熔断生效后不再有任何 console 尝试；否则 50 条日志 = 50 次抛异常。
    expect(consoleAttempts).toBe(afterFirst);
  });

  it('熔断不影响文件落盘（日志该记的仍然记）', async () => {
    const { log, flushLogsSync } = await freshLogger();
    breakStdio();
    log.info('session', 'still-persisted');
    // info 走异步微批缓冲（appendFile），此处显式同步刷盘以断言落盘通道未受影响。
    flushLogsSync();
    expect(written.length).toBe(1);
    expect(JSON.parse(written[0]!.line).msg).toBe('still-persisted');
  });

  it('模拟 uncaughtException 处理器：连续报错不产生日志爆炸', async () => {
    const { log } = await freshLogger();
    breakStdio();
    // 事故形态：异常处理器自己也在记日志。修复前这一步会自激放大。
    const before = written.length;
    for (let i = 0; i < 100; i++) {
      try {
        log.error('app.error', 'uncaught exception', undefined, new Error('EPIPE: broken pipe, write'));
      } catch {
        // 修复前这里会被命中 —— 异常逃逸即事故
        throw new Error('EPIPE 逃出了日志系统：自激循环未被熔断');
      }
    }
    // 100 条异常各记一次，且**没有**被放大成指数级
    expect(written.length).toBe(before + 100);
  });

  it('熔断是「每进程一次」而非「每条一次」：console 只被尝试一次', async () => {
    const { log } = await freshLogger();
    breakStdio();
    for (let i = 0; i < 200; i++) log.warn('session', `w-${i}`);
    // 200 条日志只付 1 次 console 尝试（1 次抛异常）的开销
    expect(consoleAttempts).toBe(1);
  });

  /**
   * 异步 EPIPE 回归锚点（2026-10-03 事故形态）。
   *
   * 上一版熔断只挂了同步 try/catch，而管道断开时 EPIPE 是**异步 emit** 的
   * （对照实验：仅 try/catch → 逃逸 154 次 uncaughtException、熔断位恒 false；
   * 挂 `'error'` 监听 → 逃逸 0 次）。故必须锁死：
   *   stdio 触发 'error' → 熔断置位 → 后续日志不再碰 console。
   */
  it('stdio 异步 error 事件即熔断（同步 try/catch 接不住的路径）', async () => {
    const { log, flushLogsSync } = await freshLogger();

    // 本用例**不**让 console 同步抛：console 正常可用，只有「流 error 事件」发生。
    // 故这里不能用 breakStdio() 的计数器，改为统计真实 console 调用次数。
    let consoleCalls = 0;
    vi.spyOn(console, 'log').mockImplementation(() => {
      consoleCalls += 1;
    });

    log.info('session', 'before-break'); // 熔断前：照常镜像到 console
    expect(consoleCalls).toBeGreaterThan(0);

    // 模拟流异步 emit 'error'（真实 EPIPE 的到达方式）
    const epipe = Object.assign(new Error('EPIPE: broken pipe, write'), { code: 'EPIPE' });
    process.stdout.emit('error', epipe);

    const afterTrip = consoleCalls;
    for (let i = 0; i < 100; i++) log.info('session', `after-${i}`);
    // 熔断已置位：后续 100 条不再尝试 console
    expect(consoleCalls).toBe(afterTrip);

    // 且文件落盘不受影响（该记的一条不少）；info 走异步微批，先同步刷盘再断言。
    flushLogsSync();
    expect(written.some((w) => w.line.includes('after-99'))).toBe(true);
  });

  it('stdio 监听是替换式挂载（重复求值不堆积监听器）', async () => {
    await freshLogger();
    const after1 = process.stdout.listenerCount('error') + process.stderr.listenerCount('error');
    await freshLogger();
    await freshLogger();
    const after3 = process.stdout.listenerCount('error') + process.stderr.listenerCount('error');
    // 多次重新求值后监听器数量不增长（否则 MaxListeners 告警且语义失真）
    expect(after3).toBe(after1);
  });
});
