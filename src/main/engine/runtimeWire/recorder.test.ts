import { describe, expect, it } from 'vitest';

import {
  RuntimeWireRecorder,
  isRuntimeWireRecorderEnabled,
  sanitizeWireValue,
} from './recorder';

function recorder(maxFrames = 10): RuntimeWireRecorder {
  return new RuntimeWireRecorder({ engine: 'omp', maxFrames, now: () => 1_700_000_000_000 });
}

describe('RuntimeWireRecorder · 开关', () => {
  it('默认关：没有 CS_WIRE_RUNTIME 或非法值都不开', () => {
    expect(isRuntimeWireRecorderEnabled({})).toBe(false);
    expect(isRuntimeWireRecorderEnabled({ CS_WIRE_RUNTIME: '0' })).toBe(false);
    expect(isRuntimeWireRecorderEnabled({ CS_WIRE_RUNTIME: 'yes' })).toBe(false);
  });

  it('显式 1 / true（大小写不敏感）才开', () => {
    expect(isRuntimeWireRecorderEnabled({ CS_WIRE_RUNTIME: '1' })).toBe(true);
    expect(isRuntimeWireRecorderEnabled({ CS_WIRE_RUNTIME: ' TRUE ' })).toBe(true);
  });
});

describe('RuntimeWireRecorder · 脱敏', () => {
  it('正文类键一律 <text:length=N>：内存里不留提示词/命令原文', () => {
    const sanitized = sanitizeWireValue({
      type: 'prompt',
      method: 'turn/start',
      message: 'SECRET_PROMPT_TEXT',
      command: 'curl -H "Authorization: Bearer TOPSECRET"',
      nested: { text: 'ANOTHER_SECRET', prompt: 'x' },
    }) as Record<string, unknown>;
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain('SECRET_PROMPT_TEXT');
    expect(serialized).not.toContain('TOPSECRET');
    expect(serialized).not.toContain('ANOTHER_SECRET');
    expect(sanitized.message).toBe('<text:length=18>');
    expect(sanitized.command).toMatch(/^<text:length=\d+>$/);
    expect((sanitized.nested as Record<string, unknown>).text).toBe('<text:length=14>');
    // 结构键保留：排障看的是帧类型与 id，不是正文
    expect(sanitized.type).toBe('prompt');
    expect(sanitized.method).toBe('turn/start');
  });

  it('敏感键一律 <redacted>：token / cookie / apiKey 类字段不长不短也遮', () => {
    const sanitized = sanitizeWireValue({
      token: 'sk-short',
      apiKey: 'k',
      authorization: 'Bearer x',
      cookie: 'sid=1',
      nested: { accessToken: 'abc' },
    }) as Record<string, unknown>;
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain('sk-short');
    expect(serialized).not.toContain('Bearer x');
    expect(serialized).not.toContain('sid=1');
    expect(serialized).not.toContain('abc');
    expect(sanitized.token).toBe('<redacted>');
    expect(sanitized.cookie).toBe('<redacted>');
    expect((sanitized.nested as Record<string, unknown>).accessToken).toBe('<redacted>');
  });

  it('路径令牌化：home / cwd 不落盘', () => {
    const sanitized = sanitizeWireValue(
      { file: '/home/alice/project/src/a.ts', note: 'x' },
      { pathTokens: [{ from: '/home/alice', to: '<home>' }] },
    ) as Record<string, unknown>;
    expect(JSON.stringify(sanitized)).not.toContain('/home/alice');
    expect(sanitized.file).toBe('<home>/project/src/a.ts');
  });

  it('超长未知字段兜底占位（防止正文藏在非常规键里）', () => {
    const long = 'x'.repeat(500);
    const sanitized = sanitizeWireValue({ weirdKey: long }) as Record<string, unknown>;
    expect(sanitized.weirdKey).toBe('<text:length=500>');
  });

  it('数字/布尔原样保留（计数与时长才是排障真值）', () => {
    const sanitized = sanitizeWireValue({ count: 3, ok: true, error: undefined }) as Record<string, unknown>;
    expect(sanitized.count).toBe(3);
    expect(sanitized.ok).toBe(true);
    expect('error' in sanitized).toBe(false);
  });
});

describe('RuntimeWireRecorder · 环形缓冲', () => {
  it('超容量丢最旧帧并计数（内存有界）', () => {
    const rec = recorder(3);
    for (let i = 0; i < 5; i += 1) rec.record('rpc', 'in', { type: 'evt', seq: i });
    expect(rec.size).toBe(3);
    expect(rec.dropped).toBe(2);
    expect(rec.snapshot().map((frame) => frame.payload.seq)).toEqual([2, 3, 4]);
  });

  it('record 存的是脱敏副本，改原对象不影响缓冲', () => {
    const rec = recorder();
    const frame = { type: 'prompt', message: 'ORIGINAL' };
    rec.record('rpc', 'out', frame);
    frame.message = 'MUTATED';
    expect(JSON.stringify(rec.snapshot())).not.toContain('MUTATED');
    expect(rec.snapshot()[0]!.payload.message).toBe('<text:length=8>');
  });

  it('snapshot 返回副本：外部改动不会污染内部状态', () => {
    const rec = recorder();
    rec.record('rpc', 'in', { type: 'ready' });
    const snap = rec.snapshot();
    snap[0]!.payload.type = 'tampered';
    expect(rec.snapshot()[0]!.payload.type).toBe('ready');
  });
});

describe('RuntimeWireRecorder · 导出候选夹具', () => {
  it('导出 wire 可逐行回放（首行注释，其余 channel/direction/payload）', () => {
    const rec = recorder();
    rec.record('rpc', 'out', { type: 'prompt', message: 'hello' });
    rec.record('rpc', 'in', { type: 'ready', protocolVersion: 2 });
    const exported = rec.exportFixture({ scenario: 'basic-turn', engineVersion: '18.18.6' });
    const lines = exported.wire.trimEnd().split('\n');
    expect(lines[0]!.startsWith('//')).toBe(true);
    const frames = lines.slice(1).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ channel: 'rpc', direction: 'out' });
    expect(JSON.stringify(frames)).not.toContain('hello');
  });

  it('snapshot 明确标注 runtime-capture，绝不冒充 recorded（认证只认 recorded）', () => {
    const rec = recorder();
    rec.record('rpc', 'in', { type: 'ready' });
    const { snapshot } = rec.exportFixture({ scenario: 'basic-turn' });
    expect(snapshot.source).toBe('runtime-capture');
    expect(snapshot.source).not.toBe('recorded');
    expect(snapshot.engineVersion).toBe('unknown');
  });

  it('没有帧时导出直接报错（不产出空夹具骗过后续流程）', () => {
    expect(() => recorder().exportFixture({ scenario: 'basic-turn' })).toThrow(/没有可导出的帧/);
  });

  it('导出不含未脱敏正文（整体断言）', () => {
    const rec = recorder();
    rec.record('rpc', 'out', { type: 'prompt', message: 'PROMPT_SECRET' });
    const exported = rec.exportFixture({ scenario: 'x' });
    expect(JSON.stringify(exported)).not.toContain('PROMPT_SECRET');
  });
});

describe('RuntimeWireRecorder · 体量预算（omp details.trace 风暴事故）', () => {
  /** 事故帧形态：`details.trace.units[]` 每次 fork 追加一条，下一帧全量重发。 */
  function traceFrame(events: number): Record<string, unknown> {
    return {
      type: 'tool_execution_update',
      toolCallId: 'call_1',
      toolName: 'bash',
      partialResult: {
        content: [{ type: 'text', text: 'syntax ok' }],
        details: {
          trace: {
            v: 1,
            seq: events,
            units: Array.from({ length: events }, (_, i) => ({
              at: i,
              line: i,
              bytes: 17,
              argv: ['ps', '-o', 'ppid=', '-p', String(1000 + i)],
              nodes: [{ k: 'pipeline', lo: 0, hi: 0, state: 'ok' }],
            })),
          },
        },
      },
    };
  }

  it('诊断长数组只留头部样本 + 总数占位（16000 次 fork 不再全量展开）', () => {
    const sanitized = sanitizeWireValue(traceFrame(16000)) as Record<string, unknown>;
    const units = (
      ((sanitized.partialResult as Record<string, unknown>).details as Record<string, unknown>)
        .trace as Record<string, unknown>
    ).units as unknown[];
    expect(units).toHaveLength(33);
    expect(units.at(-1)).toBe('<array-truncated:total=16000>');
    expect(units[0]).toMatchObject({ at: 0, bytes: 17 });
    // 脱敏后体量从 MB 级降到 KB 级
    expect(JSON.stringify(sanitized).length).toBeLessThan(64 * 1024);
  });

  it('超宽对象保留键数上限并记录被裁键数', () => {
    const wide = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`k${i}`, i]));
    const sanitized = sanitizeWireValue(wide) as Record<string, unknown>;
    expect(Object.keys(sanitized)).toHaveLength(65);
    expect(sanitized['<object-truncated>']).toBe(136);
    expect(sanitized.k0).toBe(0);
  });

  it('节点预算耗尽即停止深入（占位符而非无限递归）', () => {
    const deepWide = Array.from({ length: 32 }, () => Object.fromEntries(
      Array.from({ length: 64 }, (_, i) => [`k${i}`, { nested: [1, 2, 3, 4, 5] }]),
    ));
    const sanitized = sanitizeWireValue({ payload: deepWide });
    expect(JSON.stringify(sanitized)).toContain('<node-budget-exhausted>');
  });

  it('单帧超字节上限换成摘要帧：类型/工具标识与原始体量留痕', () => {
    // 长字符串会被脱敏占位，真正撑大体量的是诊断结构（数字/短键数组），用事故同形态构造。
    const rec = new RuntimeWireRecorder({ engine: 'omp', maxFrameBytes: 256 });
    rec.record('rpc', 'in', {
      type: 'tool_execution_end',
      toolCallId: 'call_9',
      toolName: 'bash',
      units: Array.from({ length: 32 }, (_, i) => ({ argv: ['ps', '-o', 'ppid='], seq: i })),
    });
    const frame = rec.snapshot()[0]!;
    expect(frame.payload.type).toBe('tool_execution_end');
    expect(frame.payload.toolCallId).toBe('call_9');
    expect(typeof frame.payload['<frame-truncated-bytes>']).toBe('number');
    expect(rec.bufferedBytes).toBeLessThan(256);
  });

  it('总字节预算触发淘汰：缓冲有界、丢弃计数、至少保留最新帧', () => {
    const rec = new RuntimeWireRecorder({ engine: 'omp', maxFrames: 2000, maxBytes: 4096 });
    for (let i = 0; i < 50; i += 1) rec.record('rpc', 'in', { type: 'evt', seq: i, pad: 'y'.repeat(150) });
    expect(rec.bufferedBytes).toBeLessThanOrEqual(4096);
    expect(rec.dropped).toBeGreaterThan(0);
    expect(rec.size).toBeGreaterThan(0);
    expect(rec.snapshot().at(-1)!.payload.seq).toBe(49);
  });

  it('事故强度回放：200 帧累积 trace 后缓冲与导出体积仍有界', () => {
    const rec = new RuntimeWireRecorder({ engine: 'omp' });
    for (let i = 1; i <= 200; i += 1) rec.record('rpc', 'in', traceFrame(i * 100));
    expect(rec.bufferedBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
    const exported = rec.exportFixture({ scenario: 'trace-storm' });
    expect(exported.wire.length).toBeLessThanOrEqual(8 * 1024 * 1024);
    expect(JSON.parse(exported.wire.split('\n')[1]!).payload.type).toBe('tool_execution_update');
  });
});

describe('RuntimeWireRecorder · 采集失败不拖主链路', () => {
  it('record 遇到不可序列化值不抛错（getter 抛异常时静默丢弃）', () => {
    const rec = recorder();
    const hostile: Record<string, unknown> = {
      type: 'x',
      get boom(): string {
        throw new Error('getter exploded');
      },
    };
    expect(() => rec.record('rpc', 'in', hostile)).not.toThrow();
    // 抛错发生在脱敏遍历里时，整帧丢弃而不是留下半帧。
    expect(rec.size).toBe(0);
  });
});
