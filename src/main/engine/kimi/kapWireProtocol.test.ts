/**
 * Kap wire 选路单测 —— kimi-code 2.5.0 基准（契约 505）。
 *
 * 2.5.0 起只保留 v2：`/meta.server_version` 低于 2.5.0 → unsupported；
 * 版本缺失/失败时 `unknown` 是显式未决态，不得猜测旧版本或退回 legacy。
 * 2.5 的 `server_hello` 不再带 `max_event_buffer_size`；带 buffer 只说明对端旧。
 */
import { describe, expect, it } from 'vitest';

import {
  applyInboundEvidence,
  buildSubscribeV2,
  clampTranscriptSince,
  decideV2Ack,
  isInteractionFrame,
  isTranscriptFrame,
  nextWireGen,
  parseMajorMinor,
  parseServerHello,
  parseVersionParts,
  selectKapWire,
  type KapHello,
  type KapServerMeta,
  type KapWireProfile,
} from './kapWireProtocol';

function meta(serverVersion?: string, extra: Partial<KapServerMeta> = {}): KapServerMeta {
  return { serverVersion, capabilities: {}, fetchedAt: 1_700_000_000_000, ...extra };
}

const hello25: KapHello = { protocolVersion: 2 };
const hello24: KapHello = { protocolVersion: 2, maxEventBufferSize: 1000 };

describe('版本解析（只比 major.minor）', () => {
  it('2.5.0 / 2.5.0-canary / 2.6 / 3.0 均解析成功', () => {
    expect(parseMajorMinor('2.5.0')).toEqual({ major: 2, minor: 5 });
    expect(parseMajorMinor('2.5.0-canary.20261030040529')).toEqual({ major: 2, minor: 5 });
    expect(parseMajorMinor('2.6.1')).toEqual({ major: 2, minor: 6 });
    expect(parseMajorMinor('3.0.0')).toEqual({ major: 3, minor: 0 });
  });

  it('非法/空版本返回 undefined；patch 缺省为 0', () => {
    expect(parseVersionParts(undefined)).toBeUndefined();
    expect(parseVersionParts('')).toBeUndefined();
    expect(parseVersionParts('not-a-version')).toBeUndefined();
    expect(parseVersionParts('2.5')).toMatchObject({ major: 2, minor: 5, patch: 0 });
  });
});

describe('selectKapWire：2.5.0 基准', () => {
  it('meta 2.5 + hello → v2/transcript/interaction', () => {
    const wire = selectKapWire({ meta: meta('2.5.0'), hello: hello25, gen: 3 });
    expect(wire).toMatchObject({
      transport: 'v2',
      events: 'transcript',
      interaction: 'interaction',
      source: 'meta',
      gen: 3,
      serverVersion: '2.5.0',
    });
  });

  it('meta 2.5 但 hello 未到 → unknown（等 hello，不提前订阅）', () => {
    const wire = selectKapWire({ meta: meta('2.5.0'), gen: 3 });
    expect(wire.transport).toBe('unknown');
    expect(wire.events).toBeUndefined();
    expect(wire.interaction).toBeUndefined();
  });

  it('meta 2.4.x → unsupported（即使 hello 仍带 legacy buffer）', () => {
    const wire = selectKapWire({ meta: meta('2.4.1'), hello: hello24, gen: 3 });
    expect(wire.transport).toBe('unsupported');
    expect(wire.serverVersion).toBe('2.4.1');
    expect(wire.events).toBeUndefined();
  });

  it('meta 2.5 + 旧式 hello buffer 仍按 v2（buffer 只作旧 server 诊断）', () => {
    const wire = selectKapWire({ meta: meta('2.5.0'), hello: hello24, gen: 3 });
    expect(wire.transport).toBe('v2');
  });

  it('meta 失败 + hello 无 buffer → v2（2.5 握手形态）', () => {
    const wire = selectKapWire({ meta: meta(undefined, { failure: 'timeout' }), hello: hello25, gen: 3 });
    expect(wire).toMatchObject({ transport: 'v2', events: 'transcript', interaction: 'interaction', source: 'hello' });
  });

  it('meta 失败 + hello 带 buffer → unsupported（2.4 专有信号）', () => {
    const wire = selectKapWire({ meta: meta(undefined, { failure: 'timeout' }), hello: hello24, gen: 3 });
    expect(wire.transport).toBe('unsupported');
    expect(wire.events).toBeUndefined();
  });

  it('meta/hello 都没有 → unknown', () => {
    const wire = selectKapWire({ gen: 1 });
    expect(wire.transport).toBe('unknown');
    expect(wire.source).toBe('meta');
  });
});

describe('applyInboundEvidence：只升不降', () => {
  const unknown: KapWireProfile = { transport: 'unknown', source: 'meta', gen: 1 };

  it('interaction 帧把 unknown 升到 interaction', () => {
    const next = applyInboundEvidence(unknown, { type: 'interaction', kind: 'approval' });
    expect(next.interaction).toBe('interaction');
    expect(next.source).toBe('frame');
  });

  it('transcript.reset 把 unknown 升到 v2/transcript/interaction', () => {
    const next = applyInboundEvidence(unknown, { type: 'transcript.reset' });
    expect(next).toMatchObject({ transport: 'v2', events: 'transcript', interaction: 'interaction' });
  });

  it('legacy 事件不构成降级证据', () => {
    expect(applyInboundEvidence(unknown, { type: 'turn.started' })).toBe(unknown);
    expect(applyInboundEvidence(unknown, { type: 'event.approval.requested' })).toBe(unknown);
  });

  it('已是 v2 时重复帧不改变对象', () => {
    const v2: KapWireProfile = { transport: 'v2', events: 'transcript', interaction: 'interaction', source: 'meta', gen: 2 };
    expect(applyInboundEvidence(v2, { type: 'transcript.ops' })).toBe(v2);
    expect(applyInboundEvidence(v2, { type: 'interaction', kind: 'question' })).toBe(v2);
  });
});

describe('buildSubscribeV2 / watermark clamp', () => {
  it('出站 transcript 固定通配 delta，transcript_since 只带具体 agentId', () => {
    const frame = buildSubscribeV2('sess-1', { main: 12, 'sub-1': 4 }, 'req-1');
    expect(frame).toEqual({
      type: 'subscribe_v2',
      id: 'req-1',
      payload: {
        session_id: 'sess-1',
        transcript: { '*': 'delta' },
        transcript_since: { main: 12, 'sub-1': 4 },
      },
    });
  });

  it('过滤通配符/0/负数/非有限值；lastSeen 取 min 并向下取整', () => {
    expect(
      clampTranscriptSince({ '*': 9, main: 12, child: 0, bad: -1, nan: Number.NaN }, { main: 8 }),
    ).toEqual({ main: 8 });
    expect(clampTranscriptSince({ main: 12.9 }, { main: 100 })).toEqual({ main: 12 });
  });

  it('空 watermark 不建 transcript_since 键', () => {
    expect(buildSubscribeV2('s', {}, 'r').payload).toEqual({
      session_id: 's',
      transcript: { '*': 'delta' },
    });
  });
});

describe('decideV2Ack', () => {
  const base = { sessionId: 'sess-1', subscribeRetries: 0, now: 40_000, lastResyncAt: 0 };

  it('accepted → accepted', () => {
    expect(decideV2Ack({ ...base, payload: { accepted: ['sess-1'] } })).toMatchObject({
      action: 'accepted',
      recoverCold: false,
    });
  });

  it('not_found → none + recoverCold', () => {
    expect(decideV2Ack({ ...base, payload: { not_found: ['sess-1'] } })).toMatchObject({
      action: 'none',
      recoverCold: true,
    });
  });

  it('无 accepted/not_found：首次重试，第二次 reject', () => {
    expect(decideV2Ack({ ...base, payload: {} }).action).toBe('retry-subscribe');
    expect(decideV2Ack({ ...base, subscribeRetries: 1, payload: {} }).action).toBe('reject');
  });

  it('resync_required 30s 内只认一次', () => {
    expect(decideV2Ack({ ...base, payload: { accepted: ['sess-1'], resync_required: ['sess-1'] } }).resync).toBe(true);
    expect(
      decideV2Ack({
        ...base,
        now: 20_000,
        lastResyncAt: 10_000,
        payload: { accepted: ['sess-1'], resync_required: ['sess-1'] },
      }).resync,
    ).toBe(false);
  });
});

describe('帧守卫', () => {
  it('transcript.reset/ops 需要 payload.type/agent_id/对应载荷', () => {
    expect(
      isTranscriptFrame({
        type: 'transcript.reset',
        payload: { type: 'transcript.reset', agent_id: 'main', snapshot: {} },
      }),
    ).toBe(true);
    expect(
      isTranscriptFrame({
        type: 'transcript.ops',
        payload: { type: 'transcript.ops', agent_id: 'main', ops: [] },
      }),
    ).toBe(true);
    expect(
      isTranscriptFrame({
        type: 'transcript.ops',
        payload: { type: 'transcript.ops', agent_id: 'main' },
      }),
    ).toBe(false);
    expect(isTranscriptFrame({ type: 'transcript.ops', payload: {} })).toBe(false);
  });

  it('interaction 是扁平帧，pending 必须有 request', () => {
    expect(
      isInteractionFrame({
        type: 'interaction',
        interaction_id: 'int-1',
        status: 'pending',
        kind: 'approval',
        request: { tool_name: 'Shell' },
      }),
    ).toBe(true);
    expect(
      isInteractionFrame({
        type: 'interaction',
        interaction_id: 'int-1',
        status: 'pending',
        kind: 'approval',
      }),
    ).toBe(false);
    expect(
      isInteractionFrame({
        type: 'interaction',
        interaction_id: 'int-1',
        status: 'ended',
        kind: 'question',
      }),
    ).toBe(true);
    expect(isInteractionFrame({ type: 'interaction', interaction_id: 'int-1', status: 'pending', kind: 'other' })).toBe(false);
  });
});

describe('握手/代次纯判定', () => {
  it('parseServerHello 记录 protocol_version 与旧 server 的 buffer 诊断', () => {
    expect(parseServerHello({ payload: { protocol_version: 2 } })).toEqual({ protocolVersion: 2 });
    expect(parseServerHello({ payload: { protocol_version: 2, max_event_buffer_size: 1000 } })).toEqual({
      protocolVersion: 2,
      maxEventBufferSize: 1000,
    });
  });

  it('nextWireGen：首连取 server.gen，端口换代/同端口换进程 +1', () => {
    expect(nextWireGen({ wireGen: -1, serverGen: 4 })).toBe(4);
    expect(nextWireGen({ wireGen: 4, serverGen: 4 })).toBe(4);
    expect(nextWireGen({ wireGen: 4, serverGen: 5 })).toBe(5);
    expect(
      nextWireGen({
        wireGen: 4,
        serverGen: 4,
        prevServerId: 'a',
        metaServerId: 'b',
      }),
    ).toBe(5);
    expect(
      nextWireGen({
        wireGen: 4,
        serverGen: 4,
        prevStartedAt: '2026-10-30T00:00:00.000Z',
        metaStartedAt: '2026-10-30T01:00:00.000Z',
      }),
    ).toBe(5);
  });
});
