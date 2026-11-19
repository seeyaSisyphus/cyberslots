/**
 * Contract 204 conformance & parity suite:
 *  1. Verifies `OutboxIpcTestDouble` exposes every outbox/queue member declared on
 *     `CyberSlotsApi` (`src/shared/ipc.ts`) and tracks every `SessionQueueCoordinator`
 *     lifecycle transition.
 *  2. Runs identical operation & event sequences against BOTH real
 *     `OutboxStore + CommandCausalityTracker + SessionQueueCoordinator` and
 *     `OutboxIpcTestDouble`, asserting side-by-side behavioral equivalence.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => join(tmpdir(), 'cyberslots-outbox-double-test'), getVersion: () => '0.1.0', getName: () => 'CyberSlots' },
  BrowserWindow: class {},
}));
vi.mock('../../src/main/log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { ChatSelection, PromptDeliveryResult, QueuedMessage, SessionMeta, SteerCancelResult } from '@shared/types';
import { OutboxStore } from '../../src/main/outbox/OutboxStore';
import { CommandCausalityTracker } from '../../src/main/engine/session/commandCausality';
import { SessionQueueCoordinator } from '../../src/main/engine/session/sessionQueueCoordinator';
import type { LiveSession } from '../../src/main/engine/session/sessionTypes';
import { OutboxIpcTestDouble } from './outboxIpcTestDouble';

function makeLive(status: SessionMeta['status'] = 'idle', archived = false): LiveSession {
  return {
    meta: {
      id: 's1',
      engine: 'claude',
      title: 'Conformance',
      cwd: '/ws',
      chatMode: 'work',
      modelId: 'claude/sonnet',
      permissionMode: 'default',
      planMode: false,
      status,
      archived,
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

function stripEphemeral(items: QueuedMessage[]) {
  return items.map((m) => ({
    id: m.id,
    text: m.text,
    ...(m.attachments ? { attachments: m.attachments } : {}),
    ...(m.selections ? { selections: m.selections } : {}),
    ...(m.steering !== undefined ? { steering: m.steering } : {}),
    ...(m.steerAcked !== undefined ? { steerAcked: m.steerAcked } : {}),
    ...(m.source ? { source: m.source } : {}),
    ...(m.goal ? { goal: m.goal } : {}),
    ...(m.cronTaskName ? { cronTaskName: m.cronTaskName } : {}),
  }));
}

function createSideBySidePair(opts: { status?: SessionMeta['status']; dispatchDelayMs?: number } = {}) {
  const realOutbox = new OutboxStore({ debounceMs: 50, now: () => 1000 });
  const causality = new CommandCausalityTracker();
  const realLive = makeLive(opts.status ?? 'idle');
  const realSessions = new Map<string, LiveSession>([['s1', realLive]]);

  let realDispatching = false;
  let realRetry = false;
  const realPromptCalls: string[] = [];
  const realSteerCalls: string[] = [];
  const realCancelCalls: string[] = [];
  const realSnapshots: Array<ReturnType<typeof stripEphemeral>> = [];

  let nextPromptResult: Promise<PromptDeliveryResult> | (() => Promise<PromptDeliveryResult>) = async () => ({
    delivered: true,
  });
  let nextSteerResult: () => Promise<boolean> = async () => true;
  let nextCancelResult: () => Promise<SteerCancelResult> = async () => 'cancelled';

  realOutbox.onChange((_sid, items) => realSnapshots.push(stripEphemeral(items)));

  const realCoord = new SessionQueueCoordinator({
    sessions: realSessions,
    outbox: realOutbox,
    commandCausality: causality,
    isDispatching: () => realDispatching,
    isUndoing: () => false,
    isClosing: () => false,
    worktreeOpBlocking: () => false,
    hasActiveTurnRetry: () => realRetry,
    isShuttingDown: () => false,
    prompt: async (_sid, text, _atts, _eff, _uid, _orig, _extras, _ack, _skip, _cmd, onAccepted) => {
      realPromptCalls.push(text);
      const r = typeof nextPromptResult === 'function' ? await nextPromptResult() : await nextPromptResult;
      if (r.delivered) onAccepted?.();
      return r;
    },
    steer: async (_sid, text, _atts, _id, _disp, _sels) => {
      realSteerCalls.push(text);
      return nextSteerResult();
    },
    cancelSteer: async (_sid, id) => {
      realCancelCalls.push(id);
      return nextCancelResult();
    },
    setGoal: async (_sid, _obj, _atts, _uid, _cmd, onAccepted) => {
      onAccepted?.();
    },
    newId: () => 'id-real',
    dispatchDelayMs: opts.dispatchDelayMs ?? 100,
  });

  const doublePromptCalls: string[] = [];
  const doubleSteerCalls: string[] = [];
  const doubleCancelCalls: string[] = [];
  const doubleSnapshots: Array<ReturnType<typeof stripEphemeral>> = [];

  const dbl = new OutboxIpcTestDouble({
    dispatchDelayMs: opts.dispatchDelayMs ?? 100,
    defaultSessionExists: false,
    now: () => 1000,
    prompt: async (_sid, text, _atts, _eff, _uid, _orig, _extras, _ack, _skip, _cmd, onAccepted) => {
      doublePromptCalls.push(text);
      const r = typeof nextPromptResult === 'function' ? await nextPromptResult() : await nextPromptResult;
      if (r.delivered) onAccepted?.();
      return r;
    },
    steer: async (_sid, text, _atts, _id, _disp, _sels) => {
      doubleSteerCalls.push(text);
      return nextSteerResult();
    },
    cancelSteer: async (_sid, id) => {
      doubleCancelCalls.push(id);
      return nextCancelResult();
    },
  });
  dbl.setSessionGate('s1', { exists: true, status: opts.status ?? 'idle' });
  dbl.api.onOutboxSnapshot((_sid, items) => doubleSnapshots.push(stripEphemeral(items)));

  return {
    realOutbox,
    realCoord,
    realLive,
    realSessions,
    realPromptCalls,
    realSteerCalls,
    realCancelCalls,
    realSnapshots,
    dbl,
    doublePromptCalls,
    doubleSteerCalls,
    doubleCancelCalls,
    doubleSnapshots,
    setStatus(status: SessionMeta['status'], archived = false) {
      realLive.meta.status = status;
      realLive.meta.archived = archived;
      dbl.setSessionGate('s1', { status, archived });
    },
    setDispatching(v: boolean) {
      realDispatching = v;
      dbl.setSessionGate('s1', { isDispatching: v });
    },
    setRetry(v: boolean) {
      realRetry = v;
      dbl.setSessionGate('s1', { hasActiveTurnRetry: v });
    },
    setBg(alive: number, pending: number) {
      realLive.bgAlive = alive;
      realLive.bgPending = pending;
      dbl.setSessionGate('s1', { bgAlive: alive, bgPending: pending });
    },
    setPromptHandler(fn: () => Promise<PromptDeliveryResult>) {
      nextPromptResult = fn;
    },
    setSteerHandler(fn: () => Promise<boolean>) {
      nextSteerResult = fn;
    },
    setCancelHandler(fn: () => Promise<SteerCancelResult>) {
      nextCancelResult = fn;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('OutboxIpcTestDouble · Contract 204 surface & conformance', () => {
  it('exposes every outbox/queue IPC member declared on CyberSlotsApi', () => {
    const ipcSrc = readFileSync('src/shared/ipc.ts', 'utf8');
    const apiBodyMatch = /export interface CyberSlotsApi \{([\s\S]*?)\n\}/.exec(ipcSrc);
    expect(apiBodyMatch).not.toBeNull();
    const apiBody = apiBodyMatch![1]!;

    const outboxMembers: string[] = [];
    for (const line of apiBody.split('\n')) {
      const m = /^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\??[:(]/.exec(line);
      if (!m) continue;
      const name = m[1]!;
      if (/outbox|Outbox|remoteQueue/.test(name)) {
        outboxMembers.push(name);
      }
    }

    expect(outboxMembers).toContain('mainOwnedOutbox');
    expect(outboxMembers).toContain('outboxEnqueue');
    expect(outboxMembers).toContain('outboxCancelSteer');
    expect(outboxMembers).toContain('onOutboxSnapshot');

    const dbl = new OutboxIpcTestDouble();
    const missing = outboxMembers.filter((m) => !(m in dbl.api));
    expect(missing, `Missing IPC double members: ${missing.join(', ')}`).toEqual([]);

    // Contract 204 falsifiability check: omitting any required key is caught.
    const incomplete = { ...dbl.api } as Record<string, unknown>;
    delete incomplete.outboxCancelSteer;
    expect(outboxMembers.filter((m) => !(m in incomplete))).toEqual(['outboxCancelSteer']);
  });

  it('matches SessionQueueCoordinator lifecycle method names used across host events', () => {
    const dbl = new OutboxIpcTestDouble();
    const requiredMethods = [
      'onTurnStarted',
      'onTurnEnded',
      'onSessionStatus',
      'onGoalSettled',
      'onBackgroundIdleTimeout',
      'onDispatchingEnded',
      'onRetrySettledOrDismissed',
      'onSessionUnarchived',
      'onSteerConfirmed',
      'onUserEcho',
      'onSteerCancelled',
      'onSessionClosed',
      'onSessionDeleted',
      'onUserCancel',
      'onUserPromptDispatched',
      'isUserStopped',
    ] as const;
    for (const m of requiredMethods) {
      expect(typeof (dbl as unknown as Record<string, unknown>)[m], `Missing method ${m}`).toBe('function');
    }
  });

  it('matches real OutboxStore + SessionQueueCoordinator across enqueue/dedup/remove/move/steer/cancel', async () => {
    vi.useFakeTimers();
    const pair = createSideBySidePair({ status: 'running' });

    const rEnq1 = pair.realCoord.enqueue({ sessionId: 's1', id: 'q1', clientId: 'c1', text: 'first' });
    const dEnq1 = await pair.dbl.api.outboxEnqueue({ sessionId: 's1', id: 'q1', clientId: 'c1', text: 'first' });
    expect(stripEphemeral(dEnq1.items)).toEqual(stripEphemeral(rEnq1.items));

    // clientId deduplication
    const rDedup = pair.realCoord.enqueue({ sessionId: 's1', clientId: 'c1', text: 'dup' });
    const dDedup = await pair.dbl.api.outboxEnqueue({ sessionId: 's1', clientId: 'c1', text: 'dup' });
    expect(stripEphemeral(dDedup.items)).toEqual(stripEphemeral(rDedup.items));

    await pair.realCoord.enqueue({ sessionId: 's1', id: 'q2', text: 'second' });
    await pair.dbl.api.outboxEnqueue({ sessionId: 's1', id: 'q2', text: 'second' });
    await pair.realCoord.enqueue({ sessionId: 's1', id: 'q3', text: 'third' });
    await pair.dbl.api.outboxEnqueue({ sessionId: 's1', id: 'q3', text: 'third' });

    // Busy steer emits synchronous pre-RPC snapshot (steering:true, steerAcked:false) then acked (steerAcked:true)
    const rSteer = await pair.realCoord.steerQueued('s1', 'q2');
    const dSteer = await pair.dbl.api.outboxSteer('s1', 'q2');
    expect(dSteer.outcome).toBe(rSteer.outcome);
    expect(stripEphemeral(dSteer.items)).toEqual(stripEphemeral(rSteer.items));
    expect(pair.doubleSnapshots).toEqual(pair.realSnapshots);

    // Steering item cannot be removed
    const rBlocked = pair.realCoord.remove('s1', 'q2');
    const dBlocked = await pair.dbl.api.outboxRemove('s1', 'q2');
    expect(Boolean(dBlocked.error)).toBe(Boolean(rBlocked.error));
    expect(stripEphemeral(dBlocked.items)).toEqual(stripEphemeral(rBlocked.items));

    // Move q3 up behind steering/head
    const rMove = pair.realCoord.move('s1', 'q3', 0);
    const dMove = await pair.dbl.api.outboxMove('s1', 'q3', 0);
    expect(stripEphemeral(dMove.items)).toEqual(stripEphemeral(rMove.items));

    // cancelSteer consumed vs cancelled
    pair.setCancelHandler(async () => 'consumed');
    const rConsumed = await pair.realCoord.cancelSteerQueued('s1', 'q2');
    const dConsumed = await pair.dbl.api.outboxCancelSteer('s1', 'q2');
    expect(dConsumed.cancelResult).toBe(rConsumed.cancelResult);
    expect(stripEphemeral(dConsumed.items)).toEqual(stripEphemeral(rConsumed.items));

    pair.setCancelHandler(async () => 'cancelled');
    const rCancelled = await pair.realCoord.cancelSteerQueued('s1', 'q2');
    const dCancelled = await pair.dbl.api.outboxCancelSteer('s1', 'q2');
    expect(dCancelled.cancelResult).toBe(rCancelled.cancelResult);
    expect(stripEphemeral(dCancelled.items)).toEqual(stripEphemeral(rCancelled.items));
    expect(pair.doubleCancelCalls).toEqual(pair.realCancelCalls);

    // Rejected steer falls back to queue head ('moved' vs 'head')
    pair.setSteerHandler(async () => false);
    const rRejMoved = await pair.realCoord.steerQueued('s1', 'q2');
    const dRejMoved = await pair.dbl.api.outboxSteer('s1', 'q2');
    expect(dRejMoved.outcome).toBe(rRejMoved.outcome);
    expect(dRejMoved.fallbackToQueue).toBe(rRejMoved.fallbackToQueue);
    expect(stripEphemeral(dRejMoved.items)).toEqual(stripEphemeral(rRejMoved.items));

    const rRejHead = await pair.realCoord.steerQueued('s1', 'q2');
    const dRejHead = await pair.dbl.api.outboxSteer('s1', 'q2');
    expect(dRejHead.fallbackToQueue).toBe(rRejHead.fallbackToQueue);

    // Remove q3 cleanly
    const rRem = pair.realCoord.remove('s1', 'q3');
    const dRem = await pair.dbl.api.outboxRemove('s1', 'q3');
    expect(stripEphemeral(dRem.items)).toEqual(stripEphemeral(rRem.items));
    expect(pair.doubleSnapshots).toEqual(pair.realSnapshots);
  });

  it('matches real SessionQueueCoordinator across stop latches, idle steer, and turn lifecycle dispatch', async () => {
    vi.useFakeTimers();
    const pair = createSideBySidePair({ status: 'idle', dispatchDelayMs: 500 });
    const sels: ChatSelection[] = [
      { id: 'sel1', kind: 'code', path: '/a.ts', fileName: 'a.ts', ext: 'ts', startLine: 1, endLine: 2, text: 'x' },
    ];

    // Idle steer abort keeps item
    pair.realCoord.enqueue({ sessionId: 's1', id: 'idle-1', text: 'hello', selections: sels });
    await pair.dbl.api.outboxEnqueue({ sessionId: 's1', id: 'idle-1', text: 'hello', selections: sels });
    pair.realCoord.onUserCancel('s1');
    pair.dbl.onUserCancel('s1');
    await vi.advanceTimersByTimeAsync(600);

    pair.setPromptHandler(async () => ({ delivered: false, reason: 'aborted' }));
    const rAbort = await pair.realCoord.steerQueued('s1', 'idle-1');
    const dAbort = await pair.dbl.api.outboxSteer('s1', 'idle-1');
    expect(dAbort.outcome).toBe(rAbort.outcome);
    expect(stripEphemeral(dAbort.items)).toEqual(stripEphemeral(rAbort.items));

    // Idle steer UNTRUSTED_WORKSPACE error keeps item
    pair.setPromptHandler(async () => {
      throw new Error('UNTRUSTED_WORKSPACE');
    });
    const rErr = await pair.realCoord.steerQueued('s1', 'idle-1');
    const dErr = await pair.dbl.api.outboxSteer('s1', 'idle-1');
    expect(dErr.outcome).toBe(rErr.outcome);
    expect(dErr.error).toBe(rErr.error);

    // Idle steer success dispatches and consumes item
    pair.setPromptHandler(async () => ({ delivered: true }));
    const rSent = await pair.realCoord.steerQueued('s1', 'idle-1');
    const dSent = await pair.dbl.api.outboxSteer('s1', 'idle-1');
    expect(dSent.outcome).toBe(rSent.outcome);
    expect(stripEphemeral(dSent.items)).toEqual(stripEphemeral(rSent.items));

    // stopReason: 'cancelled' / 'interrupted' sets userStopLatch even without userStopped=true
    pair.setStatus('running');
    pair.realCoord.enqueue({ sessionId: 's1', id: 'q-stop', text: 'after-stop' });
    await pair.dbl.api.outboxEnqueue({ sessionId: 's1', id: 'q-stop', text: 'after-stop' });
    pair.setStatus('idle');
    pair.realCoord.onTurnEnded('s1', { stopReason: 'interrupted' });
    pair.dbl.onTurnEnded('s1', { stopReason: 'interrupted' });
    pair.realCoord.onDispatchingEnded('s1');
    pair.dbl.onDispatchingEnded('s1');
    await vi.advanceTimersByTimeAsync(600);
    expect(pair.dbl.isUserStopped('s1')).toBe(pair.realCoord.isUserStopped('s1'));
    expect(pair.doublePromptCalls).toEqual(pair.realPromptCalls);

    // New turn unlatches, and back-to-back recovery events only dispatch once (anti-double-dispatch)
    pair.realCoord.enqueue({ sessionId: 's1', id: 'q-second', text: 'second-queued' });
    await pair.dbl.api.outboxEnqueue({ sessionId: 's1', id: 'q-second', text: 'second-queued' });
    pair.realCoord.onTurnStarted('s1');
    pair.dbl.onTurnStarted('s1');
    pair.realCoord.onTurnEnded('s1', { stopReason: 'end_turn' });
    pair.dbl.onTurnEnded('s1', { stopReason: 'end_turn' });
    pair.realCoord.onRetrySettledOrDismissed('s1');
    pair.dbl.onRetrySettledOrDismissed('s1');
    await vi.advanceTimersByTimeAsync(600);

    expect(pair.doublePromptCalls).toEqual(pair.realPromptCalls);
    expect(stripEphemeral(pair.dbl.get('s1'))).toEqual(stripEphemeral(pair.realOutbox.get('s1')));
    expect(pair.doubleSnapshots).toEqual(pair.realSnapshots);
  });
});
