/**
 * 全 8 引擎（omp / pi / kimi / opencode / dsh / claude / codex / antigravity）
 * 「引导中（steer）遇用户主动停止回合」P2 综合回归与竞态矩阵。
 *
 * 覆盖权威方案（v2）全部不变量 I1–I6 与 Kimi XAgent 审核 P0-1..P0-6：
 *  1. 全 8 引擎：steer 受理 → 停止 → turn.ended（含退化 stopReason 早盖章）→ 无假气泡 + 原位留队 + 无后续自动派发 + command 不提前结算；
 *  2. confirmable：同代真实迟到确认仅放行一次（二次去重），且引擎自起 turn.started 不解锁 userStopLatch；
 *  3. boundary-emulated：end_turn 正常回显；error / cancelled / interrupted / userStopped 均无假回显；
 *  4. error 自动重试：主命令继续 retry，退回 steer 不被重绑；非重试 error 后 4s hold 到期不误自动派发；
 *  5. steer RPC 跨过 turn.ended：confirmable 与 boundary 补偿取消闭环；
 *  6. bumpEpoch / closeSession：无 steer.unsettled-at-turn-end、无旧 command 复活、换代后不盲发；
 *  7. 赛马状态机：accepted → returned → 同代真实迟到确认仅一次，阶段不自动推进；
 *  8. DSH 适配器直连验证：updateQueue remove 只对 spliced 确认的 engineItemId 发出，finishTurn(error) 与 runTurn finally 补偿闭环。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineId, PermissionMode, SessionMeta } from '@shared/types';
import { applyRaceTransition, type RaceRuntimeState } from '@shared/raceReducer';
import type { RaceGroup } from '@shared/race';
import { SessionManager } from '../../src/main/engine/SessionManager';
import { DshAdapter } from '../../src/main/engine/dsh/DshAdapter';
import { normalizeFollowItem } from '../../src/main/engine/dsh/protocol';
import {
  FakeDshHost,
  createFakeKimiSession,
  createTestLiveSession,
  createTestSessionManager,
  dshAdapterSeam,
  hookMethod,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../helpers/engineCompatibility/adapterTestSeams';

const tmpState = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => tmpState.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  tmpState.dir = mkdtempSync(join(tmpdir(), 'steer-stop-all-'));
  dirs.push(tmpState.dir);
});

afterEach(async () => {
  while (managers.length > 0) {
    const sm = managers.pop()!;
    try {
      await sm.disposeAll();
    } catch {
      /* ignore */
    }
  }
  vi.useRealTimers();
  for (const d of dirs.splice(0)) {
    rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

function makeSM(opts?: { enableRetry?: boolean }): SessionManager {
  const { sm } = createTestSessionManager(tmpState.dir, {
    notifications: { taskComplete: false, question: false, error: false },
    ...(opts?.enableRetry
      ? { errorRetry: { enabled: true, maxAttempts: 2, initialDelayMs: 1_000, maxDelayMs: 2_000, jitterRatio: 0 } }
      : {}),
  });
  managers.push(sm);
  return sm;
}

function captureForwarded(sm: SessionManager, sessionId: string): EngineEvent[] {
  const out: EngineEvent[] = [];
  hookMethod<[string, EngineEvent], unknown>(sm, 'forward', (orig) => (sid, ev) => {
    if (sid === sessionId) out.push(ev);
    return orig(sid, ev);
  });
  return out;
}

function metaOf(id: string, engine: EngineId, status: SessionMeta['status'] = 'running'): SessionMeta {
  return makeTestSessionMeta(id, engine, { status });
}

describe('P2-1 全 8 引擎：steer 受理 → 用户停止 → turn.ended 统一收敛', () => {
  const STEERABLE_ENGINES: Array<{
    engine: EngineId;
    confirmable: boolean;
    topology: 'in-turn' | 'turn-splitting' | 'hybrid';
    degradedStopReason: string;
  }> = [
    { engine: 'omp', confirmable: false, topology: 'in-turn', degradedStopReason: 'cancelled' },
    { engine: 'pi', confirmable: false, topology: 'in-turn', degradedStopReason: 'cancelled' },
    { engine: 'kimi', confirmable: true, topology: 'hybrid', degradedStopReason: 'end_turn' },
    { engine: 'opencode', confirmable: true, topology: 'turn-splitting', degradedStopReason: 'end_turn' },
    { engine: 'dsh', confirmable: true, topology: 'in-turn', degradedStopReason: 'cancelled' },
    { engine: 'claude', confirmable: true, topology: 'hybrid', degradedStopReason: 'end_turn' },
    { engine: 'codex', confirmable: true, topology: 'in-turn', degradedStopReason: 'interrupted' },
  ];

  it.each(STEERABLE_ENGINES)(
    '$engine（confirmable=$confirmable, topology=$topology）：停止后无假气泡、steer.cancelled 先于 turn.ended、原位留队、不自动派发、command 不提前结算',
    async ({ engine, confirmable, topology, degradedStopReason }) => {
      const sm = makeSM();
      const sid = `s-${engine}`;
      const promptCalls: string[] = [];
      const adapter = makeFakeEngineAdapter({
        prompt: vi.fn(async (text: string) => {
          promptCalls.push(text);
        }),
        steer: vi.fn(async () => true),
        steerConfirmable: confirmable,
        steerTurnTopology: topology,
        cancel: vi.fn(async () => {
          // 模拟引擎在 cancel 后按退化或中止 stopReason 收尾。
          sessionManagerSeam(sm).onEngineEvent(sid, {
            type: 'turn.ended',
            turnId: 1,
            stopReason: degradedStopReason,
            backgroundPending: false,
          });
          sessionManagerSeam(sm).onEngineEvent(sid, { type: 'session.status', status: 'idle' });
        }),
        dispose: async () => undefined,
      });
      sessionManagerSeam(sm).sessions.set(sid, createTestLiveSession(metaOf(sid, engine, 'running'), { adapter }));
      const events = captureForwarded(sm, sid);

      sessionManagerSeam(sm).onEngineEvent(sid, { type: 'turn.started', turnId: 1, origin: 'user' });
      const first = sm.outboxEnqueue({ sessionId: sid, text: '先排第一条', commandId: `cmd-${engine}-1` });
      const second = sm.outboxEnqueue({ sessionId: sid, text: '待引导第二条', commandId: `cmd-${engine}-2` });
      const secondId = second.enqueued!.id;

      const settled: string[] = [];
      sm.onCommandSettled(`cmd-${engine}-2`, (s) => settled.push(s.reason));

      await expect(sm.outboxSteer(sid, secondId)).resolves.toMatchObject({ outcome: 'steered' });
      expect(sm.outboxList(sid).find((q) => q.id === secondId)?.steering).toBe(true);

      // 用户点击停止回合
      await sm.cancel(sid);
      await vi.advanceTimersByTimeAsync(5_000);

      // 1. 严禁伪造 user.echo
      expect(events.filter((e) => e.type === 'user.echo' && e.messageId === secondId)).toEqual([]);
      // 2. steer.cancelled 必须在 turn.ended 之前到达，且 turn.ended 早盖章 userStopped=true
      const cancelIdx = events.findIndex((e) => e.type === 'steer.cancelled' && e.messageId === secondId);
      const endIdx = events.findIndex((e) => e.type === 'turn.ended' && e.turnId === 1);
      expect(cancelIdx).toBeGreaterThanOrEqual(0);
      expect(endIdx).toBeGreaterThan(cancelIdx);
      const endEvt = events[endIdx] as Extract<EngineEvent, { type: 'turn.ended' }>;
      expect(endEvt.userStopped).toBe(true);
      // 3. 原位留队（顺序维持 [first, second] 且 steering 清除）
      expect(sm.outboxList(sid).map((q) => ({ id: q.id, steering: Boolean(q.steering) }))).toEqual([
        { id: first.enqueued!.id, steering: false },
        { id: secondId, steering: false },
      ]);
      // 4. userStopLatch 扣留队列，推进 5s 不自动派发
      expect(sm.isUserStopped(sid)).toBe(true);
      expect(promptCalls).toEqual([]);
      // 5. command 不提前结算，退回 queued
      expect(settled).toEqual([]);
      expect(sm.commandCausality.entryOf(`cmd-${engine}-2`)?.status).toBe('queued');
      // 6. TurnInvariantLedger 零 steer 未结算违规
      const invViolations = sessionManagerSeam(sm).turnInvariants.evaluateSilentFinalize(sid, engine);
      expect(invViolations.filter((v) => v.code === 'steer.unsettled-at-turn-end')).toEqual([]);
    },
  );

  it('antigravity（unsupported）：不支持原生 steer，停止后严格扣留队列且零 steer 事件', async () => {
    const sm = makeSM();
    const sid = 's-agy';
    const promptCalls: string[] = [];
    const adapter = makeFakeEngineAdapter({
      prompt: vi.fn(async (text: string) => {
        promptCalls.push(text);
      }),
      cancel: vi.fn(async () => {
        sessionManagerSeam(sm).onEngineEvent(sid, { type: 'turn.ended', turnId: 1, stopReason: 'cancelled', backgroundPending: false });
        sessionManagerSeam(sm).onEngineEvent(sid, { type: 'session.status', status: 'idle' });
      }),
      dispose: async () => undefined,
    });
    sessionManagerSeam(sm).sessions.set(sid, createTestLiveSession(metaOf(sid, 'antigravity', 'running'), { adapter }));
    const events = captureForwarded(sm, sid);

    sessionManagerSeam(sm).onEngineEvent(sid, { type: 'turn.started', turnId: 1, origin: 'user' });
    const q1 = sm.outboxEnqueue({ sessionId: sid, text: 'agy-1', commandId: 'cmd-agy-1' });
    const q2 = sm.outboxEnqueue({ sessionId: sid, text: 'agy-2', commandId: 'cmd-agy-2' });

    await expect(sm.outboxSteer(sid, q2.enqueued!.id)).resolves.toMatchObject({ outcome: 'rejected', fallbackToQueue: 'moved' });
    await sm.cancel(sid);
    await vi.advanceTimersByTimeAsync(5_000);

    expect(events.filter((e) => e.type === 'steer.confirmed' || e.type === 'steer.cancelled')).toEqual([]);
    expect(sm.outboxList(sid).map((q) => q.id)).toEqual([q2.enqueued!.id, q1.enqueued!.id]);
    expect(promptCalls).toEqual([]);
    expect(sm.isUserStopped(sid)).toBe(true);
  });
});

describe('P2-2 confirmable 迟到真实确认（I4）与 P0-1 停止闩锁防引擎自起解锁', () => {
  it('同代真实迟到确认仅放行一次并重绑消费原项，引擎自起 turn.started 不解锁 userStopLatch', async () => {
    const sm = makeSM();
    const sid = 's-late-latch';
    const promptCalls: string[] = [];
    const adapter = makeFakeEngineAdapter({
      prompt: vi.fn(async (text: string) => {
        promptCalls.push(text);
      }),
      steer: vi.fn(async () => true),
      steerConfirmable: true,
      steerTurnTopology: 'hybrid',
      cancel: vi.fn(async () => {
        sessionManagerSeam(sm).onEngineEvent(sid, { type: 'turn.ended', turnId: 1, stopReason: 'cancelled', backgroundPending: false });
        sessionManagerSeam(sm).onEngineEvent(sid, { type: 'session.status', status: 'idle' });
      }),
      dispose: async () => undefined,
    });
    sessionManagerSeam(sm).sessions.set(sid, createTestLiveSession(metaOf(sid, 'claude', 'running'), { adapter }));
    const events = captureForwarded(sm, sid);

    sessionManagerSeam(sm).onEngineEvent(sid, { type: 'turn.started', turnId: 1, origin: 'user' });
    const qSteer = sm.outboxEnqueue({ sessionId: sid, text: 'race-consumed', commandId: 'cmd-late-1' });
    const qRest = sm.outboxEnqueue({ sessionId: sid, text: 'must-stay-held', commandId: 'cmd-rest-2' });
    const steerId = qSteer.enqueued!.id;

    await expect(sm.outboxSteer(sid, steerId)).resolves.toMatchObject({ outcome: 'steered' });
    await sm.cancel(sid);

    // 1. 停止后引擎实际已消费该条，稍后送达同代真实 steer.confirmed（重复发两次测试去重）
    sessionManagerSeam(sm).onEngineEvent(sid, { type: 'steer.confirmed', turnId: 1, messageId: steerId });
    sessionManagerSeam(sm).onEngineEvent(sid, { type: 'steer.confirmed', turnId: 1, messageId: steerId });

    // 仅放行一次真实回显，且只消费原项，其余排队项仍在队
    expect(events.filter((e) => e.type === 'user.echo' && e.messageId === steerId)).toHaveLength(1);
    expect(sm.outboxList(sid).map((q) => q.id)).toEqual([qRest.enqueued!.id]);
    expect(sm.commandCausality.entryOf('cmd-late-1')).toMatchObject({ status: 'steered', turnId: 1 });

    // 2. 即使引擎自发拉起新回合 turn.started(2) 再收尾，也不得解锁 userStopLatch 或放跑 qRest
    sessionManagerSeam(sm).onEngineEvent(sid, { type: 'turn.started', turnId: 2, origin: 'continuation' });
    expect(sm.isUserStopped(sid)).toBe(true);
    sessionManagerSeam(sm).onEngineEvent(sid, { type: 'turn.ended', turnId: 2, stopReason: 'end_turn', backgroundPending: false });
    sessionManagerSeam(sm).onEngineEvent(sid, { type: 'session.status', status: 'idle' });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(sm.isUserStopped(sid)).toBe(true);
    expect(promptCalls).toEqual([]);
    expect(sm.outboxList(sid).map((q) => q.id)).toEqual([qRest.enqueued!.id]);
  });
});

describe('P2-4 error 与自动重试因果隔离 + 非重试 errorHoldLatch', () => {
  it('boundary-emulated 遇 error 取消 steer 且退回项不被自动重试重绑；非重试 error 4s 后不误自动派发', async () => {
    // 场景 A：自动重试期间主命令重开，退回 steer 不被 bindTurnStarted 劫持
    const smRetry = makeSM({ enableRetry: true });
    const sidRetry = 's-err-retry';
    const adapterRetry = makeFakeEngineAdapter({
      prompt: vi.fn(async () => undefined),
      steer: vi.fn(async () => true),
      dispose: async () => undefined,
    });
    sessionManagerSeam(smRetry).sessions.set(sidRetry, createTestLiveSession(metaOf(sidRetry, 'omp', 'running'), { adapter: adapterRetry }));
    const retryEvents = captureForwarded(smRetry, sidRetry);

    smRetry.commandCausality.registerDispatch('cmd-primary', sidRetry, 'user');
    sessionManagerSeam(smRetry).onEngineEvent(sidRetry, { type: 'turn.started', turnId: 1, origin: 'user' });
    const qSteer = smRetry.outboxEnqueue({ sessionId: sidRetry, text: 'stay-queued', commandId: 'cmd-steer-err' });
    const steerId = qSteer.enqueued!.id;
    await expect(smRetry.outboxSteer(sidRetry, steerId)).resolves.toMatchObject({ outcome: 'steered' });

    // 瞬时错误触发自动重试
    sessionManagerSeam(smRetry).onEngineEvent(sidRetry, {
      type: 'error',
      turnId: 1,
      source: 'engine',
      message: '503 service unavailable',
      transient: true,
    });
    sessionManagerSeam(smRetry).onEngineEvent(sidRetry, {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'error',
      backgroundPending: false,
    });

    // 无假回显，steer 退回队列且 command 退回 queued（不再是 steered）
    expect(retryEvents.filter((e) => e.type === 'user.echo' && e.messageId === steerId)).toEqual([]);
    expect(smRetry.commandCausality.entryOf('cmd-steer-err')?.status).toBe('queued');
    expect(smRetry.commandCausality.entryOf('cmd-primary')?.status).toBe('dispatched');

    // 重试回合 2 启动：只绑主命令，绝不误绑退回的 steer
    const steerSettlements: string[] = [];
    smRetry.onCommandSettled('cmd-steer-err', (s) => steerSettlements.push(s.reason));
    sessionManagerSeam(smRetry).onEngineEvent(sidRetry, { type: 'turn.started', turnId: 2, origin: 'user' });
    expect(smRetry.commandIdForTurn(sidRetry, 2, 0)).toBe('cmd-primary');
    expect(smRetry.commandCausality.entryOf('cmd-steer-err')?.status).toBe('queued');
    sessionManagerSeam(smRetry).onEngineEvent(sidRetry, { type: 'turn.ended', turnId: 2, stopReason: 'end_turn', backgroundPending: false });
    expect(steerSettlements).toEqual([]);

    // 场景 B：非重试 error 收尾后，即使 4s engineCancelledHoldTimer 到期也不得意外自动派发
    const smPerm = makeSM({ enableRetry: false });
    const sidPerm = 's-err-perm';
    const permPrompts: string[] = [];
    const adapterPerm = makeFakeEngineAdapter({
      prompt: vi.fn(async (t: string) => {
        permPrompts.push(t);
      }),
      steer: vi.fn(async () => true),
      dispose: async () => undefined,
    });
    sessionManagerSeam(smPerm).sessions.set(sidPerm, createTestLiveSession(metaOf(sidPerm, 'pi', 'running'), { adapter: adapterPerm }));
    sessionManagerSeam(smPerm).onEngineEvent(sidPerm, { type: 'turn.started', turnId: 1, origin: 'user' });
    const qPerm = smPerm.outboxEnqueue({ sessionId: sidPerm, text: 'do-not-auto-fire-on-error', commandId: 'cmd-perm' });
    await expect(smPerm.outboxSteer(sidPerm, qPerm.enqueued!.id)).resolves.toMatchObject({ outcome: 'steered' });
    sessionManagerSeam(smPerm).onEngineEvent(sidPerm, { type: 'turn.ended', turnId: 1, stopReason: 'error', backgroundPending: false });
    sessionManagerSeam(smPerm).onEngineEvent(sidPerm, { type: 'session.status', status: 'idle' });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(permPrompts).toEqual([]);
    expect(smPerm.outboxList(sidPerm).map((q) => q.id)).toEqual([qPerm.enqueued!.id]);
  });
});

describe('P2-5 & P2-6 steer RPC 跨过 turn.ended（补偿取消）与 bumpEpoch / closeSession 结算', () => {
  it('boundary 与 confirmable：steer RPC 在 turn.ended(cancelled) 之后返回时走补偿取消，无假回显、零未结算不变量', async () => {
    for (const cfg of [
      { sid: 's-race-boundary', engine: 'omp' as const, confirmable: false },
      { sid: 's-race-confirm', engine: 'kimi' as const, confirmable: true },
    ]) {
      const sm = makeSM();
      let resolveSteer!: (v: boolean) => void;
      const adapter = makeFakeEngineAdapter({
        steer: vi.fn(
          () =>
            new Promise<boolean>((resolve) => {
              resolveSteer = resolve;
            }),
        ),
        steerConfirmable: cfg.confirmable,
        steerTurnTopology: cfg.confirmable ? 'hybrid' : 'in-turn',
        cancel: vi.fn(async () => undefined),
        dispose: async () => undefined,
      });
      sessionManagerSeam(sm).sessions.set(cfg.sid, createTestLiveSession(metaOf(cfg.sid, cfg.engine, 'running'), { adapter }));
      const events = captureForwarded(sm, cfg.sid);

      sessionManagerSeam(sm).onEngineEvent(cfg.sid, { type: 'turn.started', turnId: 1, origin: 'user' });
      const enq = sm.outboxEnqueue({ sessionId: cfg.sid, text: 'in-flight-steer', commandId: `cmd-${cfg.sid}` });
      const itemId = enq.enqueued!.id;

      // 发起 steer（RPC 挂起在途）
      const steerPromise = sm.outboxSteer(cfg.sid, itemId);
      await vi.advanceTimersByTimeAsync(0);

      // 期间 turn.ended(cancelled) 到达
      sessionManagerSeam(sm).onEngineEvent(cfg.sid, {
        type: 'turn.ended',
        turnId: 1,
        stopReason: 'cancelled',
        userStopped: true,
        backgroundPending: false,
      });

      // 随后迟到的 steer RPC 返回 true
      resolveSteer(true);
      await steerPromise;
      await vi.advanceTimersByTimeAsync(5_000);

      expect(events.filter((e) => e.type === 'user.echo' && e.messageId === itemId)).toEqual([]);
      expect(events.filter((e) => e.type === 'steer.cancelled' && e.messageId === itemId)).toHaveLength(1);
      expect(sm.outboxList(cfg.sid).map((q) => ({ id: q.id, steering: Boolean(q.steering) }))).toEqual([
        { id: itemId, steering: false },
      ]);
      expect(sm.commandCausality.entryOf(`cmd-${cfg.sid}`)?.status).toBe('queued');
      const invViolations = sessionManagerSeam(sm).turnInvariants.evaluateSilentFinalize(cfg.sid, cfg.engine);
      expect(invViolations.filter((v) => v.code === 'steer.unsettled-at-turn-end')).toEqual([]);
    }
  });

  it('bumpEpoch 与 closeSession：结算未回显 steer、清因果防复活、换代后不盲目自动重发', async () => {
    const sm = makeSM();
    const sid = 's-epoch-close';
    const promptCalls: string[] = [];
    const adapter = makeFakeEngineAdapter({
      prompt: vi.fn(async (t: string) => {
        promptCalls.push(t);
      }),
      steer: vi.fn(async () => true),
      dispose: async () => undefined,
    });
    const live = createTestLiveSession(metaOf(sid, 'omp', 'running'), { adapter });
    sessionManagerSeam(sm).sessions.set(sid, live);
    const events = captureForwarded(sm, sid);

    sessionManagerSeam(sm).onEngineEvent(sid, { type: 'turn.started', turnId: 1, origin: 'user' });
    const enq = sm.outboxEnqueue({ sessionId: sid, text: 'epoch-steer', commandId: 'cmd-epoch-1' });
    const itemId = enq.enqueued!.id;
    await expect(sm.outboxSteer(sid, itemId)).resolves.toMatchObject({ outcome: 'steered' });

    // 模拟适配器换代（如 cancel 超时退役或进程崩溃）
    sessionManagerSeam(sm).bumpAdapterEpoch(live);
    live.meta.status = 'idle';
    await vi.advanceTimersByTimeAsync(5_000);

    expect(events.filter((e) => e.type === 'user.echo')).toEqual([]);
    expect(events.filter((e) => e.type === 'steer.cancelled' && e.messageId === itemId)).toHaveLength(1);
    expect(sm.commandCausality.entryOf('cmd-epoch-1')?.status).toBe('queued');
    expect(sm.isUserStopped(sid)).toBe(true);
    expect(promptCalls).toEqual([]);

    // 下一回合不得把 cmd-epoch-1 复活绑定
    const settlements: string[] = [];
    sm.onCommandSettled('cmd-epoch-1', (s) => settlements.push(s.reason));
    sessionManagerSeam(sm).onEngineEvent(sid, { type: 'turn.started', turnId: 2, origin: 'user' });
    sessionManagerSeam(sm).onEngineEvent(sid, { type: 'turn.ended', turnId: 2, stopReason: 'end_turn', backgroundPending: false });
    expect(settlements).toEqual([]);

    // closeSession 路径同样结算 invariant，零 steer.unsettled-at-turn-end
    const smClose = makeSM();
    const sidClose = 's-close-inv';
    sessionManagerSeam(smClose).sessions.set(
      sidClose,
      createTestLiveSession(metaOf(sidClose, 'omp', 'running'), {
        adapter: makeFakeEngineAdapter({ steer: vi.fn(async () => true), dispose: async () => undefined }),
      }),
    );
    const closeEvents = captureForwarded(smClose, sidClose);
    sessionManagerSeam(smClose).onEngineEvent(sidClose, { type: 'turn.started', turnId: 1, origin: 'user' });
    const enqClose = smClose.outboxEnqueue({ sessionId: sidClose, text: 'close-steer', commandId: 'cmd-close-1' });
    await expect(smClose.outboxSteer(sidClose, enqClose.enqueued!.id)).resolves.toMatchObject({ outcome: 'steered' });

    const silentSpy = vi.spyOn(
      sessionManagerSeam(smClose).turnInvariants,
      'evaluateSilentFinalize',
    );
    await smClose.close(sidClose);

    expect(closeEvents.filter((e) => e.type === 'user.echo')).toEqual([]);
    expect(closeEvents.filter((e) => e.type === 'steer.cancelled' && e.messageId === enqClose.enqueued!.id)).toHaveLength(1);
    expect(silentSpy).toHaveBeenCalled();
    const violations = (silentSpy.mock.results[0]?.value ?? []) as ReadonlyArray<{ code: string }>;
    expect(violations.filter((v) => v.code === 'steer.unsettled-at-turn-end')).toEqual([]);
  });
});

describe('P2-7 & P2-8 赛马 steer 退回与迟到确认 + DSH / Kimi KAP 适配器协议验证', () => {
  it('赛马：accepted → returned（steer.cancelled）→ 真实迟到 user.echo 仅消费一次且不自动推进阶段', () => {
    const baseGroup: RaceGroup = {
      id: 'race-1',
      prompt: 'test race',
      cwd: '/repo',
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5', label: 'A' },
        racerB: { engine: 'claude', modelId: 'claude-sonnet', label: 'B' },
        judge: { engine: 'codex', modelId: 'gpt-5', label: 'Judge' },
        builder: { engine: 'codex', modelId: 'gpt-5', label: 'Builder' },
      },
      stage: 'building',
      sessions: {},
      finalPlanVersion: 1,
      annotations: [],
      repairRound: 0,
      maxRepairRounds: 2,
      revision: 1,
      stageNotes: {},
      createdAt: 1000,
      updatedAt: 1000,
    };
    const baseRuntime: RaceRuntimeState = {
      chainActive: true,
      resuming: false,
      revertingBuilder: false,
      retryingRoles: [],
      generation: 1,
      activeAttempts: {},
      bgDrainSessions: [],
      roleAt: {},
      pendingSteers: {
        builder: [
          {
            id: 'steer-r1',
            sessionId: 'sess-A',
            text: '调整架构',
            status: 'accepted',
            createdAt: 1000,
          },
        ],
      },
    };

    const afterReturn = applyRaceTransition(
      baseGroup,
      baseRuntime,
      {
        type: 'runtime.steerReturned',
        sessionId: 'sess-A',
        messageId: 'steer-r1',
        reason: 'engine',
      },
      { now: 2000 },
    );
    expect(afterReturn.record.stage).toBe('building');
    expect(afterReturn.runtime.pendingSteers.builder?.[0]?.status).toBe('returned');

    // 真实迟到消费：从未消费退回态转 consumed 并写入 stageNotes，阶段不变
    const afterLateConsume = applyRaceTransition(
      afterReturn.record,
      afterReturn.runtime,
      {
        type: 'runtime.steerConsumed',
        sessionId: 'sess-A',
        messageId: 'steer-r1',
      },
      { now: 2500 },
    );
    expect(afterLateConsume.record.stage).toBe('building');
    expect(afterLateConsume.runtime.pendingSteers.builder).toBeUndefined();
    expect(afterLateConsume.record.stageNotes?.builder).toHaveLength(1);

    // 二次重放幂等（noop），不重复追加 stageNote
    const afterDup = applyRaceTransition(
      afterLateConsume.record,
      afterLateConsume.runtime,
      {
        type: 'runtime.steerConsumed',
        sessionId: 'sess-A',
        messageId: 'steer-r1',
      },
      { now: 2600 },
    );
    expect(afterDup.rejectionReason).toBe('noop');
    expect(afterDup.record.stageNotes?.builder).toEqual(afterLateConsume.record.stageNotes?.builder);
  });

  it('DSH 适配器：cancel 仅对 spliced 确认的 engineItemId 发 updateQueue remove 再 session/cancel，finishTurn(error) 取消 pending', async () => {
    const rpcCalls: Array<{ method: string; args: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', async (_url: unknown, init?: { body?: unknown }) => {
      const req = JSON.parse(String(init?.body)) as {
        rpcId: string;
        method: string;
        payload: { args: Record<string, unknown> };
      };
      rpcCalls.push({ method: req.method, args: req.payload.args });
      const value = req.method === 'session/prompt' || req.method === 'session/updateQueue' ? { accepted: true } : {};
      return new Response(
        JSON.stringify({ type: 'server-response', rpcId: req.rpcId, result: { ok: true, value } }),
        { status: 200 },
      );
    });

    const events: EngineEvent[] = [];
    const adapter = new DshAdapter(
      { sessionId: 'app-dsh-1', cwd: tmpState.dir, modelId: 'deepseek-chat', permissionMode: 'default' as PermissionMode },
      new FakeDshHost(),
      (e) => events.push(e),
    );
    const seam = dshAdapterSeam(adapter);
    seam.setSessionID('dsh-s1');
    seam.setTurnId(1);
    seam.setTurnDone(() => undefined);

    try {
      // 注入 2 条 steer：第一条收到 spliced 回填 engineItemId，第二条尚未 spliced
      await expect(adapter.steer('s1', undefined, 'm-spliced')).resolves.toBe(true);
      await expect(adapter.steer('s2', undefined, 'm-unspliced')).resolves.toBe(true);

      const steerReqs = rpcCalls.filter((c) => c.method === 'session/prompt');
      expect(steerReqs).toHaveLength(2);
      const firstRpcId = String((steerReqs[0]!.args.request as { requestId?: string }).requestId);

      const splicedEvt = normalizeFollowItem('dsh-s1', {
        type: 'event',
        event: {
          type: 'agent/inbox/spliced',
          seq: 10,
          time: 10,
          data: {
            target: 'next-step',
            start: 0,
            inserted: [
              {
                id: 'eng-item-1',
                role: 'user',
                content: [{ type: 'text', text: 's1' }],
                source: { kind: 'user', rpcId: firstRpcId },
              },
            ],
          },
        },
      });
      expect(splicedEvt).toBeTruthy();
      seam.onEvent(splicedEvt!);

      rpcCalls.length = 0;
      await adapter.cancel();

      // 仅对已回填真实 engineItemId 的 eng-item-1 发 remove，绝不拿第二条 requestId 猜；且在 session/cancel 之前
      const methods = rpcCalls.map((c) => c.method);
      expect(methods).toEqual(['session/updateQueue', 'session/cancel']);
      expect(rpcCalls[0]!.args).toMatchObject({
        request: { sessionId: 'dsh-s1', itemId: 'eng-item-1', action: { kind: 'remove' } },
      });

      // 收尾（哪怕退化为 error）：pending 全部在 turn.ended 前发 steer.cancelled
      const endEvt = normalizeFollowItem('dsh-s1', {
        type: 'event',
        event: { type: 'turn/end', seq: 11, time: 11, data: { turn: 1, reason: { kind: 'error', message: 'aborted' } } },
      });
      expect(endEvt).toBeTruthy();
      seam.onEvent(endEvt!);

      const cancelIds = events
        .filter((e): e is Extract<EngineEvent, { type: 'steer.cancelled' }> => e.type === 'steer.cancelled')
        .map((e) => e.messageId);
      expect(cancelIds).toContain('m-spliced');
      expect(cancelIds).toContain('m-unspliced');
      const lastCancelIdx = Math.max(
        events.findIndex((e) => e.type === 'steer.cancelled' && e.messageId === 'm-spliced'),
        events.findIndex((e) => e.type === 'steer.cancelled' && e.messageId === 'm-unspliced'),
      );
      const turnEndIdx = events.findIndex((e) => e.type === 'turn.ended');
      expect(turnEndIdx).toBeGreaterThan(lastCancelIdx);
    } finally {
      await adapter.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('Kimi KAP 适配器：cancel 并行先 abort steer prompt 再 abort 主 prompt；无 steer 时零额外请求；steer 跨越 cancel 立即补 abort', async () => {
    vi.useRealTimers();
    const apiCalls: Array<{ method: string; path: string }> = [];
    let holdSteerPost = false;
    let releaseSteerPost!: () => void;
    let mainSeq = 0;
    let steerSeq = 0;
    let steerMode = false;

    const kimi = createFakeKimiSession({
      sessionId: 'kap-s1',
      cwd: tmpState.dir,
      permissionMode: 'default',
      turnTimeoutMin: 10,
      onRest: (method, path) => {
        apiCalls.push({ method, path });
        if (method === 'POST' && path === '/sessions/kap-s1/prompts') {
          if (!steerMode) {
            mainSeq += 1;
            return { prompt_id: `p-main-${mainSeq}`, status: 'running' };
          }
          steerSeq += 1;
          const id = `p-steer-${steerSeq}`;
          if (holdSteerPost) {
            return new Promise<void>((r) => {
              releaseSteerPost = r;
            }).then(() => ({ prompt_id: id, status: 'queued' }));
          }
          return { prompt_id: id, status: 'queued' };
        }
        return undefined;
      },
    });
    const now = new Date().toISOString();

    try {
      await kimi.start();

      // 1. 正常注册 steer 后点 cancel：先 abort p-steer-1，再 abort p-main-1
      const p1 = kimi.adapter.prompt('main-1');
      await vi.waitFor(() => expect(apiCalls.some((c) => c.method === 'POST' && c.path === '/sessions/kap-s1/prompts')).toBe(true));
      steerMode = true;
      await expect(kimi.adapter.steer('steer-kap-1', undefined, 'm-kap-1')).resolves.toBe(true);
      apiCalls.length = 0;
      await kimi.adapter.cancel();
      expect(apiCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
        'POST /sessions/kap-s1/prompts/p-steer-1:abort',
        'POST /sessions/kap-s1/prompts/p-main-1:abort',
      ]);

      // 哪怕服务端把 stopReason 退化成 completed，因 cancelledTurns 已记录 localTurn=1，仍取消待确认项（不依赖 cancelRequested）
      await kimi.pushTurnStarted({ turn_id: 't-1', ordinal: 1, kind: 'agent', status: 'running', started_at: now, steps: [] });
      await kimi.pushItemStarted('t-1', {
        type: 'user_message',
        item_id: 'um-1',
        status: 'ended',
        outcome: 'completed',
        created_at: now,
        prompt_ids: ['p-main-1'],
        placement: 'opener',
        origin: {},
        text: 'main-1',
      });
      await kimi.pushTurnEnded({ turn_id: 't-1', ordinal: 1, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] });
      await p1;
      expect(kimi.events.filter((e) => e.type === 'steer.cancelled' && e.messageId === 'm-kap-1')).toHaveLength(1);

      // 2. 无 pending steer 时 cancel 零额外请求（只 abort 主 prompt）
      steerMode = false;
      apiCalls.length = 0;
      const p2 = kimi.adapter.prompt('main-2');
      await vi.waitFor(() => expect(apiCalls.some((c) => c.method === 'POST' && c.path === '/sessions/kap-s1/prompts')).toBe(true));
      apiCalls.length = 0;
      await kimi.adapter.cancel();
      expect(apiCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
        'POST /sessions/kap-s1/prompts/p-main-2:abort',
      ]);
      await kimi.pushTurnStarted({ turn_id: 't-2', ordinal: 2, kind: 'agent', status: 'running', started_at: now, steps: [] });
      await kimi.pushItemStarted('t-2', {
        type: 'user_message',
        item_id: 'um-2',
        status: 'ended',
        outcome: 'completed',
        created_at: now,
        prompt_ids: ['p-main-2'],
        placement: 'opener',
        origin: {},
        text: 'main-2',
      });
      await kimi.pushTurnEnded({ turn_id: 't-2', ordinal: 2, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] });
      await p2;

      // 3. steer() 在 await POST /prompts 期间遇到 cancel()：返回后立即补 abort 新 prompt_id 且返回 false
      steerMode = false;
      apiCalls.length = 0;
      const p3 = kimi.adapter.prompt('main-3');
      await vi.waitFor(() => expect(apiCalls.some((c) => c.method === 'POST' && c.path === '/sessions/kap-s1/prompts')).toBe(true));
      steerMode = true;
      apiCalls.length = 0;
      holdSteerPost = true;
      const inflightSteer = kimi.adapter.steer('late-kap-steer', undefined, 'm-kap-race');
      await vi.waitFor(() => expect(apiCalls.some((c) => c.method === 'POST' && c.path === '/sessions/kap-s1/prompts')).toBe(true));
      await kimi.adapter.cancel();
      holdSteerPost = false;
      releaseSteerPost();
      await expect(inflightSteer).resolves.toBe(false);
      await vi.waitFor(() =>
        expect(apiCalls.map((c) => `${c.method} ${c.path}`)).toContain(
          'POST /sessions/kap-s1/prompts/p-steer-2:abort',
        ),
      );
      await kimi.pushTurnStarted({ turn_id: 't-3', ordinal: 3, kind: 'agent', status: 'running', started_at: now, steps: [] });
      await kimi.pushItemStarted('t-3', {
        type: 'user_message',
        item_id: 'um-3',
        status: 'ended',
        outcome: 'completed',
        created_at: now,
        prompt_ids: ['p-main-3'],
        placement: 'opener',
        origin: {},
        text: 'main-3',
      });
      await kimi.pushTurnEnded({ turn_id: 't-3', ordinal: 3, kind: 'agent', status: 'ended', outcome: 'completed', started_at: now, ended_at: now, steps: [] });
      await p3;
    } finally {
      await kimi.dispose();
    }
  });
});
