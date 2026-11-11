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

describe('RuntimeWireRecorder · 采集失败不拖主链路', () => {
  it('record 遇到不可序列化值不抛错（getter 抛异常时静默丢弃）', () => {
    const rec = recorder();
    const hostile = {
      type: 'x',
      get boom(): string {
        throw new Error('getter exploded');
      },
    } as unknown as Record<string, unknown>;
    expect(() => rec.record('rpc', 'in', hostile)).not.toThrow();
    // 抛错发生在脱敏遍历里时，整帧丢弃而不是留下半帧。
    expect(rec.size).toBe(0);
  });
});
