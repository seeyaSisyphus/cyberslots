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
});
