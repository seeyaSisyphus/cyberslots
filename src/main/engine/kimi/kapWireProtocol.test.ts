/**
 * Kap wire 选路单测 —— kimi-code 2.6.0 Conversation v1 基准（契约 505）。
 *
 * 2.6.0 起只保留 Conversation v1：`/meta.server_version` 低于 2.6.0 → unsupported；
 * 收到旧服务端 `server_hello` / `code: 40930` → unsupported；版本缺失时 `unknown` 是
 * 显式未决态，首条 Conversation / feed 帧到达后升级到 `v1`。
 */
import { describe, expect, it } from 'vitest';

import {
  buildPong,
  buildSubscribe,
  buildUnsubscribe,
  decideSubscribeResponse,
  isAgentFeedFrame,
  isControlResponseFrame,
  isConversationFrame,
  isInteractionFrame,
  isKap10Version,
  KAP_MIN_VERSION,
  nextWireGen,
  parseMajorMinor,
  parseVersionParts,
  selectKapWire,
  upgradeWireOnConvFrame,
  type KapServerMeta,
  type KapWireProfile,
} from './kapWireProtocol';

function meta(serverVersion?: string, extra: Partial<KapServerMeta> = {}): KapServerMeta {
  return { serverVersion, capabilities: {}, fetchedAt: 1_700_000_000_000, ...extra };
}

describe('版本解析（只比 major.minor）', () => {
  it('2.6.0 / 2.6.2-canary / 3.0 均解析成功', () => {
    expect(parseMajorMinor('2.6.0')).toEqual({ major: 2, minor: 6 });
    expect(parseMajorMinor('2.6.2-canary.20261110040529')).toEqual({ major: 2, minor: 6 });
    expect(parseMajorMinor('3.0.0')).toEqual({ major: 3, minor: 0 });
  });

  it('非法/空版本返回 undefined；patch 缺省为 0', () => {
    expect(parseVersionParts(undefined)).toBeUndefined();
    expect(parseVersionParts('')).toBeUndefined();
    expect(parseVersionParts('not-a-version')).toBeUndefined();
    expect(parseVersionParts('2.6')).toMatchObject({ major: 2, minor: 6, patch: 0 });
  });
});

describe(`selectKapWire：${KAP_MIN_VERSION} Conversation v1 基准`, () => {
  it('meta 2.6.x → v1 / conversation / interaction', () => {
    const wire = selectKapWire({ meta: meta('2.6.2'), gen: 3 });
    expect(wire).toMatchObject({
      transport: 'v1',
      events: 'conversation',
      interaction: 'interaction',
      source: 'meta',
      gen: 3,
      serverVersion: '2.6.2',
      majorMinor: { major: 2, minor: 6 },
    });
  });

  it('meta 2.5.x / 2.4.x → unsupported', () => {
    for (const ver of ['2.5.2', '2.4.1', '1.9.0']) {
      const wire = selectKapWire({ meta: meta(ver), gen: 3 });
      expect(wire.transport).toBe('unsupported');
      expect(wire.serverVersion).toBe(ver);
      expect(wire.events).toBeUndefined();
    }
  });

  it('legacyHello=true（收到 server_hello 或 40930）即使无 meta 也判 unsupported', () => {
    const wire = selectKapWire({
      meta: meta(undefined, { failure: 'timeout' }),
      legacyHello: true,
      gen: 3,
    });
    expect(wire.transport).toBe('unsupported');
    expect(wire.source).toBe('frame');
  });

  it('meta 缺失 / 超时 → unknown（允许发 subscribe，靠首帧或 response 判代）', () => {
    const wire = selectKapWire({ gen: 1 });
    expect(wire.transport).toBe('unknown');
    expect(wire.events).toBe('conversation');
    expect(wire.interaction).toBe('interaction');
    expect(wire.source).toBe('meta');
  });
});

describe('upgradeWireOnConvFrame：unknown 只升不降', () => {
  const unknown: KapWireProfile = {
    transport: 'unknown',
    events: 'conversation',
    interaction: 'interaction',
    source: 'meta',
    gen: 1,
  };

  it('Conversation / feed 帧把 unknown 升到 v1', () => {
    const next = upgradeWireOnConvFrame(unknown);
    expect(next).toMatchObject({
      transport: 'v1',
      events: 'conversation',
      interaction: 'interaction',
      source: 'frame',
      gen: 1,
    });
  });

  it('已是 v1 或 unsupported 时不改变对象', () => {
    const v1: KapWireProfile = {
      transport: 'v1',
      events: 'conversation',
      interaction: 'interaction',
      source: 'meta',
      gen: 2,
    };
    const unsupported: KapWireProfile = { transport: 'unsupported', source: 'frame', gen: 2 };
    expect(upgradeWireOnConvFrame(v1)).toBe(v1);
    expect(upgradeWireOnConvFrame(unsupported)).toBe(unsupported);
  });
});

describe('buildSubscribe / buildUnsubscribe / buildPong', () => {
  it('buildSubscribe：缺省省略 agent_ids，有有效 agentIds 时过滤空串原样带上', () => {
    expect(buildSubscribe('sess-1', 'req-1')).toEqual({
      type: 'subscribe',
      request_id: 'req-1',
      session_id: 'sess-1',
    });
    expect(buildSubscribe('sess-1', 'req-2', ['main', '', 'sub-1'])).toEqual({
      type: 'subscribe',
      request_id: 'req-2',
      session_id: 'sess-1',
      agent_ids: ['main', 'sub-1'],
    });
  });

  it('buildUnsubscribe 与 buildPong 形状对齐 2.6 协议', () => {
    expect(buildUnsubscribe('sess-1', 'req-3', ['sub-1'])).toEqual({
      type: 'unsubscribe',
      request_id: 'req-3',
      session_id: 'sess-1',
      agent_ids: ['sub-1'],
    });
    expect(buildPong()).toEqual({ type: 'pong' });
  });
});

describe('decideSubscribeResponse', () => {
  it('code=0 → accepted', () => {
    expect(
      decideSubscribeResponse({ code: 0, subscribeRetries: 0, sessionFoundInTurns: false }),
    ).toEqual({ action: 'accepted' });
  });

  it('code=40401：首次或已有 turns 证据重试；二次且无证据 → session-not-found', () => {
    expect(
      decideSubscribeResponse({ code: 40401, subscribeRetries: 0, sessionFoundInTurns: false }),
    ).toEqual({ action: 'retry-subscribe' });
    expect(
      decideSubscribeResponse({ code: 40401, subscribeRetries: 1, sessionFoundInTurns: true }),
    ).toEqual({ action: 'retry-subscribe' });
    expect(
      decideSubscribeResponse({ code: 40401, subscribeRetries: 1, sessionFoundInTurns: false }),
    ).toEqual({ action: 'session-not-found' });
  });

  it('code=40930 → unsupported', () => {
    const decision = decideSubscribeResponse({
      code: 40930,
      msg: 'unsupported',
      subscribeRetries: 0,
      sessionFoundInTurns: false,
    });
    expect(decision).toEqual({ action: 'unsupported', reason: 'unsupported' });
  });

  it('其它非 0 码：首次 retry-subscribe，二次 reject', () => {
    expect(
      decideSubscribeResponse({ code: 50000, msg: 'boom', subscribeRetries: 0, sessionFoundInTurns: false }),
    ).toEqual({ action: 'retry-subscribe' });
    expect(
      decideSubscribeResponse({ code: 50000, msg: 'boom', subscribeRetries: 1, sessionFoundInTurns: false }),
    ).toEqual({ action: 'reject', reason: 'boom' });
  });
});

describe('帧守卫', () => {
  it('识别 Conversation v1 帧与 feed 帧及控制 response 帧', () => {
    expect(isConversationFrame({ type: 'turns', turns: [] })).toBe(true);
    expect(isConversationFrame({ type: 'item.delta', delta: 'hi' })).toBe(true);
    expect(isConversationFrame({ type: 'transcript.ops' })).toBe(false);

    expect(isAgentFeedFrame({ type: 'agent' })).toBe(true);
    expect(isAgentFeedFrame({ type: 'usage' })).toBe(true);
    expect(isAgentFeedFrame({ type: 'context' })).toBe(true);
    expect(isAgentFeedFrame({ type: 'goal' })).toBe(true);
    expect(isAgentFeedFrame({ type: 'todo' })).toBe(true);
    expect(isAgentFeedFrame({ type: 'turns' })).toBe(false);

    expect(isControlResponseFrame({ type: 'response', request_id: 'r1', code: 0 })).toBe(true);
    expect(isControlResponseFrame({ type: 'response', request_id: 'r1' })).toBe(false);
    expect(isControlResponseFrame({ type: 'ack', id: 'r1', code: 0 })).toBe(false);
  });

  it('interaction 是扁平帧，须具备有效 interaction_id / status / kind', () => {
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
        interaction_id: '',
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

describe('代次纯判定', () => {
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

  it('isKap10Version：2.7.0+ 判定为 KAP 1.0，2.6.x / 缺失 / 非法均返回 false', () => {
    expect(isKap10Version('2.7.0')).toBe(true);
    expect(isKap10Version('2.7.1-canary')).toBe(true);
    expect(isKap10Version('3.0.0')).toBe(true);
    expect(isKap10Version('2.6.2')).toBe(false);
    expect(isKap10Version('2.6.99')).toBe(false);
    expect(isKap10Version(undefined)).toBe(false);
    expect(isKap10Version('invalid')).toBe(false);
  });
});
