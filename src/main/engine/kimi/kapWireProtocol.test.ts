/**
 * Kap wire 代际选路单测 —— 契约 505。
 *
 * 三层自证：服务端自报（`/meta` 的 major.minor）→ 握手能力（`server_hello.max_event_buffer_size`
 * 是否存在）→ 入站帧自证（`transcript.*` / `interaction` / legacy 事件）。`unknown` 是显式
 * 未决态：没探测到不等于旧版本，不得静默发 legacy 订阅；pre-release 的完整 semver 也不参与
 * 大小比较（2.4.1-canary 不得被降级成 2.3）。
 */
import { describe, expect, it } from 'vitest';

import {
  applyInboundEvidence,
  buildLegacySubscribe,
  buildSubscribeV2,
  clampTranscriptSince,
  isInteractionFrame,
  isTranscriptFrame,
  parseMajorMinor,
  parseVersionParts,
  selectKapWire,
  type KapHello,
  type KapServerMeta,
  type KapWireProfile,
} from './kapWireProtocol';

function meta(serverVersion?: string, extra: Partial<KapServerMeta> = {}): KapServerMeta {
  return { serverVersion, capabilities: {}, fetchedAt: 1_700_000_000_000, ...extra };
}

/** 不带 buffer 的 hello = 2.5-only 线；带 buffer = legacy subscribe 仍可用。 */
function hello(maxEventBufferSize?: number): KapHello {
  return maxEventBufferSize === undefined
    ? { protocolVersion: 2 }
    : { protocolVersion: 2, maxEventBufferSize };
}

function profile(over: Partial<KapWireProfile> = {}): KapWireProfile {
  return { transport: 'unknown', source: 'meta', gen: 1, ...over };
}

const TRANSCRIPT_RESET_FRAME: Record<string, unknown> = {
  type: 'transcript.reset',
  session_id: 'session_1',
  timestamp: '2026-10-30T00:00:00.000Z',
  payload: {
    type: 'transcript.reset',
    agent_id: 'main',
    snapshot: { items: [], hasMoreOlder: true },
    seq: 21,
  },
};

const TRANSCRIPT_OPS_FRAME: Record<string, unknown> = {
  type: 'transcript.ops',
  session_id: 'session_1',
  payload: { type: 'transcript.ops', agent_id: 'agent_child', ops: [], seq: 12 },
};

const INTERACTION_PENDING_FRAME: Record<string, unknown> = {
  type: 'interaction',
  session_id: 'session_1',
  agent_id: 'main',
  interaction_id: 'int_approval_1',
  status: 'pending',
  kind: 'approval',
  request: { tool_name: 'Bash', action: 'Run command' },
};

const INTERACTION_ENDED_FRAME: Record<string, unknown> = {
  type: 'interaction',
  session_id: 'session_1',
  interaction_id: 'int_question_1',
  status: 'ended',
  outcome: 'answered',
  kind: 'question',
  request: { questions: [] },
};

describe('parseVersionParts / parseMajorMinor', () => {
  it('只拆数字段与预发布标记，不把 canary 当成可比较的 semver', () => {
    expect(parseVersionParts('2.4.1')).toEqual({ major: 2, minor: 4, patch: 1, prerelease: false });
    expect(parseVersionParts(' 2.4.1 ')).toEqual({ major: 2, minor: 4, patch: 1, prerelease: false });
    expect(parseVersionParts('2.4.1-canary.20261030040529-bd0d4de')).toEqual({
      major: 2,
      minor: 4,
      patch: 1,
      prerelease: true,
    });
    expect(parseVersionParts('2.5.0-canary.20261030040529-bd0d4de')).toEqual({
      major: 2,
      minor: 5,
      patch: 0,
      prerelease: true,
    });
    // build metadata 不是预发布标记。
    expect(parseVersionParts('2.4.1+build.7')?.prerelease).toBe(false);
  });

  it('不可解析输入返回 undefined（绝不猜成 2.3）', () => {
    for (const version of [undefined, '', '   ', 'canary', '2.x.1', '2.4.1.2', 'v']) {
      expect(parseVersionParts(version)).toBeUndefined();
    }
    expect(parseMajorMinor(undefined)).toBeUndefined();
    expect(parseMajorMinor('canary')).toBeUndefined();
  });

  it('parseMajorMinor 取前两段，预发布不改变 major.minor', () => {
    expect(parseMajorMinor('2.4.1-canary')).toEqual({ major: 2, minor: 4 });
    expect(parseMajorMinor('2.5.0-canary.20261030040529-bd0d4de')).toEqual({ major: 2, minor: 5 });
  });
});

describe('selectKapWire 版本矩阵（I1）', () => {
  it('2.3.3 → legacy/legacy/interaction legacy', () => {
    const wire = selectKapWire({ meta: meta('2.3.3'), hello: hello(1000), gen: 7 });
    expect(wire).toMatchObject({
      transport: 'legacy',
      events: 'legacy',
      interaction: 'legacy',
      source: 'meta',
      majorMinor: { major: 2, minor: 3 },
      gen: 7,
      serverVersion: '2.3.3',
    });
    expect(wire.degraded).toBeUndefined();
  });

  it('2.4.1 stable + hello 有 buffer 仍走 v2（buffer 只说明 legacy 可用）', () => {
    const wire = selectKapWire({ meta: meta('2.4.1'), hello: hello(1000), gen: 1 });
    expect(wire).toMatchObject({
      transport: 'v2',
      events: 'transcript',
      interaction: 'interaction',
      source: 'meta',
      majorMinor: { major: 2, minor: 4 },
    });
    expect(wire.degraded).toBeUndefined();
  });

  it('2.4.1-canary 不因预发布被降级成 legacy', () => {
    const wire = selectKapWire({ meta: meta('2.4.1-canary.20261030040529-bd0d4de'), hello: hello(1000), gen: 1 });
    expect(wire.events).toBe('transcript');
    expect(wire.transport).toBe('v2');
    expect(wire.degraded).toBeUndefined();
  });

  it('2.5-canary 与未来 3.x 都按 v2 尝试，不静默退回 legacy', () => {
    for (const version of ['2.5.0-canary.20261030040529-bd0d4de', '2.5.0', '3.0.0']) {
      const wire = selectKapWire({ meta: meta(version), hello: hello(1000), gen: 1 });
      expect(wire.events).toBe('transcript');
      expect(wire.transport).toBe('v2');
    }
    expect(selectKapWire({ meta: meta('3.0.0'), gen: 1 }).majorMinor).toEqual({ major: 3, minor: 0 });
  });

  it('hello 未到时 2.4+ 是 unknown 等握手，不是 legacy', () => {
    const wire = selectKapWire({ meta: meta('2.4.1'), gen: 2 });
    expect(wire).toMatchObject({ transport: 'unknown', events: 'transcript', interaction: 'interaction', source: 'meta' });
  });

  it('exact 2.4.0 是 probe gate：有 buffer 时保持未决，绝不订阅 legacy', () => {
    const wire = selectKapWire({ meta: meta('2.4.0'), hello: hello(1000), gen: 3 });
    expect(wire).toMatchObject({
      transport: 'unknown',
      events: 'transcript',
      interaction: 'interaction',
      source: 'meta',
      degraded: '2.4.0-legacy',
      majorMinor: { major: 2, minor: 4 },
    });
  });

  it('exact 2.4.0 + hello 无 buffer：只剩 v2 一条路', () => {
    const wire = selectKapWire({ meta: meta('2.4.0'), hello: hello(), gen: 3 });
    expect(wire).toMatchObject({ transport: 'v2', events: 'transcript', degraded: '2.4.0-legacy' });
  });

  it('exact 2.4.0 + hello 未到：不预设任何可订阅传输', () => {
    const wire = selectKapWire({ meta: meta('2.4.0'), gen: 3 });
    expect(wire.transport).toBe('unknown');
    expect(wire.events).toBe('transcript');
  });
});

describe('selectKapWire 元数据失败 / hello 有界兼容（I2）', () => {
  it('meta 缺失 + hello 有 buffer：legacy 引导但不是 2.3 结论', () => {
    const wire = selectKapWire({ hello: hello(1000), gen: 9 });
    expect(wire).toMatchObject({
      transport: 'legacy',
      events: 'legacy',
      source: 'bootstrap',
      degraded: 'meta-unknown-legacy',
      gen: 9,
    });
    expect(wire.serverVersion).toBeUndefined();
    expect(wire.majorMinor).toBeUndefined();
    expect(wire.interaction).toBeUndefined();
  });

  it('meta 探测失败（timeout/http/401/bad-json）与缺失同径，不写成 2.3', () => {
    for (const failure of ['timeout', 'http', 'unauthorized', 'bad-json'] as const) {
      const wire = selectKapWire({
        meta: meta('2.3.3', { failure, httpStatus: failure === 'unauthorized' ? 401 : undefined }),
        hello: hello(1000),
        gen: 1,
      });
      expect(wire.serverVersion).toBeUndefined();
      expect(wire.majorMinor).toBeUndefined();
      expect(wire.events).toBe('legacy');
      expect(wire.source).toBe('bootstrap');
    }
  });

  it('meta 版本不可解析时同样走 hello 引导，不猜成 2.3', () => {
    const withBuffer = selectKapWire({ meta: meta('nightly-build'), hello: hello(1000), gen: 2 });
    expect(withBuffer.serverVersion).toBeUndefined();
    expect(withBuffer.source).toBe('bootstrap');
    expect(withBuffer.events).toBe('legacy');
    const noBuffer = selectKapWire({ meta: meta('nightly-build'), hello: hello(), gen: 2 });
    expect(noBuffer.events).toBe('transcript');
    expect(noBuffer.transport).toBe('v2');
  });

  it('meta 缺失 + hello 无 buffer：直 v2，interaction 轴保持未定', () => {
    const wire = selectKapWire({ hello: hello(), gen: 4 });
    expect(wire).toMatchObject({ transport: 'v2', events: 'transcript', source: 'hello', gen: 4 });
    expect(wire.interaction).toBeUndefined();
    expect(wire.serverVersion).toBeUndefined();
  });

  it('meta 缺失 + hello 未到：unknown 是显式未决态，不发任何订阅', () => {
    const wire = selectKapWire({ gen: 4 });
    expect(wire).toMatchObject({ transport: 'unknown', source: 'meta', gen: 4 });
    expect(wire.events).toBeUndefined();
    expect(wire.interaction).toBeUndefined();
    expect(wire.serverVersion).toBeUndefined();
  });

  it('server_hello.protocol_version 不参与选路', () => {
    const wire = selectKapWire({
      meta: meta('2.4.1'),
      hello: { protocolVersion: 99, maxEventBufferSize: 1000 },
      gen: 1,
    });
    expect(wire.events).toBe('transcript');
    expect(wire.transport).toBe('v2');
  });
});

describe('selectKapWire legacy 回退门槛（§3.5）', () => {
  it('同代次 + 2.4.1 + hello 有 buffer：强制 legacy，interaction 仍 interaction', () => {
    const wire = selectKapWire({
      meta: meta('2.4.1'),
      hello: hello(1000),
      gen: 5,
      legacyFallbackGen: 5,
    });
    expect(wire).toMatchObject({
      transport: 'legacy',
      events: 'legacy',
      interaction: 'interaction',
      source: 'fallback',
      degraded: '2.4.1-v2-rejected',
    });
  });

  it('不同代次不触发回退', () => {
    const wire = selectKapWire({
      meta: meta('2.4.1'),
      hello: hello(1000),
      gen: 6,
      legacyFallbackGen: 5,
    });
    expect(wire.events).toBe('transcript');
    expect(wire.transport).toBe('v2');
    expect(wire.source).toBe('meta');
  });

  it('hello 无 buffer 时不允许回退：显式 transport-unknown，而不是静默 legacy', () => {
    const wire = selectKapWire({
      meta: meta('2.4.1'),
      hello: hello(),
      gen: 5,
      legacyFallbackGen: 5,
    });
    expect(wire.transport).toBe('unknown');
    expect(wire.events).toBeUndefined();
    expect(wire.source).toBe('fallback');
    expect(wire.degraded).toBe('transport-unknown');
  });

  it('2.4.0 probe 失败的回退保留 2.4.0-legacy 标记', () => {
    const wire = selectKapWire({
      meta: meta('2.4.0'),
      hello: hello(1000),
      gen: 5,
      legacyFallbackGen: 5,
    });
    expect(wire).toMatchObject({ transport: 'legacy', events: 'legacy', degraded: '2.4.0-legacy' });
  });

  it('2.5+ 永不回退 legacy（ack 失败只能重试 subscribe_v2）', () => {
    const wire = selectKapWire({
      meta: meta('2.5.0'),
      hello: hello(1000),
      gen: 5,
      legacyFallbackGen: 5,
    });
    expect(wire.events).toBe('transcript');
    expect(wire.transport).toBe('v2');
    expect(wire.source).toBe('meta');
  });

  it('2.3.3 本身就是 legacy，不会被标成 degraded fallback', () => {
    const wire = selectKapWire({
      meta: meta('2.3.3'),
      hello: hello(1000),
      gen: 5,
      legacyFallbackGen: 5,
    });
    expect(wire).toMatchObject({ transport: 'legacy', events: 'legacy', source: 'meta' });
    expect(wire.degraded).toBeUndefined();
  });
});

describe('applyInboundEvidence 帧自证（只升不降）', () => {
  it('transcript.reset/ops 升级 events 轴与 transport，且不改入参', () => {
    const before = profile();
    const after = applyInboundEvidence(before, { type: 'transcript.ops', session_id: 'session_1' });
    expect(after).toMatchObject({ transport: 'v2', events: 'transcript', source: 'frame' });
    expect(before.transport).toBe('unknown');
    expect(before.events).toBeUndefined();
  });

  it('legacy 选路收到 transcript 帧也升级（帧证据优先于版本推断）', () => {
    const legacy = profile({ transport: 'legacy', events: 'legacy', interaction: 'legacy', source: 'meta' });
    const after = applyInboundEvidence(legacy, { type: 'transcript.reset' });
    expect(after).toMatchObject({ transport: 'v2', events: 'transcript', source: 'frame' });
    expect(after.degraded).toBeUndefined();
  });

  it('interaction 帧只升级 interaction 轴，不伪造 transcript 证据', () => {
    const bootstrap = profile({
      transport: 'legacy',
      events: 'legacy',
      source: 'bootstrap',
      degraded: 'meta-unknown-legacy',
    });
    const after = applyInboundEvidence(bootstrap, {
      type: 'interaction',
      session_id: 'session_1',
      kind: 'approval',
    });
    expect(after).toMatchObject({
      transport: 'legacy',
      events: 'legacy',
      interaction: 'interaction',
      source: 'frame',
      degraded: 'meta-unknown-legacy',
    });
  });

  it('interaction 轴未定或 legacy 时，旧 approval/question 事件定轴为 legacy', () => {
    const unknown = profile();
    expect(applyInboundEvidence(unknown, { type: 'event.approval.requested' })).toMatchObject({
      interaction: 'legacy',
      source: 'frame',
    });
    const alreadyLegacy = profile({ interaction: 'legacy' });
    expect(applyInboundEvidence(alreadyLegacy, { type: 'event.question.requested' }).interaction).toBe('legacy');
  });

  it('已见扁平 interaction 后，旧 approval/question 事件不得降级', () => {
    const flat = profile({ interaction: 'interaction' });
    for (const type of ['event.approval.requested', 'event.question.requested']) {
      const after = applyInboundEvidence(flat, { type });
      expect(after.interaction).toBe('interaction');
    }
  });

  it('transcript 已定后 legacy agent 事件（即使带 seq）不构成降级证据', () => {
    const v2 = profile({ transport: 'v2', events: 'transcript', interaction: 'interaction' });
    for (const type of ['turn.started', 'assistant.delta', 'agent.status.updated']) {
      const after = applyInboundEvidence(v2, { type, session_id: 'session_1' });
      expect(after.events).toBe('transcript');
      expect(after.transport).toBe('v2');
    }
  });

  it('transcript 帧不推断 interaction 轴', () => {
    const after = applyInboundEvidence(profile(), { type: 'transcript.reset' });
    expect(after.interaction).toBeUndefined();
  });
});

describe('buildSubscribeV2 / clampTranscriptSince（I3 + 未来 seq）', () => {
  it('transcript 固定通配 delta，watermark 只发具体 agentId 且 >0', () => {
    const frame = buildSubscribeV2(
      'session_1',
      { main: 12, agent_child: 4, zero: 0, negative: -3, nan: Number.NaN, '*': 99 },
      'req_1',
    );
    expect(frame.type).toBe('subscribe_v2');
    expect(frame.id).toBe('req_1');
    expect(frame.payload.session_id).toBe('session_1');
    expect(frame.payload.transcript).toEqual({ '*': 'delta' });
    expect(frame.payload.transcript_since).toEqual({ main: 12, agent_child: 4 });
    expect(Object.keys(frame.payload.transcript)).toEqual(['*']);
  });

  it('空 watermark 时不建 transcript_since 键（0 帧 catch-up 也要能发）', () => {
    const frame = buildSubscribeV2('session_1', { main: 0, '*': 7 }, 'req_2');
    expect('transcript_since' in frame.payload).toBe(false);
  });

  it('clampTranscriptSince 把未来 seq 夹到 lastSeen', () => {
    expect(clampTranscriptSince({ main: 50, agent_child: 8 }, { main: 20, agent_child: 99 })).toEqual({
      main: 20,
      agent_child: 8,
    });
    expect(clampTranscriptSince({ main: 50 }, { main: 0 })).toEqual({});
    expect(clampTranscriptSince({ main: 50 }, { main: Number.NaN })).toEqual({ main: 50 });
  });

  it('clampTranscriptSince 过滤通配、非正、非有限与空 agentId，并取整', () => {
    expect(
      clampTranscriptSince({
        main: 5.9,
        zero: 0.8,
        negative: -1,
        nan: Number.NaN,
        infinity: Number.POSITIVE_INFINITY,
        '': 9,
        '*': 7,
      }),
    ).toEqual({ main: 5 });
  });
});

describe('buildLegacySubscribe 与旧 payload 等形', () => {
  it('带 cursor 的 JSON 字节与旧 subscribe 帧一致', () => {
    const frame = buildLegacySubscribe('session_1', { seq: 3, epoch: 'ep_1' }, 'req_1');
    expect(JSON.stringify(frame)).toBe(
      '{"type":"subscribe","id":"req_1","payload":{"session_ids":["session_1"],"cursors":{"session_1":{"seq":3,"epoch":"ep_1"}}}}',
    );
  });

  it('无 cursor（lastSeq=0）时不带 cursors，JSON 字节与旧帧一致', () => {
    const frame = buildLegacySubscribe('session_1', undefined, 'req_2');
    expect(JSON.stringify(frame)).toBe(
      '{"type":"subscribe","id":"req_2","payload":{"session_ids":["session_1"]}}',
    );
  });

  it('cursor 无 epoch 时按旧序列化省略该键', () => {
    const frame = buildLegacySubscribe('session_1', { seq: 3 }, 'req_3');
    expect(JSON.stringify(frame)).toBe(
      '{"type":"subscribe","id":"req_3","payload":{"session_ids":["session_1"],"cursors":{"session_1":{"seq":3}}}}',
    );
    expect(frame.payload.cursors).toEqual({ session_1: { seq: 3 } });
  });
});

describe('isTranscriptFrame / isInteractionFrame 帧自证守卫', () => {
  it('识别真实的 transcript.reset / transcript.ops 信封', () => {
    expect(isTranscriptFrame(TRANSCRIPT_RESET_FRAME)).toBe(true);
    expect(isTranscriptFrame(TRANSCRIPT_OPS_FRAME)).toBe(true);
    expect(isTranscriptFrame(INTERACTION_PENDING_FRAME)).toBe(false);
    expect(isTranscriptFrame({ type: 'transcript.ops' })).toBe(false);
    expect(isTranscriptFrame({ type: 'assistant.delta', payload: {} })).toBe(false);
  });

  it('transcript 帧缺 agent_id / snapshot / ops 时拒绝', () => {
    expect(
      isTranscriptFrame({ type: 'transcript.reset', payload: { type: 'transcript.reset', snapshot: {} } }),
    ).toBe(false);
    expect(
      isTranscriptFrame({ type: 'transcript.ops', payload: { type: 'transcript.ops', agent_id: 'main' } }),
    ).toBe(false);
  });

  it('识别扁平 interaction pending/ended 帧（无 payload、无 seq）', () => {
    expect(isInteractionFrame(INTERACTION_PENDING_FRAME)).toBe(true);
    expect(isInteractionFrame(INTERACTION_ENDED_FRAME)).toBe(true);
    expect(isInteractionFrame(TRANSCRIPT_RESET_FRAME)).toBe(false);
    expect(isInteractionFrame({ type: 'interaction' })).toBe(false);
  });

  it('interaction 帧缺身份/状态/kind 或 pending 缺 request 时拒绝', () => {
    expect(
      isInteractionFrame({ type: 'interaction', interaction_id: 'i', status: 'pending', kind: 'approval' }),
    ).toBe(false);
    expect(
      isInteractionFrame({ type: 'interaction', interaction_id: 'i', status: 'weird', kind: 'approval', request: {} }),
    ).toBe(false);
    expect(
      isInteractionFrame({ type: 'interaction', interaction_id: 'i', status: 'pending', kind: 'other', request: {} }),
    ).toBe(false);
    expect(isInteractionFrame({ type: 'interaction', interaction_id: '', status: 'ended', kind: 'approval' })).toBe(
      false,
    );
  });

  it('ended interaction 帧允许不带 request（只用于收卡）', () => {
    expect(
      isInteractionFrame({ type: 'interaction', interaction_id: 'i', status: 'ended', kind: 'approval' }),
    ).toBe(true);
  });
});
