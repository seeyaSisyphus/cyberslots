import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import type { AntigravityQuotaClassifier } from '../../providers/antigravity/ports';
import { classifyAntigravityStartFailure } from './antigravityAdapterTurnFlow';
import {
  AntigravityInteractionCoordinator,
  type PendingElicitation,
  type PendingPermission,
} from './antigravityAdapterInteractions';
import type { ElicitationForm } from './antigravityElicitation';
import { AcpSessionCore } from '../acp/acpSessionCore';
import { DialectCensusTracker, EngineSessionPipeline, type TurnLifecycleKernel } from '../ir';
import { QuestionFlowController } from '../lifecycle/questionFlowController';
import { TurnWatchdog } from '../turnWatchdog';
import { DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE } from './AntigravityAdapter';

const fakeQuota = (kind: 'auth-required' | 'restricted' | 'unavailable'): AntigravityQuotaClassifier => ({
  quotaNotice: () => undefined,
  classifyAccountError: () => kind,
});

function eventsOf<T extends EngineEvent['type']>(
  events: readonly EngineEvent[],
  type: T,
): Extract<EngineEvent, { type: T }>[] {
  return events.filter((event): event is Extract<EngineEvent, { type: T }> => event.type === type);
}

const FORM: ElicitationForm = {
  title: 'Task settings',
  fields: [
    {
      key: 'mode',
      title: 'Mode',
      options: [
        { optionId: 'fast', name: 'fast', kind: 'allow_once' },
        { optionId: 'safe', name: 'safe', kind: 'allow_once' },
      ],
      multiSelect: false,
      number: false,
    },
    { key: 'note', title: 'Note', options: [], multiSelect: false, number: false },
  ],
};

interface CoordFixture {
  coordinator: AntigravityInteractionCoordinator;
  pipeline: EngineSessionPipeline;
  kernel: TurnLifecycleKernel;
  questions: QuestionFlowController<PendingElicitation>;
  events: EngineEvent[];
}

/** 真实 EngineSessionPipeline + 注入 K6 的控制器（与 AntigravityAdapter 同构）。 */
function makeCoordinator(): CoordFixture {
  const events: EngineEvent[] = [];
  const pipeline = new EngineSessionPipeline({
    engine: 'antigravity',
    sessionId: 'agy-helper-test',
    emit: (ev) => events.push(ev),
    profile: DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE,
  });
  const kernel = pipeline.turnKernel;
  const core = new AcpSessionCore<PendingPermission, SessionConfigOption>({
    toolCards: kernel.toolCards,
    getCwd: () => '/tmp',
  });
  const questions = new QuestionFlowController<PendingElicitation>({
    questionKernel: pipeline.question,
  });
  const watchdog = new TurnWatchdog(() => 5, () => undefined, () => undefined);
  const coordinator = new AntigravityInteractionCoordinator({
    core,
    kernel,
    applyDecodeResult: (result) => pipeline.applyDecodeResult(result),
    questions,
    turnWatchdog: watchdog,
    dialectCensus: new DialectCensusTracker('antigravity'),
    getTurnId: () => 1,
    isTurnActive: () => true,
    isUnattended: () => false,
    isYolo: () => false,
    adoptSelfResumedTurn: () => undefined,
    markTurnVisibleOutput: () => undefined,
    nextElicitationId: () => 'elicitation-1',
    settleQuestionsOnTurnEnd: (opts) => pipeline.settleQuestionsOnTurnEnd(opts),
  });
  return { coordinator, pipeline, kernel, questions, events };
}

function pendingElicitation(resolve = vi.fn()): PendingElicitation {
  return { id: 'elicitation-1', form: FORM, index: 0, resolve };
}

describe('antigravityAdapterHelpers', () => {
  it('classifyAntigravityStartFailure 分别归类 auth / restricted / modelUnavailable / startFailed', () => {
    const auth = classifyAntigravityStartFailure({
      error: Object.assign(new Error('authentication required'), { code: -32000 }),
      quota: fakeQuota('unavailable'),
      accountSlot: 2,
      stderrTail: [],
    });
    expect(auth.startCode).toBe('antigravity-auth-required');
    expect(auth.statusReason).toBe('auth-required');
    expect(auth.ingestError).toBe(true);
    expect(auth.message).toContain('2');

    const restricted = classifyAntigravityStartFailure({
      error: new Error('account suspended'),
      quota: fakeQuota('restricted'),
      stderrTail: [],
    });
    expect(restricted.startCode).toBe('antigravity-account-restricted');
    expect(restricted.statusReason).toBe('account-restricted');
    expect(restricted.ingestError).toBe(true);

    const modelUnavailable = classifyAntigravityStartFailure({
      error: new Error('model is not available on this tier'),
      quota: fakeQuota('unavailable'),
      stderrTail: [],
    });
    expect(modelUnavailable.startCode).toBe('antigravity-model-unavailable');
    expect(modelUnavailable.statusReason).toBe('model-unavailable');
    expect(modelUnavailable.ingestError).toBe(false);

    const startFailed = classifyAntigravityStartFailure({
      error: new Error('spawn failure'),
      quota: fakeQuota('unavailable'),
      stderrTail: ['line1', 'line2'],
    });
    expect(startFailed.startCode).toBe('antigravity-start-failed');
    expect(startFailed.statusReason).toBe('start-failed');
    expect(startFailed.message).toContain('line2');
  });

  it('emitRunningWhenSettled 与 cancelPendingRequests 结清全部待答卡片', () => {
    const events: unknown[] = [];
    const pipeline = new EngineSessionPipeline({
      engine: 'antigravity',
      sessionId: 'agy-helper-test',
      emit: (ev) => events.push(ev),
      profile: DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE,
    });
    const kernel = pipeline.turnKernel;
    const core = new AcpSessionCore<PendingPermission, SessionConfigOption>({
      toolCards: kernel.toolCards,
      getCwd: () => '/tmp',
    });
    const questions = new QuestionFlowController<PendingElicitation>({
      questionKernel: pipeline.question,
    });
    const watchdog = new TurnWatchdog(() => 5, () => undefined, () => undefined);
    const resumeSpy = vi.spyOn(watchdog, 'resume');
    const resolvePerm = vi.fn();
    core.pendingPermissions.set('p1', { requestId: 'p1', resolve: resolvePerm });

    const coordinator = new AntigravityInteractionCoordinator({
      core,
      kernel,
      applyDecodeResult: (result) => pipeline.applyDecodeResult(result),
      questions,
      turnWatchdog: watchdog,
      dialectCensus: new DialectCensusTracker('antigravity'),
      getTurnId: () => 1,
      isTurnActive: () => true,
      isUnattended: () => false,
      isYolo: () => false,
      adoptSelfResumedTurn: () => undefined,
      markTurnVisibleOutput: () => undefined,
      nextElicitationId: () => 'elicitation-1',
      settleQuestionsOnTurnEnd: (opts) => pipeline.settleQuestionsOnTurnEnd(opts),
    });

    coordinator.emitRunningWhenSettled();
    expect(resumeSpy).not.toHaveBeenCalled();

    coordinator.cancelPendingRequests('cancel');
    expect(resolvePerm).toHaveBeenCalledWith({ outcome: { outcome: 'cancelled' } });
    coordinator.emitRunningWhenSettled();
    expect(resumeSpy).toHaveBeenCalledTimes(1);
    pipeline.dispose({ settleOpenTurn: false });
  });

  it('★ elicitation 卡片登记进注入的 pipeline K6 单账，结清只发一条裸 resolved', () => {
    const f = makeCoordinator();
    const pending = pendingElicitation();
    f.questions.beginFlow(pending.id, pending);
    f.coordinator.presentElicitationField(pending);

    // K6 单一权威账：本地控制器必须把卡写进 pipeline.question，而不是自己的私有账本。
    expect(f.pipeline.question.pendingCount()).toBe(1);
    expect(f.pipeline.question.getQuestion('elicitation-1:0')).toMatchObject({
      status: 'pending',
      flowId: 'elicitation-1',
      turnId: 1,
    });
    const requests = eventsOf(f.events, 'permission.request');
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ requestId: 'elicitation-1:0', isQuestion: true });
    // 普通 requested 省略 reopen 键（不写 reopen:false）。
    expect('reopen' in requests[0]!).toBe(false);
    expect(f.kernel.currentState()).toBe('awaiting');

    f.coordinator.cancelPendingRequests('cancel');
    expect(pending.resolve).toHaveBeenCalledWith({ action: 'cancel' });
    expect(f.pipeline.question.pendingCount()).toBe(0);
    expect(f.questions.flowCount).toBe(0);
    // K6 结清发裸 resolved；本模块不得再手工补一条。
    expect(eventsOf(f.events, 'permission.resolved')).toHaveLength(1);
    f.pipeline.dispose({ settleOpenTurn: false });
  });

  it('★ 回上一题：重开卡带 reopen=true，普通前进/重放卡省略该键', () => {
    const f = makeCoordinator();
    const pending = pendingElicitation();
    f.questions.beginFlow(pending.id, pending);
    f.coordinator.presentElicitationField(pending);
    expect('reopen' in eventsOf(f.events, 'permission.request')[0]!).toBe(false);

    f.coordinator.answerPermission('elicitation-1:0', 'fast');
    const forward = eventsOf(f.events, 'permission.request')[1]!;
    expect(forward).toMatchObject({ requestId: 'elicitation-1:1' });
    expect('reopen' in forward).toBe(false);

    f.coordinator.answerPermission('elicitation-1:1', '__back__');
    const reopened = eventsOf(f.events, 'permission.request')[2]!;
    expect(reopened).toMatchObject({ requestId: 'elicitation-1:0', reopen: true });

    f.coordinator.answerPermission('elicitation-1:0', 'safe');
    const forwardAgain = eventsOf(f.events, 'permission.request')[3]!;
    expect(forwardAgain).toMatchObject({ requestId: 'elicitation-1:1', reopen: true });

    f.coordinator.answerPermission('elicitation-1:1', undefined, 'done');
    expect(pending.resolve).toHaveBeenCalledWith({
      action: 'accept',
      content: { mode: 'safe', note: 'done' },
    });
    expect(f.pipeline.question.pendingCount()).toBe(0);
    f.pipeline.dispose({ settleOpenTurn: false });
  });

  it('★ 已 settled 卡的重放不出卡、不把会话切回 awaiting', () => {
    const f = makeCoordinator();
    const pending = pendingElicitation();
    f.questions.beginFlow(pending.id, pending);
    f.coordinator.presentElicitationField(pending);
    expect(f.kernel.currentState()).toBe('awaiting');

    f.coordinator.settleQuestionsForTurn('end_turn');
    expect(f.pipeline.question.getQuestion('elicitation-1:0')?.status).toBe('settled');
    expect(pending.resolve).toHaveBeenCalledWith({ action: 'cancel' });
    expect(eventsOf(f.events, 'permission.resolved')).toHaveLength(1);

    // 服务端重放同一张卡：K6 duplicateIgnored，绝不再出卡也不切回 awaiting。
    f.kernel.setStatus('running');
    const before = eventsOf(f.events, 'permission.request').length;
    f.coordinator.presentElicitationField(pending);
    expect(eventsOf(f.events, 'permission.request')).toHaveLength(before);
    expect(f.kernel.currentState()).toBe('running');
    f.pipeline.dispose({ settleOpenTurn: false });
  });
});
