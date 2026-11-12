import { describe, expect, it, vi } from 'vitest';
import { ASK_BACK_OPTION_ID, type EngineEvent } from '@shared/types';
import {
  QuestionFlowController,
  isAskBackOption,
  questionAnswerInputFrom,
  questionEchoFromState,
} from './questionFlowController';

interface DummyFlow {
  id: string;
  answers: Record<string, string>;
}

const sampleOptions = [
  { optionId: 'opt-a', name: 'Option A' },
  { optionId: 'opt-b', name: 'Option B' },
];

describe('questionAnswerInputFrom', () => {
  it('normalizes single option, multi option, notes, and explicit skip', () => {
    expect(questionAnswerInputFrom('opt-a', '  extra note  ')).toEqual({
      input: { selected: ['opt-a'], custom: 'extra note' },
      selectedRaw: ['opt-a'],
      noteText: 'extra note',
      isExplicitSkip: false,
    });

    expect(questionAnswerInputFrom(['opt-a', '', 'opt-b'], '   ')).toEqual({
      input: { selected: ['opt-a', 'opt-b'] },
      selectedRaw: ['opt-a', 'opt-b'],
      noteText: undefined,
      isExplicitSkip: false,
    });

    expect(questionAnswerInputFrom('skip', ' ', { skipOptionId: 'skip' })).toEqual({
      input: { selected: [] },
      selectedRaw: ['skip'],
      noteText: undefined,
      isExplicitSkip: true,
    });

    expect(questionAnswerInputFrom('skip', 'need reason', { skipOptionId: 'skip' })).toEqual({
      input: { selected: ['skip'], custom: 'need reason' },
      selectedRaw: ['skip'],
      noteText: 'need reason',
      isExplicitSkip: false,
    });

    expect(questionAnswerInputFrom(undefined, '  padded  ', { trimNote: false })).toEqual({
      input: { selected: [], custom: '  padded  ' },
      selectedRaw: [],
      noteText: 'padded',
      isExplicitSkip: false,
    });
  });
});

describe('isAskBackOption', () => {
  it('matches ASK_BACK_OPTION_ID only when no custom note text is supplied', () => {
    expect(isAskBackOption(ASK_BACK_OPTION_ID)).toBe(true);
    expect(isAskBackOption([ASK_BACK_OPTION_ID])).toBe(true);
    expect(isAskBackOption(ASK_BACK_OPTION_ID, '   ')).toBe(true);
    expect(isAskBackOption(ASK_BACK_OPTION_ID, 'typed note')).toBe(false);
    expect(isAskBackOption([ASK_BACK_OPTION_ID, 'opt-a'])).toBe(false);
    expect(isAskBackOption(undefined)).toBe(false);
  });
});

describe('questionEchoFromState', () => {
  it('formats single, multi, note-only, and skip echoes accurately', () => {
    expect(questionEchoFromState(undefined)).toBeUndefined();

    const ctrl = new QuestionFlowController<DummyFlow>();
    ctrl.openQuestion('single', { multi: false, options: sampleOptions });
    expect(ctrl.echo('single')).toBeUndefined();

    const singleRes = ctrl.recordAnswer('single', { selected: ['opt-a'], custom: 'ok' });
    expect(singleRes.echo).toEqual({ optionId: 'opt-a', note: 'ok' });

    ctrl.openQuestion('multi-one', { multi: true, options: sampleOptions });
    expect(
      ctrl.recordAnswer('multi-one', { selected: ['opt-a'] }).echo,
    ).toEqual({ optionId: ['opt-a'] });

    ctrl.openQuestion('multi-two', { multi: true, options: sampleOptions });
    expect(
      ctrl.recordAnswer('multi-two', { selected: ['opt-a', 'opt-b'], custom: 'both' }).echo,
    ).toEqual({ optionId: ['opt-a', 'opt-b'], note: 'both' });

    ctrl.openQuestion('note-only', { multi: false, options: sampleOptions });
    expect(
      ctrl.recordAnswer('note-only', { selected: [], custom: 'freeform' }).echo,
    ).toEqual({ note: 'freeform' });

    ctrl.openQuestion('skip-default', { multi: false, options: sampleOptions });
    expect(
      ctrl.recordAnswer('skip-default', { selected: [] }, 'skipped').echo,
    ).toEqual({ optionId: 'skip' });

    ctrl.openQuestion('skip-suppressed', { multi: false, options: sampleOptions });
    expect(
      ctrl.recordAnswer('skip-suppressed', { selected: [] }, 'skipped', null).echo,
    ).toBeUndefined();
  });
});

describe('QuestionFlowController', () => {
  it('handles standalone answers idempotently and avoids double-emission on settle', () => {
    const events: EngineEvent[] = [];
    const ctrl = new QuestionFlowController<DummyFlow>({ emit: (ev) => events.push(ev) });

    ctrl.openQuestion('q-1', { multi: false, options: sampleOptions, turnId: 1 });
    expect(ctrl.answerPending('q-1', { selected: ['opt-a'] })).toBe(true);
    expect(ctrl.echo('q-1')).toEqual({ optionId: 'opt-a' });
    expect(ctrl.pendingCount()).toBe(1);

    const first = ctrl.recordAnswer('q-1', { selected: ['opt-b'] });
    expect(first.settled?.outcome).toBe('answered');
    expect(first.echo).toEqual({ optionId: 'opt-b' });

    const second = ctrl.recordAnswer('q-1', { selected: ['opt-a'] });
    expect(second).toEqual({});
    expect(ctrl.echo('q-1')).toEqual({ optionId: 'opt-b' });

    ctrl.openQuestion('q-2', { multi: false, options: sampleOptions, turnId: 1 });
    ctrl.answerPending('q-2', { selected: ['opt-a'] });
    const s1 = ctrl.settle('q-2', 'answered', { emitResolved: true });
    const s2 = ctrl.settle('q-2', 'cancelled', { emitResolved: true });
    expect(s1?.outcome).toBe('answered');
    expect(s2?.outcome).toBe('answered');
    expect(events).toEqual([{ type: 'permission.resolved', requestId: 'q-2', optionId: 'opt-a' }]);
  });

  it('manages flows, atomic openStep registration, step isolation, and finishFlow', () => {
    const events: EngineEvent[] = [];
    const ctrl = new QuestionFlowController<DummyFlow>({ emit: (ev) => events.push(ev) });
    const flowA: DummyFlow = { id: 'flow-a', answers: {} };
    const flowB: DummyFlow = { id: 'flow-b', answers: {} };

    ctrl.beginFlow('flow-a', flowA);
    ctrl.beginFlow('flow-b', flowB);
    expect(ctrl.flowCount).toBe(2);
    expect(ctrl.hasFlow('flow-a')).toBe(true);
    expect(ctrl.getFlow('flow-a')).toBe(flowA);
    expect(Array.from(ctrl.flowKeys())).toEqual(['flow-a', 'flow-b']);
    expect(Array.from(ctrl.flowValues())).toEqual([flowA, flowB]);
    expect(Array.from(ctrl.flowsIterable())).toEqual([
      ['flow-a', flowA],
      ['flow-b', flowB],
    ]);

    ctrl.openStep('req-a0', { flowId: 'flow-a', flow: flowA, idx: 0 }, {
      options: sampleOptions,
      turnId: 1,
    });
    ctrl.openStep('req-b0', 'flow-b', flowB, 0, {
      options: sampleOptions,
      turnId: 2,
    });

    expect(() =>
      ctrl.openStep('req-a0', 'flow-b', flowB, 1, { options: sampleOptions, turnId: 1 }),
    ).toThrow();
    expect(ctrl.getStep('req-a0')?.flowId).toBe('flow-a');

    expect(ctrl.getStepIdsForFlow('flow-a')).toEqual(['req-a0']);
    expect(ctrl.pendingStep('req-a0')).toEqual({ flowId: 'flow-a', flow: flowA, idx: 0 });

    const settled = ctrl.finishFlow('flow-a', {
      settleOutcome: 'cancelled',
      emitResolved: true,
    });
    expect(settled).toHaveLength(1);
    expect(ctrl.hasFlow('flow-a')).toBe(false);
    expect(ctrl.getStepIdsForFlow('flow-a')).toEqual([]);
    expect(ctrl.pendingStep('req-a0')).toBeUndefined();
    expect(events).toEqual([{ type: 'permission.resolved', requestId: 'req-a0' }]);

    expect(ctrl.hasFlow('flow-b')).toBe(true);
    expect(ctrl.clearFlowSteps('flow-b')).toBe(1);
    expect(ctrl.getStep('req-b0')).toBeUndefined();
    expect(ctrl.deleteFlow('flow-b')).toBe(true);
  });

  it('supports handleBack at idx > 0, no-ops at idx 0, and allows reopening previous step', () => {
    const events: EngineEvent[] = [];
    const ctrl = new QuestionFlowController<DummyFlow>({ emit: (ev) => events.push(ev) });
    const flow: DummyFlow = { id: 'flow-1', answers: {} };
    ctrl.beginFlow('flow-1', flow);

    ctrl.openStep('f1#q0', 'flow-1', flow, 0, { options: sampleOptions });
    expect(ctrl.isBack(ASK_BACK_OPTION_ID)).toBe(true);
    expect(ctrl.handleBack('f1#q0')).toBeUndefined();
    expect(ctrl.pendingStep('f1#q0')?.idx).toBe(0);

    ctrl.recordAnswer('f1#q0', { selected: ['opt-a'] });
    ctrl.openStep('f1#q1', 'flow-1', flow, 1, { options: sampleOptions });

    const backRes = ctrl.handleBack('f1#q1');
    expect(backRes?.flowId).toBe('flow-1');
    expect(backRes?.flow).toBe(flow);
    expect(backRes?.prevIdx).toBe(0);
    expect(backRes?.settled.outcome).toBe('cancelled');
    expect(ctrl.pendingStep('f1#q1')).toBeUndefined();
    expect(events).toEqual([{ type: 'permission.resolved', requestId: 'f1#q1' }]);

    expect(ctrl.handleBack('f1#q1')).toBeUndefined();

    ctrl.openStep('f1#q0#g2', 'flow-1', flow, 0, { options: sampleOptions });
    ctrl.recordAnswer('f1#q0#g2', { selected: ['opt-b'] });
    ctrl.openStep('f1#q1#g2', 'flow-1', flow, 1, { options: sampleOptions });
    const suppressed = ctrl.handleBack('f1#q1#g2', { emitResolved: false });
    expect(suppressed?.prevIdx).toBe(0);
    expect(events).toHaveLength(1);

    const customSpy = vi.fn();
    ctrl.openStep('f1#q1#g3', 'flow-1', flow, 1, { options: sampleOptions });
    ctrl.handleBack('f1#q1#g3', { emitResolved: customSpy });
    expect(customSpy).toHaveBeenCalledTimes(1);
    expect(customSpy).toHaveBeenCalledWith('f1#q1#g3', expect.objectContaining({ outcome: 'cancelled' }));
  });

  it('carries back pending answer only when strictly one pending card matches flow', () => {
    const ctrl = new QuestionFlowController<DummyFlow>();
    const flow: DummyFlow = { id: 'f1', answers: {} };
    ctrl.beginFlow('f1', flow);

    ctrl.openStep('kap-1-q0', 'f1', flow, 0, { options: sampleOptions });
    ctrl.answerPending('kap-1-q0', { selected: ['opt-a'], custom: 'draft' });

    expect(ctrl.carryBackAnswer('f1')).toEqual({ optionId: 'opt-a', note: 'draft' });
    expect(ctrl.carryBackAnswer('other-id', 'kap-1-')).toEqual({ optionId: 'opt-a', note: 'draft' });
    expect(ctrl.carryBackAnswer('other-id', '')).toBeUndefined();

    ctrl.openStep('kap-1-q1', 'f1', flow, 1, { options: sampleOptions });
    expect(ctrl.carryBackAnswer('f1')).toBeUndefined();
  });

  it('settleOpen handles pre-answered cards, skips, unanswered cards, turn filters, and clear()', () => {
    const events: EngineEvent[] = [];
    const ctrl = new QuestionFlowController<DummyFlow>({ emit: (ev) => events.push(ev) });
    const flow1: DummyFlow = { id: 'flow-1', answers: {} };
    const flow2: DummyFlow = { id: 'flow-2', answers: {} };
    ctrl.beginFlow('flow-1', flow1);
    ctrl.beginFlow('flow-2', flow2);

    ctrl.openStep('t1-answered', 'flow-1', flow1, 0, { options: sampleOptions, turnId: 1 });
    ctrl.answerPending('t1-answered', { selected: ['opt-a'], custom: 'keep me' });

    ctrl.openQuestion('t1-skip', { multi: false, options: sampleOptions, turnId: 1 });
    ctrl.answerPending('t1-skip', { selected: [] });

    ctrl.openQuestion('t1-open', { multi: false, options: sampleOptions, turnId: 1 });

    ctrl.openStep('t2-open', 'flow-2', flow2, 0, { options: sampleOptions, turnId: 2 });

    const clearedFlows: string[] = [];
    const settledT1 = ctrl.settleOpen('cancel', {
      emitResolved: true,
      filter: (s) => s.turnId === 1,
      onFlowCleared: (id) => clearedFlows.push(id),
    });

    expect(settledT1.map((s) => [s.requestId, s.outcome])).toEqual([
      ['t1-answered', 'answered'],
      ['t1-skip', 'skipped'],
      ['t1-open', 'cancelled'],
    ]);
    expect(clearedFlows).toEqual(['flow-1']);
    expect(ctrl.hasFlow('flow-1')).toBe(false);
    expect(ctrl.hasFlow('flow-2')).toBe(true);
    expect(ctrl.pendingCount()).toBe(1);
    expect(events).toEqual([
      { type: 'permission.resolved', requestId: 't1-answered', optionId: 'opt-a', note: 'keep me' },
      { type: 'permission.resolved', requestId: 't1-skip', optionId: 'skip' },
      { type: 'permission.resolved', requestId: 't1-open' },
    ]);

    const settledT2 = ctrl.settleOpen('dispose', { clearFlows: false });
    expect(settledT2.map((s) => s.requestId)).toEqual(['t2-open']);
    expect(ctrl.hasFlow('flow-2')).toBe(true);
    expect(ctrl.pendingCount()).toBe(0);

    ctrl.clear();
    expect(ctrl.flowCount).toBe(0);
    expect(ctrl.snapshot()).toEqual([]);
  });
});
