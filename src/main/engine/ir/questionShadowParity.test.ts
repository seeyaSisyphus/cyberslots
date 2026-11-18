import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS } from '../plugins';
import { ShadowDualRunComparator, canonicalFrameToEngineEvent, resolveProtocolProfile } from './index';
import { QuestionKernelController } from './questionKernel';

const ALL_ENGINE_IDS = Object.keys(ENGINE_PLUGINS) as EngineId[];

describe('QuestionKernel (K6) shadow dual-run parity', () => {
  it('matches legacy permission.resolved answer carry-back across all 8 engine profiles with 0 mismatches', () => {
    for (const id of ALL_ENGINE_IDS) {
      let clock = 8_000;
      const profile = resolveProtocolProfile(ENGINE_PLUGINS[id].protocolProfile).question;
      const comparator = new ShadowDualRunComparator({
        sessionId: `shadow-k6-${id}`,
        engine: id,
        kernel: 'question',
        now: () => clock,
      });

      const ctrl = new QuestionKernelController(
        profile,
        (frame) => {
          if (frame.kind === 'permission.resolved') {
            comparator.recordKernel(canonicalFrameToEngineEvent(frame));
          }
        },
        { clock: { now: () => clock } },
      );

      ctrl.submit({
        kind: 'question.signal',
        phase: 'requested',
        requestId: `${id}-q1`,
        flowId: `flow-${id}`,
        stepIdx: 0,
        turnId: 1,
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'skip', name: 'Skip', kind: 'reject_once' },
        ],
      });
      ctrl.submit({
        kind: 'question.signal',
        phase: 'answered',
        requestId: `${id}-q1`,
        selected: ['allow'],
        emitResolved: true,
      });
      comparator.recordLegacy({
        type: 'permission.resolved',
        requestId: `${id}-q1`,
        optionId: 'allow',
      } as EngineEvent);

      clock += 300;
      ctrl.submit({
        kind: 'question.signal',
        phase: 'requested',
        requestId: `${id}-q2`,
        flowId: `flow-${id}`,
        stepIdx: 1,
        turnId: 1,
        options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }],
      });
      ctrl.submit({
        kind: 'question.signal',
        phase: 'answered',
        requestId: `${id}-q2`,
        selected: [],
        recordOnly: true,
      });
      ctrl.submit({
        kind: 'question.control',
        op: 'turn-ended',
        reason: 'cancel',
        emitResolved: true,
      });
      const expectedSkip =
        profile.defaultSkipOptionId === null
          ? undefined
          : (profile.defaultSkipOptionId ?? 'skip');
      comparator.recordLegacy({
        type: 'permission.resolved',
        requestId: `${id}-q2`,
        ...(expectedSkip !== undefined ? { optionId: expectedSkip } : {}),
      } as EngineEvent);

      const summary = comparator.summary();
      expect(summary.mismatched).toBe(0);
      expect(summary.pendingLegacy).toBe(0);
      expect(summary.pendingKernel).toBe(0);
      expect(summary.matched).toBe(2);
    }
  });

  it('matches legacy finishFlow and step-back emissions with 0 shadow mismatches', () => {
    let clock = 12_000;
    const comparator = new ShadowDualRunComparator({
      sessionId: 'shadow-k6-flow',
      kernel: 'question',
      now: () => clock,
    });
    const ctrl = new QuestionKernelController(
      { flow: 'multi-step-form', settleOpenOnTurnEnd: true, defaultSkipOptionId: 'skip' },
      (frame) => {
        if (frame.kind === 'permission.resolved') {
          comparator.recordKernel(canonicalFrameToEngineEvent(frame));
        }
      },
      { clock: { now: () => clock } },
    );

    ctrl.submit({ kind: 'question.control', op: 'begin-flow', flowId: 'ask-1' });
    ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'ask-1#0', flowId: 'ask-1', stepIdx: 0, turnId: 1 });
    ctrl.submit({ kind: 'question.signal', phase: 'answered', requestId: 'ask-1#0', selected: ['opt1'], emitResolved: true });
    comparator.recordLegacy({ type: 'permission.resolved', requestId: 'ask-1#0', optionId: 'opt1' });

    ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'ask-1#1', flowId: 'ask-1', stepIdx: 1, turnId: 1 });
    ctrl.submit({ kind: 'question.signal', phase: 'step-back', requestId: 'ask-1#1', emitResolved: true });
    comparator.recordLegacy({ type: 'permission.resolved', requestId: 'ask-1#1' });

    ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'ask-1#0', flowId: 'ask-1', stepIdx: 0, turnId: 1 });
    ctrl.submit({ kind: 'question.signal', phase: 'answered', requestId: 'ask-1#0', selected: [], recordOnly: true });
    ctrl.submit({ kind: 'question.control', op: 'finish-flow', flowId: 'ask-1', settleOutcome: 'cancelled', emitResolved: true });
    comparator.recordLegacy({ type: 'permission.resolved', requestId: 'ask-1#0', optionId: 'skip' });

    const summary = comparator.summary();
    expect(summary.mismatched).toBe(0);
    expect(summary.pendingLegacy).toBe(0);
    expect(summary.pendingKernel).toBe(0);
    expect(summary.matched).toBe(3);
  });
});
