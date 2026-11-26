/**
 * RoleTurnRunner unit tests:
 *  - 7-tuple causal identity & 10-state attempt transitions via domain envelopes
 *  - Ingress dropping of stale generation / adapterEpoch / foreign turnId events
 *  - Contract 569: idle bg-drain cancel avoids calling adapter cancelTurn
 *  - Contract 350: retire-session enforces strict ordering:
 *      cancel/bg-drain clear -> close timing windows -> unbind session
 *  - Retry backoff cancellation ('user-stop' vs 'supersede')
 *  - SessionManager.turnSettlementProfileFor single-source quiet window check
 */

import { describe, expect, it, vi } from 'vitest';
import type { EngineEventEnvelope } from '@shared/types';
import type { RaceGroup, RaceRole } from '@shared/race';
import { resolvePluginProtocolProfile } from '../engine/engineRegistry';
import { markEventProducerEpoch } from '../engine/session/commandCausality';
import { settleEngineTurn } from '../infra/turnSettle';
import { RoleTurnRunner, type RoleTurnRunnerHost } from './RoleTurnRunner';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

function makeGroup(over: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'race-1',
    prompt: 'test',
    cwd: '/tmp/repo',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'codex', modelId: 'gpt-5' },
    },
    stage: 'building',
    sessions: { builder: 'sid-builder-1' },
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

function makeRunnerHarness() {
  const order: string[] = [];
  let gen = 0;
  let terminal = false;
  let epoch = 2;
  let foregroundBusy = true;
  let domainListener: ((batch: readonly EngineEventEnvelope[]) => void) | undefined;
  let turnEndedCb:
    | ((stopReason: string, usage?: { inputTokens?: number; outputTokens?: number }, quota?: boolean, costUsd?: number) => void)
    | undefined;
  let promptImpl: () => Promise<void> = async () => undefined;
  const group = makeGroup();
  let idSeq = 0;
  const commandOwners = new Map<string, string>();

  const host: RoleTurnRunnerHost = {
    prompt: vi.fn(async () => promptImpl()),
    cancelTurn: vi.fn(() => {
      order.push('cancelTurn');
    }),
    transcript: () => 'output text',
    onTurnEnded: (_sid, cb) => {
      turnEndedCb = cb as never;
      return () => {
        turnEndedCb = undefined;
      };
    },
    isSessionBusy: () => foregroundBusy,
    isForegroundBusy: () => foregroundBusy,
    adapterEpochOf: () => epoch,
    commandIdForTurn: (_sid, turnId, producerEpoch) =>
      commandOwners.get(`${producerEpoch ?? ''}:${turnId}`),
    subscribeDomainEvents: (listener) => {
      domainListener = listener;
      return () => {
        domainListener = undefined;
      };
    },
    openTurnWindow: () => () => {
      order.push('closeTurnWindow');
    },
    openRoleTurnWindow: () => () => {
      order.push('closeRoleWindow');
    },
    recordUsage: vi.fn(),
    currentGeneration: () => gen,
    isTerminal: () => terminal,
    resolveSessionId: (_raceId, role) => group.sessions[role],
    onRetireSession: (_raceId, role: RaceRole) => {
      order.push('retireSession');
      delete group.sessions[role];
    },
  };

  const runner = new RoleTurnRunner(host, {
    idGenerator: () => `id-${++idSeq}`,
    retryBackoffBaseMs: 5,
  });

  return {
    runner,
    host,
    group,
    order,
    setGeneration: (v: number) => {
      gen = v;
    },
    setTerminal: (v: boolean) => {
      terminal = v;
    },
    setEpoch: (v: number) => {
      epoch = v;
    },
    setForegroundBusy: (v: boolean) => {
      foregroundBusy = v;
    },
    setPromptImpl: (fn: () => Promise<void>) => {
      promptImpl = fn;
    },
    setCommandOwner: (producerEpoch: number, turnId: number, commandId: string) => {
      commandOwners.set(`${producerEpoch}:${turnId}`, commandId);
    },
    emitDomain: (env: Partial<EngineEventEnvelope> & { event: EngineEventEnvelope['event'] }) => {
      domainListener?.([
        {
          sessionId: 'sid-builder-1',
          producerEpoch: 2,
          seq: 1,
          ts: 1,
          ...env,
        } as EngineEventEnvelope,
      ]);
    },
    emitTurnEnded: (stopReason: string) => {
      turnEndedCb?.(stopReason, { inputTokens: 10, outputTokens: 5 }, false, 0.01);
    },
  };
}

describe('RoleTurnRunner', () => {
  it('tracks 7-tuple causal identity and 10-state attempt transitions while ignoring stale epochs/generations', async () => {
    const h = makeRunnerHarness();
    const runPromise = h.runner.executeRoleTurn({
      group: h.group,
      role: 'builder',
      sessionId: 'sid-builder-1',
      text: 'build',
      cfg: h.group.roles.builder,
      retryOnTransient: false,
    });

    const initial = h.runner.getRoleLiveState(h.group.id, 'builder');
    expect(initial).toMatchObject({
      raceId: 'race-1',
      generation: 0,
      sessionId: 'sid-builder-1',
      adapterEpoch: 2,
      state: 'delivering',
      inFlight: true,
    });
    expect(initial?.attemptId).toBeTruthy();
    expect(initial?.commandId).toBeTruthy();

    // Stale producerEpoch (1 < 2) must be dropped cleanly
    h.emitDomain({ producerEpoch: 1, event: { type: 'turn.started', turnId: 99 } });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.state).toBe('delivering');
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.turnId).toBeUndefined();

    // Matching causal envelope advances running -> awaiting -> running -> bg-drain -> settling
    h.emitDomain({ producerEpoch: 2, event: { type: 'turn.started', turnId: 7 } });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')).toMatchObject({ state: 'running', turnId: 7 });

    h.emitDomain({ producerEpoch: 2, event: { type: 'permission.request', turnId: 7, requestId: 'req-1', isQuestion: false, title: 'ok', options: [] } });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.state).toBe('awaiting');

    // Stale turnId (6 !== 7) dropped
    h.emitDomain({ producerEpoch: 2, event: { type: 'turn.ended', turnId: 6, stopReason: 'end_turn' } });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.state).toBe('awaiting');

    h.emitDomain({ producerEpoch: 2, event: { type: 'permission.resolved', requestId: 'req-1', optionId: 'allow' } });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.state).toBe('running');

    h.emitDomain({ producerEpoch: 2, event: { type: 'turn.ended', turnId: 7, stopReason: 'end_turn', backgroundPending: true } });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.state).toBe('bg-drain');

    h.emitDomain({ producerEpoch: 2, event: { type: 'turn.ended', turnId: 7, stopReason: 'background', backgroundPending: false } });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.state).toBe('settling');

    // Stale generation bump prevents live attempt from writing usage or resolving
    h.setGeneration(1);
    h.emitDomain({ producerEpoch: 2, event: { type: 'permission.request', turnId: 7, requestId: 'late', isQuestion: false, title: 'x', options: [] } });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.state).toBe('settling');
    h.emitTurnEnded('end_turn');
    await expect(runPromise).rejects.toThrow(/superseded/);
    expect(h.host.recordUsage).not.toHaveBeenCalled();
    h.runner.dispose();
  });

  it('enforces Contract 569: idle bg-drain user-stop settles user-abort without calling cancelTurn', async () => {
    const h = makeRunnerHarness();
    const pending = h.runner.executeRoleTurn({
      group: h.group,
      role: 'builder',
      sessionId: 'sid-builder-1',
      text: 'build',
      cfg: h.group.roles.builder,
      retryOnTransient: false,
    });

    h.emitDomain({ producerEpoch: 2, event: { type: 'turn.started', turnId: 1 } });
    h.emitDomain({ producerEpoch: 2, event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true } });
    h.emitDomain({ producerEpoch: 2, event: { type: 'session.status', status: 'idle' } });
    h.setForegroundBusy(false);

    const res = h.runner.abortRoleTurn(h.group.id, 'builder', 'user-stop');
    expect(res).toEqual({ stopped: true, hadActiveAttempt: true });
    expect(h.host.cancelTurn).not.toHaveBeenCalled();
    await expect(pending).rejects.toMatchObject({ kind: 'user-abort' });
    expect(h.order).toEqual(['closeRoleWindow', 'closeTurnWindow']);
    h.runner.dispose();
  });

  it('R10 P1-2：idle settling 静默观察窗下 user-stop / supersede 绝不调 cancelTurn，直接清理监听并按对应口径结算', async () => {
    // 1) user-stop
    {
      const h = makeRunnerHarness();
      const pending = h.runner.executeRoleTurn({
        group: h.group,
        role: 'builder',
        sessionId: 'sid-builder-1',
        text: 'build',
        cfg: h.group.roles.builder,
        retryOnTransient: false,
      });

      h.emitDomain({ producerEpoch: 2, event: { type: 'turn.started', turnId: 1 } });
      h.emitDomain({ producerEpoch: 2, event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' } });
      h.emitDomain({ producerEpoch: 2, event: { type: 'session.status', status: 'idle' } });
      h.setForegroundBusy(false);

      const res = h.runner.abortRoleTurn(h.group.id, 'builder', 'user-stop');
      expect(res).toEqual({ stopped: true, hadActiveAttempt: true });
      expect(h.host.cancelTurn).not.toHaveBeenCalled();
      await expect(pending).rejects.toMatchObject({ kind: 'user-abort' });
      expect(h.order).toEqual(['closeRoleWindow', 'closeTurnWindow']);
      // 迟到静默窗定时器若触发，不应重复结算或记账
      h.emitTurnEnded('end_turn');
      expect(h.host.recordUsage).not.toHaveBeenCalled();
      h.runner.dispose();
    }

    // 2) supersede
    {
      const h = makeRunnerHarness();
      const pending = h.runner.executeRoleTurn({
        group: h.group,
        role: 'builder',
        sessionId: 'sid-builder-1',
        text: 'build',
        cfg: h.group.roles.builder,
        retryOnTransient: false,
      });

      h.emitDomain({ producerEpoch: 2, event: { type: 'turn.started', turnId: 1 } });
      h.emitDomain({ producerEpoch: 2, event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' } });
      h.emitDomain({ producerEpoch: 2, event: { type: 'session.status', status: 'idle' } });
      h.setForegroundBusy(false);

      const res = h.runner.abortRoleTurn(h.group.id, 'builder', 'supersede');
      expect(res).toEqual({ stopped: true, hadActiveAttempt: true });
      expect(h.host.cancelTurn).not.toHaveBeenCalled();
      await expect(pending).rejects.toMatchObject({ kind: 'superseded' });
      expect(h.order).toEqual(['closeRoleWindow', 'closeTurnWindow']);
      h.runner.dispose();
    }

    // 3) R11 P2-1：bg-drain 虽 foregroundIdle=true（50ms 批延迟尚未刷出 turn.started）但同步 isForegroundBusy=true → 必须调 cancelTurn
    {
      const h = makeRunnerHarness();
      const pending = h.runner.executeRoleTurn({
        group: h.group,
        role: 'builder',
        sessionId: 'sid-builder-1',
        text: 'build',
        cfg: h.group.roles.builder,
        retryOnTransient: false,
      });
      h.emitDomain({ producerEpoch: 2, event: { type: 'turn.started', turnId: 1 } });
      h.emitDomain({ producerEpoch: 2, event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true } });
      h.emitDomain({ producerEpoch: 2, event: { type: 'session.status', status: 'idle' } });
      // 模拟后台接续子回合已同步启动，但 domainEvents 50ms 批尚未刷出
      h.setForegroundBusy(true);

      const res = h.runner.abortRoleTurn(h.group.id, 'builder', 'user-stop');
      expect(res).toEqual({ stopped: true, hadActiveAttempt: true });
      expect(h.host.cancelTurn).toHaveBeenCalledWith('sid-builder-1');
      h.emitTurnEnded('cancelled');
      await expect(pending).rejects.toMatchObject({ kind: 'user-abort' });
      h.runner.dispose();
    }

    // 4) R11 P2-1：settling 已收到 turn.ended 但 session.status('idle') 落在下一 50ms 批（foregroundIdle=false），而同步 isForegroundBusy=false → 仍走 idleSettling 不调 cancelTurn
    {
      const h = makeRunnerHarness();
      const pending = h.runner.executeRoleTurn({
        group: h.group,
        role: 'builder',
        sessionId: 'sid-builder-1',
        text: 'build',
        cfg: h.group.roles.builder,
        retryOnTransient: false,
      });
      h.emitDomain({ producerEpoch: 2, event: { type: 'turn.started', turnId: 1 } });
      h.emitDomain({ producerEpoch: 2, event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' } });
      h.setForegroundBusy(false);

      const res = h.runner.abortRoleTurn(h.group.id, 'builder', 'user-stop');
      expect(res).toEqual({ stopped: true, hadActiveAttempt: true });
      expect(h.host.cancelTurn).not.toHaveBeenCalled();
      await expect(pending).rejects.toMatchObject({ kind: 'user-abort' });
      h.runner.dispose();
    }
  });

  it('enforces Contract 350 strict order on retire-session: cancel -> close windows -> unbind session', async () => {
    const h = makeRunnerHarness();
    const pending = h.runner.executeRoleTurn({
      group: h.group,
      role: 'builder',
      sessionId: 'sid-builder-1',
      text: 'build',
      cfg: h.group.roles.builder,
      retryOnTransient: false,
    });

    h.runner.abortRoleTurn(h.group.id, 'builder', 'retire-session');
    await expect(pending).rejects.toMatchObject({ kind: 'superseded' });
    expect(h.order).toEqual(['cancelTurn', 'closeRoleWindow', 'closeTurnWindow', 'retireSession']);
    expect(h.group.sessions.builder).toBeUndefined();
    h.runner.dispose();
  });

  it('preserves Contract 350 order AND superseded kind even if cancelTurn synchronously emits cancelled', async () => {
    const h = makeRunnerHarness();
    vi.mocked(h.host.cancelTurn).mockImplementation(() => {
      h.order.push('cancelTurn');
      h.emitTurnEnded('cancelled');
    });
    const pending = h.runner.executeRoleTurn({
      group: h.group,
      role: 'builder',
      sessionId: 'sid-builder-1',
      text: 'build',
      cfg: h.group.roles.builder,
      retryOnTransient: false,
    });

    h.runner.abortRoleTurn(h.group.id, 'builder', 'retire-session');
    await expect(pending).rejects.toMatchObject({ kind: 'superseded' });
    expect(h.order).toEqual(['cancelTurn', 'closeRoleWindow', 'closeTurnWindow', 'retireSession']);
    expect(h.group.sessions.builder).toBeUndefined();
    h.runner.dispose();
  });

  it('aborts retry backoff wait cleanly when user-stop or supersede arrives', async () => {
    const h = makeRunnerHarness();
    h.setPromptImpl(async () => {
      throw new Error('network timeout');
    });
    const runPromise = h.runner.executeRoleTurn({
      group: h.group,
      role: 'builder',
      sessionId: 'sid-builder-1',
      text: 'build',
      retryText: 'continue',
      cfg: h.group.roles.builder,
      retryOnTransient: true,
    });

    // Wait a tick so attempt 1 fails and enters retryWait
    await new Promise((r) => setTimeout(r, 1));
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.retryingWait).toBe(true);
    const stopped = h.runner.abortRoleTurn(h.group.id, 'builder', 'user-stop');
    expect(stopped).toEqual({ stopped: true, hadActiveAttempt: true });
    await expect(runPromise).rejects.toMatchObject({ kind: 'user-abort' });
    h.runner.dispose();
  });

  it('consumes ProtocolProfile.turnSettlement (codex 8s window + versionOverrides)', () => {
    vi.useFakeTimers();
    try {
      const profile = resolvePluginProtocolProfile('codex')?.turnSettlement;
      expect(profile?.quietWindowMs).toBe(8000);
      let listener: ((ev: EngineEventEnvelope['event']) => void) | undefined;
      const settled = vi.fn();
      const off = settleEngineTurn({
        sessionId: 's-codex',
        subscribe: (_sid, fn) => {
          listener = fn;
          return () => undefined;
        },
        automatedPromptBlockingStatus: () => null,
        profile,
        settleMs: profile?.quietWindowMs,
        verifyMs: profile?.noOpVerifyMs,
        onSettled: settled,
      });

      listener?.({ type: 'turn.started', turnId: 1 });
      listener?.({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } });
      vi.advanceTimersByTime(3000);
      expect(settled).not.toHaveBeenCalled();
      vi.advanceTimersByTime(5100);
      expect(settled).toHaveBeenCalledTimes(1);
      off();
    } finally {
      vi.useRealTimers();
    }
  });

  it('aligns with event-tagged adapterEpoch (ignoring Date.now envelope.producerEpoch) and adopts handover epoch bump for same commandId', async () => {
    const h = makeRunnerHarness();
    const runPromise = h.runner.executeRoleTurn({
      group: h.group,
      role: 'builder',
      sessionId: 'sid-builder-1',
      text: 'build',
      cfg: h.group.roles.builder,
      retryOnTransient: false,
    });

    const initial = h.runner.getRoleLiveState(h.group.id, 'builder');
    expect(initial?.adapterEpoch).toBe(2);
    const cmdId = initial!.commandId;

    // Real MainEnvelopeSequencer puts Date.now() in envelope.producerEpoch while
    // sessionEventRouter tags the actual adapterEpoch on the event via symbol.
    const wallClockEnvelopeEpoch = 1_760_000_000_000;

    // 1. Stale adapterEpoch (1 < 2) must be dropped even when envelope.producerEpoch is Date.now().
    const staleStart: EngineEventEnvelope['event'] = { type: 'turn.started', turnId: 99 };
    markEventProducerEpoch(staleStart, 1);
    h.emitDomain({ producerEpoch: wallClockEnvelopeEpoch, event: staleStart });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')).toMatchObject({
      adapterEpoch: 2,
      state: 'delivering',
    });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.turnId).toBeUndefined();

    // 2. Current epoch (2) advances running + turnId=7.
    h.setCommandOwner(2, 7, cmdId);
    const firstStart: EngineEventEnvelope['event'] = { type: 'turn.started', turnId: 7 };
    markEventProducerEpoch(firstStart, 2);
    h.emitDomain({ producerEpoch: wallClockEnvelopeEpoch, event: firstStart });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')).toMatchObject({
      adapterEpoch: 2,
      state: 'running',
      turnId: 7,
    });

    // 3. Handover bumps adapterEpoch (2 -> 3): foreign command or unowned non-start event on epoch 3 must NOT adopt.
    h.setCommandOwner(3, 99, 'foreign-cmd');
    const foreignStart: EngineEventEnvelope['event'] = { type: 'turn.started', turnId: 99 };
    markEventProducerEpoch(foreignStart, 3);
    h.emitDomain({ producerEpoch: wallClockEnvelopeEpoch, event: foreignStart });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')).toMatchObject({
      adapterEpoch: 2,
      turnId: 7,
    });

    const strayIdle: EngineEventEnvelope['event'] = { type: 'session.status', status: 'idle' };
    markEventProducerEpoch(strayIdle, 3);
    h.emitDomain({ producerEpoch: wallClockEnvelopeEpoch, event: strayIdle });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')).toMatchObject({
      adapterEpoch: 2,
      foregroundIdle: false,
    });

    // 4. Resumed turn.started on epoch 3 belonging to the SAME commandId adopts adapterEpoch=3 & turnId=1.
    h.setEpoch(3);
    h.setCommandOwner(3, 1, cmdId);
    const resumedStart: EngineEventEnvelope['event'] = { type: 'turn.started', turnId: 1 };
    markEventProducerEpoch(resumedStart, 3);
    h.emitDomain({ producerEpoch: wallClockEnvelopeEpoch, event: resumedStart });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')).toMatchObject({
      adapterEpoch: 3,
      turnId: 1,
      state: 'running',
    });

    // 5. Subsequent events on epoch 3 advance state normally, while late epoch 2 events are dropped.
    const reqEv: EngineEventEnvelope['event'] = {
      type: 'permission.request',
      turnId: 1,
      requestId: 'req-after-handover',
      isQuestion: false,
      title: 'approve',
      options: [],
    };
    markEventProducerEpoch(reqEv, 3);
    h.emitDomain({ producerEpoch: wallClockEnvelopeEpoch, event: reqEv });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.state).toBe('awaiting');

    const bgEnd: EngineEventEnvelope['event'] = {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      backgroundPending: true,
    };
    markEventProducerEpoch(bgEnd, 3);
    h.emitDomain({ producerEpoch: wallClockEnvelopeEpoch, event: bgEnd });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.state).toBe('bg-drain');

    const staleOldEnd: EngineEventEnvelope['event'] = {
      type: 'turn.ended',
      turnId: 7,
      stopReason: 'error',
    };
    markEventProducerEpoch(staleOldEnd, 2);
    h.emitDomain({ producerEpoch: wallClockEnvelopeEpoch, event: staleOldEnd });
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.state).toBe('bg-drain');

    h.emitTurnEnded('end_turn');
    await expect(runPromise).resolves.toBe('output text');
    h.runner.dispose();
  });

  it('isRoleTurnSettling covers delivering/settling/retryWaits/completing windows and clears on terminal/error/cancel/microtask flush', async () => {
    const h = makeRunnerHarness();
    const settlingSnapshots: Array<{ phase: string; value: boolean }> = [];
    const origRecordUsage = h.host.recordUsage;
    h.host.openRoleTurnWindow = () => () => {
      h.order.push('closeRoleWindow');
      settlingSnapshots.push({
        phase: 'closeRoleWindow',
        value: h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1'),
      });
    };
    h.host.openTurnWindow = () => () => {
      h.order.push('closeTurnWindow');
      settlingSnapshots.push({
        phase: 'closeTurnWindow',
        value: h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1'),
      });
    };
    h.host.recordUsage = (...args) => {
      settlingSnapshots.push({
        phase: 'recordUsage',
        value: h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1'),
      });
      return origRecordUsage(...args);
    };

    expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', undefined)).toBe(false);
    expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1')).toBe(false);

    const runPromise = h.runner.executeRoleTurn({
      group: h.group,
      role: 'builder',
      sessionId: 'sid-builder-1',
      text: 'build',
      cfg: h.group.roles.builder,
      retryOnTransient: false,
    });

    // delivering
    expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1')).toBe(true);
    expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', 'other-sid')).toBe(false);

    // running -> settling (turn.ended with end_turn)
    h.emitDomain({ producerEpoch: 2, event: { type: 'turn.started', turnId: 1 } });
    expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1')).toBe(true);
    h.emitDomain({ producerEpoch: 2, event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' } });
    h.emitDomain({ producerEpoch: 2, event: { type: 'session.status', status: 'idle' } });
    expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1')).toBe(true);

    // Synchronous closeRoleWindow / closeTurnWindow / recordUsage inside onTurnEnded must see settling = true
    h.emitTurnEnded('end_turn');
    expect(settlingSnapshots).toEqual([
      { phase: 'closeRoleWindow', value: true },
      { phase: 'closeTurnWindow', value: true },
      { phase: 'recordUsage', value: true },
    ]);
    // Immediately after onTurnEnded resolves, completing is still held until microtask chain finishes
    expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1')).toBe(true);

    await expect(runPromise).resolves.toBe('output text');
    // Drain remaining microtask hops
    await new Promise((r) => setTimeout(r, 0));
    expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1')).toBe(false);

    // cancelled / error / interrupted turn.ended transitions immediately flip settling to false
    for (const stopReason of ['cancelled', 'error', 'interrupted'] as const) {
      const p = h.runner.executeRoleTurn({
        group: h.group,
        role: 'builder',
        sessionId: 'sid-builder-1',
        text: 'build',
        cfg: h.group.roles.builder,
        retryOnTransient: false,
      });
      h.emitDomain({ producerEpoch: 2, event: { type: 'turn.started', turnId: 2 } });
      expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1')).toBe(true);
      h.emitDomain({ producerEpoch: 2, event: { type: 'turn.ended', turnId: 2, stopReason } });
      expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1')).toBe(false);
      h.emitTurnEnded(stopReason);
      await expect(p).rejects.toThrow();
      expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1')).toBe(false);
    }

    // retryWaits keeps isRoleTurnSettling = true
    h.setPromptImpl(async () => {
      throw new Error('network timeout');
    });
    const retryPromise = h.runner.executeRoleTurn({
      group: h.group,
      role: 'builder',
      sessionId: 'sid-builder-1',
      text: 'build',
      retryText: 'continue',
      cfg: h.group.roles.builder,
      retryOnTransient: true,
    });
    await new Promise((r) => setTimeout(r, 1));
    expect(h.runner.getRoleLiveState(h.group.id, 'builder')?.retryingWait).toBe(true);
    expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1')).toBe(true);

    h.runner.abortRoleTurn(h.group.id, 'builder', 'user-stop');
    await expect(retryPromise).rejects.toMatchObject({ kind: 'user-abort' });
    expect(h.runner.isRoleTurnSettling(h.group.id, 'builder', 'sid-builder-1')).toBe(false);
    h.runner.dispose();
  });
});
