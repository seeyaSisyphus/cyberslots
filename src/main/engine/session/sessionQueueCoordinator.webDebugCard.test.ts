/**
 * webDebugCard 全链路排队 / 出队 / 引导 / 远程投影回归测试。
 *
 * 验证内置浏览器调试数据（Network/Console/Storage/Mixed）排队后：
 *  1. 回合结束自动出队时 `host.prompt` 收到完整 `webDebugCard`；
 *  2. 会话空闲手动引导（idle steerQueued）时 `host.prompt` 收到完整 `webDebugCard`；
 *  3. 会话忙碌手动引导（busy steerQueued）时 `host.steer`、confirmable `SteerEchoTracker`
 *     与 boundary `SteerLifecycleCoordinator` 均把 `webDebugCard` 完整透传到 `user.echo`；
 *  4. 远程队列投影（`toRemoteQueuedItem` / `toRemoteQueueConsumedItem` /
 *     `handleQueuesSyncImpl` / `handleQueueConsumedImpl`）完整保留 `webDebugCard`。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineEvent, SessionMeta, UnifiedMessage, WebDebugCard } from '@shared/types';
import {
  WEB_DEBUG_CARD_MAX_COUNT,
  WEB_DEBUG_CARD_MAX_PROMPT_CHARS,
  WEB_DEBUG_CARD_MAX_SUMMARY_ITEMS,
  WEB_DEBUG_CARD_MAX_URL_CHARS,
} from '@shared/webDebugCard';
import { OutboxStore } from '../../outbox/OutboxStore';
import { handleQueueConsumedImpl, handleQueuesSyncImpl, type RemoteQueueSyncHost } from '../../remote/remoteProjectionHelpers';
import { toRemoteQueueConsumedItem, toRemoteQueuedItem } from '../../remote/RemoteProjectionSubscriber';
import { toRemoteMessages } from '../../remote/settingsProjection';
import { CommandCausalityTracker } from './commandCausality';
import { SessionQueueCoordinator, type QueueCoordinatorHost } from './sessionQueueCoordinator';
import type { LiveSession } from './sessionTypes';
import { SteerEchoTracker } from './steerEchoTracker';
import { SteerLifecycleCoordinator } from './steerLifecycleCoordinator';

const SID = 's-dbg-queue';
const NET_CARD: WebDebugCard = {
  kind: 'network',
  url: 'https://demo-app.example.com/ui/business',
  n: 22,
  prompt: '查这两个监控点',
  summary: ['GET https://app.example.com/monitor 200'],
};

function makeLive(status: SessionMeta['status'] = 'running'): LiveSession {
  return {
    meta: {
      id: SID,
      engine: 'omp',
      title: 'Debug Queue',
      cwd: '/ws',
      chatMode: 'work',
      modelId: 'deepseek-flash',
      permissionMode: 'default',
      planMode: false,
      status,
      createdAt: 1,
      updatedAt: 1,
      pinned: false,
    },
    adapter: undefined,
    adapterEpoch: 0,
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('SessionQueueCoordinator · webDebugCard 全链路透传', () => {
  it('自动出队与空闲 steerQueued 均向 host.prompt 透传 webDebugCard', async () => {
    vi.useFakeTimers();
    const outbox = new OutboxStore({ debounceMs: 0 });
    const live = makeLive('running');
    const promptMock = vi.fn<QueueCoordinatorHost['prompt']>(
      async (_sid, _text, _atts, _eff, _uid, _orig, _extras, _ack, _skip, _cmd, onAccepted) => {
        onAccepted?.();
        return { delivered: true };
      },
    );
    const steerMock = vi.fn<QueueCoordinatorHost['steer']>(async () => true);

    const coord = new SessionQueueCoordinator({
      sessions: new Map([[SID, live]]),
      outbox,
      commandCausality: new CommandCausalityTracker(),
      isDispatching: () => false,
      isUndoing: () => false,
      isClosing: () => false,
      worktreeOpBlocking: () => false,
      hasActiveTurnRetry: () => false,
      isShuttingDown: () => false,
      prompt: promptMock,
      steer: steerMock,
      cancelSteer: async () => 'cancelled',
      setGoal: async () => undefined,
      newId: () => 'gen-1',
      dispatchDelayMs: 50,
    });

    coord.enqueue({ sessionId: SID, id: 'q-net', text: 'raw network text', webDebugCard: NET_CARD });
    expect(outbox.get(SID)[0]?.webDebugCard).toEqual(NET_CARD);

    // 1. 回合结束 → 自动出队透传 webDebugCard
    live.meta.status = 'idle';
    coord.onTurnEnded(SID, { stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(100);
    expect(promptMock).toHaveBeenCalledTimes(1);
    expect(promptMock.mock.calls[0]![6]).toMatchObject({
      displayText: 'raw network text',
      webDebugCard: NET_CARD,
    });

    // 2. 用户中止闩锁下空闲手动 steerQueued → 走 idle fallback 直发并透传 webDebugCard
    coord.onUserCancel(SID);
    coord.enqueue({ sessionId: SID, id: 'q-net-2', text: 'raw network 2', webDebugCard: NET_CARD });
    const idleSteer = await coord.steerQueued(SID, 'q-net-2');
    expect(idleSteer.outcome).toBe('dispatched');
    expect(promptMock).toHaveBeenCalledTimes(2);
    expect(promptMock.mock.calls[1]![6]).toMatchObject({
      displayText: 'raw network 2',
      webDebugCard: NET_CARD,
    });
  });

  it('忙碌 steerQueued 向 host.steer 透传 webDebugCard，confirmable/boundary 回显均保留', async () => {
    const outbox = new OutboxStore({ debounceMs: 0 });
    const live = makeLive('running');
    const steerMock = vi.fn<QueueCoordinatorHost['steer']>(async () => true);

    const coord = new SessionQueueCoordinator({
      sessions: new Map([[SID, live]]),
      outbox,
      commandCausality: new CommandCausalityTracker(),
      isDispatching: () => false,
      isUndoing: () => false,
      isClosing: () => false,
      worktreeOpBlocking: () => false,
      hasActiveTurnRetry: () => false,
      isShuttingDown: () => false,
      prompt: async () => ({ delivered: true }),
      steer: steerMock,
      cancelSteer: async () => 'cancelled',
      setGoal: async () => undefined,
      newId: () => 'gen-2',
      dispatchDelayMs: 50,
    });

    coord.enqueue({ sessionId: SID, id: 'q-busy', text: 'raw busy report', webDebugCard: NET_CARD });
    const res = await coord.steerQueued(SID, 'q-busy');
    expect(res.outcome).toBe('steered');
    expect(steerMock).toHaveBeenCalledTimes(1);
    expect(steerMock.mock.calls[0]![8]).toEqual(NET_CARD);

    // confirmable SteerEchoTracker 回显保留 webDebugCard
    const echoed: EngineEvent[] = [];
    const echoTracker = new SteerEchoTracker({
      hasSession: () => true,
      engineOf: () => 'codex',
      forward: (_sid, ev) => echoed.push(ev),
      recordAudit: vi.fn(),
    });
    echoTracker.track(SID, 'q-busy', 'raw busy report', undefined, undefined, undefined, 'cmd-1', NET_CARD);
    echoTracker.flush(SID, 'q-busy', 7);
    expect(echoed).toHaveLength(1);
    expect(echoed[0]).toMatchObject({
      type: 'user.echo',
      messageId: 'q-busy',
      webDebugCard: NET_CARD,
    });

    // boundary SteerLifecycleCoordinator 回显保留 webDebugCard
    const boundaryEchoed: EngineEvent[] = [];
    const lifecycle = new SteerLifecycleCoordinator({
      hasSession: () => true,
      engineOf: () => 'claude',
      policyOf: () => ({ ackMode: 'boundary-emulated', turnTopology: 'in-turn' }),
      adapterEpoch: () => 1,
      observeHostEvent: vi.fn(),
      forward: (_sid, ev) => boundaryEchoed.push(ev),
      recordAudit: vi.fn(),
      toolCallExists: () => false,
      hasOpenToolCards: () => false,
    });
    lifecycle.queueBoundarySteer(SID, {
      messageId: 'q-b1',
      text: 'raw boundary report',
      webDebugCard: NET_CARD,
      activeTurnId: 3,
      boundaryReady: true,
    });
    lifecycle.beforeEngineEvent(SID, { type: 'text.delta', turnId: 3, text: 'ok' });
    expect(boundaryEchoed).toHaveLength(1);
    expect(boundaryEchoed[0]).toMatchObject({
      type: 'user.echo',
      messageId: 'q-b1',
      webDebugCard: NET_CARD,
    });
  });

  it('远程队列快照与消费通知投影完整透传 webDebugCard', () => {
    const queuedItem = { id: 'q-rem', text: 'raw net', webDebugCard: NET_CARD };
    const remoteItem = toRemoteQueuedItem(queuedItem, 'zh');
    const remoteConsumed = toRemoteQueueConsumedItem(queuedItem, 'zh');
    expect(remoteItem.webDebugCard).toEqual(NET_CARD);
    expect(remoteConsumed.webDebugCard).toEqual(NET_CARD);

    const pushed: Array<{ method: string; params: unknown }> = [];
    const queueMirror = new Map();
    const host: RemoteQueueSyncHost = {
      isInactive: () => false,
      queueMirror,
      push: (method, params) => pushed.push({ method, params }),
    };
    handleQueuesSyncImpl(host, [{ sessionId: SID, items: [remoteItem] }]);
    handleQueueConsumedImpl(host, { sessionId: SID, item: remoteConsumed });

    expect(queueMirror.get(SID)?.[0]?.webDebugCard).toEqual(NET_CARD);
    expect((pushed[0]!.params as { items: Array<{ webDebugCard?: WebDebugCard }> }).items[0]?.webDebugCard).toEqual(NET_CARD);
    expect((pushed[1]!.params as { item: { webDebugCard?: WebDebugCard } }).item.webDebugCard).toEqual(NET_CARD);
  });

  it('停止闩锁后空闲且已有排队项：用户新提交带 resumeHeldQueue=true 解锁并按 FIFO 派发旧队首再发新调试卡', async () => {
    vi.useFakeTimers();
    const outbox = new OutboxStore({ debounceMs: 0 });
    const live = makeLive('running');
    let cancelling = false;
    const dispatched: Array<{ text: string; webDebugCard?: WebDebugCard }> = [];
    const promptMock = vi.fn<QueueCoordinatorHost['prompt']>(
      async (_sid, text, _atts, _eff, _uid, _orig, extras, _ack, _skip, _cmd, onAccepted) => {
        dispatched.push({ text, webDebugCard: extras?.webDebugCard });
        onAccepted?.();
        return { delivered: true };
      },
    );
    const coord = new SessionQueueCoordinator({
      sessions: new Map([[SID, live]]),
      outbox,
      commandCausality: new CommandCausalityTracker(),
      isDispatching: () => false,
      isUndoing: () => false,
      isClosing: () => false,
      isCancelling: () => cancelling,
      worktreeOpBlocking: () => false,
      hasActiveTurnRetry: () => false,
      isShuttingDown: () => false,
      prompt: promptMock,
      steer: async () => true,
      cancelSteer: async () => 'cancelled',
      setGoal: async () => undefined,
      newId: () => 'gen-stop',
      dispatchDelayMs: 50,
    });

    // 运行中先排队旧消息 q-old，再点停止 → userStopLatch 锁住
    coord.enqueue({ sessionId: SID, id: 'q-old', text: 'earlier queued prompt' });
    coord.onUserCancel(SID);
    live.meta.status = 'idle';
    coord.onTurnEnded(SID, { stopReason: 'cancelled', userStopped: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(coord.isUserStopped(SID)).toBe(true);
    expect(dispatched).toEqual([]);

    // 仍在 cancelling 态时，resumeHeldQueue 不得提前解锁；但该恢复意图必须保留，
    // 待 cancelling 结束且原取消回合落定后自动解锁并按 FIFO 先派发旧队首再发新项。
    cancelling = true;
    coord.enqueue({
      sessionId: SID,
      id: 'q-dbg-new',
      text: 'raw network report',
      webDebugCard: NET_CARD,
      resumeHeldQueue: true,
    });
    await vi.advanceTimersByTimeAsync(100);
    expect(coord.isUserStopped(SID)).toBe(true);
    expect(dispatched).toEqual([]);

    // cancelling 结束（甚至晚到的原取消回合 turn.ended）→ 不丢恢复意图，自动按 FIFO 派发旧队首
    cancelling = false;
    coord.onTurnEnded(SID, { stopReason: 'cancelled', userStopped: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(coord.isUserStopped(SID)).toBe(false);
    expect(dispatched).toEqual([{ text: 'earlier queued prompt', webDebugCard: undefined }]);

    // 旧队首回合结束 → 自动派发新提交的调试卡且完整保留 webDebugCard
    coord.onTurnEnded(SID, { stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(100);
    expect(dispatched).toEqual([
      { text: 'earlier queued prompt', webDebugCard: undefined },
      { text: 'raw network report', webDebugCard: NET_CARD },
    ]);
  });

  it('忙态（starting / dispatching）到达的 resumeHeldQueue 持久保留直到空闲按 FIFO 派发；新停止动作必须作废旧恢复意图', async () => {
    vi.useFakeTimers();
    const outbox = new OutboxStore({ debounceMs: 0 });
    const live = makeLive('idle');
    let isDispatching = false;
    const dispatched: string[] = [];
    const coord = new SessionQueueCoordinator({
      sessions: new Map([[SID, live]]),
      outbox,
      commandCausality: new CommandCausalityTracker(),
      isDispatching: () => isDispatching,
      isUndoing: () => false,
      isClosing: () => false,
      isCancelling: () => false,
      worktreeOpBlocking: () => false,
      hasActiveTurnRetry: () => false,
      isShuttingDown: () => false,
      prompt: vi.fn<QueueCoordinatorHost['prompt']>(
        async (_sid, text, _a, _e, _u, _o, _x, _ack, _skip, _cmd, onAccepted) => {
          dispatched.push(text);
          onAccepted?.();
          return { delivered: true };
        },
      ),
      steer: async () => true,
      cancelSteer: async () => 'cancelled',
      setGoal: async () => undefined,
      newId: () => 'gen-busy-resume',
      dispatchDelayMs: 50,
    });

    // 1) starting 期间到达 resumeHeldQueue → 保持闩锁直到 starting 结束切 idle 自动恢复 FIFO
    live.meta.status = 'running';
    coord.enqueue({ sessionId: SID, id: 'q1', text: 'first-held' });
    coord.onUserCancel(SID);
    live.meta.status = 'idle';
    live.starting = Promise.resolve();
    coord.enqueue({ sessionId: SID, id: 'q2', text: 'second-resume', resumeHeldQueue: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(coord.isUserStopped(SID)).toBe(true);
    expect(dispatched).toEqual([]);

    live.starting = undefined;
    coord.onSessionStatus(SID, 'idle');
    await vi.advanceTimersByTimeAsync(100);
    expect(coord.isUserStopped(SID)).toBe(false);
    expect(dispatched).toEqual(['first-held']);

    // 2) dispatching 期间到达 resumeHeldQueue → dispatching 结束后自动按 FIFO 派发
    coord.onUserCancel(SID);
    isDispatching = true;
    coord.enqueue({ sessionId: SID, id: 'q3', text: 'third-resume', resumeHeldQueue: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(coord.isUserStopped(SID)).toBe(true);
    expect(dispatched).toEqual(['first-held']);

    isDispatching = false;
    coord.onDispatchingEnded(SID);
    await vi.advanceTimersByTimeAsync(100);
    expect(coord.isUserStopped(SID)).toBe(false);
    expect(dispatched).toEqual(['first-held', 'second-resume']);

    // 3) 恢复意图挂起期间若用户再次点击停止（onUserCancel）→ 必须作废恢复意图，空闲后仍保持扣留
    coord.onUserCancel(SID);
    isDispatching = true;
    coord.enqueue({ sessionId: SID, id: 'q4', text: 'fourth-resume', resumeHeldQueue: true });
    coord.onUserCancel(SID);
    isDispatching = false;
    coord.onDispatchingEnded(SID);
    await vi.advanceTimersByTimeAsync(600);
    expect(coord.isUserStopped(SID)).toBe(true);
    expect(dispatched).toEqual(['first-held', 'second-resume']);
  });

  it('errorHoldLatch 真拦截：回合 error 后 dispatchingEnded / status(idle) / 普通 enqueue 均不得放行，仅用户新提交 resumeHeldQueue 可解锁', async () => {
    vi.useFakeTimers();
    const outbox = new OutboxStore({ debounceMs: 0 });
    const live = makeLive('running');
    const dispatched: string[] = [];
    const coord = new SessionQueueCoordinator({
      sessions: new Map([[SID, live]]),
      outbox,
      commandCausality: new CommandCausalityTracker(),
      isDispatching: () => false,
      isUndoing: () => false,
      isClosing: () => false,
      isCancelling: () => false,
      worktreeOpBlocking: () => false,
      hasActiveTurnRetry: () => false,
      isShuttingDown: () => false,
      prompt: vi.fn<QueueCoordinatorHost['prompt']>(
        async (_sid, text, _a, _e, _u, _o, _x, _ack, _skip, _cmd, onAccepted) => {
          dispatched.push(text);
          onAccepted?.();
          return { delivered: true };
        },
      ),
      steer: async () => true,
      cancelSteer: async () => 'cancelled',
      setGoal: async () => undefined,
      newId: () => 'gen-err-hold',
      dispatchDelayMs: 50,
    });

    coord.enqueue({ sessionId: SID, id: 'qe-1', text: 'held-after-error' });
    live.meta.status = 'idle';
    coord.onTurnEnded(SID, { stopReason: 'error' });
    expect(coord.isErrorHeld(SID)).toBe(true);

    // 后续状态回落、dispatching 结束与普通 enqueue（不带 resumeHeldQueue）均不得偷偷放跑队列
    coord.onDispatchingEnded(SID);
    coord.onSessionStatus(SID, 'idle');
    coord.enqueue({ sessionId: SID, id: 'qe-plain', text: 'plain-enqueue' });
    await vi.advanceTimersByTimeAsync(600);
    expect(coord.isErrorHeld(SID)).toBe(true);
    expect(dispatched).toEqual([]);

    // 用户新提交带 resumeHeldQueue=true → 解除 errorHoldLatch 并按 FIFO 先派发旧队首
    coord.enqueue({ sessionId: SID, id: 'qe-resume', text: 'user-resume', resumeHeldQueue: true });
    await vi.advanceTimersByTimeAsync(100);
    expect(coord.isErrorHeld(SID)).toBe(false);
    expect(dispatched).toEqual(['held-after-error']);
  });

  it('undoing 与 engineCancelledHoldTimer 窗口期到达的 resumeHeldQueue 不丢失，待事务/冷却收尾后自动解锁并按 FIFO 派发', async () => {
    vi.useFakeTimers();
    const outbox = new OutboxStore({ debounceMs: 0 });
    const live = makeLive('running');
    let undoing = false;
    const dispatched: string[] = [];
    const coord = new SessionQueueCoordinator({
      sessions: new Map([[SID, live]]),
      outbox,
      commandCausality: new CommandCausalityTracker(),
      isDispatching: () => false,
      isUndoing: () => undoing,
      isClosing: () => false,
      isCancelling: () => false,
      worktreeOpBlocking: () => false,
      hasActiveTurnRetry: () => false,
      isShuttingDown: () => false,
      prompt: vi.fn<QueueCoordinatorHost['prompt']>(
        async (_sid, text, _a, _e, _u, _o, _x, _ack, _skip, _cmd, onAccepted) => {
          dispatched.push(text);
          onAccepted?.();
          return { delivered: true };
        },
      ),
      steer: async () => true,
      cancelSteer: async () => 'cancelled',
      setGoal: async () => undefined,
      newId: () => 'gen-undo-hold',
      dispatchDelayMs: 50,
    });

    // 1) undoing 期间到达 resumeHeldQueue → 保持闩锁不抢跑；onUndoSettled 后自动消费恢复意图并按 FIFO 先派发旧队首
    coord.enqueue({ sessionId: SID, id: 'qu-1', text: 'held-before-undo' });
    coord.onUserCancel(SID);
    live.meta.status = 'idle';
    coord.onTurnEnded(SID, { stopReason: 'cancelled', userStopped: true });
    undoing = true;
    coord.enqueue({ sessionId: SID, id: 'qu-2', text: 'submitted-during-undo', resumeHeldQueue: true });
    await vi.advanceTimersByTimeAsync(200);
    expect(coord.isUserStopped(SID)).toBe(true);
    expect(dispatched).toEqual([]);

    undoing = false;
    coord.onUndoSettled(SID);
    await vi.advanceTimersByTimeAsync(100);
    expect(coord.isUserStopped(SID)).toBe(false);
    expect(dispatched).toEqual(['held-before-undo']);

    coord.onTurnEnded(SID, { stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(100);
    expect(dispatched).toEqual(['held-before-undo', 'submitted-during-undo']);

    // 2) engineCancelledHoldTimer（4s 冷却）+ errorHoldLatch 期间：
    //    2a) 无恢复意图时，冷却到期不得放行
    live.meta.status = 'running';
    coord.enqueue({ sessionId: SID, id: 'qh-1', text: 'steer-cancelled-by-engine' });
    outbox.setSteering(SID, 'qh-1', true);
    coord.onSteerCancelled(SID, 'qh-1', 'engine');
    live.meta.status = 'idle';
    coord.onTurnEnded(SID, { stopReason: 'error' });
    await vi.advanceTimersByTimeAsync(4_200);
    expect(coord.isErrorHeld(SID)).toBe(true);
    expect(dispatched).toEqual(['held-before-undo', 'submitted-during-undo']);

    //    2b) 再次进入 4s 引擎取消冷却且仍处于 errorHoldLatch：用户带 resumeHeldQueue=true 提交 →
    //        冷却期内继续等待，4s 冷却到期后自动解锁并按 FIFO 先派发旧队首 qh-1，再派发新项 qh-2
    outbox.setSteering(SID, 'qh-1', true);
    coord.onSteerCancelled(SID, 'qh-1', 'engine');
    coord.enqueue({ sessionId: SID, id: 'qh-2', text: 'resume-during-engine-hold', resumeHeldQueue: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(coord.isErrorHeld(SID)).toBe(true);
    expect(dispatched).toEqual(['held-before-undo', 'submitted-during-undo']);

    await vi.advanceTimersByTimeAsync(2_200);
    expect(coord.isErrorHeld(SID)).toBe(false);
    expect(dispatched).toEqual(['held-before-undo', 'submitted-during-undo', 'steer-cancelled-by-engine']);

    coord.onTurnEnded(SID, { stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(100);
    expect(dispatched).toEqual([
      'held-before-undo',
      'submitted-during-undo',
      'steer-cancelled-by-engine',
      'resume-during-engine-hold',
    ]);
  });

  it('4 类调试卡（console/network/storage/mixed）与历史消息投影均受安全边界清洗且不截断原始正文', () => {
    const rawBody = 'RAW_REPORT_BODY_' + 'x'.repeat(5000);
    const kinds: WebDebugCard['kind'][] = ['console', 'network', 'storage', 'mixed'];
    for (const kind of kinds) {
      const msg: UnifiedMessage = {
        kind: 'user',
        id: `u-${kind}`,
        turnId: 1,
        text: rawBody,
        createdAt: 1,
        webDebugCard: {
          kind,
          url: 'https://example.com/' + 'u'.repeat(WEB_DEBUG_CARD_MAX_URL_CHARS + 100),
          n: WEB_DEBUG_CARD_MAX_COUNT + 50,
          prompt: 'p'.repeat(WEB_DEBUG_CARD_MAX_PROMPT_CHARS + 100),
          summary: ['s1', 's2', 's3', 's4-dropped'],
        },
      };
      const projected = toRemoteMessages([msg], 'zh');
      expect(projected).toHaveLength(1);
      const u = projected[0]!;
      expect(u.kind).toBe('user');
      if (u.kind === 'user') {
        expect(u.text).toBe(rawBody);
        expect(u.webDebugCard?.kind).toBe(kind);
        expect(u.webDebugCard?.url).toHaveLength(WEB_DEBUG_CARD_MAX_URL_CHARS);
        expect(u.webDebugCard?.prompt).toHaveLength(WEB_DEBUG_CARD_MAX_PROMPT_CHARS);
        expect(u.webDebugCard?.n).toBe(WEB_DEBUG_CARD_MAX_COUNT);
        expect(u.webDebugCard?.summary).toHaveLength(WEB_DEBUG_CARD_MAX_SUMMARY_ITEMS);
      }
    }
  });
});
