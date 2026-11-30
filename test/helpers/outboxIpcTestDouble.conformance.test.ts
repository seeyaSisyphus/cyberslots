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

import type { ChatSelection, PromptDeliveryResult, QueuedMessage, SessionMeta, SteerCancelResult, WebDebugCard } from '@shared/types';
import type { XAgentDispatchSpec } from '@shared/xagentDispatch';
import { OutboxStore } from '../../src/main/outbox/OutboxStore';
import { CommandCausalityTracker } from '../../src/main/engine/session/commandCausality';
import { SessionQueueCoordinator, type QueueCoordinatorHost } from '../../src/main/engine/session/sessionQueueCoordinator';
import type { LiveSession } from '../../src/main/engine/session/sessionTypes';
import { OutboxIpcTestDouble, type OutboxIpcTestDoubleOptions } from './outboxIpcTestDouble';

// 编译期类型对位守卫：若替身 prompt/steer/setModel 签名与真实 QueueCoordinatorHost 发生槽位漂移，tsc 直接报错。
type AssertAssignable<To, _From extends To> = true;
const _steerSignatureParity1: AssertAssignable<QueueCoordinatorHost['steer'], NonNullable<OutboxIpcTestDoubleOptions['steer']>> = true;
const _steerSignatureParity2: AssertAssignable<NonNullable<OutboxIpcTestDoubleOptions['steer']>, QueueCoordinatorHost['steer']> = true;
const _promptSignatureParity1: AssertAssignable<QueueCoordinatorHost['prompt'], NonNullable<OutboxIpcTestDoubleOptions['prompt']>> = true;
const _promptSignatureParity2: AssertAssignable<NonNullable<OutboxIpcTestDoubleOptions['prompt']>, QueueCoordinatorHost['prompt']> = true;
const _setModelSignatureParity1: AssertAssignable<NonNullable<QueueCoordinatorHost['setModel']>, NonNullable<OutboxIpcTestDoubleOptions['setModel']>> = true;
const _setModelSignatureParity2: AssertAssignable<NonNullable<OutboxIpcTestDoubleOptions['setModel']>, NonNullable<QueueCoordinatorHost['setModel']>> = true;
void _steerSignatureParity1;
void _steerSignatureParity2;
void _promptSignatureParity1;
void _promptSignatureParity2;
void _setModelSignatureParity1;
void _setModelSignatureParity2;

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
    ...(m.webDebugCard ? { webDebugCard: m.webDebugCard } : {}),
    ...(m.xagentDispatch ? { xagentDispatch: m.xagentDispatch } : {}),
    ...(m.steering !== undefined ? { steering: m.steering } : {}),
    ...(m.steerAcked !== undefined ? { steerAcked: m.steerAcked } : {}),
    ...(m.source ? { source: m.source } : {}),
    ...(m.unattendedAuto !== undefined ? { unattendedAuto: m.unattendedAuto } : {}),
    ...(m.goal ? { goal: m.goal } : {}),
    ...(m.cronTaskName ? { cronTaskName: m.cronTaskName } : {}),
    ...(m.modelId ? { modelId: m.modelId } : {}),
    ...(m.effort ? { effort: m.effort } : {}),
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
  const realPromptOrigins: Array<{ text: string; origin: string | undefined }> = [];
  const realPromptDetails: Array<{
    text: string;
    effort?: string;
    origin?: string;
    xagentDispatch?: XAgentDispatchSpec;
  }> = [];
  const realSteerCalls: Array<{
    text: string;
    xagentDispatch?: XAgentDispatchSpec;
    commandId?: string;
    webDebugCard?: WebDebugCard;
  }> = [];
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
    prompt: async (_sid, text, _atts, eff, _uid, orig, extras, _ack, _skip, _cmd, onAccepted) => {
      realPromptCalls.push(text);
      realPromptOrigins.push({ text, origin: orig });
      realPromptDetails.push({
        text,
        effort: eff,
        origin: orig,
        xagentDispatch: extras?.xagentDispatch,
      });
      const r = typeof nextPromptResult === 'function' ? await nextPromptResult() : await nextPromptResult;
      if (r.delivered) onAccepted?.();
      return r;
    },
    steer: async (_sid, text, _atts, _id, _disp, _sels, xagentDispatch, commandId, webDebugCard) => {
      realSteerCalls.push({ text, xagentDispatch, commandId, webDebugCard });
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
  const doublePromptOrigins: Array<{ text: string; origin: string | undefined }> = [];
  const doublePromptDetails: Array<{
    text: string;
    effort?: string;
    origin?: string;
    xagentDispatch?: XAgentDispatchSpec;
  }> = [];
  const doubleSteerCalls: Array<{
    text: string;
    xagentDispatch?: XAgentDispatchSpec;
    commandId?: string;
    webDebugCard?: WebDebugCard;
  }> = [];
  const doubleCancelCalls: string[] = [];
  const doubleSnapshots: Array<ReturnType<typeof stripEphemeral>> = [];

  const dbl = new OutboxIpcTestDouble({
    dispatchDelayMs: opts.dispatchDelayMs ?? 100,
    defaultSessionExists: false,
    now: () => 1000,
    prompt: async (_sid, text, _atts, eff, _uid, orig, extras, _ack, _skip, _cmd, onAccepted) => {
      doublePromptCalls.push(text);
      doublePromptOrigins.push({ text, origin: orig });
      doublePromptDetails.push({
        text,
        effort: eff,
        origin: orig,
        xagentDispatch: extras?.xagentDispatch,
      });
      const r = typeof nextPromptResult === 'function' ? await nextPromptResult() : await nextPromptResult;
      if (r.delivered) onAccepted?.();
      return r;
    },
    steer: async (_sid, text, _atts, _id, _disp, _sels, xagentDispatch, commandId, webDebugCard) => {
      doubleSteerCalls.push({ text, xagentDispatch, commandId, webDebugCard });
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
    realPromptOrigins,
    realPromptDetails,
    realSteerCalls,
    realCancelCalls,
    realSnapshots,
    dbl,
    doublePromptCalls,
    doublePromptOrigins,
    doublePromptDetails,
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

  it('exposes every public method declared on real SessionQueueCoordinator (Contract 204 source-derived parity)', () => {
    const coordSrc = readFileSync('src/main/engine/session/sessionQueueCoordinator.ts', 'utf8');
    const lines = coordSrc.split('\n');
    const start = lines.findIndex((l) => /^export class SessionQueueCoordinator\b/.test(l));
    expect(start).toBeGreaterThan(-1);
    const end = lines.findIndex((l, i) => i > start && l === '}');
    expect(end).toBeGreaterThan(start);

    const realPublicMethods: string[] = [];
    for (const line of lines.slice(start + 1, end)) {
      const m = /^ {2}(private |protected |#)?(?:readonly )?(?:async )?([A-Za-z_$][\w$]*)\s*[(=:?<]/.exec(line);
      if (!m || m[2] === 'constructor' || m[1]) continue;
      realPublicMethods.push(m[2]!);
    }

    // 抽取自检：确保确实抽到了真实公开面且排除了 private 成员
    expect(realPublicMethods.length).toBeGreaterThanOrEqual(25);
    expect(realPublicMethods).toContain('enqueueCron');
    expect(realPublicMethods).toContain('onSessionArchived');
    expect(realPublicMethods).toContain('onUndoSettled');
    expect(realPublicMethods).not.toContain('blockReason');
    expect(realPublicMethods).not.toContain('dispatchQueuedItem');

    const dbl = new OutboxIpcTestDouble();
    const record = dbl as unknown as Record<string, unknown>;
    const missing = realPublicMethods.filter((m) => typeof record[m] !== 'function');
    expect(missing, `OutboxIpcTestDouble missing SessionQueueCoordinator public methods: ${missing.join(', ')}`).toEqual([]);

    // Contract 204 falsifiability check: omitting any real public method is caught.
    const partial = Object.fromEntries(realPublicMethods.map((m) => [m, record[m]]));
    delete partial.enqueueCron;
    expect(realPublicMethods.filter((m) => typeof partial[m] !== 'function')).toEqual(['enqueueCron']);
  });

  it('matches real OutboxStore + SessionQueueCoordinator across enqueue/dedup/remove/move/steer/cancel', async () => {
    vi.useFakeTimers();
    const pair = createSideBySidePair({ status: 'running' });

    const rEnq1 = pair.realCoord.enqueue({
      sessionId: 's1',
      id: 'q1',
      clientId: 'c1',
      text: 'first',
      webDebugCard: { kind: 'network', url: 'https://example.com', n: 3, prompt: 'check' },
    });
    const dEnq1 = await pair.dbl.api.outboxEnqueue({
      sessionId: 's1',
      id: 'q1',
      clientId: 'c1',
      text: 'first',
      webDebugCard: { kind: 'network', url: 'https://example.com', n: 3, prompt: 'check' },
    });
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

    // Arbitrary engine turn.started must NOT unlatch; only explicit user input unlatches,
    // and back-to-back recovery events only dispatch once (anti-double-dispatch)
    pair.realCoord.enqueue({ sessionId: 's1', id: 'q-second', text: 'second-queued' });
    await pair.dbl.api.outboxEnqueue({ sessionId: 's1', id: 'q-second', text: 'second-queued' });
    pair.realCoord.onTurnStarted('s1');
    pair.dbl.onTurnStarted('s1');
    expect(pair.realCoord.isUserStopped('s1')).toBe(true);
    expect(pair.dbl.isUserStopped('s1')).toBe(true);
    pair.realCoord.onUserPromptDispatched('s1');
    pair.dbl.onUserPromptDispatched('s1');
    expect(pair.realCoord.isUserStopped('s1')).toBe(false);
    expect(pair.dbl.isUserStopped('s1')).toBe(false);
    pair.realCoord.onTurnEnded('s1', { stopReason: 'end_turn' });
    pair.dbl.onTurnEnded('s1', { stopReason: 'end_turn' });
    pair.realCoord.onRetrySettledOrDismissed('s1');
    pair.dbl.onRetrySettledOrDismissed('s1');
    await vi.advanceTimersByTimeAsync(600);

    expect(pair.doublePromptCalls).toEqual(pair.realPromptCalls);
    expect(stripEphemeral(pair.dbl.get('s1'))).toEqual(stripEphemeral(pair.realOutbox.get('s1')));
    expect(pair.doubleSnapshots).toEqual(pair.realSnapshots);
  });

  it('side-by-side parity: dequeue and idle steerQueued produce identical PromptOrigin for user / auto / scheduled cron / manual cron', async () => {
    vi.useFakeTimers();
    const pair = createSideBySidePair({ status: 'running', dispatchDelayMs: 50 });
    const inputs = [
      { sessionId: 's1', id: 'o-sched', text: 'sched', source: 'cron' as const, unattendedAuto: true, cronTaskName: 'n1' },
      { sessionId: 's1', id: 'o-manual', text: 'manual', source: 'cron' as const, unattendedAuto: false, cronTaskName: 'n2' },
      { sessionId: 's1', id: 'o-legacy', text: 'legacy', source: 'cron' as const, cronTaskName: 'n3' },
      { sessionId: 's1', id: 'o-auto', text: 'auto', source: 'auto' as const },
      { sessionId: 's1', id: 'o-user', text: 'user' },
    ];
    for (const req of inputs) {
      pair.realCoord.enqueue(req);
      await pair.dbl.api.outboxEnqueue(req);
    }
    expect(stripEphemeral(pair.dbl.get('s1'))).toEqual(stripEphemeral(pair.realOutbox.get('s1')));

    // 1) Auto-dequeue path
    pair.setStatus('idle');
    for (let i = 0; i < inputs.length; i++) {
      pair.realCoord.onTurnEnded('s1', { stopReason: 'end_turn' });
      pair.dbl.onTurnEnded('s1', { stopReason: 'end_turn' });
      await vi.advanceTimersByTimeAsync(100);
    }

    // 2) Idle steerQueued fallback path
    pair.setStatus('running');
    const idleInputs = [
      { sessionId: 's1', id: 's-sched', text: 'idle-sched', source: 'cron' as const, unattendedAuto: true },
      { sessionId: 's1', id: 's-manual', text: 'idle-manual', source: 'cron' as const, unattendedAuto: false },
    ];
    for (const req of idleInputs) {
      pair.realCoord.enqueue(req);
      await pair.dbl.api.outboxEnqueue(req);
    }
    pair.setStatus('idle');
    for (const req of idleInputs) {
      await pair.realCoord.steerQueued('s1', req.id);
      await pair.dbl.api.outboxSteer('s1', req.id);
    }

    const expected = [
      { text: 'sched', origin: 'cron' },
      { text: 'manual', origin: 'auto' },
      { text: 'legacy', origin: 'cron' },
      { text: 'auto', origin: 'auto' },
      { text: 'user', origin: 'user' },
      { text: 'idle-sched', origin: 'cron' },
      { text: 'idle-manual', origin: 'auto' },
    ];
    expect(pair.realPromptOrigins).toEqual(expected);
    expect(pair.doublePromptOrigins).toEqual(expected);
  });

  it('side-by-side parity: busy steer positional params (7=xagentDispatch, 8=commandId, 9=webDebugCard) and resumeHeldQueue match identically', async () => {
    vi.useFakeTimers();
    const pair = createSideBySidePair({ status: 'running', dispatchDelayMs: 50 });
    const xagent: XAgentDispatchSpec = {
      version: 1,
      targets: [{ engine: 'kimi' }],
    };
    const card: WebDebugCard = { kind: 'mixed', url: 'https://example.com/mixed', n: 4, prompt: 'check' };
    const req = {
      sessionId: 's1',
      id: 'q-pos',
      text: 'raw mixed report',
      commandId: 'cmd-pos-8',
      xagentDispatch: xagent,
      webDebugCard: card,
    };
    pair.realCoord.enqueue(req);
    await pair.dbl.api.outboxEnqueue(req);

    await pair.realCoord.steerQueued('s1', 'q-pos');
    await pair.dbl.api.outboxSteer('s1', 'q-pos');

    expect(pair.realSteerCalls).toEqual([
      {
        text: 'raw mixed report',
        xagentDispatch: xagent,
        commandId: 'cmd-pos-8',
        webDebugCard: card,
      },
    ]);
    expect(pair.doubleSteerCalls).toEqual(pair.realSteerCalls);

    // resumeHeldQueue=true 在空闲停止闩锁下两侧一致解锁并按 FIFO 派发队首
    pair.realCoord.onUserCancel('s1');
    pair.dbl.onUserCancel('s1');
    pair.realCoord.onSteerCancelled('s1', 'q-pos', 'user');
    pair.dbl.onSteerCancelled('s1', 'q-pos', 'user');
    pair.setStatus('idle');
    await vi.advanceTimersByTimeAsync(100);
    expect(pair.realCoord.isUserStopped('s1')).toBe(true);
    expect(pair.dbl.isUserStopped('s1')).toBe(true);
    expect(pair.realPromptCalls).toEqual([]);
    expect(pair.doublePromptCalls).toEqual([]);

    const resumeReq = { sessionId: 's1', id: 'q-resume', text: 'new after stop', resumeHeldQueue: true };
    pair.realCoord.enqueue(resumeReq);
    await pair.dbl.api.outboxEnqueue(resumeReq);
    await vi.advanceTimersByTimeAsync(100);

    expect(pair.realCoord.isUserStopped('s1')).toBe(false);
    expect(pair.dbl.isUserStopped('s1')).toBe(false);
    expect(pair.realPromptCalls).toEqual(['raw mixed report']);
    expect(pair.doublePromptCalls).toEqual(pair.realPromptCalls);

    // errorHoldLatch 在两侧一致拦截 onSessionStatus/onDispatchingEnded/普通 enqueue，并由 resumeHeldQueue 一致解锁
    pair.realCoord.onTurnEnded('s1', { stopReason: 'error' });
    pair.dbl.onTurnEnded('s1', { stopReason: 'error' });
    pair.setStatus('idle');
    pair.realCoord.onDispatchingEnded('s1');
    pair.dbl.onDispatchingEnded('s1');
    await vi.advanceTimersByTimeAsync(100);
    expect(pair.realCoord.isErrorHeld('s1')).toBe(true);
    expect(pair.dbl.isErrorHeld('s1')).toBe(true);
    expect(pair.realPromptCalls).toEqual(['raw mixed report']);
    expect(pair.doublePromptCalls).toEqual(pair.realPromptCalls);

    const errResumeReq = { sessionId: 's1', id: 'q-err-resume', text: 'after error resume', resumeHeldQueue: true };
    pair.realCoord.enqueue(errResumeReq);
    await pair.dbl.api.outboxEnqueue(errResumeReq);
    await vi.advanceTimersByTimeAsync(100);
    expect(pair.realCoord.isErrorHeld('s1')).toBe(false);
    expect(pair.dbl.isErrorHeld('s1')).toBe(false);
    expect(pair.realPromptCalls).toEqual(['raw mixed report', 'new after stop']);
    expect(pair.doublePromptCalls).toEqual(pair.realPromptCalls);
  });

  it('side-by-side parity: modelId(setModel)/effort/xagentDispatch forwarding, setModel failure drop-and-advance, enqueueCron, and archived cron/auto gating match real coordinator', async () => {
    vi.useFakeTimers();
    const pair = createSideBySidePair({ status: 'running', dispatchDelayMs: 50 });
    const xagent: XAgentDispatchSpec = {
      version: 1,
      targets: [{ engine: 'kimi' }],
    };

    const realTrace: string[] = [];
    const doubleTrace: string[] = [];
    const realDispatchErrors: string[] = [];
    const doubleDispatchErrors: string[] = [];
    let failModelId: string | undefined;

    let realSeq = 0;
    let dblSeq = 0;
    const realWithIds = new SessionQueueCoordinator({
      sessions: pair.realSessions,
      outbox: pair.realOutbox,
      commandCausality: new CommandCausalityTracker(),
      isDispatching: () => false,
      isUndoing: () => false,
      isClosing: () => false,
      worktreeOpBlocking: () => false,
      hasActiveTurnRetry: () => false,
      isShuttingDown: () => false,
      setModel: async (_sid, modelId) => {
        realTrace.push(`setModel:${modelId}`);
        if (modelId === failModelId) throw new Error(`unsupported ${modelId}`);
        pair.realLive.meta.modelId = modelId;
      },
      prompt: async (_sid, text, _atts, eff, _uid, orig, extras, _ack, _skip, _cmd, onAccepted) => {
        realTrace.push(`prompt:${text}`);
        pair.realPromptDetails.push({ text, effort: eff, origin: orig, xagentDispatch: extras?.xagentDispatch });
        onAccepted?.();
        return { delivered: true };
      },
      onQueueDispatchError: (_sid, item) => {
        realDispatchErrors.push(item.text);
      },
      steer: async () => true,
      cancelSteer: async () => 'cancelled',
      setGoal: async () => {},
      newId: () => `cron-id-${++realSeq}`,
      dispatchDelayMs: 50,
    });
    const dblWithIds = new OutboxIpcTestDouble({
      dispatchDelayMs: 50,
      defaultSessionExists: false,
      now: () => 1000,
      newId: () => `cron-id-${++dblSeq}`,
      setModel: async (sid, modelId) => {
        doubleTrace.push(`setModel:${modelId}`);
        if (modelId === failModelId) throw new Error(`unsupported ${modelId}`);
        dblWithIds.setSessionGate(sid, { modelId });
      },
      prompt: async (_sid, text, _atts, eff, _uid, orig, extras, _ack, _skip, _cmd, onAccepted) => {
        doubleTrace.push(`prompt:${text}`);
        pair.doublePromptDetails.push({ text, effort: eff, origin: orig, xagentDispatch: extras?.xagentDispatch });
        onAccepted?.();
        return { delivered: true };
      },
      onQueueDispatchError: (_sid, item) => {
        doubleDispatchErrors.push(item.text);
      },
    });
    dblWithIds.setSessionGate('s1', { exists: true, status: 'running', modelId: 'claude/sonnet' });

    // 1) enqueueCron (scheduled + manual with modelId/effort) + enqueue with xagentDispatch/modelId/effort
    realWithIds.enqueueCron('s1', 'sched-cron', undefined, 'nightly', { modelId: 'gemini-4-hydrogen', effort: 'high' });
    dblWithIds.enqueueCron('s1', 'sched-cron', undefined, 'nightly', { modelId: 'gemini-4-hydrogen', effort: 'high' });
    // 同模型（此时会已切到 gemini-4-hydrogen）：不应重复调用 setModel
    realWithIds.enqueueCron('s1', 'manual-cron', undefined, 'run-now', { modelId: 'gemini-4-hydrogen', effort: 'medium', manual: true });
    dblWithIds.enqueueCron('s1', 'manual-cron', undefined, 'run-now', { modelId: 'gemini-4-hydrogen', effort: 'medium', manual: true });
    realWithIds.enqueue({
      sessionId: 's1',
      id: 'q-xa',
      text: 'xa-auto',
      source: 'auto',
      xagentDispatch: xagent,
      modelId: 'kimi/k3.1-pro',
      effort: 'max',
    });
    dblWithIds.enqueue({
      sessionId: 's1',
      id: 'q-xa',
      text: 'xa-auto',
      source: 'auto',
      xagentDispatch: xagent,
      modelId: 'kimi/k3.1-pro',
      effort: 'max',
    });
    expect(stripEphemeral(dblWithIds.getQueue('s1'))).toEqual(stripEphemeral(realWithIds.getQueue('s1')));

    // 2) Archived session MUST hold cron & auto identically on both real and double
    pair.realLive.meta.status = 'idle';
    pair.realLive.meta.archived = true;
    dblWithIds.setSessionGate('s1', { status: 'idle', archived: true });
    realWithIds.onTurnEnded('s1', { stopReason: 'end_turn' });
    dblWithIds.onTurnEnded('s1', { stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(200);
    expect(pair.realPromptDetails).toEqual([]);
    expect(pair.doublePromptDetails).toEqual([]);

    // 3) Unarchiving dispatches cron/auto in order with identical setModel → prompt order & effort/origin/xagentDispatch
    pair.realLive.meta.archived = false;
    dblWithIds.setSessionGate('s1', { archived: false });
    realWithIds.onSessionUnarchived('s1');
    dblWithIds.onSessionUnarchived('s1');
    await vi.advanceTimersByTimeAsync(100);
    realWithIds.onTurnEnded('s1', { stopReason: 'end_turn' });
    dblWithIds.onTurnEnded('s1', { stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(100);
    // Third item dispatched via idle steerQueued fallback — must also run setModel → prompt and forward effort & xagentDispatch
    await realWithIds.steerQueued('s1', 'q-xa');
    await dblWithIds.steerQueued('s1', 'q-xa');

    const expectedDetails = [
      { text: 'sched-cron', effort: 'high', origin: 'cron', xagentDispatch: undefined },
      { text: 'manual-cron', effort: 'medium', origin: 'auto', xagentDispatch: undefined },
      { text: 'xa-auto', effort: 'max', origin: 'auto', xagentDispatch: xagent },
    ];
    expect(pair.realPromptDetails).toEqual(expectedDetails);
    expect(pair.doublePromptDetails).toEqual(expectedDetails);
    const expectedTrace = [
      'setModel:gemini-4-hydrogen',
      'prompt:sched-cron',
      'prompt:manual-cron',
      'setModel:kimi/k3.1-pro',
      'prompt:xa-auto',
    ];
    expect(realTrace).toEqual(expectedTrace);
    expect(doubleTrace).toEqual(expectedTrace);

    // 4) Auto-dequeue setModel failure counter-case: drops failed item without calling prompt, emits error, advances to next item
    pair.realLive.meta.status = 'running';
    dblWithIds.setSessionGate('s1', { status: 'running' });
    failModelId = 'broken-model';
    realWithIds.enqueueCron('s1', 'bad-model-cron', undefined, 'bad', { modelId: 'broken-model', effort: 'low' });
    dblWithIds.enqueueCron('s1', 'bad-model-cron', undefined, 'bad', { modelId: 'broken-model', effort: 'low' });
    realWithIds.enqueue({ sessionId: 's1', id: 'q-after-bad', text: 'after-bad' });
    dblWithIds.enqueue({ sessionId: 's1', id: 'q-after-bad', text: 'after-bad' });

    pair.realLive.meta.status = 'idle';
    dblWithIds.setSessionGate('s1', { status: 'idle' });
    realWithIds.onTurnEnded('s1', { stopReason: 'end_turn' });
    dblWithIds.onTurnEnded('s1', { stopReason: 'end_turn' });
    await vi.advanceTimersByTimeAsync(200);

    expect(realDispatchErrors).toEqual(['bad-model-cron']);
    expect(doubleDispatchErrors).toEqual(['bad-model-cron']);
    expect(realTrace.slice(expectedTrace.length)).toEqual(['setModel:broken-model', 'prompt:after-bad']);
    expect(doubleTrace.slice(expectedTrace.length)).toEqual(['setModel:broken-model', 'prompt:after-bad']);
    expect(stripEphemeral(dblWithIds.getQueue('s1'))).toEqual([]);
    expect(stripEphemeral(realWithIds.getQueue('s1'))).toEqual([]);
  });
});
