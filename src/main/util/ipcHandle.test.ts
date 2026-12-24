/**
 * summarizeIpcArgs 单测 —— IPC 失败日志的入参摘要口径。
 *
 * 契约（用户裁决：失败必须可定位，但不得把正文/密钥写进日志）：
 *  - 字段名全量保留（定位靠它）；
 *  - 值只有「ASCII 无空白短串」（id / 路径 / URL / 枚举）原样记；
 *  - 含 CJK 或空白的字符串（正文、消息流）只记长度；
 *  - 数组记长度 + 前两项，嵌套深度封顶 3。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const registerSafeLogFieldValuesMock = vi.hoisted(() => vi.fn());
const noteMainActivityMock = vi.hoisted(() => vi.fn());
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  registerSafeLogFieldValues: registerSafeLogFieldValuesMock,
}));
vi.mock('../system/perfMonitor', () => ({
  noteMainActivity: noteMainActivityMock,
}));

import { ipcMain } from 'electron';

import { PerfBudgetViolationError } from '@shared/channelPerfPolicy';
import { IPC } from '@shared/ipc';
import { log } from '../log/logger';
import { handleIpc, IpcPerformanceTracker, summarizeIpcArgs } from './ipcHandle';

describe('ipcHandle safe log field registration', () => {
  it('registers all IPC channel values under channel/kind/last once at module load', () => {
    const channels = Object.values(IPC);
    const ipcActivities = channels.map((ch) => `ipc:${ch}`);
    expect(registerSafeLogFieldValuesMock).toHaveBeenCalledTimes(3);
    expect(registerSafeLogFieldValuesMock).toHaveBeenCalledWith('channel', channels);
    expect(registerSafeLogFieldValuesMock).toHaveBeenCalledWith('kind', ipcActivities);
    expect(registerSafeLogFieldValuesMock).toHaveBeenCalledWith('last', ipcActivities);
    expect(registerSafeLogFieldValuesMock.mock.calls[0]?.[1]).toContain('session:changes-list');
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('summarizeIpcArgs — 可定位但不记正文', () => {
  it('标识/路径类字段原样保留（定位价值所在）', () => {
    const out = summarizeIpcArgs([
      { sessionId: 's-1a2b', path: 'D:\\proj\\src\\a.ts', mode: 'work', count: 3, hard: true },
    ]) as Array<Record<string, unknown>>;
    expect(out[0]).toEqual({
      sessionId: 's-1a2b',
      path: 'D:\\proj\\src\\a.ts',
      mode: 'work',
      count: 3,
      hard: true,
    });
  });

  it('正文/消息流只记长度：CJK、含空格英文、超长串一律降级', () => {
    const out = summarizeIpcArgs([
      { text: '帮我把这段代码重构一下', prompt: 'refactor this module please', url: 'x'.repeat(300) },
    ]) as Array<Record<string, unknown>>;
    expect(out[0]).toEqual({
      text: { len: '帮我把这段代码重构一下'.length },
      prompt: { len: 'refactor this module please'.length },
      url: { len: 300 },
    });
  });

  it('密钥类字段名退化为长度（不依赖下游 logger 打码）', () => {
    const out = summarizeIpcArgs([{ password: 'hunter2', hostSecret: 'deadbeefcafe', apiToken: 'abcd1234' }]) as Array<
      Record<string, unknown>
    >;
    expect(out[0]).toEqual({
      password: { len: 7 },
      hostSecret: { len: 12 },
      apiToken: { len: 8 },
    });
  });

  it('数组记长度 + 前两项；嵌套深度封顶 3', () => {
    const out = summarizeIpcArgs([[{ id: 'a' }, { id: 'b' }, { id: 'c' }], [{ a: [{ b: [{ c: 1 }] }] }]]) as Array<
      Record<string, unknown>
    >;
    expect(out[0]).toEqual({ arr: 3, head: [{ id: 'a' }, { id: 'b' }] });
    expect(JSON.stringify(out[1])).toContain('<deep>');
  });

  it('裸字符串默认只记长度；仅通道 + 下标白名单放行定位信息', () => {
    const out = summarizeIpcArgs(['web-3', '这是一段中文', null, undefined]) as unknown[];
    expect(out[0]).toEqual({ len: 5 });
    expect(out[1]).toEqual({ len: 6 });
    expect(out[2]).toBeNull();
    expect(out[3]).toBeUndefined();
    expect(summarizeIpcArgs(['s-1'], 'session:delete')).toEqual(['s-1']);
    expect(summarizeIpcArgs(['/sandbox/a.ts', 'ASCII-secret-body', '/sandbox'], 'fs:write')).toEqual([
      '/sandbox/a.ts',
      { len: 17 },
      '/sandbox',
    ]);
  });

  it('循环引用入参不得让摘要无限递归（标识名字段的深度不能被归零）', () => {
    // Electron 的 structured clone 保留循环引用，渲染层真能传出这种形状。
    // 标识名字段走 locatorOrLen，若那里把 depth 重置为 0，环就永远走不到封顶。
    const a: Record<string, unknown> = {};
    const b: Record<string, unknown> = { url: a };
    a.url = b;
    let out: unknown;
    expect(() => {
      out = summarizeIpcArgs([a]);
    }).not.toThrow();
    expect(JSON.stringify(out)).toContain('<deep>');
  });
});

/** handler 失败路径：错误对象本身要落进日志（不能只留通道名与入参）。 */
describe('handleIpc — 失败日志', () => {
  const registered = (): ((e: unknown, ...args: unknown[]) => Promise<unknown>) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (ipcMain.handle as any).mock.calls.at(-1)[1];

  it('非 Error 抛值也原样交给 logger（旧实现如此，serializeErr 支持任意值）', async () => {
    handleIpc('t:throwString', () => {
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw 'boom-string';
    });
    await expect(registered()({}, 'arg1')).rejects.toBe('boom-string');
    // scope 缺省为 'ipc'（非通道名）；通道名始终在 data.channel 里，定位不受阻。
    expect(log.error).toHaveBeenLastCalledWith('ipc', 'handler failed', expect.anything(), 'boom-string');
  });

  it('Error 抛值原样回抛渲染层，并带 scope 落日志', async () => {
    const err = new Error('nope');
    handleIpc('t:throwErr', () => Promise.reject(err), 'web');
    await expect(registered()({})).rejects.toBe(err);
    expect(noteMainActivityMock).toHaveBeenCalledWith('ipc:t:throwErr');
    expect(log.error).toHaveBeenLastCalledWith('web', 'handler failed', expect.anything(), err);
  });

  it('严格态超体积响应抛专用异常且不污染业务 error 日志，生产态只告警并正常返回', async () => {
    const payload = 'x'.repeat(300 * 1024);
    vi.stubEnv('CS_PERF_STRICT', '1');
    vi.stubEnv('NODE_ENV', 'development');
    handleIpc('t:bloat', () => payload);
    await expect(registered()({})).rejects.toBeInstanceOf(PerfBudgetViolationError);
    expect(log.warn).toHaveBeenCalledWith('perf.ipc', 'perf.strict', expect.objectContaining({ channel: 't:bloat' }));
    expect(vi.mocked(log.error).mock.calls.filter((call) => call[2]?.channel === 't:bloat')).toHaveLength(0);

    vi.stubEnv('CS_PERF_STRICT', '0');
    handleIpc('t:bloat-production', () => payload);
    await expect(registered()({})).resolves.toBe(payload);
    expect(log.warn).toHaveBeenCalledWith('perf.ipc', 'payload bloat', expect.objectContaining({ channel: 't:bloat-production' }));
  });

  it('通道可覆盖参数摘要：授权码与 localhost 回调 URL 均不进入日志', async () => {
    const secret = '4/test-only-authorization-code';
    const input = `http://localhost:12345/callback?code=${secret}&state=test`;
    handleIpc('t:auth', () => { throw new Error('invalid authorization'); }, 'ipc', (args) => [
      { slot: args[0], input: { len: typeof args[1] === 'string' ? args[1].length : 0 } },
    ]);
    await expect(registered()({}, 2, input)).rejects.toThrow('invalid authorization');
    const call = vi.mocked(log.error).mock.calls.at(-1);
    expect(call?.[2]).toEqual({
      channel: 't:auth',
      args: [{ slot: 2, input: { len: input.length } }],
    });
    expect(JSON.stringify(call)).not.toContain(secret);
    expect(JSON.stringify(call)).not.toContain(input);
  });
});

describe('IpcPerformanceTracker', () => {
  it('warns only over the channel budget and keeps message bodies out of logs', async () => {
    const times = [0, 175, 175];
    const logger = { info: vi.fn(), warn: vi.fn() };
    const tracker = new IpcPerformanceTracker(logger, () => times.shift() ?? 175);
    await tracker.measure('session:list', [{ text: 'secret message body' }], async () => 'ok');
    expect(logger.warn).toHaveBeenCalledWith('perf.ipc', 'ipc slow', {
      channel: 'session:list',
      ms: 175,
      budgetMs: 150,
      args: [{ text: { len: 19 } }],
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('secret message body');
  });

  it('redacts top-level ASCII text even when it has no whitespace', async () => {
    const times = [0, 200, 200];
    const logger = { info: vi.fn(), warn: vi.fn() };
    const tracker = new IpcPerformanceTracker(logger, () => times.shift() ?? 200);
    await tracker.measure('titleGenerate', ['asciiSecret'], async () => 'ok');
    expect(logger.warn.mock.calls[0]?.[2]).toMatchObject({ args: [{ len: 11 }] });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain('asciiSecret');
  });

  it('uses the channel custom sanitizer for slow IPC logs', async () => {
    const times = [0, 200, 200];
    const logger = { info: vi.fn(), warn: vi.fn() };
    const tracker = new IpcPerformanceTracker(logger, () => times.shift() ?? 200);
    const secret = 'authorization-code-with-url';
    await tracker.measure('antigravity:auth', [{ url: secret }], async () => 'ok', () => [{ url: { len: secret.length } }]);
    expect(logger.warn.mock.calls[0]?.[2]).toMatchObject({ args: [{ url: { len: secret.length } }] });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(secret);
  });

  it('uses the centralized long-channel override and aggregates window summaries', async () => {
    const times = [0, 1600, 1600];
    const logger = { info: vi.fn(), warn: vi.fn() };
    const tracker = new IpcPerformanceTracker(logger, () => times.shift() ?? 310_000);
    await tracker.measure('session:create', [], async () => 'ok');
    expect(logger.warn).not.toHaveBeenCalled();
    tracker.drain();
    expect(logger.info).toHaveBeenCalledWith('perf.ipc', 'window', {
      ops: [expect.objectContaining({ channel: 'session:create', count: 1, max: 1600 })],
      additionalChannels: 0,
      droppedChannels: 0,
    });
  });

  it('raw ring 区分保留样本与总调用量，并标注 handler-ms 口径', async () => {
    const tracker = new IpcPerformanceTracker({ info: vi.fn(), warn: vi.fn() }, () => 0, true);
    for (let index = 0; index < 600; index += 1) {
      await tracker.measure('session:list', [], async () => 'ok');
    }
    expect(tracker.snapshotAll()).toEqual([
      expect.objectContaining({ channel: 'session:list', count: 512, totalCount: 600, droppedSamples: 88, unit: 'handler-ms' }),
    ]);
  });

  it('snapshotAll uses raw samples with exact p50/p95/p99 and works with perf logs off', async () => {
    process.env.CS_PERF_LOG = '0';
    const logger = { info: vi.fn(), warn: vi.fn() };
    let clock = 0;
    const durations = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 100];
    const tracker = new IpcPerformanceTracker(logger, () => clock, true);
    try {
      for (const duration of durations) {
        clock = 0;
        await tracker.measure('session:list', [], async () => {
          clock = duration;
          return 'ok';
        });
      }
      expect(tracker.snapshotAll()).toEqual([
        expect.objectContaining({ channel: 'session:list', count: 11, p50: 6, p95: 100, p99: 100, max: 100, totalMs: 155 }),
      ]);
      expect(logger.info).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    } finally {
      delete process.env.CS_PERF_LOG;
    }
  });

  it('turns all IPC probes off through CS_PERF_LOG', async () => {
    process.env.CS_PERF_LOG = '0';
    const logger = { info: vi.fn(), warn: vi.fn() };
    const tracker = new IpcPerformanceTracker(logger, () => 0);
    const fn = vi.fn(async () => 'ok');
    await tracker.measure('session:list', ['private text'], fn);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
    delete process.env.CS_PERF_LOG;
  });
});
