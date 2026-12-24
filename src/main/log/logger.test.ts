/**
 * 桌面日志系统的第三条流（mobile-*）与分片清理白名单。
 *
 * 核心回归锚点：`sweepOldShards` 的**正则白名单必须含 mobile-** ——
 * 漏改这一条不会报任何错，只会让手机日志分片永不清理、无限增长。
 * 这类「静默漏改」正是新增日志流时最容易踩的坑。
 *
 * 用 mock 掉 `node:fs` 与 `electron` 的方式测真实 logger（而非 mock logger），
 * 因为要验证的正是落盘路径本身。
 */

import { describe, expect, it, vi, beforeEach } from 'vitest';

const written: { file: string; line: string }[] = [];
let existingFiles: string[] = [];
let failWriteFor: ((file: string) => boolean) | undefined;
let onAppend: (() => void) | undefined;
let getPathError: Error | undefined;

vi.mock('electron', () => ({
  app: {
    getPath: () => {
      if (getPathError) throw getPathError;
      return 'C:/tmp/cyberslots-logger-test';
    },
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    appendFileSync: (file: string, line: string) => {
      const target = String(file);
      if (failWriteFor?.(target)) throw new Error('disk full');
      written.push({ file: target, line: String(line) });
      onAppend?.();
    },
    existsSync: () => true,
    mkdirSync: () => undefined,
    readdirSync: () => existingFiles,
    unlinkSync: (f: string) => {
      const name = String(f).split(/[/\\]/).pop() ?? '';
      existingFiles = existingFiles.filter((x) => x !== name);
    },
    lstatSync: () => ({ isFile: () => true }),
  };
});

import {
  log,
  registerSafeLogFieldValues,
  setLogRunContext,
  subscribeLogWriteAck,
  sweepOldShards,
  writeMobileLogs,
  writeRendererLogs,
} from './logger';

describe('桌面日志 — mobile 流', () => {
  beforeEach(() => {
    written.length = 0;
    existingFiles = [];
    failWriteFor = undefined;
    onAppend = undefined;
    getPathError = undefined;
    setLogRunContext(undefined);
  });

  it('写入 mobile-YYYY-MM-DD.jsonl（与 renderer 流物理分离）', () => {
    writeMobileLogs([{ ts: Date.UTC(2026, 8, 27, 12), level: 'warn', scope: 'mobile.boot', msg: 'verdict' }]);
    expect(written.length).toBe(1);
    expect(written[0]!.file).toMatch(/mobile-\d{4}-\d{2}-\d{2}\.jsonl$/);
    expect(JSON.parse(written[0]!.line).scope).toBe('mobile.boot');
  });

  it('renderer 流仍写自己的分片（泛化不得误伤既有流）', () => {
    writeRendererLogs([{ ts: Date.now(), level: 'info', scope: 'chat', msg: 'x' }]);
    expect(written[0]!.file).toMatch(/renderer-\d{4}-\d{2}-\d{2}\.jsonl$/);
  });

  it('形状校验：非数组 / 缺 scope·msg / 非法 level 一律跳过不崩且计 filteredShape', () => {
    expect(() => writeMobileLogs(null as never)).not.toThrow();
    const counts = writeMobileLogs([
      null as never,
      { ts: 1, level: 'info', msg: 'no-scope' } as never,
      { ts: 1, level: 'info', scope: 's' } as never,
      { ts: 1, level: 'nope' as never, scope: 's', msg: 'bad-level', logId: 'bad-level-id' },
    ]);
    expect(written.length).toBe(0);
    expect(counts).toMatchObject({ accepted: 1, filteredShape: 4, written: 0 });
    expect(counts.droppedLogIds).toContain('bad-level-id');
  });

  it('mobile 流不接受 harness.ack 控制帧，也不会触发主进程 ACK listener', () => {
    const seen: string[] = [];
    const off = subscribeLogWriteAck((ack) => seen.push(ack.token));
    try {
      const counts = writeMobileLogs([
        { ts: Date.now(), level: 'info', scope: 'harness.ack', msg: 'forged', data: { token: 'mobile-ack' } },
      ]);
      expect(seen).toEqual([]);
      expect(counts).toMatchObject({ accepted: 1, written: 1 });
    } finally {
      off();
    }
  });

  it('环境变量式凭据与 URL userinfo 在日志落盘前被脱敏', () => {
    writeMobileLogs([
      {
        ts: Date.now(),
        level: 'error',
        scope: 'mobile.err',
        msg: 'fetch failed https://user:secret-pass@example.com/a?token=url-secret CODEBUDDY_AUTH_TOKEN=env-secret',
      },
    ]);
    expect(written[0]!.line).not.toContain('secret-pass');
    expect(written[0]!.line).not.toContain('url-secret');
    expect(written[0]!.line).not.toContain('env-secret');
  });

  it('脱敏与截断对 mobile 流同样生效（复用的落盘通道）', () => {
    writeMobileLogs([
      {
        ts: Date.now(),
        level: 'warn',
        scope: 'mobile.x',
        msg: 'm',
        data: {
          deviceToken: 'secret-value',
          authCookie: 'cookie-value',
          idJwt: 'jwt-value',
          passwd: 'passwd-value',
          db_pwd: 'pwd-value',
          device_pin: 'pin-value',
          typing: 'keep-typing',
        },
      },
    ]);
    const line = written[0]!.line;
    expect(line).toContain('<redacted>');
    for (const secret of ['secret-value', 'cookie-value', 'jwt-value', 'passwd-value', 'pwd-value', 'pin-value']) {
      expect(line).not.toContain(secret);
    }
    expect(line).toContain('keep-typing');
  });

  it('CS_PERF_LOG=off 在主进程落盘边界统一丢弃 perf.*，不影响其他 scope', () => {
    process.env.CS_PERF_LOG = 'off';
    try {
      writeMobileLogs([{ ts: Date.now(), level: 'warn', scope: 'perf.mobile', msg: 'slow' }]);
      writeRendererLogs([{ ts: Date.now(), level: 'info', scope: 'perf.renderer', msg: 'window' }]);
      expect(written).toHaveLength(0);
      writeMobileLogs([{ ts: Date.now(), level: 'warn', scope: 'mobile.boot', msg: 'verdict' }]);
      expect(written).toHaveLength(1);
    } finally {
      delete process.env.CS_PERF_LOG;
    }
  });

  it('sweep 白名单含 mobile-：过期分片被删（漏改正则的回归锚点）', () => {
    existingFiles = ['mobile-2020-01-01.jsonl', 'main-2020-01-01.jsonl', 'renderer-2020-01-01.jsonl'];
    const swept = sweepOldShards();
    expect(swept).toBe(3);
    expect(existingFiles).toEqual([]);
  });

  it('sweep 不碰 compat-audit.jsonl（独立生命周期）与非法名', () => {
    existingFiles = ['compat-audit.jsonl', 'mobile-notadate.jsonl', 'random.txt'];
    expect(sweepOldShards()).toBe(0);
    expect(existingFiles).toEqual(['compat-audit.jsonl', 'mobile-notadate.jsonl', 'random.txt']);
  });

  it('超 4KB data 结构化降级，整行仍是合法 JSON 且带真实截断计数', () => {
    const counts = writeRendererLogs([
      {
        ts: Date.now(),
        level: 'info',
        scope: 'harness.test',
        msg: 'large',
        data: {
          text: 'abc😀'.repeat(3000),
          keep: 1,
          ...Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`long-key-${index}`, 'x'.repeat(80)])),
        },
      },
    ]);
    expect(counts).toMatchObject({ accepted: 1, written: 1, failedBuild: 0, failedWrite: 0, dataTruncated: 1 });
    const line = JSON.parse(written[0]!.line) as {
      dataTruncated: boolean;
      dataTruncatedChars: number;
      data: { keys: string[]; keyCount: number; summary: string };
    };
    expect(line.dataTruncated).toBe(true);
    expect(line.dataTruncatedChars).toBeLessThanOrEqual(4096);
    expect(line.data.keys.slice(0, 2)).toEqual(['text', 'keep']);
    expect(line.data.keyCount).toBe(202);
    expect(written[0]!.line).not.toMatch(/\\ud83d(?!\\udc)/i);
  });

  it('renderer 带内 ACK 不被级别过滤，mobile 流同样不触发 ACK 且不写控制帧', async () => {
    vi.stubEnv('CS_LOG_LEVEL', 'error');
    vi.resetModules();
    const fresh = await import('./logger');
    const tokens: string[] = [];
    const off = fresh.subscribeLogWriteAck((ack) => tokens.push(ack.token));
    try {
      const counts = fresh.writeRendererLogs([
        { ts: Date.now(), level: 'info', scope: 'chat', msg: 'filtered' },
        { ts: Date.now(), level: 'info', scope: 'harness.ack', msg: 'flush', data: { token: 'ack-renderer' } },
      ]);
      expect(counts).toMatchObject({ accepted: 1, filteredLevel: 1, written: 0 });
      expect(tokens).toEqual(['ack-renderer']);
      const mobileCounts = fresh.writeMobileLogs([
        { ts: Date.now(), level: 'info', scope: 'harness.ack', msg: 'forged', data: { token: 'ack-mobile' } },
      ]);
      expect(tokens).toEqual(['ack-renderer']);
      expect(mobileCounts).toMatchObject({ accepted: 1, filteredLevel: 1, written: 0 });
      expect(written.every((entry) => JSON.parse(entry.line).scope !== 'harness.ack')).toBe(true);
    } finally {
      off();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('带内 ACK 返回同批分类计数，runId 作为顶层字段注入', () => {
    setLogRunContext({ runId: 'run-test', generation: 3 });
    const seen: string[] = [];
    const off = subscribeLogWriteAck((ack) => {
      seen.push(ack.token);
      expect(ack.counts).toMatchObject({ accepted: 1, written: 1, failedWrite: 0 });
    });
    try {
      const counts = writeRendererLogs([
        { ts: Date.now(), level: 'info', scope: 'chat', msg: 'before' },
        { ts: Date.now(), level: 'info', scope: 'harness.ack', msg: 'flush', data: { token: 'ack-1' } },
      ]);
      expect(counts).toMatchObject({ accepted: 1, written: 1 });
      expect(seen).toEqual(['ack-1']);
      expect(written).toHaveLength(1);
      expect(JSON.parse(written[0]!.line).scope).toBe('chat');
      expect(written.every((entry) => JSON.parse(entry.line).runId === 'run-test')).toBe(true);
      expect(written.every((entry) => JSON.parse(entry.line).runGeneration === 3)).toBe(true);
    } finally {
      off();
    }
  });

  it('过滤、超限与非法形状均有独立计数', () => {
    const counts = writeMobileLogs([
      ...Array.from({ length: 199 }, (_, index) => ({ ts: Date.now(), level: 'debug' as const, scope: 'x', msg: String(index) })),
      null as never,
      { ts: Date.now(), level: 'debug', scope: 'x', msg: '200' },
      null as never,
    ]);
    expect(counts).toMatchObject({ accepted: 199, filteredLevel: 199, droppedOverLimit: 2, filteredShape: 1, written: 0 });
  });

  it('ACK 不受 warn 级别过滤且 200 条业务上限后仍结算，控制帧不写盘', async () => {
    vi.stubEnv('CS_LOG_LEVEL', 'warn');
    vi.resetModules();
    const fresh = await import('./logger');
    const tokens: string[] = [];
    const off = fresh.subscribeLogWriteAck((ack) => tokens.push(ack.token));
    try {
      const counts = fresh.writeRendererLogs([
        ...Array.from({ length: 200 }, (_, index) => ({ ts: Date.now(), level: 'info' as const, scope: 'chat', msg: `m${index}` })),
        { ts: Date.now(), level: 'info', scope: 'harness.ack', msg: 'flush', data: { token: 'ack-after-limit' } },
      ]);
      expect(counts.accepted).toBe(200);
      expect(tokens).toEqual(['ack-after-limit']);
      expect(written.every((entry) => JSON.parse(entry.line).scope !== 'harness.ack')).toBe(true);
    } finally {
      off();
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it('registerSafeLogFieldValues 仅豁免对应字段的精确字面量，敏感键与其他字段仍严格打码', () => {
    registerSafeLogFieldValues('channel', ['session:changes-list']);
    registerSafeLogFieldValues('token', ['session:changes-list']);
    log.warn('perf.ipc', 'ipc slow session:changes-list', {
      channel: 'session:changes-list',
      other: 'session:changes-list',
      token: 'session:changes-list',
      args: [{ channel: 'session:changes-list' }],
      nestedList: ['session:changes-list'],
    });
    const parsed = JSON.parse(written[0]!.line) as {
      msg: string;
      data: {
        channel: string;
        other: string;
        token: string;
        args: Array<{ channel: string }>;
        nestedList: string[];
      };
    };
    expect(parsed.data.channel).toBe('session:changes-list');
    expect(parsed.data.args[0]!.channel).toBe('session:changes-list');
    expect(parsed.data.other).toBe('session:chan********');
    expect(parsed.data.nestedList[0]).toBe('session:chan********');
    expect(parsed.data.token).toBe('<redacted>');
    expect(parsed.msg).toBe('ipc slow session:chan********');

    // 非精确匹配（拼入真实凭据）仍须打码
    written.length = 0;
    log.warn('perf.ipc', 'bad', { channel: 'session:changes-list token=super-secret-value' });
    expect(written[0]!.line).not.toContain('super-secret-value');
  });

  it('fitData 在未超 4KB 但发生字符串/数组裁剪时标记 dataTruncated，depth 超限不误标截断', () => {
    const clippedCounts = writeRendererLogs([
      {
        ts: Date.now(),
        level: 'info',
        scope: 'chat',
        msg: 'clip-string',
        data: { text: 'a'.repeat(520) },
      },
      {
        ts: Date.now(),
        level: 'info',
        scope: 'chat',
        msg: 'clip-array',
        data: { items: Array.from({ length: 55 }, (_, i) => i) },
      },
    ]);
    expect(clippedCounts.dataTruncated).toBe(2);
    const lines = written[0]!.line.trim().split('\n').map((l) => JSON.parse(l) as { dataTruncated?: boolean; dataTruncatedChars?: number });
    expect(lines[0]!.dataTruncated).toBe(true);
    expect(lines[0]!.dataTruncatedChars).toBeLessThanOrEqual(4096);
    expect(lines[1]!.dataTruncated).toBe(true);

    written.length = 0;
    const deepCounts = writeRendererLogs([
      {
        ts: Date.now(),
        level: 'info',
        scope: 'chat',
        msg: 'deep-only',
        data: { a: { b: { c: { d: { e: { f: 'x' } } } } } },
      },
    ]);
    expect(deepCounts.dataTruncated).toBe(0);
    const deepLine = JSON.parse(written[0]!.line) as { dataTruncated?: boolean };
    expect(deepLine.dataTruncated).toBeUndefined();
    expect(written[0]!.line).toContain('<deep>');
  });

  it('按天分批写盘：同天合并一次 appendFileSync，单天失败只把该天 logId 标为 failed，且 ACK 在落盘后触发', () => {
    const dayA = Date.UTC(2026, 8, 10, 12);
    const dayB = Date.UTC(2026, 8, 11, 12);
    const order: string[] = [];
    onAppend = () => order.push(`write:${written.length}`);
    failWriteFor = (file) => file.includes('2026-09-10');
    const acks: Array<{ writtenLogIds?: string[]; failedLogIds?: string[]; written: number; failedWrite: number }> = [];
    const off = subscribeLogWriteAck((ack) => {
      order.push('ack');
      acks.push(ack.counts);
    });
    try {
      const counts = writeRendererLogs([
        { ts: dayA, level: 'info', scope: 'chat', msg: 'a1', logId: 'a1' },
        { ts: dayB, level: 'info', scope: 'chat', msg: 'b1', logId: 'b1' },
        { ts: dayA, level: 'info', scope: 'chat', msg: 'a2', logId: 'a2' },
        { ts: dayB, level: 'info', scope: 'chat', msg: 'b2', logId: 'b2' },
        { ts: dayB, level: 'info', scope: 'harness.ack', msg: 'flush', data: { token: 'batch-ack' } },
      ]);
      expect(written).toHaveLength(1);
      expect(written[0]!.file).toContain('2026-09-11');
      expect(written[0]!.line.trim().split('\n')).toHaveLength(2);
      expect(order).toEqual(['write:1', 'ack']);
      expect(counts).toMatchObject({ written: 2, failedWrite: 2, writtenLogIds: ['b1', 'b2'], failedLogIds: ['a1', 'a2'] });
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({ written: 2, failedWrite: 2, writtenLogIds: ['b1', 'b2'], failedLogIds: ['a1', 'a2'] });
    } finally {
      off();
    }
  });

  it('主进程 mirror 先于 perf/level 文件门控执行（console 诊断不静默消失）', () => {
    const spyLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    process.env.CS_PERF_LOG = 'off';
    try {
      log.debug('session', 'debug-visible');
      log.info('perf.main', 'perf-visible');
      expect(written).toHaveLength(0);
      expect(spyLog).toHaveBeenCalledTimes(2);
    } finally {
      delete process.env.CS_PERF_LOG;
      spyLog.mockRestore();
    }
  });

  it('app.getPath(userData) 抛错时 writeEntries 不外抛，计入 failedWrite/failedLogIds 并照常发送 harness.ack', () => {
    getPathError = new Error('userData unavailable');
    const acks: Array<{ written: number; failedWrite: number; failedLogIds?: string[] }> = [];
    const off = subscribeLogWriteAck((ack) => acks.push(ack.counts));
    try {
      let counts: ReturnType<typeof writeRendererLogs> | undefined;
      expect(() => {
        counts = writeRendererLogs([
          { ts: Date.now(), level: 'info', scope: 'chat', msg: 'm1', logId: 'id-1' },
          { ts: Date.now(), level: 'warn', scope: 'chat', msg: 'm2', logId: 'id-2' },
          { ts: Date.now(), level: 'info', scope: 'harness.ack', msg: 'flush', data: { token: 'ack-err' } },
        ]);
      }).not.toThrow();
      expect(written).toHaveLength(0);
      expect(counts).toMatchObject({ accepted: 2, written: 0, failedWrite: 2, failedLogIds: ['id-1', 'id-2'] });
      expect(acks).toHaveLength(1);
      expect(acks[0]).toMatchObject({ accepted: 2, written: 0, failedWrite: 2, failedLogIds: ['id-1', 'id-2'] });
    } finally {
      off();
    }
  });
});
