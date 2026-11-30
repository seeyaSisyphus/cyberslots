import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { OpencodeSteerController } from './opencodeSteer';

function makeHarness(opts: {
  activeTurn?: boolean;
  api?: (path: string, init?: { method?: string; body?: string }, timeoutMs?: number) => Promise<{ ok: boolean; status: number; json: unknown }>;
} = {}) {
  const events: EngineEvent[] = [];
  const apiCalls: Array<{ path: string; init?: { method?: string; body?: string } }> = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'opencode-steer-test',
    engine: 'opencode',
    emit: (ev) => events.push(ev),
  });
  const steer = new OpencodeSteerController({
    getSessionId: () => 'sess_1',
    getTurnId: () => 4,
    hasActiveTurn: () => opts.activeTurn ?? true,
    ensureLive: async () => undefined,
    buildAttachments: () => ({ files: [], pathNotes: [] }),
    emitFrame: (frame) => kernel.applyIntent(frame),
    api: async (path, init) => {
      apiCalls.push({ path, init });
      if (opts.api) return opts.api(path, init);
      return { ok: true, status: 200, json: { data: { id: 'msg_q1', delivery: 'steer' } } };
    },
  });

  return { events, apiCalls, steer };
}

describe('OpencodeSteerController', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('preregisters inbox id, confirms on session.inbox.delivered, and rejects downgraded queue responses', async () => {
    const h = makeHarness();
    expect(await h.steer.steer('focus on tests', undefined, 'q1')).toBe(true);
    expect(h.steer.pendingSteerAck.get('msg_q1')).toBe('q1');

    h.steer.ackSteer('msg_q1');
    expect(h.steer.pendingSteerAck.has('msg_q1')).toBe(false);
    expect(h.events).toEqual([{ type: 'steer.confirmed', turnId: 4, messageId: 'q1' }]);

    const hDown = makeHarness({
      api: async () => ({ ok: true, status: 200, json: { data: { id: 'msg_q2', delivery: 'queue' } } }),
    });
    expect(await hDown.steer.steer('second', undefined, 'q2')).toBe(false);
  });

  it('coalesces concurrent cancelSteer, resolves cancelled via SSE, and blocks 409 reuse after cancel', async () => {
    const h = makeHarness();
    expect(await h.steer.steer('abort me', undefined, 'q3')).toBe(true);

    const p1 = h.steer.cancelSteer('q3');
    const p2 = h.steer.cancelSteer('q3');
    h.steer.handleInboxCancelled('msg_q3');

    expect(await Promise.all([p1, p2])).toEqual(['cancelled', 'cancelled']);
    expect(h.apiCalls.filter((c) => c.init?.method === 'DELETE')).toHaveLength(1);
    expect(h.events).toContainEqual({ type: 'steer.cancelled', messageId: 'q3', reason: 'user' });

    // Re-posting the cancelled id with a 409 must NOT treat it as admitted
    const h409 = makeHarness({
      api: async (path, init) => {
        if (init?.method === 'DELETE') return { ok: true, status: 204, json: {} };
        return h409Count++ === 0
          ? { ok: true, status: 200, json: { data: { id: 'msg_q4', delivery: 'steer' } } }
          : { ok: false, status: 409, json: {} };
      },
    });
    let h409Count = 0;
    expect(await h409.steer.steer('first try', undefined, 'q4')).toBe(true);
    h409.steer.cancelUnconsumedSteers();
    expect(h409.events).toContainEqual({ type: 'steer.cancelled', messageId: 'q4', reason: 'engine' });
    expect(await h409.steer.steer('retry same id', undefined, 'q4')).toBe(false);
  });

  it('resolves pending cancel waiters with unknown on timeout or disposeAll', async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    await h.steer.steer('one', undefined, 'q5');
    const timeoutVerdict = h.steer.cancelSteer('q5');
    await vi.advanceTimersByTimeAsync(3_100);
    expect(await timeoutVerdict).toBe('unknown');

    await h.steer.steer('two', undefined, 'q6');
    const disposeVerdict = h.steer.cancelSteer('q6');
    h.steer.disposeAll();
    expect(await disposeVerdict).toBe('unknown');
    expect(h.steer.pendingSteerAck.size).toBe(0);
  });

  it('POST channel failure clears pending K8 ledger so late delivered does not tear against host, while 409 retry remains admitted', async () => {
    let attempt = 0;
    const h = makeHarness({
      api: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error('ETIMEDOUT');
        return { ok: false, status: 409, json: {} };
      },
    });
    expect(await h.steer.steer('retryable', undefined, 'q-net')).toBe(false);
    expect(h.steer.pendingSteerAck.has('msg_q-net')).toBe(false);

    h.steer.ackSteer('msg_q-net');
    expect(h.events).toEqual([]);

    // 重试遇 409 仍按服务端已受理放行（未记入 retiredExternal）
    expect(await h.steer.steer('retryable', undefined, 'q-net')).toBe(true);
    h.steer.ackSteer('msg_q-net');
    expect(h.events).toEqual([{ type: 'steer.confirmed', turnId: 4, messageId: 'q-net' }]);
  });

  it('withdrawPendingOnAbort：无 pending 时零 DELETE；有 pending 时并行 DELETE 全部 inbox 条目', async () => {
    const hEmpty = makeHarness();
    await hEmpty.steer.withdrawPendingOnAbort(1_500);
    expect(hEmpty.apiCalls).toHaveLength(0);

    let seq = 0;
    const h = makeHarness({
      api: async (path, init) => {
        if (init?.method === 'DELETE') return { ok: true, status: 204, json: {} };
        seq += 1;
        return { ok: true, status: 200, json: { data: { id: `inbox_${seq}`, delivery: 'steer' } } };
      },
    });
    expect(await h.steer.steer('first', undefined, 'q-a')).toBe(true);
    expect(await h.steer.steer('second', undefined, 'q-b')).toBe(true);
    h.apiCalls.length = 0;

    await h.steer.withdrawPendingOnAbort(1_500);
    const deletes = h.apiCalls.filter((c) => c.init?.method === 'DELETE').map((c) => c.path);
    expect(deletes).toHaveLength(2);
    expect(deletes.some((p) => p.includes('inbox/msg_q-a') || p.includes('inbox/inbox_1'))).toBe(true);
    expect(deletes.some((p) => p.includes('inbox/msg_q-b') || p.includes('inbox/inbox_2'))).toBe(true);
  });

  it('steer() 在途遇 withdrawPendingOnAbort：POST 落回后检测到 abortSeq 变化补发 DELETE', async () => {
    let releasePost!: () => void;
    const h = makeHarness({
      api: async (_path, init) => {
        if (init?.method === 'DELETE') return { ok: true, status: 204, json: {} };
        return new Promise((resolve) => {
          releasePost = () => resolve({ ok: true, status: 200, json: { data: { id: 'inbox_late', delivery: 'steer' } } });
        });
      },
    });

    const steerPromise = h.steer.steer('mid-flight', undefined, 'q-race');
    await Promise.resolve();
    await h.steer.withdrawPendingOnAbort(1_500);
    const deletesBeforeResolve = h.apiCalls.filter((c) => c.init?.method === 'DELETE').length;

    releasePost();
    await steerPromise;
    await Promise.resolve();
    const deletesAfterResolve = h.apiCalls.filter((c) => c.init?.method === 'DELETE');
    expect(deletesAfterResolve.length).toBeGreaterThan(deletesBeforeResolve);
    expect(deletesAfterResolve.some((c) => c.path.includes('inbox/inbox_late'))).toBe(true);
  });
});
