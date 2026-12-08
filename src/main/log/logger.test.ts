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

import { sweepOldShards, writeMobileLogs, writeRendererLogs } from './logger';

describe('桌面日志 — mobile 流', () => {
  beforeEach(() => {
    written.length = 0;
    existingFiles = [];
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

  it('形状校验：非数组 / 缺 scope·msg / 非法 level 一律跳过不崩', () => {
    expect(() => writeMobileLogs(null as never)).not.toThrow();
    writeMobileLogs([
      null as never,
      { ts: 1, level: 'info', msg: 'no-scope' } as never,
      { ts: 1, level: 'info', scope: 's' } as never,
    ]);
    expect(written.length).toBe(0);
  });

  it('脱敏与截断对 mobile 流同样生效（复用的落盘通道）', () => {
    writeMobileLogs([
      { ts: Date.now(), level: 'warn', scope: 'mobile.x', msg: 'm', data: { deviceToken: 'secret-value' } },
    ]);
    const line = written[0]!.line;
    expect(line).toContain('<redacted>');
    expect(line).not.toContain('secret-value');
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
});
