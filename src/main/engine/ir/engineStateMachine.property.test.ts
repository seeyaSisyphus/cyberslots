import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import type { EngineEvent, SessionStatus, UsageInfo } from '@shared/types';
import {
  DEFAULT_COMPACTION_KERNEL_PROFILE,
  DEFAULT_QUESTION_KERNEL_PROFILE,
  DEFAULT_RETRY_KERNEL_PROFILE,
  DEFAULT_SUBAGENT_CARD_KERNEL_PROFILE,
  EngineSessionPipeline,
  UsageKernelController,
  createAuthoritativeKernelModes,
  defineProtocolProfile,
  type ProtocolProfile,
  type TurnSettlementClock,
  type UsageInFlightSnapshot,
  type UsageKernelProfile,
} from './index';
import { evaluateHostControlCommand, type HostControlState } from './hostControlKernel';
import type { PromptTurnHandle } from './turnLifecycleKernel';

function pipelineProfile(): ProtocolProfile {
  return defineProtocolProfile({
    kernels: createAuthoritativeKernelModes(),
    background: {
      keyed: true,
      pendingChannel: true,
      pendingTtlMs: 100,
      retiredMax: 8,
      underflowPolicy: 'compensate',
      exemptTaskKinds: [],
      survivableAcrossTurnKinds: [],
    },
    turnSettlement: {
      quietWindowMs: 10,
      selfResumedQuietMs: 10,
      noOpVerifyMs: 20,
      supportsSpontaneousTurns: true,
      spontaneousStopReason: 'background',
      continuationFlagMode: 'spontaneous',
      supportsNoOpReplayGuard: true,
      watchdogKillStopReason: 'interrupted',
      settleOpenQuestionsOnTurnEnd: true,
    },
    usage: {
      accountingSource: 'delta',
      rawInputIncludesCache: false,
      foldSubagentIntoParent: true,
      allowApproxFallback: false,
      contextResetOnCompaction: true,
      supportsNegativeResetDetection: true,
    },
    compaction: { ...DEFAULT_COMPACTION_KERNEL_PROFILE },
    retry: { ...DEFAULT_RETRY_KERNEL_PROFILE },
    question: { ...DEFAULT_QUESTION_KERNEL_PROFILE },
    subagentCard: { ...DEFAULT_SUBAGENT_CARD_KERNEL_PROFILE },
  });
}

interface HandleRecord {
  readonly handle: PromptTurnHandle;
  readonly turnId: number;
  readonly epoch: number;
}

describe('engine state-machine property invariants', () => {
  it('TurnLifecycleKernel + EngineSessionPipeline isolate stale epochs, settled slots and disposal (300 runs)', () => {
    const operation = fc.constantFrom('begin', 'text', 'end', 'status', 'epoch', 'dispose');
    fc.assert(
      fc.property(fc.array(operation, { minLength: 1, maxLength: 25 }), (ops) => {
        const events: EngineEvent[] = [];
        const timers = new Map<unknown, () => void>();
        let now = 1_000;
        let timerSeq = 0;
        const clock: TurnSettlementClock = {
          now: () => now,
          setTimeout: (fn) => {
            const id = ++timerSeq;
            timers.set(id, fn);
            return id;
          },
          clearTimeout: (handle) => {
            timers.delete(handle);
          },
        };
        const pipeline = new EngineSessionPipeline({
          engine: 'codex',
          sessionId: 'property-lifecycle',
          profile: pipelineProfile(),
          emit: (event) => events.push(event),
          clock,
        });
        const handles: HandleRecord[] = [];
        let opSeq = 0;

        for (const op of ops) {
          opSeq += 1;
          now += 5;
          const kernel = pipeline.turnKernel;
          if (kernel.state() === 'error' || kernel.state() === 'closed' || kernel.isDisposed()) {
            expect(kernel.shouldEmitIdleOnFinally(false)).toBe(false);
          }

          if (op === 'begin') {
            const before = events.length;
            const stale = opSeq % 4 === 0;
            const expectedEpoch = stale ? kernel.currentEpoch() - 1 : kernel.currentEpoch();
            const handle = pipeline.beginPrompt({
              kind: opSeq % 3 === 0 ? 'spontaneous-bg' : opSeq % 3 === 1 ? 'foreground' : 'compact',
              expectedEpoch,
            });
            if (kernel.isDisposed() || kernel.state() === 'closed') {
              expect(handle.initial).toMatchObject({ status: 'commandRejected', reason: 'kernel-closed' });
              expect(events).toHaveLength(before);
              continue;
            }
            if (stale) {
              expect(handle.initial).toMatchObject({ status: 'commandRejected', staleEpoch: true });
              expect(events).toHaveLength(before);
              continue;
            }
            expect(handle.initial.status).toBe('commandAccepted');
            if (handle.initial.status === 'commandAccepted') {
              handles.push({ handle, turnId: handle.initial.turnId, epoch: handle.initial.key.adapterEpoch });
            }
            continue;
          }

          if (op === 'text') {
            const turnId = handles.length > 0 && opSeq % 2 === 0 ? handles[opSeq % handles.length]!.turnId : 900 + opSeq;
            const locked = kernel.isSlotLocked(turnId);
            const before = events.length;
            kernel.ingest({ kind: 'text.delta', turnId, text: `text-${opSeq}` });
            if (kernel.isDisposed() || locked) {
              expect(events.some((event) => event.type === 'text.delta' && event.turnId === turnId && events.indexOf(event) >= before)).toBe(false);
            }
            if (kernel.isDisposed()) expect(events).toHaveLength(before);
            continue;
          }

          if (op === 'end') {
            if (handles.length > 0) {
              const record = handles[opSeq % handles.length]!;
              const before = events.length;
              const wasLocked = kernel.isSlotLocked(record.turnId);
              record.handle.settle(opSeq % 2 === 0 ? 'end_turn' : 'background');
              if (record.epoch !== kernel.currentEpoch() || wasLocked) {
                expect(events.slice(before).some((event) => event.type === 'turn.ended' && event.turnId === record.turnId)).toBe(false);
              }
              if (kernel.isSlotLocked(record.turnId)) {
                expect(kernel.bindEngineTurnId(record.turnId, `late-${opSeq}`)).toBe(false);
              }
            } else {
              kernel.ingest({ kind: 'turn.ended', turnId: 900 + opSeq, stopReason: 'end_turn' });
            }
            continue;
          }

          if (op === 'status') {
            const statuses: SessionStatus[] = ['idle', 'starting', 'running', 'awaiting', 'error', 'closed'];
            pipeline.setStatus(statuses[opSeq % statuses.length]!);
            if (kernel.state() === 'error' || kernel.state() === 'closed' || kernel.isDisposed()) {
              expect(kernel.shouldEmitIdleOnFinally(false)).toBe(false);
            }
            continue;
          }

          if (op === 'epoch') {
            const previousEpoch = kernel.currentEpoch();
            expect(pipeline.advanceEpoch()).toBe(previousEpoch + 1);
            for (const record of handles.filter((item) => item.epoch === previousEpoch)) {
              const before = events.length;
              record.handle.settle('end_turn');
              expect(events.slice(before).some((event) => event.type === 'turn.ended' && event.turnId === record.turnId)).toBe(false);
              expect(kernel.isSlotLocked(record.turnId)).toBe(true);
              expect(kernel.bindEngineTurnId(record.turnId, `old-${record.turnId}`)).toBe(false);
            }
            continue;
          }

          pipeline.dispose({ settleOpenTurn: opSeq % 2 === 0 });
          expect(pipeline.isDisposed()).toBe(true);
          const before = events.length;
          const rejected = pipeline.beginPrompt();
          expect(rejected.initial).toMatchObject({ status: 'commandRejected', reason: 'kernel-closed' });
          expect(events).toHaveLength(before);
          kernel.ingest({ kind: 'text.delta', turnId: 1, text: 'after dispose' });
          expect(events).toHaveLength(before);
        }
        pipeline.dispose({ settleOpenTurn: false });
        expect(timers.size).toBe(0);
      }),
      { numRuns: 300, seed: 20_261_119 },
    );
  });

  it('UsageKernelController preserves non-negative conservation and settled-slot immutability (300 runs)', () => {
    const operation = fc.constantFrom('start', 'main', 'subagent', 'cumulative', 'settle');
    fc.assert(
      fc.property(fc.boolean(), fc.array(operation, { minLength: 2, maxLength: 25 }), (cumulativeMode, ops) => {
        let now = 5_000;
        const profile: UsageKernelProfile = {
          accountingSource: cumulativeMode ? 'cumulative' : 'delta',
          rawInputIncludesCache: false,
          foldSubagentIntoParent: true,
          allowApproxFallback: false,
          contextResetOnCompaction: true,
          supportsNegativeResetDetection: true,
        };
        const usage = new UsageKernelController(profile, undefined, { now: () => now });
        let turnId = 1;
        const totals = new Map<number, { input: number; cached: number; output: number }>();

        const checkBreakdown = (value: { inputTokens: number; cachedInputTokens: number; outputTokens: number } | undefined): void => {
          if (!value) return;
          for (const n of [value.inputTokens, value.cachedInputTokens, value.outputTokens]) {
            expect(Number.isFinite(n)).toBe(true);
            expect(n).toBeGreaterThanOrEqual(0);
          }
          expect(value.cachedInputTokens).toBeLessThanOrEqual(value.inputTokens);
        };
        const checkInfo = (value: UsageInfo | UsageInFlightSnapshot | undefined): void => {
          if (!value) return;
          for (const n of [value.inputTokens, value.cachedInputTokens, value.outputTokens, value.apiCalls]) {
            if (n === undefined) continue;
            expect(Number.isFinite(n)).toBe(true);
            expect(n).toBeGreaterThanOrEqual(0);
          }
        };
        const checkState = (): void => {
          const state = usage.currentState;
          for (const n of [state.calls, state.heldCalls, state.inFlightCalls, state.backgroundCalls, state.backgroundDurationMs, state.observedChars, state.observedDedupToolCalls]) {
            expect(Number.isFinite(n)).toBe(true);
            expect(n).toBeGreaterThanOrEqual(0);
          }
          checkBreakdown(state.acc);
          checkBreakdown(state.held);
          checkBreakdown(state.inFlight);
          checkBreakdown(state.background);
          for (const slot of Object.values(state.turnSlots ?? {})) {
            checkBreakdown(slot.acc);
            checkBreakdown(slot.held);
            checkBreakdown(slot.inFlight);
            expect(slot.calls).toBeGreaterThanOrEqual(0);
          }
          const snapshot = usage.snapshot({ turnId });
          if (snapshot) checkInfo(snapshot);
        };

        for (const op of ops) {
          now += 7;
          if (op === 'start') {
            turnId = Math.min(8, turnId + 1);
            usage.submit({ kind: 'usage.control', op: 'turn-started', turnId, atMs: now });
            if (!totals.has(turnId)) totals.set(turnId, { input: 0, cached: 0, output: 0 });
            checkState();
            continue;
          }

          if (op === 'settle') {
            const info = usage.finish({ turnId, takeHeld: true });
            checkInfo(info);
            const settledSlot = usage.currentState.turnSlots?.[turnId];
            const lateRaw = { input: 11, cacheRead: 3, cacheWrite: 2, output: 7 };
            usage.submit({ kind: 'usage.sample', lane: 'main-step', turnId, raw: lateRaw, calls: 1 });
            expect(usage.currentState.turnSlots?.[turnId]).toEqual(settledSlot);
            checkState();
            continue;
          }

          const raw = { input: 20, cacheRead: 4, cacheWrite: 2, output: 9 };
          if (op === 'cumulative') {
            const previous = totals.get(turnId) ?? { input: 0, cached: 0, output: 0 };
            const next = opSeqReset(totals, turnId, previous);
            totals.set(turnId, next.total);
            usage.submit({
              kind: 'usage.sample',
              lane: 'main-cumulative',
              turnId,
              model: '__total__',
              breakdown: {
                inputTokens: next.total.input,
                cachedInputTokens: next.total.cached,
                outputTokens: next.total.output,
              },
              calls: next.increment ? 1 : 0,
              atMs: now,
            });
            checkState();
            continue;
          }

          usage.submit({
            kind: 'usage.sample',
            lane: op === 'main' ? 'main-step' : 'subagent',
            turnId,
            raw,
            calls: 1,
            mode: op === 'main' ? 'acc' : undefined,
            atMs: now,
          });
          checkState();
        }
      }),
      { numRuns: 300, seed: 20_261_120 },
    );
  });

  it('HostControlKernel preserves mutual exclusion on every reachable command sequence (300 runs)', () => {
    const action = fc.constantFrom(
      'startRuntime',
      'finishRuntime',
      'beginPrompt',
      'endPrompt',
      'beginUndo',
      'endUndo',
      'beginCompact',
      'endCompact',
      'beginWorktreeOp',
      'endWorktreeOp',
      'beginCancel',
      'endCancel',
      'archive',
      'unarchive',
      'lock',
      'unlock',
      'beginClose',
      'finishClose',
    );
    fc.assert(
      fc.property(fc.array(action, { minLength: 1, maxLength: 30 }), (actions) => {
        const state: { -readonly [K in keyof HostControlState]: HostControlState[K] } = {
          status: 'idle',
          closing: false,
          undoing: false,
          compacting: false,
          dispatching: false,
          worktreeBusy: false,
          archived: false,
          locked: false,
          cancelling: false,
        };
        const assertInvariants = (): void => {
          expect(state.undoing && state.compacting).toBe(false);
          expect(state.undoing && state.worktreeBusy).toBe(false);
          expect(state.compacting && state.worktreeBusy).toBe(false);
          expect(state.undoing && state.dispatching).toBe(false);
          expect(evaluateHostControlCommand(state, 'close')).toEqual({ allowed: true });
        };

        for (const action of actions) {
          if (action === 'startRuntime' && evaluateHostControlCommand(state, 'startRuntime').allowed) state.status = 'idle';
          if (action === 'finishRuntime' && state.status !== 'closed') state.status = 'idle';
          if (action === 'beginPrompt' && evaluateHostControlCommand(state, 'prompt').allowed) {
            state.dispatching = true;
            state.status = 'running';
          }
          if (action === 'endPrompt') {
            state.dispatching = false;
            if (state.status !== 'closed') state.status = 'idle';
          }
          if (action === 'beginUndo' && evaluateHostControlCommand(state, 'undo').allowed) state.undoing = true;
          if (action === 'endUndo') {
            state.undoing = false;
            if (state.status !== 'closed') state.status = 'idle';
          }
          if (action === 'beginCompact' && evaluateHostControlCommand(state, 'compact').allowed) state.compacting = true;
          if (action === 'endCompact') {
            state.compacting = false;
            if (state.status !== 'closed') state.status = 'idle';
          }
          if (action === 'beginWorktreeOp' && evaluateHostControlCommand(state, 'worktreeOp').allowed) state.worktreeBusy = true;
          if (action === 'endWorktreeOp') state.worktreeBusy = false;
          if (action === 'beginCancel' && !state.closing && !state.undoing && !state.compacting && !state.worktreeBusy && state.status !== 'closed') {
            state.cancelling = true;
          }
          if (action === 'endCancel') state.cancelling = false;
          if (action === 'archive' && evaluateHostControlCommand(state, 'archive').allowed) state.archived = true;
          if (action === 'unarchive' && state.status !== 'closed') state.archived = false;
          if (action === 'lock' && state.status !== 'closed') state.locked = true;
          if (action === 'unlock') state.locked = false;
          if (action === 'beginClose') state.closing = true;
          if (action === 'finishClose') {
            state.closing = false;
            state.undoing = false;
            state.compacting = false;
            state.dispatching = false;
            state.worktreeBusy = false;
            state.cancelling = false;
            state.status = 'closed';
          }
          assertInvariants();
        }

        if (
          state.status === 'idle' &&
          !state.closing &&
          !state.undoing &&
          !state.compacting &&
          !state.worktreeBusy &&
          !state.archived &&
          !state.cancelling
        ) {
          expect(evaluateHostControlCommand(state, 'startRuntime')).toEqual({ allowed: true });
          expect(evaluateHostControlCommand(state, 'prompt')).toEqual({ allowed: true });
        }
      }),
      { numRuns: 300, seed: 20_261_121 },
    );
  });
});

function opSeqReset(
  totals: Map<number, { input: number; cached: number; output: number }>,
  turnId: number,
  previous: { input: number; cached: number; output: number },
): { total: { input: number; cached: number; output: number }; increment: boolean } {
  const version = totals.size + turnId;
  if (version % 5 === 0 && previous.input > 0) {
    return {
      total: { input: Math.max(1, previous.input - 10), cached: 0, output: Math.max(1, previous.output - 4) },
      increment: false,
    };
  }
  return {
    total: {
      input: previous.input + 20,
      cached: Math.min(previous.input + 20, previous.cached + 4),
      output: previous.output + 9,
    },
    increment: true,
  };
}
