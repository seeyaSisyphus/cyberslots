import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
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
});
