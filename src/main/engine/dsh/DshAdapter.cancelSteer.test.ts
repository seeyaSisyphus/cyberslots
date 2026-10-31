/**
 * DshAdapter steer 撤回（「引导中可撤回」）回归。
 *
 * 为什么单列：撤回的**唯一坐标**来自 `agent/inbox/spliced` —— 引擎受理 steer 时把
 * 消息插入 next-step，`inserted[].source.rpcId` 对上 prompt 的 requestId，
 * `inserted[].id` 才是 `session/updateQueue` 的 itemId（拿 requestId 当 itemId 会
 * 稳定落 queue-item-not-found，撤回被误判成「已被消费」）。下列接缝任一失效都会
 * 让撤回静默失败：
 *   ① 协议层把 `agent/inbox/spliced` 当静默帧 → 永远拿不到 itemId；
 *   ② remove 用错 id → 引擎报 not-found，UI 谎报「已进入当前回合」；
 *   ③ not-found 被当成成功 → 队列项被本地删掉而引擎仍会消费它；
 *   ④ spliced 未到时直接猜一个 id → 撤回打到错误的收件箱项。
 *
 * 本文件走**真实 wire 帧 → normalizeFollowItem → DshAdapter.onEvent** 的生产链路，
 * 只打桩 HTTP 传输面（fetch 的 server-response 信封），不起进程。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';

import { DshAdapter } from './DshAdapter';
import type { DshServerHost } from './DshServerHost';
import { normalizeFollowItem, type DshNormalizedEvent } from './protocol';

/** 原始 SessionWireEvent 帧（`{type:'event', event:{type, seq, time, data}}`）。 */
function wire(type: string, seq: number, data: Record<string, unknown>): Record<string, unknown> {
  return { type: 'event', event: { type, seq, time: seq, data } };
}

interface RpcCall {
  method: string;
  args: Record<string, unknown>;
}

type QueueReply = 'ok' | 'not-found' | 'error';

function okResponse(req: { rpcId: string }, value: unknown): Response {
  return new Response(JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value } }), { status: 200 });
}

function errorResponse(req: { rpcId: string }, code: string, message: string): Response {
  return new Response(
    JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: false, error: { code, message } } }),
    { status: 200 },
  );
}

interface Harness {
  adapter: DshAdapter;
  events: EngineEvent[];
  calls: RpcCall[];
  /** 真帧 → normalizeFollowItem → adapter.onEvent（生产链路，不打桩协议面）。 */
  feed: (frame: Record<string, unknown>) => void;
  /** 最近一次 session/prompt 的 requestId（= 引擎回显的 source.rpcId）。 */
  lastPromptRequestId: () => string | undefined;
}

const adapters: DshAdapter[] = [];

function makeHarness(queueReply: QueueReply = 'ok'): Harness {
  const events: EngineEvent[] = [];
  const calls: RpcCall[] = [];
  vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
    const req = JSON.parse(String(init?.body)) as {
      rpcId: string;
      method: string;
      payload: { args: Record<string, unknown> };
    };
    calls.push({ method: req.method, args: req.payload.args });
    switch (req.method) {
      case 'session/prompt':
        return okResponse(req, { accepted: true });
      case 'session/updateQueue':
        if (queueReply === 'not-found') {
          return errorResponse(req, 'session/queue-item-not-found', 'queued item is no longer pending');
        }
        if (queueReply === 'error') return errorResponse(req, 'gateway/internal', 'boom');
        return okResponse(req, { accepted: true });
      default:
        return okResponse(req, {});
    }
  });

  const host = {
    conn: () => ({ origin: 'http://dsh.test', cookie: 'c' }),
    // 适配器构造会建 DshCatalogService，其构造函数即订阅目录失效信号。
    onCatalogSignal: () => () => undefined,
  } as unknown as DshServerHost;
  const adapter = new DshAdapter(
    { sessionId: 'app-ses1', cwd: '.', modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
    host,
    (e) => events.push(e),
  );
  adapters.push(adapter);
  // TS 私有字段无法从外部表达；运行时同形（与其余 DshAdapter 单测同法）。
  // 这里只模拟「回合在途」这一 steer 准入条件，不启动真实回合。
  const internals = adapter as unknown as {
    sessionID: string;
    turnId: number;
    turnDone?: () => void;
    onEvent(evt: DshNormalizedEvent): void;
  };
  internals.sessionID = 'ses-1';
  internals.turnId = 1;
  internals.turnDone = () => undefined;

  return {
    adapter,
    events,
    calls,
    feed: (frame) => {
      const evt = normalizeFollowItem('ses-1', frame);
      if (evt) internals.onEvent(evt);
    },
    lastPromptRequestId: () => {
      const call = [...calls].reverse().find((c) => c.method === 'session/prompt');
      const request = (call?.args.request ?? {}) as { requestId?: string };
      return request.requestId;
    },
  };
}

afterEach(() => {
  for (const a of adapters.splice(0)) void a.dispose();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const cancelledOf = (events: EngineEvent[]): Extract<EngineEvent, { type: 'steer.cancelled' }>[] =>
  events.filter((e): e is Extract<EngineEvent, { type: 'steer.cancelled' }> => e.type === 'steer.cancelled');

const confirmedOf = (events: EngineEvent[]): Extract<EngineEvent, { type: 'steer.confirmed' }>[] =>
  events.filter((e): e is Extract<EngineEvent, { type: 'steer.confirmed' }> => e.type === 'steer.confirmed');

/** 引擎受理 steer 后落的插入帧（`inserted[].id` = 引擎收件箱项 id）。 */
function splicedInserted(seq: number, requestId: string, itemId = 'item-1'): Record<string, unknown> {
  return wire('agent/inbox/spliced', seq, {
    target: 'next-step',
    start: 0,
    inserted: [
      {
        id: itemId,
        role: 'user',
        content: [{ type: 'text', text: '看看日志' }],
        source: { kind: 'user', rpcId: requestId },
      },
    ],
  });
}

describe('dsh steer 撤回（引导中可撤回）', () => {
  it('cancelSteer：updateQueue remove 按 itemId 撤回', async () => {
    const h = makeHarness('ok');
    await h.adapter.steer('看看日志', undefined, 'msg-1');
    const requestId = h.lastPromptRequestId();
    expect(requestId, 'steer 必须携客户端铸造的 requestId').toBeTruthy();

    // ① 受理后引擎把消息插入 next-step：id = 引擎收件箱项 id，source.rpcId = requestId。
    h.feed(splicedInserted(10, requestId!));

    // ② 撤回：按 itemId（不是 requestId）发 session/updateQueue remove。
    await expect(h.adapter.cancelSteer('msg-1')).resolves.toBe('cancelled');

    const removes = h.calls.filter((c) => c.method === 'session/updateQueue');
    expect(removes).toHaveLength(1);
    expect(removes[0]!.args).toEqual({
      request: { sessionId: 'ses-1', itemId: 'item-1', action: { kind: 'remove' } },
    });
    expect(cancelledOf(h.events)).toEqual([{ type: 'steer.cancelled', messageId: 'msg-1', reason: 'user' }]);
    // 登记已清：同一条再撤回不可定位 → consumed（已进入当前回合，无法撤回），
    // 不重复发事件、也不诱导用户重试。
    await expect(h.adapter.cancelSteer('msg-1')).resolves.toBe('consumed');
    expect(cancelledOf(h.events)).toHaveLength(1);
  });

  it('cancelSteer：queue-item-not-found → consumed（不谎报撤回、保留登记等确认）', async () => {
    const h = makeHarness('not-found');
    await h.adapter.steer('看看日志', undefined, 'msg-1');
    const requestId = h.lastPromptRequestId();
    h.feed(splicedInserted(10, requestId!));

    await expect(h.adapter.cancelSteer('msg-1')).resolves.toBe('consumed');
    // 绝不发 steer.cancelled（否则渲染层会清掉 steering 并当成撤回成功）。
    expect(cancelledOf(h.events)).toHaveLength(0);
    // 登记保留：随后的消费回显仍能正常确认（走 user/message 生产链路）。
    h.feed(
      wire('user/message', 11, {
        id: 'item-1',
        role: 'user',
        content: [{ type: 'text', text: '看看日志' }],
        source: { kind: 'user', rpcId: requestId },
      }),
    );
    expect(confirmedOf(h.events)).toEqual([{ type: 'steer.confirmed', turnId: 1, messageId: 'msg-1' }]);
  });

  it('cancelSteer：spliced 未到（无 itemId）→ 等待窗口后 unknown，且不猜 id 发 RPC', async () => {
    vi.useFakeTimers();
    const h = makeHarness('ok');
    await h.adapter.steer('看看日志', undefined, 'msg-1');

    // 没有插入帧 → 不知道引擎收件箱项 id：等待 spliced 窗口（1.5s）后如实 unknown。
    const pending = h.adapter.cancelSteer('msg-1');
    await vi.advanceTimersByTimeAsync(1_600);
    await expect(pending).resolves.toBe('unknown');
    expect(h.calls.some((c) => c.method === 'session/updateQueue')).toBe(false);
    expect(cancelledOf(h.events)).toHaveLength(0);
  });

  it('cancelSteer：等待 spliced 期间收到插入帧 → 立即按回填的 itemId 撤回', async () => {
    const h = makeHarness('ok');
    await h.adapter.steer('看看日志', undefined, 'msg-1');
    const requestId = h.lastPromptRequestId();

    // 撤回先到、spliced 后到（事件流抖动）：等待窗口应被 spliced 唤醒而非超时。
    const pending = h.adapter.cancelSteer('msg-1');
    h.feed(splicedInserted(10, requestId!, 'item-late'));
    await expect(pending).resolves.toBe('cancelled');

    const remove = h.calls.find((c) => c.method === 'session/updateQueue');
    expect((remove?.args.request as { itemId?: string }).itemId).toBe('item-late');
  });

  it('cancelSteer：并发两次撤回共享同一在途裁决（不覆盖 wake，均 cancelled）', async () => {
    const h = makeHarness('ok');
    await h.adapter.steer('看看日志', undefined, 'msg-1');
    const requestId = h.lastPromptRequestId();

    // 双击/双端并发：第二次调用必须复用第一次的等待，而不是覆盖 pending.wake
    // 让先到者超时假报 unknown。
    const first = h.adapter.cancelSteer('msg-1');
    const second = h.adapter.cancelSteer('msg-1');
    h.feed(splicedInserted(10, requestId!, 'item-dup'));

    await expect(first).resolves.toBe('cancelled');
    await expect(second).resolves.toBe('cancelled');
    expect(h.calls.filter((c) => c.method === 'session/updateQueue')).toHaveLength(1);
    expect(cancelledOf(h.events)).toEqual([{ type: 'steer.cancelled', messageId: 'msg-1', reason: 'user' }]);
  });

  it('引擎丢弃 next-step（outcome canceled）→ steer.cancelled(reason engine)（best effort）', async () => {
    const h = makeHarness('ok');
    await h.adapter.steer('看看日志', undefined, 'msg-1');

    // 取消回合时引擎清空 next-step：载荷不携被移除项身份，只能按「仍待确认」归因。
    h.feed(
      wire('agent/inbox/spliced', 10, {
        target: 'next-step',
        start: 0,
        removedCount: 1,
        inserted: [],
        outcome: 'canceled',
      }),
    );

    expect(cancelledOf(h.events)).toEqual([{ type: 'steer.cancelled', messageId: 'msg-1', reason: 'engine' }]);
    // 登记已清：再撤回不可定位 → consumed（不重复发事件）。
    await expect(h.adapter.cancelSteer('msg-1')).resolves.toBe('consumed');
    expect(cancelledOf(h.events)).toHaveLength(1);
  });

  it('★ 手动停止回合：未确认 steer 必须发 steer.cancelled，不能清账后等 60s 冒充已送达', async () => {
    const h = makeHarness('ok');
    await h.adapter.steer('看看日志', undefined, 'msg-stop');
    await h.adapter.cancel();

    h.feed(wire('turn/end', 11, { turn: 1, reason: { kind: 'aborted' } }));

    expect(cancelledOf(h.events)).toEqual([{ type: 'steer.cancelled', messageId: 'msg-stop', reason: 'engine' }]);
    const cancelAt = h.events.findIndex((e) => e.type === 'steer.cancelled');
    const endAt = h.events.findIndex((e) => e.type === 'turn.ended');
    expect(cancelAt).toBeGreaterThanOrEqual(0);
    expect(endAt).toBeGreaterThan(cancelAt);
  });

  it('对照：正常回合收尾不把未确认 steer 误报为已撤销', async () => {
    const h = makeHarness('ok');
    await h.adapter.steer('看看日志', undefined, 'msg-normal');

    h.feed(wire('turn/end', 11, { turn: 1, reason: { kind: 'completed' } }));

    expect(cancelledOf(h.events)).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'turn.ended')).toBe(true);
  });

  it('next-turn 的 spliced 不参与撤回（只认已进入当前回合的 next-step）', async () => {
    const h = makeHarness('ok');
    await h.adapter.steer('看看日志', undefined, 'msg-1');
    const requestId = h.lastPromptRequestId();
    h.feed(
      wire('agent/inbox/spliced', 10, {
        target: 'next-turn',
        start: 0,
        inserted: [{ id: 'item-turn', role: 'user', content: [], source: { kind: 'user', rpcId: requestId } }],
      }),
    );

    vi.useFakeTimers();
    const pending = h.adapter.cancelSteer('msg-1');
    await vi.advanceTimersByTimeAsync(1_600);
    await expect(pending).resolves.toBe('unknown');
    expect(h.calls.some((c) => c.method === 'session/updateQueue')).toBe(false);
  });
});
