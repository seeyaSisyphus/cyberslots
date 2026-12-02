import { describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import type { EngineEvent, SessionStatus, UsageInfo } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));
import {
  DEFAULT_COMPACTION_KERNEL_PROFILE,
  DEFAULT_QUESTION_KERNEL_PROFILE,
  DEFAULT_RETRY_KERNEL_PROFILE,
  DEFAULT_SUBAGENT_CARD_KERNEL_PROFILE,
  EngineSessionPipeline,
  UsageKernelController,
  createAuthoritativeKernelModes,
  decodeResult,
  defineProtocolProfile,
  SteerKernelController,
  type CanonicalFrame,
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

  it('K6 × pipeline legal interleavings keep background non-blocking and settle by turn/abort (fixed seed)', () => {
    const base = pipelineProfile();
    const profile: ProtocolProfile = {
      ...base,
      question: {
        ...base.question,
        authority: 'interaction-channel',
        settleOpenOnTurnEnd: true,
        emitResolvedOnSettleOpen: true,
      },
    };
    interface PendingShape {
      readonly background: boolean;
      readonly blocking: boolean;
      readonly persistence: 'turn' | 'session';
      readonly turnId: number;
      readonly answer?: readonly string[];
    }
    type Action =
      | { type: 'request'; id: string; reopen?: boolean }
      | { type: 'answer'; id: string }
      | { type: 'duplicate'; id: string }
      | { type: 'normal-end'; turnId: number }
      | { type: 'abort' }
      | { type: 'reconcile' }
      | { type: 'dispose' };
    const TURN_ID = 'turn-q';
    const BG_ID = 'bg-q';
    const SESSION_BLOCKING_ID = 'session-blocking-q';
    const TURN_NONBLOCK_ID = 'turn-nonblock-q';

    const requestSpec = (id: string): {
      flowId: string;
      turnId: number;
      background: boolean;
      blocking: boolean;
      persistence: 'turn' | 'session';
      toolCallId?: string;
    } => {
      if (id === TURN_ID) return { flowId: 'turn-flow', turnId: 1, background: false, blocking: true, persistence: 'turn' };
      if (id === BG_ID) return { flowId: 'bg-flow', turnId: 1, background: true, blocking: false, persistence: 'session', toolCallId: 'tc-bg' };
      if (id === SESSION_BLOCKING_ID) return { flowId: 'sb-flow', turnId: 1, background: false, blocking: true, persistence: 'session' };
      return { flowId: 'tn-flow', turnId: 1, background: false, blocking: false, persistence: 'turn' };
    };

    fc.assert(
      fc.property(
        fc.array(fc.nat({ max: 10_000 }), { minLength: 1, maxLength: 24 }),
        (decisions) => {
          const events: EngineEvent[] = [];
          let now = 2_000;
          const pipeline = new EngineSessionPipeline({
            engine: 'kimi',
            sessionId: 'k6-pipeline-property',
            profile,
            emit: (event) => events.push(event),
            clock: {
              now: () => now,
              setTimeout: () => 1,
              clearTimeout: () => undefined,
            },
          });
          const pending = new Map<string, PendingShape>();
          const settledIds = new Set<string>();
          const counters = { request: 0, answer: 0, duplicate: 0, normalEnd: 0, abort: 0, reconcile: 0, dispose: 0 };
          let disposed = false;

          const legalActions = (): Action[] => {
            if (disposed) return [];
            const actions: Action[] = [
              { type: 'request', id: TURN_ID },
              { type: 'request', id: TURN_ID, reopen: true },
              { type: 'request', id: BG_ID },
              { type: 'request', id: BG_ID, reopen: true },
              { type: 'request', id: SESSION_BLOCKING_ID },
              { type: 'request', id: TURN_NONBLOCK_ID },
              { type: 'normal-end', turnId: 1 },
              { type: 'normal-end', turnId: 2 },
              { type: 'abort' },
              { type: 'reconcile' },
              { type: 'dispose' },
            ];
            for (const id of pending.keys()) {
              actions.push({ type: 'answer', id });
              actions.push({ type: 'duplicate', id });
            }
            return actions;
          };

          const assertParity = (): void => {
            expect(pipeline.question.pendingIds().sort()).toEqual([...pending.keys()].sort());
            for (const [id, shape] of pending) {
              const record = pipeline.question.getQuestion(id);
              expect(record?.status, id).toBe('pending');
              expect(record?.background).toBe(shape.background);
              expect(record?.blocking).toBe(shape.blocking);
              expect(record?.persistence).toBe(shape.persistence);
            }
            const hasBlockingPending = [...pending.values()].some((shape) => shape.blocking);
            if (!hasBlockingPending) {
              expect(pipeline.turnKernel.state()).not.toBe('awaiting');
            }
          };

          const applyPermissionFrame = (
            id: string,
            spec: ReturnType<typeof requestSpec>,
            reopen: boolean,
          ): void => {
            pipeline.applyDecodeResult(
              decodeResult([
                {
                  kind: 'permission.request',
                  turnId: spec.turnId,
                  requestId: id,
                  isQuestion: true,
                  background: spec.background || undefined,
                  blocking: spec.blocking,
                  persistence: spec.persistence,
                  ...(reopen ? { reopen: true } : {}),
                  title: id,
                  options: [],
                },
              ]),
            );
          };

          const request = (id: string, reopen: boolean): void => {
            counters.request += 1;
            const spec = requestSpec(id);
            if (id === BG_ID) {
              // Order B：tool_call 先到，requested 命中 detached 元数据并落到 record.toolCallId。
              pipeline.question.submit({
                kind: 'question.control',
                op: 'upgrade-detached',
                toolCallId: 'tc-bg',
                atMs: now,
              });
            }
            const settled = settledIds.has(id);
            if (settled && !reopen) {
              const duplicate = pipeline.question.submit({
                kind: 'question.signal',
                phase: 'requested',
                requestId: id,
                flowId: spec.flowId,
                stepIdx: 0,
                turnId: spec.turnId,
                atMs: now,
              });
              expect(duplicate.duplicateIgnored).toBe(true);
              return;
            }
            if (settled) settledIds.delete(id);
            const existing = pending.get(id);
            if (existing === undefined) {
              pending.set(id, {
                background: spec.background,
                blocking: spec.blocking,
                persistence: spec.persistence,
                turnId: spec.turnId,
              });
            } else {
              // 重复 pending 只允许升级为非阻塞（background/session），不降级。
              const background = existing.background || spec.background;
              pending.set(id, {
                background,
                blocking: existing.blocking && spec.blocking,
                persistence: background ? 'session' : existing.persistence,
                turnId: existing.turnId,
                ...(existing.answer === undefined ? {} : { answer: existing.answer }),
              });
            }
            pipeline.question.submit({
              kind: 'question.signal',
              phase: 'requested',
              requestId: id,
              flowId: spec.flowId,
              stepIdx: 0,
              turnId: spec.turnId,
              ...(spec.background ? { background: true } : {}),
              blocking: spec.blocking,
              persistence: spec.persistence,
              ...(spec.toolCallId === undefined ? {} : { toolCallId: spec.toolCallId }),
              ...(reopen ? { reopen: true } : {}),
              atMs: now,
            });
            const record = pipeline.question.getQuestion(id);
            if (id === BG_ID) expect(record?.toolCallId).toBe('tc-bg');
            applyPermissionFrame(id, spec, reopen);
            if (![...pending.values()].some((shape) => shape.blocking)) {
              expect(pipeline.turnKernel.state()).not.toBe('awaiting');
            }
          };

          for (const decision of decisions) {
            const actions = legalActions();
            if (actions.length === 0) break;
            const action = actions[decision % actions.length]!;
            now += 10;
            if (action.type === 'request') {
              request(action.id, action.reopen === true);
            } else if (action.type === 'answer') {
              counters.answer += 1;
              const existing = pending.get(action.id);
              if (existing !== undefined) {
                pending.set(action.id, { ...existing, answer: ['opt-a'] });
                pipeline.question.submit({
                  kind: 'question.signal',
                  phase: 'answered',
                  requestId: action.id,
                  selected: ['opt-a'],
                  recordOnly: true,
                  atMs: now,
                });
              }
            } else if (action.type === 'duplicate') {
              counters.duplicate += 1;
              const shape = pending.get(action.id);
              if (shape !== undefined) {
                const spec = requestSpec(action.id);
                const beforeOpenedAt = pipeline.question.getQuestion(action.id)?.openedAtMs;
                pipeline.question.submit({
                  kind: 'question.signal',
                  phase: 'requested',
                  requestId: action.id,
                  flowId: spec.flowId,
                  stepIdx: 0,
                  turnId: spec.turnId,
                  atMs: now,
                });
                expect(pipeline.question.getQuestion(action.id)?.openedAtMs).toBe(beforeOpenedAt);
              }
            } else if (action.type === 'normal-end') {
              counters.normalEnd += 1;
              const expected: string[] = [];
              for (const [id, shape] of pending) {
                if (shape.persistence === 'session') continue;
                if (shape.turnId > action.turnId) continue;
                expected.push(id);
              }
              const expectedOutcomes = new Map<string, 'answered' | 'skipped'>();
              for (const id of expected) {
                expectedOutcomes.set(id, (pending.get(id)?.answer?.length ?? 0) > 0 ? 'answered' : 'skipped');
                pending.delete(id);
                settledIds.add(id);
              }
              events.length = 0;
              pipeline.applyDecodeResult(
                decodeResult([
                  { kind: 'turn.started', turnId: action.turnId },
                  { kind: 'turn.ended', turnId: action.turnId, stopReason: 'end_turn' },
                ]),
              );
              const resolved = events
                .filter((event): event is Extract<EngineEvent, { type: 'permission.resolved' }> =>
                  event.type === 'permission.resolved',
                )
                .map((event) => event.requestId)
                .sort();
              expect(resolved).toEqual(expected.sort());
              expect(
                events
                  .filter((event) => event.type === 'permission.resolved')
                  .every((event) => event.optionId === undefined && event.note === undefined),
              ).toBe(true);
              for (const id of expected) {
                expect(pipeline.question.getQuestion(id)?.outcome).toBe(expectedOutcomes.get(id));
              }
            } else if (action.type === 'abort') {
              counters.abort += 1;
              const expected = [...pending.keys()].sort();
              const abortOutcomes = new Map<string, 'answered' | 'cancelled'>();
              for (const [id, shape] of pending) {
                settledIds.add(id);
                abortOutcomes.set(id, (shape.answer?.length ?? 0) > 0 ? 'answered' : 'cancelled');
              }
              pending.clear();
              events.length = 0;
              pipeline.applyDecodeResult(
                decodeResult([
                  { kind: 'turn.ended', turnId: 1, stopReason: 'cancelled', userStopped: true },
                ]),
              );
              expect(pipeline.question.pendingIds()).toEqual([]);
              for (const id of expected) {
                expect(pipeline.question.getQuestion(id)?.outcome).toBe(abortOutcomes.get(id));
              }
            } else if (action.type === 'reconcile') {
              counters.reconcile += 1;
              const inFlightId = `in-flight-q-${now}`;
              const inFlightSpec = {
                flowId: 'in-flight-flow', turnId: 2, background: false, blocking: true, persistence: 'turn' as const,
              };
              pending.set(inFlightId, {
                background: false, blocking: true, persistence: 'turn', turnId: 2,
              });
              pipeline.question.submit({
                kind: 'question.signal',
                phase: 'requested',
                requestId: inFlightId,
                flowId: inFlightSpec.flowId,
                stepIdx: 0,
                turnId: 2,
                atMs: now,
              });
              applyPermissionFrame(inFlightId, inFlightSpec, false);
              for (const id of [...pending.keys()]) {
                if (id === inFlightId) continue;
                const spec = requestSpec(id);
                pipeline.question.submit({
                  kind: 'question.signal',
                  phase: 'requested',
                  requestId: id,
                  flowId: spec.flowId,
                  stepIdx: 0,
                  turnId: spec.turnId,
                  atMs: now,
                });
              }
              for (const id of settledIds) {
                const replay = pipeline.question.submit({
                  kind: 'question.signal',
                  phase: 'requested',
                  requestId: id,
                  flowId: requestSpec(id).flowId,
                  stepIdx: 0,
                  turnId: requestSpec(id).turnId,
                  atMs: now,
                });
                expect(replay.duplicateIgnored, `${id} settled replay`).toBe(true);
                expect(pending.has(id), `${id} replay must not revive`).toBe(false);
              }
            } else {
              counters.dispose += 1;
              pending.clear();
              disposed = true;
              pipeline.dispose();
              expect(pipeline.isDisposed()).toBe(true);
              expect(pipeline.question.pendingIds()).toEqual([]);
              break;
            }
            assertParity();
          }
          assertParity();
          const total = Object.values(counters).reduce((sum, value) => sum + value, 0);
          expect(total).toBeGreaterThan(0);
          expect(total).toBeLessThanOrEqual(decisions.length);
          pipeline.dispose();
        },
      ),
      { numRuns: 200, seed: 20_261_125 },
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
          timing: { main: 'none', subagent: 'none' },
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
          for (const n of [
            value.inputTokens,
            value.cachedInputTokens,
            value.outputTokens,
            value.apiCalls,
            value.mainGenMs,
            value.subagentGenMs,
            value.untimedOutputTokens,
            value.untimedSubagentOutputTokens,
            'genMs' in value ? value.genMs : undefined,
          ]) {
            if (n === undefined) continue;
            expect(Number.isFinite(n)).toBe(true);
            expect(n).toBeGreaterThanOrEqual(0);
          }
          expect(value.untimedOutputTokens ?? 0).toBeLessThanOrEqual(value.outputTokens ?? 0);
          expect(value.untimedSubagentOutputTokens ?? 0).toBeLessThanOrEqual(value.untimedOutputTokens ?? 0);
        };
        const checkState = (): void => {
          const state = usage.currentState;
          for (const n of [
            state.calls,
            state.heldCalls,
            state.inFlightCalls,
            state.backgroundCalls,
            state.backgroundGenMs,
            state.backgroundUntimedOutput,
            state.observedChars,
            state.observedDedupToolCalls,
            state.mainGenMs,
            state.subagentGenMs,
            state.untimedMainOutput,
            state.untimedSubagentOutput,
          ]) {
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
            for (const n of [
              slot.mainGenMs,
              slot.subagentGenMs,
              slot.untimedMainOutput,
              slot.untimedSubagentOutput,
              slot.heldMainGenMs,
              slot.heldSubagentGenMs,
              slot.heldUntimedMainOutput,
              slot.heldUntimedSubagentOutput,
              slot.inFlightMainGenMs,
              slot.inFlightSubagentGenMs,
              slot.inFlightUntimedMainOutput,
              slot.inFlightUntimedSubagentOutput,
            ]) {
              expect(Number.isFinite(n)).toBe(true);
              expect(n).toBeGreaterThanOrEqual(0);
            }
            expect(slot.untimedMainOutput + slot.untimedSubagentOutput).toBeLessThanOrEqual(slot.acc?.outputTokens ?? 0);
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
            usage.submit({ kind: 'usage.sample', lane: 'main-step', timing: { genMs: 25 }, turnId, raw: lateRaw, calls: 1 });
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
              timing: next.increment ? { genMs: 30 } : { untimed: 'engine-no-signal' },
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
            timing: op === 'main' ? { genMs: 15 } : { untimed: 'engine-no-signal' },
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

  it('K8 steer kernel keeps confirmation/cancel/epoch invariants across random races (300 runs)', () => {
    type SteerOp =
      | 'register'
      | 'confirm'
      | 'cancel-cycle'
      | 'consumed'
      | 'unknown'
      | 'engine-cancel'
      | 'turn-normal'
      | 'turn-abort'
      | 'epoch'
      | 'forget';
    const operation = fc.constantFrom<SteerOp>(
      'register',
      'confirm',
      'cancel-cycle',
      'consumed',
      'unknown',
      'engine-cancel',
      'turn-normal',
      'turn-abort',
      'epoch',
      'forget',
    );
    const topology = fc.constantFrom<'in-turn' | 'hybrid' | 'turn-splitting'>(
      'in-turn',
      'hybrid',
      'turn-splitting',
    );
    const command = fc.record({
      op: operation,
      messageId: fc.constantFrom('a', 'b', 'c', 'd'),
      turnId: fc.constantFrom(1, 2),
    });

    fc.assert(
      fc.property(
        topology,
        fc.array(command, { minLength: 1, maxLength: 40 }),
        (turnTopology, commands) => {
          const frames: CanonicalFrame[] = [];
          const registered = new Set<string>();
          const withdrawn = new Set<string>();
          const confirmedByEpoch = new Map<string, number>();
          let epochRef = 1;
          const kernel: SteerKernelController = new SteerKernelController(
            {
              ackMode: 'confirmable',
              turnTopology,
              cancelSupported: true,
              boundarySignalKind: 'none',
              handoffTimeoutMs: 4_000,
            },
            (frame) => {
              frames.push(frame);
              if (frame.kind === 'steer.confirmed') {
                // 确认只可能落在本代已登记且未被用户撤回的项上，且严格一次。
                expect(registered.has(frame.messageId)).toBe(true);
                expect(withdrawn.has(frame.messageId)).toBe(false);
                const key = `${epochRef}:${frame.messageId}`;
                confirmedByEpoch.set(key, (confirmedByEpoch.get(key) ?? 0) + 1);
                expect(confirmedByEpoch.get(key)!).toBeLessThanOrEqual(1);
                return;
              }
              if (frame.kind !== 'steer.cancelled') return;
              expect(registered.has(frame.messageId)).toBe(true);
              expect(withdrawn.has(frame.messageId)).toBe(false);
              if (frame.reason === 'user') withdrawn.add(frame.messageId);
            },
          );

          for (const command of commands) {
            const { op, messageId, turnId } = command;
            const pendingBefore = kernel.pendingCount();
            const epoch = kernel.currentEpoch();

            if (op === 'register') {
              expect(kernel.registerPending({ messageId, turnId, externalKey: `ext-${messageId}` })).toBe(true);
              registered.add(messageId);
              withdrawn.delete(messageId);
              continue;
            }
            if (op === 'confirm') {
              kernel.confirm(frames.length % 2 === 0 ? messageId : `ext-${messageId}`);
              continue;
            }
            if (op === 'cancel-cycle') {
              const begun = kernel.beginCancel(messageId);
              if (begun.status === 'pending') kernel.settleCancel(messageId, 'cancelled');
              else kernel.settleCancel(messageId, 'cancelled', { origin: 'user' });
              continue;
            }
            if (op === 'consumed' || op === 'unknown') {
              kernel.beginCancel(messageId);
              kernel.settleCancel(messageId, op === 'consumed' ? 'consumed' : 'unknown');
              continue;
            }
            if (op === 'engine-cancel') {
              kernel.cancelByEngine(frames.length % 2 === 0 ? messageId : `ext-${messageId}`);
              continue;
            }
            if (op === 'turn-normal') {
              const result = kernel.onTurnEnded({ turnId, stopReason: 'end_turn' });
              expect(result.cancelled.length + result.retained.length + result.dropped.length).toBe(
                pendingBefore,
              );
              if (turnTopology === 'in-turn') {
                expect(
                  result.retained.every((entry) => entry.turnId !== undefined && entry.turnId !== turnId),
                ).toBe(true);
              }
              if (turnTopology === 'hybrid' || turnTopology === 'turn-splitting') {
                expect(result.cancelled).toEqual([]);
              }
              continue;
            }
            if (op === 'turn-abort') {
              const result = kernel.onTurnEnded({ turnId, stopReason: 'cancelled' });
              expect(result.cancelled.length + result.dropped.length).toBe(pendingBefore);
              expect(kernel.pendingCount()).toBe(0);
              continue;
            }
            if (op === 'epoch') {
              kernel.reset('epoch');
              expect(kernel.pendingCount()).toBe(0);
              expect(kernel.currentEpoch()).toBe(epoch + 1);
              epochRef = kernel.currentEpoch();
              withdrawn.clear();
              continue;
            }
            kernel.forget(messageId);
          }

          expect(kernel.currentEpoch()).toBe(epochRef);
          expect(kernel.pendingCount()).toBeLessThanOrEqual(64);
          for (const count of confirmedByEpoch.values()) expect(count).toBeLessThanOrEqual(1);
        },
      ),
      { numRuns: 300, seed: 20_261_125 },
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
