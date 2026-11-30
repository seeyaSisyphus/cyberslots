/**
 * 移动端快捷投递（计划实施 / Tower 汇报与收尾）真实 RPC 参数校验与忙态排队回归。
 *
 * 直接将 `deliverOrQueueMobilePrompt` 接到主进程真实的 `remoteSessionSend` 与
 * `sessionEnqueue` 处理器，穿透 `NONCE_RE` 校验、`enforceIdleGate`、`4009 busy/undoing`
 * 与 `4005 not_busy` 双向竞态兜底（杜绝只 mock 成功导致的 `invalid_params: nonce` 漏网）。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp/cs-mob-rpc-test' },
}));
vi.mock('../../../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { QueuedMessage, SessionMeta } from '@shared/types';
import { SessionDispatchAppService, type SessionDispatchPort } from '../../../../src/main/app/sessionDispatch';
import { CommandCausalityTracker } from '../../../../src/main/engine/session/commandCausality';
import { SessionQueueCoordinator } from '../../../../src/main/engine/session/sessionQueueCoordinator';
import type { LiveSession } from '../../../../src/main/engine/session/sessionTypes';
import { OutboxStore } from '../../../../src/main/outbox/OutboxStore';
import { sessionEnqueue, type RpcSessionControlHost } from '../../../../src/main/remote/rpcSessionControlHandlers';
import { remoteSessionSend, type RpcSessionRouteHost } from '../../../../src/main/remote/rpcSessionRoutes';
import { deliverOrQueueMobilePrompt } from './mobilePromptDelivery';

const SID = 's-mob-rpc';

const activeCoordinators: SessionQueueCoordinator[] = [];
afterEach(() => {
  for (const c of activeCoordinators.splice(0)) c.clearAll();
  vi.useRealTimers();
});

function createRealRpcHarness(initialStatus: SessionMeta['status'] = 'idle', initialOutbox: QueuedMessage[] = []) {
  const meta: SessionMeta = {
    id: SID,
    engine: 'kimi',
    title: 'Mobile RPC Test',
    cwd: '/repo',
    chatMode: 'work',
    modelId: 'kimi/k3.1-pro',
    permissionMode: 'default',
    planMode: false,
    status: initialStatus,
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  };
  let dispatching = false;
  let undoing = false;
  let seq = 0;
  const outbox = new OutboxStore({ debounceMs: 0 });
  if (initialOutbox.length) {
    outbox.replaceAll({ [SID]: initialOutbox });
  }
  const live: LiveSession = {
    meta,
    adapter: undefined,
    adapterEpoch: 0,
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
    closedByUser: false,
  };
  const sentPrompts: Array<{ sessionId: string; text: string }> = [];
  const dispatchedFromOutbox: Array<{ sessionId: string; text: string }> = [];
  const coordinator = new SessionQueueCoordinator({
    sessions: new Map([[SID, live]]),
    outbox,
    commandCausality: new CommandCausalityTracker(),
    isDispatching: () => dispatching,
    isUndoing: () => undoing,
    isClosing: () => false,
    worktreeOpBlocking: () => false,
    hasActiveTurnRetry: () => false,
    isShuttingDown: () => false,
    prompt: async (sessionId, text, _a, _e, _u, _o, _x, _ack, _skip, _cmd, onAccepted) => {
      dispatchedFromOutbox.push({ sessionId, text });
      onAccepted?.();
      return { delivered: true };
    },
    steer: async () => true,
    cancelSteer: async () => 'cancelled',
    setGoal: async () => undefined,
    newId: () => `gen-mob-${++seq}`,
    dispatchDelayMs: 50,
  });
  activeCoordinators.push(coordinator);

  const sessions: SessionDispatchPort & { outboxList: (id: string) => QueuedMessage[] } = {
    list: () => [meta],
    metaOf: (id: string) => (id === SID ? meta : undefined),
    isDispatching: () => dispatching,
    isUndoing: () => undoing,
    outboxList: (id: string) => coordinator.getQueue(id),
    outboxEnqueue: (req) => coordinator.enqueue(req),
    enqueueRemote: (sessionId, text, attachments, clientId, goal, extras) =>
      coordinator.enqueueRemote(sessionId, text, attachments, clientId, goal, extras),
    prompt: async (sessionId, text) => {
      sentPrompts.push({ sessionId, text });
      return { delivered: true };
    },
    steer: async () => true,
    cancelSteer: async () => 'cancelled',
    cancel: async () => ({ cancelled: true, reason: 'ok' }) as never,
    cancelSubagents: async () => ({ cancelled: 0, noop: 0, failed: 0 }),
    setGoal: async () => undefined,
    controlGoal: async () => undefined,
    fork: async () => meta,
    warmUp: async () => undefined,
    rename: () => undefined,
  };
  const deps = {
    sessions,
    settings: { get: () => ({ language: 'zh' }) as never },
    service: {
      promptEffort: () => undefined,
      getQueuedSnapshot: (id: string) => coordinator.getQueue(id),
    },
  };
  // 真实 SessionDispatchAppService + OutboxStore + SessionQueueCoordinator 全链路，
  // 删掉 sessionDispatch.ts 的 resumeHeldQueue 透传或 rpcSessionRoutes.ts 的 preserveFifo 守卫均会直接变红。
  const sessionDispatch = new SessionDispatchAppService({
    sessions,
    settings: deps.settings,
  });
  const apps = { sessionDispatch };

  const sendHost = { deps, apps } as unknown as RpcSessionRouteHost;
  const ctrlHost = { deps, apps } as unknown as RpcSessionControlHost;
  const ctx = { deviceId: 'dev-1', connId: 'conn-1' } as never;

  const call = async <T = unknown>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === 'session.send') {
      return (await remoteSessionSend(sendHost, params, ctx)) as T;
    }
    if (method === 'session.enqueue') {
      return (await sessionEnqueue(ctrlHost, params)) as T;
    }
    throw new Error(`unexpected rpc method: ${method}`);
  };

  const sendRpc = (params: { sessionId: string; text: string; nonce: string; preserveFifo?: boolean }) =>
    call('session.send', params);
  const enqueueRpc = (params: { sessionId: string; text: string; clientId: string }) => call('session.enqueue', params);

  return {
    meta,
    coordinator,
    call,
    sendRpc,
    enqueueRpc,
    sentPrompts,
    dispatchedFromOutbox,
    get enqueuedPrompts() {
      return coordinator.getQueue(SID);
    },
    get outboxItems() {
      return coordinator.getQueue(SID);
    },
    setStatus: (s: SessionMeta['status']) => {
      meta.status = s;
    },
    setDispatching: (v: boolean) => {
      dispatching = v;
    },
    setUndoing: (v: boolean) => {
      undoing = v;
    },
  };
}

describe('deliverOrQueueMobilePrompt · 真实 RPC 参数校验与忙态队列接入', () => {
  it('反向锚点：旧调用漏传 nonce 时真实 remoteSessionSend 必报 invalid_params: nonce', async () => {
    const h = createRealRpcHarness('idle');
    await expect(
      h.call('session.send', { sessionId: SID, text: '按此计划实施' }),
    ).rejects.toThrow('invalid_params: nonce');
  });

  it('空闲直发：自动生成合法 nonce 穿过真实 remoteSessionSend 校验并成功投递', async () => {
    const h = createRealRpcHarness('idle');
    const toasts: string[] = [];
    const localQueue: unknown[] = [];

    const outcome = await deliverOrQueueMobilePrompt({
      sessionId: SID,
      text: 'Report the current tower status: call TowerStatus and give a compact summary.',
      connState: 'ready',
      session: { status: 'idle' },
      dispatching: false,
      undoing: false,
      sendRpc: h.sendRpc,
      enqueueRpc: h.enqueueRpc,
      enqueueLocal: (_sid, item) => {
        localQueue.push(item);
        return true;
      },
      showToast: (m) => toasts.push(m),
      t: (k) => k,
    });

    expect(outcome).toBe('sent');
    expect(h.sentPrompts).toHaveLength(1);
    expect(h.enqueuedPrompts).toHaveLength(0);
    expect(localQueue).toHaveLength(0);
  });

  it('running / awaiting / dispatching 均直接走真实 sessionEnqueue 入队并弹 queuedSynced', async () => {
    const cases = [
      { status: 'running' as const, dispatching: false },
      { status: 'awaiting' as const, dispatching: false },
      { status: 'idle' as const, dispatching: true },
    ];
    for (const c of cases) {
      const h = createRealRpcHarness(c.status);
      h.setDispatching(c.dispatching);
      const toasts: string[] = [];
      const outcome = await deliverOrQueueMobilePrompt({
        sessionId: SID,
        text: '按此计划实施',
        connState: 'ready',
        session: { status: c.status },
        dispatching: c.dispatching,
        undoing: false,
        sendRpc: h.sendRpc,
        enqueueRpc: h.enqueueRpc,
        enqueueLocal: () => true,
        showToast: (m) => toasts.push(m),
        t: (k) => k,
      });
      expect(outcome).toBe('queued');
      expect(h.enqueuedPrompts).toHaveLength(1);
      expect(h.enqueuedPrompts[0]!.id).toBeTruthy();
      expect(h.sentPrompts).toHaveLength(0);
      expect(toasts).toEqual(['queuedSynced']);
    }
  });

  it('undoing 时先走真实 sessionEnqueue，命中服务端 4009 undoing 后回退本机队列并弹 queuedBusy', async () => {
    const h = createRealRpcHarness('idle');
    h.setUndoing(true);
    const localItems: Array<{ text: string }> = [];
    const toasts: string[] = [];

    const outcome = await deliverOrQueueMobilePrompt({
      sessionId: SID,
      text: 'Tear down the tower',
      connState: 'ready',
      session: { status: 'idle' },
      dispatching: false,
      undoing: true,
      sendRpc: h.sendRpc,
      enqueueRpc: h.enqueueRpc,
      enqueueLocal: (_sid, item) => {
        localItems.push(item);
        return true;
      },
      showToast: (m) => toasts.push(m),
      t: (k) => k,
    });

    expect(outcome).toBe('queued');
    expect(h.sentPrompts).toHaveLength(0);
    expect(localItems.map((x) => x.text)).toEqual(['Tear down the tower']);
    expect(toasts).toEqual(['queuedBusy']);
  });

  it('双向竞态兜底：前端以为空闲但服务端已 running(4009) 自动转入队；前端以为忙碌但服务端已 idle(4005) 自动带 nonce 直发', async () => {
    // 1) 前端视图滞后为 idle，服务端已 running → session.send 抛 4009 → 自动转 session.enqueue
    const hBusyRace = createRealRpcHarness('running');
    const toasts1: string[] = [];
    const out1 = await deliverOrQueueMobilePrompt({
      sessionId: SID,
      text: 'race-to-busy',
      connState: 'ready',
      session: { status: 'idle' },
      dispatching: false,
      undoing: false,
      sendRpc: hBusyRace.sendRpc,
      enqueueRpc: hBusyRace.enqueueRpc,
      enqueueLocal: () => true,
      showToast: (m) => toasts1.push(m),
      t: (k) => k,
    });
    expect(out1).toBe('queued');
    expect(hBusyRace.enqueuedPrompts).toHaveLength(1);
    expect(toasts1).toEqual(['queuedSynced']);

    // 2) 前端视图滞后为 running，服务端已 idle → session.enqueue 抛 4005 → 自动带 nonce 直发
    const hIdleRace = createRealRpcHarness('idle');
    const out2 = await deliverOrQueueMobilePrompt({
      sessionId: SID,
      text: 'race-to-idle',
      connState: 'ready',
      session: { status: 'running' },
      dispatching: false,
      undoing: false,
      sendRpc: hIdleRace.sendRpc,
      enqueueRpc: hIdleRace.enqueueRpc,
      enqueueLocal: () => true,
      showToast: () => undefined,
      t: (k) => k,
    });
    expect(out2).toBe('sent');
    expect(hIdleRace.sentPrompts).toHaveLength(1);
  });

  it('空闲但已有排队项（停止/错误闩锁扣留）绝不越过旧队首裸发：穿过真实 SessionDispatchAppService+SessionQueueCoordinator 解锁并按 FIFO 先派发旧队首', async () => {
    vi.useFakeTimers();
    // 1) 真实主进程链路：桌面 Outbox 已有被 userStopLatch 扣留的旧队首 q-old，
    //    空闲提交经 remoteSessionSend(preserveFifo:true) → SessionDispatchAppService.enqueueRemote(resumeHeldQueue:true)
    //    → SessionQueueCoordinator.enqueue 解锁并严格按 FIFO 先派发 q-old 再派发新消息。
    const hHeld = createRealRpcHarness('running', [{ id: 'q-old', text: 'earlier held head' }]);
    hHeld.coordinator.onUserCancel(SID);
    hHeld.setStatus('idle');
    hHeld.coordinator.onTurnEnded(SID, { stopReason: 'cancelled', userStopped: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(hHeld.coordinator.isUserStopped(SID)).toBe(true);
    expect(hHeld.dispatchedFromOutbox).toEqual([]);

    const toastsHeld: string[] = [];
    const outHeld = await deliverOrQueueMobilePrompt({
      sessionId: SID,
      text: '按此计划实施',
      connState: 'ready',
      session: { status: 'idle' },
      dispatching: false,
      undoing: false,
      queue: [{ id: 'q-old', synced: true }],
      sendRpc: hHeld.sendRpc,
      enqueueRpc: hHeld.enqueueRpc,
      enqueueLocal: () => true,
      showToast: (m) => toastsHeld.push(m),
      t: (k) => k,
    });
    expect(outHeld).toBe('queued');
    expect(hHeld.sentPrompts).toHaveLength(0);
    expect(hHeld.outboxItems.map((x) => x.text)).toEqual(['earlier held head', '按此计划实施']);
    expect(toastsHeld).toEqual(['queuedSynced']);

    // 真实协调器定时器触发：解除 userStopLatch 并先派发旧队首，绝不卡死也不插队
    await vi.advanceTimersByTimeAsync(100);
    expect(hHeld.coordinator.isUserStopped(SID)).toBe(false);
    expect(hHeld.dispatchedFromOutbox.map((x) => x.text)).toEqual(['earlier held head']);

    // 旧队首回合结束 → 自动派发移动端新提交的指令
    hHeld.coordinator.onTurnEnded(SID, { stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(100);
    expect(hHeld.dispatchedFromOutbox.map((x) => x.text)).toEqual(['earlier held head', '按此计划实施']);

    // 2) 竞态：前端以为 running → session.enqueue 返回 4005 not_busy，但桌面 Outbox 仍有 errorHoldLatch 扣留的旧队首 →
    //    回退带 preserveFifo 穿过真实 SessionDispatchAppService 解锁 errorHoldLatch 并先派发旧队首
    const hRaceHeld = createRealRpcHarness('running', [{ id: 'q-held-race', text: 'held head' }]);
    hRaceHeld.setStatus('idle');
    hRaceHeld.coordinator.onTurnEnded(SID, { stopReason: 'error' });
    expect(hRaceHeld.coordinator.isErrorHeld(SID)).toBe(true);
    const outRaceHeld = await deliverOrQueueMobilePrompt({
      sessionId: SID,
      text: 'tower report',
      connState: 'ready',
      session: { status: 'running' },
      dispatching: false,
      undoing: false,
      queue: [{ id: 'q-held-race', synced: true }],
      sendRpc: hRaceHeld.sendRpc,
      enqueueRpc: hRaceHeld.enqueueRpc,
      enqueueLocal: () => true,
      showToast: () => undefined,
      t: (k) => k,
    });
    expect(outRaceHeld).toBe('queued');
    expect(hRaceHeld.sentPrompts).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(hRaceHeld.coordinator.isErrorHeld(SID)).toBe(false);
    expect(hRaceHeld.dispatchedFromOutbox.map((x) => x.text)).toEqual(['held head']);
    hRaceHeld.coordinator.onTurnEnded(SID, { stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(100);
    expect(hRaceHeld.dispatchedFromOutbox.map((x) => x.text)).toEqual(['held head', 'tower report']);

    // 3) 仅有本机队列项（如停止扣留的本机队列）→ 追加至本机队尾并触发 onResumeLocalQueue，不调用 session.send
    const hLocalOnly = createRealRpcHarness('idle');
    const localItems: Array<{ text: string }> = [];
    const onResumeLocalQueue = vi.fn();
    const outLocal = await deliverOrQueueMobilePrompt({
      sessionId: SID,
      text: 'after local head',
      connState: 'ready',
      session: { status: 'idle' },
      dispatching: false,
      undoing: false,
      queue: [{ id: 'local-head', synced: false }],
      onResumeLocalQueue,
      sendRpc: hLocalOnly.sendRpc,
      enqueueRpc: hLocalOnly.enqueueRpc,
      enqueueLocal: (_sid, item) => {
        localItems.push(item);
        return true;
      },
      showToast: () => undefined,
      t: (k) => k,
    });
    expect(outLocal).toBe('queued');
    expect(hLocalOnly.sentPrompts).toHaveLength(0);
    expect(localItems.map((x) => x.text)).toEqual(['after local head']);
    expect(onResumeLocalQueue).toHaveBeenCalledTimes(1);
  });
});
