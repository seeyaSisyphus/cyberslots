import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { isBlockingInteraction } from '@shared/interactionPolicy';
import { readInteractionResolution } from '@shared/interactionResolution';
import {
  QuestionKernelController,
  createInitialQuestionState,
  reduceQuestionKernel,
  type QuestionKernelProfile,
  type QuestionKernelSignal,
} from './index';

const PROFILE_VARIANTS: QuestionKernelProfile[] = [
  { flow: 'multi-step-form', settleOpenOnTurnEnd: true, supportsBackNavigation: true, defaultSkipOptionId: 'skip' },
  { flow: 'multi-step-form', settleOpenOnTurnEnd: false, supportsBackNavigation: true, defaultSkipOptionId: 'skip', emitResolvedOnSettleOpen: true },
  { flow: 'single-request', settleOpenOnTurnEnd: true, supportsBackNavigation: false, defaultSkipOptionId: null },
  { flow: 'single-request', settleOpenOnTurnEnd: false, supportsBackNavigation: true, defaultSkipOptionId: 'skip' },
];

const arbSignal: fc.Arbitrary<QuestionKernelSignal> = fc.oneof(
  fc.record({
    kind: fc.constant('question.signal' as const),
    phase: fc.constant('requested' as const),
    requestId: fc.constantFrom('q-1', 'q-2', 'f1#0', 'f1#1'),
    flowId: fc.option(fc.constantFrom('f1', 'f2'), { nil: undefined }),
    stepIdx: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
    turnId: fc.constantFrom(1, 2),
    multi: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('question.signal' as const),
    phase: fc.constant('answered' as const),
    requestId: fc.constantFrom('q-1', 'q-2', 'f1#0', 'f1#1'),
    selected: fc.constantFrom(['opt-a'], ['opt-a', 'opt-b'], [] as string[]),
    custom: fc.option(fc.constantFrom('custom note', ''), { nil: undefined }),
    recordOnly: fc.boolean(),
    emitResolved: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('question.signal' as const),
    phase: fc.constantFrom('skipped' as const, 'cancelled' as const),
    requestId: fc.constantFrom('q-1', 'q-2', 'f1#0', 'f1#1'),
    emitResolved: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('question.signal' as const),
    phase: fc.constant('step-back' as const),
    requestId: fc.constantFrom('f1#0', 'f1#1'),
    emitResolved: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant('question.control' as const),
    op: fc.constant('turn-ended' as const),
    reason: fc.constantFrom('turn-end' as const, 'cancel' as const, 'dispose' as const, 'error' as const),
    forceSettle: fc.boolean(),
  }),
);

describe('QuestionKernel (K6) model property tests', () => {
  it('guarantees answer-never-lost (contract 521), idempotent settled cards, and bounded settled cap', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...PROFILE_VARIANTS),
        fc.array(arbSignal, { minLength: 1, maxLength: 40 }),
        (profile, signals) => {
          let state = createInitialQuestionState();
          let clock = 5_000;
          const nonEmptyAnsweredIds = new Set<string>();
          const settledSinceLastOpen = new Set<string>();

          for (const sig of signals) {
            clock += 100;
            const prev = sig.kind === 'question.signal' ? state.records[sig.requestId] : undefined;
            const res = reduceQuestionKernel(state, sig, profile, clock);
            state = res.state;

            expect(state.settledOrder.length).toBeLessThanOrEqual(256);

            if (sig.kind === 'question.signal' && sig.phase === 'requested' && !res.conflict) {
              nonEmptyAnsweredIds.delete(sig.requestId);
              settledSinceLastOpen.delete(sig.requestId);
            }

            if (
              sig.kind === 'question.signal' &&
              sig.phase === 'answered' &&
              prev?.status === 'pending'
            ) {
              if ((sig.selected?.length ?? 0) > 0 || (sig.custom?.length ?? 0) > 0) {
                nonEmptyAnsweredIds.add(sig.requestId);
              } else {
                // 最后写入策略：pending 内显式提交空答案（跳过）会覆盖先前的暂存选择。
                nonEmptyAnsweredIds.delete(sig.requestId);
              }
            }

            if (sig.kind === 'question.signal' && sig.phase === 'step-back' && prev?.status === 'pending' && res.settled.length > 0) {
              nonEmptyAnsweredIds.delete(sig.requestId);
              settledSinceLastOpen.add(sig.requestId);
            }

            for (const s of res.settled) {
              settledSinceLastOpen.add(s.requestId);
              if (nonEmptyAnsweredIds.has(s.requestId)) {
                expect(s.outcome).toBe('answered');
                expect(s.answer).toBeDefined();
              }
              expect(s.status).toBe('settled');
            }

            // Re-trying to cancel/skip an already settled non-empty answered card must never overwrite outcome
            for (const id of nonEmptyAnsweredIds) {
              const rec = state.records[id];
              if (rec?.status === 'settled') {
                expect(rec.outcome).toBe('answered');
              }
            }
          }
        },
      ),
      { numRuns: 120 },
    );
  });

  it('rejects cross-turn or cross-flow re-open conflicts without mutating pending card state', () => {
    const ctrl = new QuestionKernelController({ flow: 'multi-step-form', settleOpenOnTurnEnd: true });
    ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'req-x', flowId: 'flow-a', turnId: 1 });
    ctrl.submit({ kind: 'question.signal', phase: 'answered', requestId: 'req-x', selected: ['yes'], recordOnly: true });

    const turnConflict = ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'req-x', flowId: 'flow-a', turnId: 2 });
    expect(turnConflict.conflict).toContain('turn mismatch');

    const flowConflict = ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'req-x', flowId: 'flow-b', turnId: 1 });
    expect(flowConflict.conflict).toContain('flow mismatch');

    // Original recorded answer stays intact
    expect(ctrl.getQuestion('req-x')?.answer?.selected).toEqual(['yes']);
  });

  it('bounds settled card history at 256 while preserving still-pending cards', () => {
    const ctrl = new QuestionKernelController();
    ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'still-open', turnId: 1 });
    for (let i = 0; i < 300; i++) {
      const id = `q-${i}`;
      ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: id, turnId: 1 });
      ctrl.submit({ kind: 'question.signal', phase: 'answered', requestId: id, selected: ['ok'] });
    }
    expect(ctrl.currentState.settledOrder.length).toBeLessThanOrEqual(256);
    expect(ctrl.getQuestion('still-open')?.status).toBe('pending');
  });

  it('legal interleavings match an independent server-side oracle (fixed seed, shrinkable)', () => {
    interface OracleRecord {
      readonly id: string;
      readonly flowId: string;
      readonly turnId: number;
      readonly idx: number;
      status: 'pending' | 'settled';
      background: boolean;
      blocking: boolean;
      persistence: 'turn' | 'session';
      answer?: string[];
      outcome?: 'answered' | 'skipped' | 'cancelled';
      toolCallId?: string;
      openedAtMs: number;
    }
    interface Ctx {
      records: Map<string, OracleRecord>;
      detachedTools: Set<string>;
      detachedFlows: Set<string>;
      disposed: boolean;
    }
    type Action =
      | { type: 'request'; id: string; flowId: string; turnId: number; idx: number; toolCallId?: string; reopen?: boolean }
      | { type: 'detach'; toolCallId: string; flowId: string }
      | { type: 'answer'; id: string }
      | { type: 'settle'; id: string }
      | { type: 'back'; id: string }
      | { type: 'turn-end'; reason: 'turn-end' | 'cancel' | 'error'; turnId?: number }
      | { type: 'reconcile' }
      | { type: 'dispose' };

    const IDS = [
      { id: 'f1#0', flowId: 'f1', turnId: 1, idx: 0, toolCallId: 'tc-f1-0' },
      { id: 'f1#1', flowId: 'f1', turnId: 1, idx: 1, toolCallId: 'tc-f1-1' },
      { id: 'f2#0', flowId: 'f2', turnId: 2, idx: 0, toolCallId: 'tc-f2-0' },
      { id: 'f2#1', flowId: 'f2', turnId: 2, idx: 1, toolCallId: 'tc-f2-1' },
    ] as const;
    const IN_FLIGHT = { id: 'f3#0', flowId: 'f3', turnId: 1, toolCallId: 'tc-f3-0' } as const;

    const legalActions = (ctx: Ctx): Action[] => {
      if (ctx.disposed) return [];
      const actions: Action[] = [];
      for (const entry of IDS) {
        actions.push({ type: 'request', id: entry.id, flowId: entry.flowId, turnId: entry.turnId, idx: entry.idx });
        actions.push({
          type: 'request', id: entry.id, flowId: entry.flowId, turnId: entry.turnId,
          idx: entry.idx, toolCallId: entry.toolCallId,
        });
        actions.push({ type: 'request', id: entry.id, flowId: entry.flowId, turnId: entry.turnId, idx: entry.idx, reopen: true });
        actions.push({ type: 'detach', toolCallId: entry.toolCallId, flowId: entry.flowId });
      }
      for (const [id, record] of ctx.records) {
        if (record.status !== 'pending') continue;
        // 合法前置：answer / settle / detach / back 只对仍 pending 的卡生成。
        actions.push({ type: 'answer', id });
        actions.push({ type: 'settle', id });
        if (record.idx > 0) actions.push({ type: 'back', id });
      }
      actions.push({ type: 'turn-end', reason: 'turn-end', turnId: 1 });
      actions.push({ type: 'turn-end', reason: 'turn-end', turnId: 2 });
      actions.push({ type: 'turn-end', reason: 'cancel' });
      actions.push({ type: 'turn-end', reason: 'error' });
      actions.push({ type: 'reconcile' });
      actions.push({ type: 'dispose' });
      return actions;
    };

    const requestOracle = (ctx: Ctx, action: Action & { type: 'request' }, atMs: number): void => {
      const existing = ctx.records.get(action.id);
      const detached =
        ctx.detachedFlows.has(action.flowId) ||
        (existing?.toolCallId !== undefined && ctx.detachedTools.has(existing.toolCallId));
      if (existing?.status === 'settled' && action.reopen !== true) return;
      if (existing?.status === 'pending') {
        if (detached) {
          existing.background = true;
          existing.blocking = false;
          existing.persistence = 'session';
        }
        if (existing.toolCallId === undefined && action.toolCallId !== undefined) {
          existing.toolCallId = action.toolCallId;
        }
        return;
      }
      const background = detached;
      ctx.records.set(action.id, {
        id: action.id,
        flowId: action.flowId,
        turnId: action.turnId,
        idx: action.idx,
        status: 'pending',
        background,
        blocking: !background,
        persistence: background ? 'session' : 'turn',
        ...(action.toolCallId === undefined ? {} : { toolCallId: action.toolCallId }),
        openedAtMs: atMs,
      });
    };

    fc.assert(
      fc.property(
        fc.array(fc.nat({ max: 10_000 }), { minLength: 1, maxLength: 30 }),
        (decisions) => {
          const frames: unknown[] = [];
          const controller = new QuestionKernelController(
            {
              authority: 'interaction-channel',
              flow: 'multi-step-form',
              settleOpenOnTurnEnd: true,
              defaultSkipOptionId: 'skip',
            },
            (frame) => frames.push(frame),
            { clock: { now: () => atMs } },
          );
          const ctx: Ctx = {
            records: new Map(),
            detachedTools: new Set(),
            detachedFlows: new Set(),
            disposed: false,
          };
          let atMs = 10_000;
          const counters = { request: 0, detach: 0, answer: 0, settle: 0, back: 0, turnEnd: 0, reconcile: 0, dispose: 0 };

          const assertParity = (): void => {
            const pending = controller.pendingIds().sort();
            const oraclePending = [...ctx.records.values()]
              .filter((record) => record.status === 'pending')
              .map((record) => record.id)
              .sort();
            expect(pending).toEqual(oraclePending);
            expect(new Set(controller.pendingIds()).size).toBe(controller.pendingIds().length);
            for (const record of ctx.records.values()) {
              const actual = controller.getQuestion(record.id);
              expect(actual?.status, record.id).toBe(record.status);
              expect(actual?.stepIdx, `${record.id} idx`).toBe(record.idx);
              if (record.status === 'pending') {
                expect(actual).toMatchObject({
                  background: record.background,
                  blocking: record.blocking,
                  persistence: record.persistence,
                  openedAtMs: record.openedAtMs,
                });
                if (record.background) {
                  expect(isBlockingInteraction(actual)).toBe(false);
                  expect(actual?.blocking).toBe(false);
                }
              }
              if (record.toolCallId !== undefined) {
                expect(actual?.toolCallId, `${record.id} toolCallId`).toBe(record.toolCallId);
              }
              if (record.answer !== undefined) {
                expect(actual?.answer?.selected, `${record.id} answer`).toEqual(record.answer);
              }
              if (record.status === 'settled' && record.outcome !== undefined) {
                expect(actual?.outcome, `${record.id} outcome`).toBe(record.outcome);
              }
            }
          };

          for (const decision of decisions) {
            const actions = legalActions(ctx);
            if (actions.length === 0) break;
            const action = actions[decision % actions.length]!;
            atMs += 10;
            const beforePending = new Map([...ctx.records].map(([id, rec]) => [id, rec.status] as const));

            if (action.type === 'request') {
              counters.request += 1;
              requestOracle(ctx, action, atMs);
              controller.submit({
                kind: 'question.signal',
                phase: 'requested',
                requestId: action.id,
                flowId: action.flowId,
                stepIdx: action.idx,
                turnId: action.turnId,
                ...(action.toolCallId === undefined ? {} : { toolCallId: action.toolCallId }),
                ...(action.reopen === true ? { reopen: true } : {}),
                atMs,
              });
            } else if (action.type === 'detach') {
              counters.detach += 1;
              ctx.detachedTools.add(action.toolCallId);
              ctx.detachedFlows.add(action.flowId);
              for (const record of ctx.records.values()) {
                if (record.status !== 'pending') continue;
                if (record.flowId !== action.flowId && record.toolCallId !== action.toolCallId) continue;
                record.background = true;
                record.blocking = false;
                record.persistence = 'session';
                if (record.toolCallId === undefined) record.toolCallId = action.toolCallId;
              }
              controller.submit({
                kind: 'question.control',
                op: 'upgrade-detached',
                toolCallId: action.toolCallId,
                flowId: action.flowId,
                atMs,
              });
            } else if (action.type === 'answer') {
              counters.answer += 1;
              const record = ctx.records.get(action.id);
              if (record?.status === 'pending') {
                record.answer = ['opt-a'];
                controller.submit({
                  kind: 'question.signal',
                  phase: 'answered',
                  requestId: action.id,
                  selected: ['opt-a'],
                  recordOnly: true,
                  atMs,
                });
              }
            } else if (action.type === 'settle') {
              counters.settle += 1;
              const record = ctx.records.get(action.id);
              if (record?.status === 'pending') {
                record.answer = ['opt-a'];
                record.status = 'settled';
                record.outcome = 'answered';
                controller.submit({
                  kind: 'question.signal',
                  phase: 'answered',
                  requestId: action.id,
                  selected: ['opt-a'],
                  atMs,
                });
              }
            } else if (action.type === 'back') {
              counters.back += 1;
              const record = ctx.records.get(action.id);
              if (record?.status === 'pending' && record.idx > 0) {
                record.status = 'settled';
                record.outcome = 'cancelled';
                const res = controller.submit({
                  kind: 'question.signal',
                  phase: 'step-back',
                  requestId: action.id,
                  emitResolved: false,
                  atMs,
                });
                expect(res.settled.map((item) => item.requestId)).toEqual([action.id]);
              }
            } else if (action.type === 'turn-end') {
              counters.turnEnd += 1;
              const settledIds: string[] = [];
              for (const record of ctx.records.values()) {
                if (record.status !== 'pending') continue;
                const normalEnd = action.reason === 'turn-end';
                if (
                  normalEnd &&
                  action.turnId !== undefined &&
                  record.turnId > action.turnId
                ) {
                  continue;
                }
                if (normalEnd && record.persistence === 'session') continue;
                record.status = 'settled';
                record.outcome =
                  record.answer !== undefined && record.answer.length > 0
                    ? 'answered'
                    : normalEnd || action.reason === 'error'
                      ? 'skipped'
                      : 'cancelled';
                settledIds.push(record.id);
              }
              frames.length = 0;
              const res = controller.submit({
                kind: 'question.control',
                op: 'turn-ended',
                reason: action.reason,
                ...(action.turnId === undefined ? {} : { turnId: action.turnId }),
                forceSettle: true,
                emitResolved: true,
                atMs,
              });
              expect(res.settled.map((record) => record.requestId).sort()).toEqual(settledIds.sort());
              const frameIds = (frames as Array<{ requestId: string; kind: string }>)
                .map((frame) => frame.requestId)
                .sort();
              expect(frameIds).toEqual([...settledIds].sort());
              expect(
                (frames as Array<Record<string, unknown>>).every(
                  (frame) => frame.kind === 'permission.resolved' && frame.optionId === undefined && frame.note === undefined,
                ),
              ).toBe(true);
              for (const requestId of settledIds) {
                const record = ctx.records.get(requestId)!;
                const actual = controller.getQuestion(requestId);
                expect(actual?.answer?.selected).toEqual(record.answer);
                expect(actual?.outcome, `${requestId} settled outcome`).toBe(record.outcome);
              }
            } else if (action.type === 'reconcile') {
              counters.reconcile += 1;
              // 服务端重推 pending + 本地已 settled 的旧卡，并夹带一帧在途新请求。
              for (const record of ctx.records.values()) {
                if (record.status === 'settled') {
                  const replay = controller.submit({
                    kind: 'question.signal',
                    phase: 'requested',
                    requestId: record.id,
                    flowId: record.flowId,
                    stepIdx: record.idx,
                    turnId: record.turnId,
                    atMs,
                  });
                  expect(replay.duplicateIgnored, `${record.id} settled replay`).toBe(true);
                  continue;
                }
                controller.submit({
                  kind: 'question.signal',
                  phase: 'requested',
                  requestId: record.id,
                  flowId: record.flowId,
                  stepIdx: record.idx,
                  turnId: record.turnId,
                  ...(record.toolCallId === undefined ? {} : { toolCallId: record.toolCallId }),
                  atMs,
                });
              }
              requestOracle(ctx, { type: 'request', ...IN_FLIGHT, idx: 0 }, atMs);
              controller.submit({
                kind: 'question.signal',
                phase: 'requested',
                requestId: IN_FLIGHT.id,
                flowId: IN_FLIGHT.flowId,
                stepIdx: 0,
                turnId: IN_FLIGHT.turnId,
                toolCallId: IN_FLIGHT.toolCallId,
                atMs,
              });
            } else {
              counters.dispose += 1;
              for (const record of ctx.records.values()) {
                if (record.status === 'pending') record.status = 'settled';
              }
              ctx.disposed = true;
              controller.submit({
                kind: 'question.control',
                op: 'turn-ended',
                reason: 'dispose',
                forceSettle: true,
                emitResolved: true,
                atMs,
              });
            }

            // 已 settled 的卡绝不能被普通重复 request/detach 复活；显式 reopen 除外。
            const explicitReopen = action.type === 'request' && action.reopen === true;
            for (const [id, status] of beforePending) {
              if (status !== 'settled' || explicitReopen) continue;
              expect(controller.getQuestion(id)?.status, `${id} settled replay`).toBe('settled');
            }
            assertParity();
          }
          assertParity();
          const total =
            counters.request + counters.detach + counters.answer + counters.settle +
            counters.back + counters.turnEnd + counters.reconcile + counters.dispose;
          expect(total).toBeGreaterThan(0);
          expect(total).toBeLessThanOrEqual(decisions.length);
        },
      ),
      { numRuns: 200, seed: 20_261_124 },
    );
  });

  it('normal turn-end settles same/old/undefined turn cards, keeps only later in-flight turns, and preserves session cards', () => {
    const ctrl = new QuestionKernelController({
      flow: 'multi-step-form',
      settleOpenOnTurnEnd: true,
      defaultSkipOptionId: 'skip',
    });
    const request = (requestId: string, turnId: number | undefined, background = false): void => {
      ctrl.submit({
        kind: 'question.signal',
        phase: 'requested',
        requestId,
        flowId: `flow-${requestId}`,
        stepIdx: 0,
        ...(turnId === undefined ? {} : { turnId }),
        ...(background ? { background: true } : {}),
      });
    };
    request('same-turn', 2);
    request('old-turn', 1);
    request('no-turn', undefined);
    request('in-flight-new-turn', 3);
    request('session-old-turn', 1, true);

    const res = ctrl.submit({
      kind: 'question.control',
      op: 'turn-ended',
      reason: 'turn-end',
      turnId: 2,
      forceSettle: true,
      emitResolved: true,
    });
    expect(res.settled.map((record) => record.requestId).sort()).toEqual(
      ['no-turn', 'old-turn', 'same-turn'].sort(),
    );
    expect(ctrl.getQuestion('in-flight-new-turn')?.status).toBe('pending');
    expect(ctrl.getQuestion('session-old-turn')?.status).toBe('pending');
    expect(ctrl.getQuestion('same-turn')?.outcome).toBe('skipped');
    expect(ctrl.getQuestion('old-turn')?.outcome).toBe('skipped');
    expect(ctrl.getQuestion('no-turn')?.outcome).toBe('skipped');

    // 反向方向：turn 已结束后才到的下一回合帧必须可正常建卡。
    request('arrived-after-end', 2);
    expect(ctrl.getQuestion('arrived-after-end')?.status).toBe('pending');
  });

  it('keeps a bounded settled-id tombstone after payload eviction so replay cannot resurrect', () => {
    const ctrl = new QuestionKernelController({
      flow: 'multi-step-form',
      settleOpenOnTurnEnd: true,
      defaultSkipOptionId: 'skip',
    });
    for (let i = 0; i < 300; i++) {
      const id = `q-${i}`;
      ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: id, turnId: 1 });
      ctrl.submit({ kind: 'question.signal', phase: 'answered', requestId: id, selected: ['ok'] });
    }
    expect(ctrl.getQuestion('q-0')).toBeUndefined();
    expect(ctrl.currentState.settledTombstones).toContain('q-0');
    expect(ctrl.currentState.settledTombstones.length).toBeLessThanOrEqual(4096);

    const replay = ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'q-0', turnId: 1 });
    expect(replay.duplicateIgnored).toBe(true);
    expect(ctrl.pendingCount()).toBe(0);

    const reopened = ctrl.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'q-0',
      turnId: 1,
      reopen: true,
    });
    expect(reopened.duplicateIgnored).toBe(false);
    expect(ctrl.getQuestion('q-0')?.status).toBe('pending');
    expect(ctrl.currentState.settledTombstones).not.toContain('q-0');
  });

  it('dispose blocks late requested/answer until reset', () => {
    const ctrl = new QuestionKernelController({ flow: 'multi-step-form', settleOpenOnTurnEnd: true });
    ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'q1', turnId: 1 });
    ctrl.submit({
      kind: 'question.control',
      op: 'turn-ended',
      reason: 'dispose',
      forceSettle: true,
      emitResolved: true,
    });
    expect(ctrl.currentState.disposed).toBe(true);
    expect(ctrl.pendingIds()).toEqual([]);

    const lateRequest = ctrl.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'q2',
      turnId: 2,
    });
    expect(lateRequest.duplicateIgnored).toBe(true);
    expect(ctrl.getQuestion('q2')).toBeUndefined();
    const lateAnswer = ctrl.submit({
      kind: 'question.signal',
      phase: 'answered',
      requestId: 'q1',
      selected: ['late'],
    });
    expect(lateAnswer.duplicateIgnored).toBe(true);
    expect(ctrl.getQuestion('q1')?.answer).toBeUndefined();

    ctrl.submit({ kind: 'question.control', op: 'reset' });
    expect(ctrl.currentState.disposed).toBe(false);
    ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'q2', turnId: 2 });
    expect(ctrl.getQuestion('q2')?.status).toBe('pending');
  });

  it('accepts step-back then explicit reopen as a legal generation change', () => {
    const ctrl = new QuestionKernelController({
      flow: 'multi-step-form',
      settleOpenOnTurnEnd: true,
      supportsBackNavigation: true,
    });
    ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'f#0', flowId: 'f', stepIdx: 0, turnId: 1 });
    ctrl.submit({ kind: 'question.signal', phase: 'answered', requestId: 'f#0', selected: ['a'] });
    ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'f#1', flowId: 'f', stepIdx: 1, turnId: 1 });
    const back = ctrl.submit({ kind: 'question.signal', phase: 'step-back', requestId: 'f#1', emitResolved: false });
    expect(back.settled.map((record) => record.requestId)).toEqual(['f#1']);
    const reopened = ctrl.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'f#0',
      flowId: 'f',
      stepIdx: 0,
      turnId: 1,
      reopen: true,
    });
    expect(reopened.duplicateIgnored).toBe(false);
    expect(ctrl.getQuestion('f#0')?.status).toBe('pending');
    expect(ctrl.getQuestion('f#0')?.outcome).toBeUndefined();
    expect(ctrl.getQuestion('f#0')?.answer).toBeUndefined();
  });

  it('settledFrameFor 按收口原因标注来源（合法收口不得被 G1 当成静默丢卡）', () => {
    const controller = (): QuestionKernelController =>
      new QuestionKernelController({
        flow: 'multi-step-form',
        settleOpenOnTurnEnd: true,
        supportsBackNavigation: true,
        defaultSkipOptionId: 'skip',
      });
    const sourceOf = (res: { frames: readonly unknown[] }, index = 0): unknown =>
      readInteractionResolution(res.frames[index] as object);

    const answered = controller();
    answered.submit({ kind: 'question.signal', phase: 'requested', requestId: 'q-a', turnId: 1 });
    expect(
      sourceOf(answered.submit({ kind: 'question.signal', phase: 'answered', requestId: 'q-a', selected: ['a'], emitResolved: true })),
    ).toBe('answered');

    const cancelled = controller();
    cancelled.submit({ kind: 'question.signal', phase: 'requested', requestId: 'q-c', turnId: 1 });
    expect(
      sourceOf(cancelled.submit({ kind: 'question.signal', phase: 'cancelled', requestId: 'q-c', emitResolved: true })),
    ).toBe('local-cancel');

    const ended = controller();
    ended.submit({ kind: 'question.signal', phase: 'requested', requestId: 'q-e', turnId: 1 });
    expect(
      sourceOf(ended.submit({ kind: 'question.signal', phase: 'engine-settled', requestId: 'q-e', emitResolved: true })),
    ).toBe('authoritative-ended');

    const back = controller();
    back.submit({ kind: 'question.signal', phase: 'requested', requestId: 'f#0', flowId: 'f', stepIdx: 0, turnId: 1 });
    back.submit({ kind: 'question.signal', phase: 'requested', requestId: 'f#1', flowId: 'f', stepIdx: 1, turnId: 1 });
    expect(
      sourceOf(back.submit({ kind: 'question.signal', phase: 'step-back', requestId: 'f#1', emitResolved: true })),
    ).toBe('navigation');

    for (const [reason, expected] of [
      ['turn-end', undefined],
      ['error', undefined],
      ['cancel', 'local-cancel'],
      ['dispose', 'local-cancel'],
    ] as const) {
      const ctrl = controller();
      ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: `q-${reason}`, turnId: 1 });
      const res = ctrl.submit({
        kind: 'question.control',
        op: 'turn-ended',
        reason,
        forceSettle: true,
        emitResolved: true,
      });
      expect(sourceOf(res), reason).toBe(expected);
    }

    const finish = controller();
    finish.submit({ kind: 'question.control', op: 'begin-flow', flowId: 'flow-f' });
    finish.submit({ kind: 'question.signal', phase: 'requested', requestId: 'ff#0', flowId: 'flow-f', stepIdx: 0, turnId: 1 });
    expect(
      sourceOf(
        finish.submit({
          kind: 'question.control',
          op: 'finish-flow',
          flowId: 'flow-f',
          settleOutcome: 'answered',
          emitResolved: true,
        }),
      ),
    ).toBe('authoritative-ended');
  });
});
