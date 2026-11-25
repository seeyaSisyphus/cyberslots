import { describe, expect, it, vi } from 'vitest';
import { ASK_BACK_OPTION_ID, type EngineEvent } from '@shared/types';
import { defineProtocolProfile, EngineSessionPipeline } from '../ir';
import { decodeCodexServerRequest } from './dialect';
import { CodexInteractions, type CodexInteractionsHost } from './codexInteractions';

// 固定 uuid 让「同一 flow 的服务端重放」可复现（普通用例不依赖唯一性）。
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomUUID: () => 'codex-dup-uuid' };
});

const CODEX_QUESTION_PROFILE = defineProtocolProfile({
  question: {
    authority: 'tool-lifecycle',
    flow: 'multi-step-form',
    settleOpenOnTurnEnd: true,
    supportsBackNavigation: true,
    defaultSkipOptionId: 'skip',
    emitResolvedOnSettleOpen: true,
    clearFlowsOnSettleOpen: true,
  },
});

function createHost(overrides: Partial<CodexInteractionsHost> = {}): {
  host: CodexInteractionsHost;
  events: EngineEvent[];
  busyAdd: ReturnType<typeof vi.fn>;
  busyRemove: ReturnType<typeof vi.fn>;
  pipeline: EngineSessionPipeline;
} {
  const events: EngineEvent[] = [];
  const busyAdd = vi.fn();
  const busyRemove = vi.fn();
  const pipeline = new EngineSessionPipeline({
    engine: 'codex',
    sessionId: 'codex-interactions-test',
    emit: (ev) => events.push(ev),
    profile: CODEX_QUESTION_PROFILE,
  });
  const host: CodexInteractionsHost = {
    kernel: pipeline.turnKernel,
    questionKernel: pipeline.question,
    getTurnId: () => 3,
    isTurnRunning: () => true,
    isDisposed: () => false,
    isUnattended: () => false,
    feedWatchdog: vi.fn(),
    pauseWatchdog: vi.fn(),
    resumeWatchdog: vi.fn(),
    subagentTagForThread: () => '',
    busyAdd,
    busyRemove,
    settleQuestionsOnTurnEnd: (opts) => pipeline.settleQuestionsOnTurnEnd(opts),
    ...overrides,
  };
  return { host, events, busyAdd, busyRemove, pipeline };
}

const permRequests = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');

describe('CodexInteractions', () => {
  it('handles approval server request, resolution, and cancellation ids', async () => {
    const { host, events, busyAdd, busyRemove } = createHost();
    const interactions = new CodexInteractions(host);

    const reqOut = decodeCodexServerRequest('item/commandExecution/requestApproval', {
      itemId: 'cmd-1',
      command: 'npm test',
      reason: 'run suite',
      availableDecisions: ['accept', 'decline'],
    });
    const pending = interactions.handleDecodedServerRequest(reqOut.request, 42);
    const req = events.find((e) => e.type === 'permission.request');
    expect(req).toBeDefined();
    expect(busyAdd).toHaveBeenCalledTimes(1);
    expect(interactions.pendingCancelIds()).toHaveLength(1);

    interactions.answerPermission(req!.type === 'permission.request' ? req!.requestId : '', 'accept');
    await expect(pending).resolves.toEqual({ decision: 'accept' });
    expect(busyRemove).toHaveBeenCalledTimes(1);
    expect(events.some((e) => e.type === 'permission.resolved')).toBe(true);
  });

  it('auto-accepts command approvals in unattended mode', async () => {
    const { host, events } = createHost({ isUnattended: () => true });
    const interactions = new CodexInteractions(host);

    const reqOut = decodeCodexServerRequest('item/commandExecution/requestApproval', {
      itemId: 'cmd-2',
      availableDecisions: ['accept', 'decline'],
    });
    const result = await interactions.handleDecodedServerRequest(reqOut.request);
    expect(result).toEqual({ decision: 'accept' });
    expect(events.some((e) => e.type === 'permission.request')).toBe(false);
  });

  it('reconciles multi-step question flow and serverRequest/resolved', async () => {
    const { host, events } = createHost();
    const interactions = new CodexInteractions(host);

    const reqOut = decodeCodexServerRequest('item/tool/requestUserInput', {
      itemId: 'q-item',
      questions: [
        { id: 'q1', header: 'Step 1', question: 'Mode?', options: [{ label: 'fast' }] },
        { id: 'q2', header: 'Step 2', question: 'Confirm?', options: [{ label: 'yes' }] },
      ],
    });
    const pending = interactions.handleDecodedServerRequest(reqOut.request, 'rpc-9');
    const firstReq = events.find((e) => e.type === 'permission.request');
    expect(firstReq?.type).toBe('permission.request');
    if (firstReq?.type !== 'permission.request') return;

    interactions.answerPermission(firstReq.requestId, 'fast');
    const secondReq = events.filter((e) => e.type === 'permission.request')[1];
    expect(secondReq?.type).toBe('permission.request');
    if (secondReq?.type !== 'permission.request') return;

    interactions.answerPermission(secondReq.requestId, 'yes');
    await expect(pending).resolves.toEqual({
      answers: {
        q1: { answers: ['fast'] },
        q2: { answers: ['yes'] },
      },
    });
    expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(2);
  });

  it('resumes watchdog only after serverRequest/resolved clears all pending approvals and questions', async () => {
    const resumeWatchdog = vi.fn();
    const { host, events } = createHost({ resumeWatchdog });
    const interactions = new CodexInteractions(host);

    const p1 = interactions.handleDecodedServerRequest(
      decodeCodexServerRequest('item/commandExecution/requestApproval', { itemId: 'cmd-10', command: 'echo 1' }).request,
      10,
    );
    const q1 = interactions.handleDecodedServerRequest(
      decodeCodexServerRequest('item/tool/requestUserInput', {
        itemId: 'q-11',
        questions: [{ id: 'q1', question: 'Continue?', options: [{ label: 'yes' }] }],
      }).request,
      11,
    );

    interactions.settleResolvedServerRequest('10');
    await expect(p1).resolves.toEqual({ decision: 'cancel' });
    expect(resumeWatchdog).not.toHaveBeenCalled();

    interactions.settleResolvedServerRequest('11');
    await expect(q1).resolves.toEqual({ answers: {} });
    expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(2);
  });

  it('提问流复用 pipeline K6 单账：普通卡省略 reopen，返回上一题卡 reopen=true 且 K6 重开', async () => {
    const { host, events, pipeline } = createHost();
    const interactions = new CodexInteractions(host);

    const reqOut = decodeCodexServerRequest('item/tool/requestUserInput', {
      itemId: 'q-back',
      questions: [
        { id: 'q1', header: 'Step 1', question: 'Mode?', options: [{ label: 'fast' }] },
        { id: 'q2', header: 'Step 2', question: 'Confirm?', options: [{ label: 'yes' }] },
      ],
    });
    const pending = interactions.handleDecodedServerRequest(reqOut.request, 'rpc-back');
    const first = permRequests(events)[0]!;
    expect(first).not.toHaveProperty('reopen');
    expect(pipeline.question.getQuestion(first.requestId)).toMatchObject({ status: 'pending' });

    interactions.answerPermission(first.requestId, 'fast');
    const second = permRequests(events)[1]!;
    expect(second).not.toHaveProperty('reopen');
    expect(second.canBack).toBe(true);
    expect(pipeline.question.getQuestion(first.requestId)).toMatchObject({ status: 'settled', outcome: 'answered' });

    // 返回上一题：K6 收掉第二问，第一问以显式 reopen 重开新一代。
    interactions.answerPermission(second.requestId, ASK_BACK_OPTION_ID);
    const reopened = permRequests(events).at(-1)!;
    expect(reopened.requestId).toBe(first.requestId);
    expect(reopened.reopen).toBe(true);
    expect(pipeline.question.getQuestion(first.requestId)).toMatchObject({ status: 'pending' });
    expect(pipeline.question.getQuestion(first.requestId)?.answer).toBeUndefined();
    expect(pipeline.question.getQuestion(second.requestId)).toMatchObject({ status: 'settled', outcome: 'cancelled' });

    // 改答后重新前进到第二问：已收口步骤的重出同样是合法 reopen（不是 duplicate 复活）。
    interactions.answerPermission(first.requestId, 'slow');
    const secondAgain = permRequests(events).at(-1)!;
    expect(secondAgain.requestId).toBe(second.requestId);
    expect(secondAgain.reopen).toBe(true);

    interactions.answerPermission(second.requestId, 'yes');
    await expect(pending).resolves.toEqual({
      answers: { q1: { answers: ['slow'] }, q2: { answers: ['yes'] } },
    });
  });

  it('已 settled 的服务端重放不再出卡，也不把会话切回 awaiting', async () => {
    const { host, events, pipeline } = createHost();
    const interactions = new CodexInteractions(host);
    const reqOut = decodeCodexServerRequest('item/tool/requestUserInput', {
      itemId: 'q-dup',
      questions: [{ id: 'q1', question: 'Pick?', options: [{ label: 'a' }] }],
    });
    const firstPending = interactions.handleDecodedServerRequest(reqOut.request, 'rpc-dup-1');
    const card = permRequests(events)[0]!;
    interactions.answerPermission(card.requestId, 'a');
    await expect(firstPending).resolves.toEqual({ answers: { q1: { answers: ['a'] } } });

    // 同一 flow/requestId 的服务端重放：K6 保留已答结论，绝不再出卡、不切 awaiting。
    const before = events.length;
    void interactions.handleDecodedServerRequest(reqOut.request, 'rpc-dup-2');
    const fresh = events.slice(before);
    expect(fresh.filter((e) => e.type === 'permission.request')).toHaveLength(0);
    expect(fresh.some((e) => e.type === 'session.status' && e.status === 'awaiting')).toBe(false);
    expect(fresh.some((e) => e.type === 'permission.resolved')).toBe(false);
    expect(pipeline.question.getQuestion(card.requestId)).toMatchObject({
      status: 'settled',
      outcome: 'answered',
      answer: { selected: ['a'] },
    });
    expect(interactions.pendingCancelIds()).toHaveLength(0);
  });

  it('回合终态按 pipeline/K6 结清：晚于结束回合的在途卡保留，同/旧回合 settled 且本地 flow 清理', async () => {
    const { host, events, pipeline } = createHost();
    const interactions = new CodexInteractions(host);
    const reqOut = decodeCodexServerRequest('item/tool/requestUserInput', {
      itemId: 'q-turn',
      questions: [{ id: 'q1', question: 'Continue?', options: [{ label: 'yes' }] }],
    });
    const pending = interactions.handleDecodedServerRequest(reqOut.request, 'rpc-turn');
    const card = permRequests(events)[0]!;

    expect(interactions.settleOpenQuestions('turn-end', { turnId: 0 })).toEqual([]);
    expect(pipeline.question.getQuestion(card.requestId)).toMatchObject({ status: 'pending' });
    expect(interactions.pendingCancelIds()).toContain(card.requestId);

    expect(interactions.settleOpenQuestions('turn-end', { turnId: 3 })).toEqual([card.requestId]);
    expect(pipeline.question.getQuestion(card.requestId)).toMatchObject({ status: 'settled', outcome: 'skipped' });
    expect(
      events.filter((e) => e.type === 'permission.resolved' && e.requestId === card.requestId),
    ).toHaveLength(1);
    await expect(pending).resolves.toEqual({ answers: {} });
    expect(interactions.pendingCancelIds()).toHaveLength(0);
  });

  it('dispose 由 pipeline/K6 先结清，随后才清本地 flow/step 视图', async () => {
    const { host, events, pipeline } = createHost();
    const interactions = new CodexInteractions(host);
    const reqOut = decodeCodexServerRequest('item/tool/requestUserInput', {
      itemId: 'q-dispose',
      questions: [{ id: 'q1', question: 'Continue?', options: [{ label: 'yes' }] }],
    });
    const pending = interactions.handleDecodedServerRequest(reqOut.request, 'rpc-dispose');
    const card = permRequests(events)[0]!;

    // 与 CodexAdapter.dispose 同序：pipeline 先结算 K6，本地视图清理由 interactions 收尾。
    pipeline.dispose({ settleOpenTurn: false });
    expect(pipeline.question.getQuestion(card.requestId)).toMatchObject({ status: 'settled' });
    interactions.dispose();
    expect(
      events.filter((e) => e.type === 'permission.resolved' && e.requestId === card.requestId),
    ).toHaveLength(1);
    await expect(pending).resolves.toEqual({ answers: {} });
  });

  it('deduplicates warnings and filters under-development noise', () => {
    const { host, events } = createHost();
    const interactions = new CodexInteractions(host);

    interactions.surfaceEngineWarning({
      method: 'configWarning',
      summary: 'Under-development features enabled: multi_agent',
    });
    interactions.surfaceEngineWarning({ method: 'configWarning', summary: 'Custom MCP server warning' });
    interactions.surfaceEngineWarning({ method: 'configWarning', summary: 'Custom MCP server warning' });
    const notices = events.filter((e) => e.type === 'system.notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ type: 'system.notice', turnId: -1 });
  });
});
