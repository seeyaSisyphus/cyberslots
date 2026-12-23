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

vi.mock('electron', () => ({
  app: { getPath: () => 'C:/tmp/cyberslots-logger-test' },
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
    readdirSync: () => existingFiles,
    unlinkSync: (f: string) => {
      const name = String(f).split(/[/\\]/).pop() ?? '';
      existingFiles = existingFiles.filter((x) => x !== name);
    },
    lstatSync: () => ({ isFile: () => true }),
  };
});

import { setLogRunContext, subscribeLogWriteAck, sweepOldShards, writeMobileLogs, writeRendererLogs } from './logger';

describe('桌面日志 — mobile 流', () => {
  beforeEach(() => {
    written.length = 0;
    existingFiles = [];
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
});
