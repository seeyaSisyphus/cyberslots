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
      // turn-end 一律裸 resolved：recordOnly 的未确认答案不得当成作答回带。
      comparator.recordLegacy({
        type: 'permission.resolved',
        requestId: `${id}-q2`,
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

    // 返回上一题：显式 reopen 才允许重开已答的同 id 卡。
    ctrl.submit({ kind: 'question.signal', phase: 'requested', requestId: 'ask-1#0', flowId: 'ask-1', stepIdx: 0, turnId: 1, reopen: true });
    ctrl.submit({ kind: 'question.signal', phase: 'answered', requestId: 'ask-1#0', selected: [], recordOnly: true });
    ctrl.submit({ kind: 'question.control', op: 'finish-flow', flowId: 'ask-1', settleOutcome: 'cancelled', emitResolved: true });
    comparator.recordLegacy({ type: 'permission.resolved', requestId: 'ask-1#0', optionId: 'skip' });

    const summary = comparator.summary();
    expect(summary.mismatched).toBe(0);
    expect(summary.pendingLegacy).toBe(0);
    expect(summary.pendingKernel).toBe(0);
    expect(summary.matched).toBe(3);
  });

  it('keeps background sessions alive across turn end, upgrades detached tool ids in place, and clears on abort', () => {
    const ctrl = new QuestionKernelController({
      authority: 'interaction-channel',
      flow: 'multi-step-form',
      settleOpenOnTurnEnd: true,
    });
    // Order B: tool_call 先到 —— 只登记有界元数据，不造卡。
    const meta = ctrl.submit({
      kind: 'question.control',
      op: 'upgrade-detached',
      toolCallId: 'tc-bg',
      atMs: 1_000,
    });
    expect(meta.upgraded).toEqual([]);

    ctrl.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'bg#0',
      flowId: 'bg',
      stepIdx: 0,
      turnId: 1,
      toolCallId: 'tc-bg',
      atMs: 1_100,
    });
    const opened = ctrl.getQuestion('bg#0');
    expect(opened).toMatchObject({
      background: true,
      blocking: false,
      persistence: 'session',
      status: 'pending',
    });
    expect(opened?.openedAtMs).toBe(1_100);

    // 重复 pending：幂等，保留 openedAtMs，不降级。
    ctrl.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'bg#0',
      flowId: 'bg',
      stepIdx: 0,
      turnId: 1,
      toolCallId: 'tc-bg',
      atMs: 1_200,
    });
    expect(ctrl.getQuestion('bg#0')?.openedAtMs).toBe(1_100);

    // 正常 end_turn：会话级后台卡存活，且不误发 resolved。
    const turnEnd = ctrl.submit({
      kind: 'question.control',
      op: 'turn-ended',
      reason: 'turn-end',
      turnId: 1,
      emitResolved: true,
      atMs: 1_300,
    });
    expect(turnEnd.settled).toEqual([]);
    expect(turnEnd.frames).toEqual([]);
    expect(ctrl.getQuestion('bg#0')?.status).toBe('pending');

    // Order A 迟到升级（按 flowId）幂等：不重开、不改 openedAtMs。
    const late = ctrl.submit({
      kind: 'question.control',
      op: 'upgrade-detached',
      flowId: 'bg',
      atMs: 1_400,
    });
    expect(late.upgraded).toEqual([]);
    expect(ctrl.getQuestion('bg#0')?.openedAtMs).toBe(1_100);

    // 反向迟到绑定：interaction 先到（无 toolCallId），tool_call 后到才补上 toolCallId。
    ctrl.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'bg2#0',
      flowId: 'bg2',
      stepIdx: 0,
      turnId: 1,
      atMs: 1_450,
    });
    expect(ctrl.getQuestion('bg2#0')).toMatchObject({ blocking: true, persistence: 'turn' });
    const bind = ctrl.submit({
      kind: 'question.control',
      op: 'upgrade-detached',
      toolCallId: 'tc-bg2',
      flowId: 'bg2',
      atMs: 1_460,
    });
    expect(bind.upgraded.map((record) => record.requestId)).toEqual(['bg2#0']);
    expect(ctrl.getQuestion('bg2#0')).toMatchObject({
      toolCallId: 'tc-bg2',
      background: true,
      blocking: false,
      persistence: 'session',
      openedAtMs: 1_450,
    });

    // 取消 / 中止全清。
    const abort = ctrl.submit({
      kind: 'question.control',
      op: 'turn-ended',
      reason: 'cancel',
      emitResolved: true,
      atMs: 1_500,
    });
    expect(abort.settled.map((record) => record.requestId).sort()).toEqual(['bg#0', 'bg2#0']);
    expect(
      (abort.frames as Array<{ requestId: string; kind: string }>)
        .map((frame) => frame.requestId)
        .sort(),
    ).toEqual(['bg#0', 'bg2#0']);
    expect(ctrl.getQuestion('bg#0')?.status).toBe('settled');
    expect(ctrl.getQuestion('bg2#0')?.status).toBe('settled');
  });

  it('never reopens settled cards on replay; explicit reopen starts a new generation and unconfirmed answers are not echoed', () => {
    const ctrl = new QuestionKernelController({
      flow: 'multi-step-form',
      settleOpenOnTurnEnd: true,
    });
    ctrl.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'q#0',
      flowId: 'q',
      stepIdx: 0,
      turnId: 1,
      atMs: 2_000,
    });
    ctrl.submit({
      kind: 'question.signal',
      phase: 'answered',
      requestId: 'q#0',
      selected: ['a'],
      emitResolved: true,
      atMs: 2_100,
    });
    expect(ctrl.getQuestion('q#0')).toMatchObject({ status: 'settled', outcome: 'answered' });
    expect(ctrl.getQuestion('q#0')?.answer?.selected).toEqual(['a']);

    // 服务端重放：保留答案 / openedAt，不重开。
    const replay = ctrl.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'q#0',
      flowId: 'q',
      stepIdx: 0,
      turnId: 1,
      atMs: 2_200,
    });
    expect(replay.duplicateIgnored).toBe(true);
    expect(ctrl.getQuestion('q#0')).toMatchObject({
      status: 'settled',
      outcome: 'answered',
      openedAtMs: 2_000,
    });
    expect(ctrl.getQuestion('q#0')?.answer?.selected).toEqual(['a']);

    // 显式 reopen（返回上一题）→ 新代：清答案、新 openedAtMs。
    ctrl.submit({
      kind: 'question.signal',
      phase: 'requested',
      requestId: 'q#0',
      flowId: 'q',
      stepIdx: 0,
      turnId: 1,
      reopen: true,
      atMs: 2_300,
    });
    expect(ctrl.getQuestion('q#0')).toMatchObject({ status: 'pending', openedAtMs: 2_300 });
    expect(ctrl.getQuestion('q#0')?.answer).toBeUndefined();

    // recordOnly 未确认答案：turn-end 必须发裸 resolved，不回带 echo。
    ctrl.submit({
      kind: 'question.signal',
      phase: 'answered',
      requestId: 'q#0',
      selected: ['b'],
      recordOnly: true,
      atMs: 2_400,
    });
    const end = ctrl.submit({
      kind: 'question.control',
      op: 'turn-ended',
      reason: 'error',
      emitResolved: true,
      atMs: 2_500,
    });
    expect(end.frames).toEqual([{ kind: 'permission.resolved', requestId: 'q#0' }]);
    expect(end.settled[0]?.outcome).toBe('answered');
  });
});
