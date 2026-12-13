/**
 * dsh 自动重试公告回归（`llm/retry` → `system.notice`）。
 *
 * 真机事故（2026-10-18）：直连上游 h2 流卡死，dsh 首轮 300s stream idle timeout
 * 后进入 5 次重试链；`llm/retry` 被协议层当「无 UI 面」静默，用户只看到
 * `Working…`，与真卡死同形。本文件走**真实 wire 帧 → normalizeFollowItem →
 * DshAdapter.onEvent** 的生产链路，验证：
 *   ① 链首调度即公告（含失败原因与第 n/m 次）；
 *   ② 同一链的后续尝试不重复刷消息；
 *   ③ 回合外/错回合的迟到帧不公告（重连补档不制造假现场）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import { normalizeFollowItem } from './protocol';
import { FakeDshHost, createFakeDshSession, dshAdapterSeam } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
/** 原始 SessionWireEvent 帧（`{type:'event', event:{type, seq, time, data}}`）。 */
function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

const adapters: DshAdapter[] = [];
const originalFetch = globalThis.fetch;

function makeAdapter(): { events: EngineEvent[]; feed: (frame: Record<string, unknown>) => void } {
  const events: EngineEvent[] = [];
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    new FakeDshHost(),
    (e) => events.push(e),
  );
  adapters.push(adapter);
  const seam = dshAdapterSeam(adapter);
  return {
    events,
    // **生产链路**：真帧 → normalizeFollowItem → adapter.onEvent（无打桩协议面）。
    feed: (frame) => {
      const evt = normalizeFollowItem('ses1', frame);
      if (evt) seam.onEvent(evt);
    },
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const a of adapters.splice(0)) void a.dispose();
});

/** 真机会话抓取的重试帧（`LlmRetryEventData`，normal 模式）。 */
function retryFrame(
  seq: number,
  over: { turn?: number; retry?: number; retryId?: string; code?: string; message?: string } = {},
): Record<string, unknown> {
  return wire('llm/retry', seq, {
    retryId: over.retryId ?? 'retry-1',
    turn: over.turn ?? 1,
    step: 1,
    provider: 'deepseek-official',
    mode: 'normal',
    policyKey: '["normal",5,["EMPTY_RESPONSE","RATE_LIMIT","SERVER","TIMEOUT","TRANSPORT"],500,10000,0.1]',
    retry: over.retry ?? 1,
    maxRetries: 5,
    delayMs: 468,
    failure: { message: over.message ?? 'DeepSeek Messages stream idle timeout', code: over.code ?? 'TIMEOUT' },
  });
}

const notices = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'system.notice' }> => e.type === 'system.notice');

describe('dsh 自动重试公告', () => {
  it('★ 链首调度即公告（原因 + 第 n/m 次）；同一链后续尝试不重复', () => {
    const { events, feed } = makeAdapter();
    feed(wire('turn/start', 1, { turn: 1 }));
    feed(retryFrame(2, { retry: 1 }));

    expect(notices(events)).toEqual([
      {
        type: 'system.notice',
        turnId: 1,
        text: '上游请求失败（DeepSeek Messages stream idle timeout），正在自动重试（第 1/5 次）…',
      },
    ]);

    // 第 2 次调度只是同一故障的继续：不追加系统消息（否则消息流被淹）。
    feed(retryFrame(3, { retry: 2 }));
    expect(notices(events)).toHaveLength(1);
  });

  it('★ 不同重试链（新 retryId）各自公告一次', () => {
    const { events, feed } = makeAdapter();
    feed(wire('turn/start', 1, { turn: 1 }));
    feed(retryFrame(2, { retryId: 'chain-a' }));
    feed(retryFrame(3, { retryId: 'chain-b', code: 'RATE_LIMIT', message: 'too many requests' }));

    expect(notices(events).map((n) => n.text)).toEqual([
      '上游请求失败（DeepSeek Messages stream idle timeout），正在自动重试（第 1/5 次）…',
      '上游请求失败（too many requests），正在自动重试（第 1/5 次）…',
    ]);
  });

  it('★ 恢复会话：引擎轮次远大于适配器本地计数仍按引擎号归属并公告', () => {
    // 事故场景：应用重启后 resume 既有会话，适配器本地 turnId 从 1 起，引擎却在
    // turn 7。拿两个计数直接比会**永久静默**（正是要修的问题）。
    const { events, feed } = makeAdapter();
    feed(wire('turn/start', 1, { turn: 7 }));
    feed(retryFrame(2, { turn: 7 }));

    expect(notices(events)).toHaveLength(1);
  });

  it('★ 错过链首（重连后首次看到 retry=2）仍公告一次，且按 retryId 去重', () => {
    const { events, feed } = makeAdapter();
    feed(wire('turn/start', 1, { turn: 1 }));
    feed(retryFrame(2, { retry: 2, retryId: 'resumed-chain' }));
    feed(retryFrame(3, { retry: 3, retryId: 'resumed-chain' }));

    expect(notices(events).map((n) => n.text)).toEqual([
      '上游请求失败（DeepSeek Messages stream idle timeout），正在自动重试（第 2/5 次）…',
    ]);
  });

  it('★ 回合外/错回合的迟到帧不公告（重连补档与历史回放不制造假现场）', () => {
    const { events, feed } = makeAdapter();
    // ① 回合尚未开始（重连补档晚到）。
    feed(retryFrame(1));
    expect(notices(events)).toHaveLength(0);

    // ② 回合已收尾。
    feed(wire('turn/start', 2, { turn: 1 }));
    feed(wire('turn/end', 3, { turn: 1, reason: { kind: 'completed' } }));
    feed(retryFrame(4));
    expect(notices(events)).toHaveLength(0);

    // ③ 回合进行中但事件属于旧回合（turn 号不匹配）。
    feed(wire('turn/start', 5, { turn: 2 }));
    feed(retryFrame(6, { turn: 1, retryId: 'stale' }));
    expect(notices(events)).toHaveLength(0);
  });

  it('★ 硬配额与 rateLimitPolicy=never 的 llm/retry 发终态 error、单次 cancel 并按 error 收口', async () => {
    const setupFakeTurn = async (rateLimitPolicy: 'delay' | 'never') => {
      const session = createFakeDshSession({ sessionId: 'app-ses-retry' });
      adapters.push(session.adapter);
      session.adapter.setRateLimitPolicyGetter(() => rateLimitPolicy);
      await session.start();
      const pending = session.adapter.prompt('hello');
      await vi.waitFor(() => {
        expect(session.rpcCalls.some((c) => c.endpoint.includes('session/prompt'))).toBe(true);
      });
      session.pushFollowWire(wire('turn/start', 1, { turn: 1 }), 'ses1');
      return { session, pending };
    };

    const hQuota = await setupFakeTurn('delay');
    const cancelSpy = vi.spyOn(hQuota.session.adapter, 'cancel');
    hQuota.session.pushFollowWire(
      retryFrame(2, {
        retryId: 'quota-chain',
        code: 'RATE_LIMIT',
        message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      }),
      'ses1',
    );
    // 同一回合重复到达不再二次 cancel / 二次报错
    hQuota.session.pushFollowWire(
      retryFrame(3, {
        retry: 2,
        retryId: 'quota-chain-2',
        code: 'RATE_LIMIT',
        message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      }),
      'ses1',
    );
    await vi.waitFor(() => {
      expect(hQuota.session.rpcCalls.some((c) => c.endpoint.includes('session/cancel'))).toBe(true);
    });
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(hQuota.session.rpcCalls.filter((c) => c.endpoint.includes('session/cancel'))).toHaveLength(1);
    expect(notices(hQuota.session.events)).toHaveLength(0);
    expect(hQuota.session.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(hQuota.session.events.find((e) => e.type === 'error')).toMatchObject({ transient: false, status: 429 });
    hQuota.session.pushFollowWire(wire('turn/end', 4, { turn: 1, reason: { kind: 'aborted' } }), 'ses1');
    await hQuota.pending;
    expect(
      hQuota.session.events
        .filter((e) => e.type === 'turn.started' || e.type === 'turn.ended' || e.type === 'error')
        .map((e) => ({ type: e.type, turnId: 'turnId' in e ? e.turnId : undefined, stopReason: e.type === 'turn.ended' ? e.stopReason : undefined })),
    ).toEqual([
      { type: 'turn.started', turnId: 1, stopReason: undefined },
      { type: 'error', turnId: 1, stopReason: undefined },
      { type: 'turn.ended', turnId: 1, stopReason: 'error' },
    ]);

    const hNever = await setupFakeTurn('never');
    const cancelNeverSpy = vi.spyOn(hNever.session.adapter, 'cancel');
    hNever.session.pushFollowWire(
      retryFrame(2, {
        retryId: 'rl-never-chain',
        code: 'RATE_LIMIT',
        message: 'HTTP 429 Too Many Requests',
      }),
      'ses1',
    );
    await vi.waitFor(() => {
      expect(hNever.session.rpcCalls.some((c) => c.endpoint.includes('session/cancel'))).toBe(true);
    });
    expect(cancelNeverSpy).toHaveBeenCalledTimes(1);
    expect(notices(hNever.session.events)).toHaveLength(0);
    expect(hNever.session.events.find((e) => e.type === 'error')).toMatchObject({ transient: false, status: 429 });
    hNever.session.pushFollowWire(wire('turn/end', 3, { turn: 1, reason: { kind: 'aborted' } }), 'ses1');
    await hNever.pending;
    expect(hNever.session.events.filter((e) => e.type === 'turn.ended')).toEqual([
      expect.objectContaining({ stopReason: 'error' }),
    ]);

    // P1-2: 普通回合与自发回合在阻断重试后若 turn/end 携带 error，不得重复投影第二条 error 事件
    const hErrEnd = await setupFakeTurn('delay');
    hErrEnd.session.pushFollowWire(
      retryFrame(2, {
        retryId: 'quota-err-end',
        code: 'RATE_LIMIT',
        message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      }),
      'ses1',
    );
    await vi.waitFor(() => {
      expect(hErrEnd.session.rpcCalls.some((c) => c.endpoint.includes('session/cancel'))).toBe(true);
    });
    hErrEnd.session.pushFollowWire(
      wire('turn/end', 3, {
        turn: 1,
        reason: { kind: 'error', error: { message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。', code: 'RATE_LIMIT' } },
      }),
      'ses1',
    );
    await hErrEnd.pending;
    expect(hErrEnd.session.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(hErrEnd.session.events.filter((e) => e.type === 'turn.ended')).toEqual([
      expect.objectContaining({ stopReason: 'error' }),
    ]);

    // 自发回合（无 prompt 在途）：阻断重试 + turn/end(error) 同样只发一次 error 且按 error 收口
    const spont = createFakeDshSession({ sessionId: 'app-ses-spont' });
    adapters.push(spont.adapter);
    spont.adapter.setRateLimitPolicyGetter(() => 'never');
    await spont.start();
    spont.pushFollowWire(wire('turn/start', 1, { turn: 1 }), 'ses1');
    spont.pushFollowWire(
      retryFrame(2, { retryId: 'spont-429', code: 'RATE_LIMIT', message: 'HTTP 429 Too Many Requests' }),
      'ses1',
    );
    await vi.waitFor(() => {
      expect(spont.rpcCalls.some((c) => c.endpoint.includes('session/cancel'))).toBe(true);
    });
    spont.pushFollowWire(
      wire('turn/end', 3, {
        turn: 1,
        reason: { kind: 'error', error: { message: 'HTTP 429 Too Many Requests', code: 'RATE_LIMIT' } },
      }),
      'ses1',
    );
    expect(spont.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(spont.events.filter((e) => e.type === 'turn.ended')).toEqual([
      expect.objectContaining({ stopReason: 'error' }),
    ]);

    // P0-1: 首次 cancel 失败时不锁死去重，第二帧到达再次触发 cancel 且仍仅一条 error
    const hRetryCancel = await setupFakeTurn('delay');
    const origCancel = hRetryCancel.session.adapter.cancel.bind(hRetryCancel.session.adapter);
    const flakyCancel = vi
      .spyOn(hRetryCancel.session.adapter, 'cancel')
      .mockRejectedValueOnce(new Error('temporary cancel failure'))
      .mockImplementation(() => origCancel());
    hRetryCancel.session.pushFollowWire(
      retryFrame(2, {
        retryId: 'quota-flaky-1',
        code: 'RATE_LIMIT',
        message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      }),
      'ses1',
    );
    await vi.waitFor(() => {
      expect(flakyCancel).toHaveBeenCalledTimes(1);
    });
    await Promise.resolve();
    hRetryCancel.session.pushFollowWire(
      retryFrame(3, {
        retry: 2,
        retryId: 'quota-flaky-2',
        code: 'RATE_LIMIT',
        message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      }),
      'ses1',
    );
    await vi.waitFor(() => {
      expect(flakyCancel).toHaveBeenCalledTimes(2);
    });
    expect(hRetryCancel.session.events.filter((e) => e.type === 'error')).toHaveLength(1);
    hRetryCancel.session.pushFollowWire(wire('turn/end', 4, { turn: 1, reason: { kind: 'aborted' } }), 'ses1');
    await hRetryCancel.pending;

    // P0-2: 首次 session/cancel 确认成功后，若引擎仍推进到 retry=2 → 作废旧确认并升级强制停服+结清 error
    const hEsc = await setupFakeTurn('delay');
    const stopEscSpy = vi.spyOn(hEsc.session.host, 'stop');
    hEsc.session.pushFollowWire(
      retryFrame(2, {
        retry: 1,
        retryId: 'quota-esc',
        code: 'RATE_LIMIT',
        message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      }),
      'ses1',
    );
    await vi.waitFor(() => {
      expect(hEsc.session.rpcCalls.some((c) => c.endpoint.includes('session/cancel'))).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(stopEscSpy).not.toHaveBeenCalled();
    // 确认后引擎仍发 retry=2 → 必须升级为强制停服并按 error 结清，仍只发一次 error
    hEsc.session.pushFollowWire(
      retryFrame(3, {
        retry: 2,
        retryId: 'quota-esc',
        code: 'RATE_LIMIT',
        message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      }),
      'ses1',
    );
    await hEsc.pending;
    expect(stopEscSpy).toHaveBeenCalledTimes(1);
    expect(hEsc.session.events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(hEsc.session.events.filter((e) => e.type === 'turn.ended')).toEqual([
      expect.objectContaining({ stopReason: 'error' }),
    ]);

    // P1-1: 旧回合 1 的 cancel 延迟失败时若已进入新回合 2，绝不补发二次 session/cancel 或误杀新回合
    let resolveOldCancel!: () => void;
    const hStale = createFakeDshSession({
      sessionId: 'app-ses-stale',
      onRpc: (endpoint) => {
        if (endpoint.includes('session/cancel')) {
          return new Promise((resolve) => {
            resolveOldCancel = () => resolve({ ok: false, error: { code: 'ERR', message: 'late cancel err' } });
          });
        }
        return undefined;
      },
    });
    adapters.push(hStale.adapter);
    hStale.adapter.setRateLimitPolicyGetter(() => 'delay');
    await hStale.start();
    const stopStaleSpy = vi.spyOn(hStale.host, 'stop');
    const p1 = hStale.adapter.prompt('turn-1');
    await vi.waitFor(() => expect(hStale.rpcCalls.some((c) => c.endpoint.includes('session/prompt'))).toBe(true));
    hStale.pushFollowWire(wire('turn/start', 1, { turn: 1 }), 'ses1');
    hStale.pushFollowWire(
      retryFrame(2, {
        retry: 1,
        retryId: 'stale-quota',
        code: 'RATE_LIMIT',
        message: '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。',
      }),
      'ses1',
    );
    await vi.waitFor(() => expect(resolveOldCancel).toBeDefined());
    const cancelCountBefore = hStale.rpcCalls.filter((c) => c.endpoint.includes('session/cancel')).length;
    // 旧回合 1 结束并开始新回合 2
    hStale.pushFollowWire(wire('turn/end', 3, { turn: 1, reason: { kind: 'aborted' } }), 'ses1');
    await p1;
    const p2 = hStale.adapter.prompt('turn-2');
    await vi.waitFor(() => expect(hStale.rpcCalls.filter((c) => c.endpoint.includes('session/prompt'))).toHaveLength(2));
    hStale.pushFollowWire(wire('turn/start', 4, { turn: 2 }), 'ses1');
    // 旧回合 1 的 session/cancel 迟到失败 → 不得补发二次 session/cancel，也不得 host.stop() 误杀回合 2
    resolveOldCancel();
    await new Promise((r) => setTimeout(r, 15));
    expect(hStale.rpcCalls.filter((c) => c.endpoint.includes('session/cancel'))).toHaveLength(cancelCountBefore);
    expect(stopStaleSpy).not.toHaveBeenCalled();
    hStale.pushFollowWire(wire('turn/end', 5, { turn: 2, reason: { kind: 'completed' } }), 'ses1');
    await p2;
  });
});
