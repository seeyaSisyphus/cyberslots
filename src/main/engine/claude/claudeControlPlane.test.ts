import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';
import { QuestionKernelController, SteerKernelController, TurnLifecycleKernel, questionSettleReasonOfStop } from '../ir';
import { CLAUDE_PROTOCOL_PROFILE } from '../plugins/claude.plugin';
import { ClaudeControlPlane } from './claudeControlPlane';
import { decodeClaudeInboundObject } from './claudeWireDecoder';

function setup(overrides?: { mode?: PermissionMode; unattended?: boolean; promptActive?: boolean; hasLifecycleCap?: boolean }) {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'sess-1',
    engine: 'claude',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/proj', cleanTitle: 'execute-only' },
  });
  // 生产同构：提问账本唯一真源 = pipeline.question（K6），控制平面只做映射。
  const questionKernel = new QuestionKernelController(CLAUDE_PROTOCOL_PROFILE.question, kernel);
  const steerKernel = new SteerKernelController(CLAUDE_PROTOCOL_PROFILE.steer, kernel);
  const settleCalls: Array<{ stopReason: string; turnId?: number; userStopped?: boolean }> = [];
  const sent: Array<Record<string, unknown>> = [];
  let promptActive = overrides?.promptActive ?? true;
  let paused = 0;
  let resumed = 0;
  let goalApproved = 0;
  const control = new ClaudeControlPlane({
    kernel,
    steerKernel,
    emitQuestionCard: (payload) =>
      events.push({
        type: 'permission.request',
        turnId: payload.turnId,
        requestId: payload.requestId,
        isQuestion: true,
        multiSelect: payload.multiSelect,
        canBack: payload.canBack,
        title: payload.title,
        body: payload.body,
        options: payload.options,
        ...(payload.reopen === true ? { reopen: true } : {}),
      }),
    hasChild: () => true,
    send: (obj) => {
      sent.push(obj);
      return true;
    },
    hasCapability: (cap) => (overrides?.hasLifecycleCap ?? true) && cap === 'msg_lifecycle_v1',
    captureSession: vi.fn(),
    buildUserContent: (text) => [{ type: 'text', text }],
    getMode: () => overrides?.mode ?? 'default',
    isUnattended: () => overrides?.unattended ?? false,
    isDisposed: () => false,
    isPromptActive: () => promptActive,
    isInjectedTurnActive: () => false,
    getTurnId: () => 3,
    pauseTurnWatchdog: () => {
      paused += 1;
    },
    resumeTurnWatchdog: () => {
      resumed += 1;
    },
    onGoalProposalApproved: () => {
      goalApproved += 1;
    },
    questionKernel,
    settleQuestionsOnTurnEnd: (opts) => {
      settleCalls.push(opts);
      return questionKernel.submit({
        kind: 'question.control',
        op: 'turn-ended',
        reason: questionSettleReasonOfStop(opts.stopReason, opts.userStopped),
        ...(opts.turnId === undefined ? {} : { turnId: opts.turnId }),
        forceSettle: true,
        emitResolved: true,
      });
    },
  });
  return {
    control,
    events,
    sent,
    questionKernel,
    settleCalls,
    setPromptActive: (v: boolean) => {
      promptActive = v;
    },
    counts: () => ({ paused, resumed, goalApproved }),
  };
}

/** 一条带两个子问题的 AskUserQuestion 控制请求（多问逐卡 + 回退用）。 */
function askTwoQuestions(control: ClaudeControlPlane): void {
  const reqEv = decodeClaudeInboundObject({
    type: 'control_request',
    request_id: 'cli-q-1',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      input: {
        questions: [
          { question: 'Pick color', options: [{ label: 'Red' }, { label: 'Blue' }] },
          { question: 'Pick size', options: [{ label: 'S' }, { label: 'L' }] },
        ],
      },
    },
  }).event;
  if (reqEv.kind === 'control_request') control.handleControlRequest(reqEv);
}

const questionCards = (events: EngineEvent[]) =>
  events.filter((e): e is Extract<EngineEvent, { type: 'permission.request' }> => e.type === 'permission.request');

describe('ClaudeControlPlane', () => {
  it('handles AskUserQuestion flow, back navigation, and injects answers on final step', () => {
    const { control, events, sent } = setup();
    const reqEv = decodeClaudeInboundObject({
      type: 'control_request',
      request_id: 'cli-q-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        input: {
          questions: [
            { question: 'Pick color', options: [{ label: 'Red' }, { label: 'Blue' }] },
            { question: 'Pick size', options: [{ label: 'S' }, { label: 'L' }] },
          ],
        },
      },
    }).event;
    if (reqEv.kind === 'control_request') control.handleControlRequest(reqEv);
    const q1 = events.find((e) => e.type === 'permission.request');
    expect(q1 && 'requestId' in q1 ? q1.title : '').toBe('(1/2) Pick color');
    const req1Id = q1 && 'requestId' in q1 ? q1.requestId : '';

    control.answerPermission(req1Id, 'Red');
    const q2 = events.filter((e) => e.type === 'permission.request').at(-1);
    const req2Id = q2 && 'requestId' in q2 ? q2.requestId : '';
    expect(q2 && 'canBack' in q2 ? q2.canBack : false).toBe(true);

    control.answerPermission(req2Id, 'L');
    expect(sent.at(-1)).toMatchObject({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: 'cli-q-1',
        response: {
          behavior: 'allow',
          updatedInput: { answers: { 'Pick color': 'Red', 'Pick size': 'L' } },
        },
      },
    });
  });

  it('提问流只记 K6 单账：step 卡 pending 落在注入内核，回退重开带 reopen=true', () => {
    const { control, events, questionKernel, counts } = setup();
    askTwoQuestions(control);
    expect(control.questions.questionKernel).toBe(questionKernel);
    const uiId = [...control.questions.flowKeys()][0]!;
    expect(questionKernel.pendingIds()).toEqual([`${uiId}#0`]);

    const first = questionCards(events)[0]!;
    expect('reopen' in first).toBe(false);

    control.answerPermission(first.requestId, 'Red');
    expect(questionKernel.pendingIds()).toEqual([`${uiId}#1`]);

    control.answerPermission(`${uiId}#1`, '__back__');
    // 回切：Q2 收卡、Q1 同 id 重出 —— 只有显式 back 才允许 K6 开新代并带 reopen=true。
    const reopened = questionCards(events)[2]!;
    expect(reopened.requestId).toBe(first.requestId);
    expect(reopened.reopen).toBe(true);
    expect(questionKernel.pendingIds()).toEqual([first.requestId]);
    expect(counts().paused).toBe(3);
  });

  it('已 settled 的服务端重放不再出卡、不切 awaiting', () => {
    const { control, events, questionKernel, counts } = setup();
    askTwoQuestions(control);
    const uiId = [...control.questions.flowKeys()][0]!;
    const first = questionCards(events)[0]!;
    control.answerPermission(first.requestId, 'Red');
    const cardsBefore = questionCards(events).length;
    const pausedBefore = counts().paused;

    // 服务端重放已答卡：K6 duplicateIgnored，重放点必须直接收手。
    const flow = control.questions.getFlow(uiId)!;
    control.surfaceQuestionStep(flow, 0);

    expect(questionCards(events)).toHaveLength(cardsBefore);
    expect(counts().paused).toBe(pausedBefore);
    expect(questionKernel.pendingIds()).toEqual([`${uiId}#1`]);
  });

  it('回合终态统一走 pipeline.settleQuestionsOnTurnEnd：stopReason 决定口径，本地 flow 同步摘除', () => {
    const { control, events, questionKernel, settleCalls, counts } = setup();
    askTwoQuestions(control);
    const first = questionCards(events)[0]!;

    control.settleQuestionsForTurn('interrupted');
    expect(settleCalls).toEqual([{ stopReason: 'interrupted', turnId: 3, userStopped: true }]);
    expect(questionKernel.pendingCount()).toBe(0);
    expect(control.questions.flowCount).toBe(0);
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === first.requestId)).toBe(true);
    // K6 裸 resolved 不伪造作答。
    const resolved = events.find((e) => e.type === 'permission.resolved' && e.requestId === first.requestId);
    expect(resolved && 'optionId' in resolved ? resolved.optionId : undefined).toBeUndefined();
    expect(counts().paused).toBe(1);
  });

  it('dispose：本地 flow/step 先摘除，K6 账本留给 pipeline.dispose 结清', () => {
    const { control, events, questionKernel, sent } = setup();
    askTwoQuestions(control);
    const first = questionCards(events)[0]!;
    control.dispose();

    expect(control.questions.flowCount).toBe(0);
    // 引擎侧仍收到 deny（解除 control_request），但 K6 记录此时必须还在（由 pipeline 统一结清）。
    expect(sent.some((m) => m.type === 'control_response')).toBe(true);
    expect(questionKernel.pendingIds()).toEqual([first.requestId]);
    expect(events.some((e) => e.type === 'permission.resolved')).toBe(false);
  });

  it('tracks steer lifecycle confirmation and user cancelSteer response', async () => {
    const { control, events, sent } = setup();
    expect(await control.steer('focus on tests', undefined, 'msg-1')).toBe(true);
    const uuid = String(sent[0]?.uuid ?? '');
    expect(uuid).not.toBe('');

    const cancelPromise = control.cancelSteer('msg-1');
    const cscReq = sent.find((m) => m.type === 'control_request');
    const cscId = String(cscReq?.request_id ?? '');
    control.handleSteerCancelResponse(cscId, true);
    expect(await cancelPromise).toBe('cancelled');
    expect(events.some((e) => e.type === 'steer.cancelled' && e.messageId === 'msg-1' && e.reason === 'user')).toBe(true);

    expect(await control.steer('second steer', undefined, 'msg-2')).toBe(true);
    const uuid2 = String(sent.at(-1)?.uuid ?? '');
    control.handleCommandLifecycle({ kind: 'command_lifecycle', commandUuid: uuid2, state: 'started' });
    expect(events.some((e) => e.type === 'steer.confirmed' && e.messageId === 'msg-2')).toBe(true);
  });

  it('approves request_user_dialog goal_proposal and resets goal clear intent', () => {
    const { control, events, sent, counts } = setup();
    const dlgEv = decodeClaudeInboundObject({
      type: 'control_request',
      request_id: 'cli-dlg-1',
      request: { subtype: 'request_user_dialog', dialog_kind: 'goal_proposal', payload: { condition: 'pass all tests' } },
    }).event;
    if (dlgEv.kind === 'control_request') control.handleControlRequest(dlgEv);
    const req = events.find((e) => e.type === 'permission.request');
    const uiId = req && 'requestId' in req ? req.requestId : '';
    control.answerPermission(uiId, 'allow_once');
    expect(counts().goalApproved).toBe(1);
    expect(sent.at(-1)).toMatchObject({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'cli-dlg-1', response: { approved: true } },
    });
  });

  it('cancelOpenPermissions 拒绝并收口权限卡，迟到 control_cancel_request 不误报 untracked', () => {
    const { control, events, sent, counts } = setup();
    const reqEv = decodeClaudeInboundObject({
      type: 'control_request',
      request_id: 'cli-perm-1',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf tmp' } },
    }).event;
    if (reqEv.kind === 'control_request') control.handleControlRequest(reqEv);
    const req = events.find((e) => e.type === 'permission.request') as Extract<EngineEvent, { type: 'permission.request' }>;
    expect(control.pendingPermissions.size).toBe(1);

    control.cancelOpenPermissions();

    expect(control.pendingPermissions.size).toBe(0);
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === req.requestId && e.optionId === undefined)).toBe(true);
    expect(sent.at(-1)).toMatchObject({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'cli-perm-1', response: { behavior: 'deny' } },
    });
    expect(counts().resumed).toBe(1);

    // CLI 随后发来同一 request_id 的 control_cancel_request：命中去重集合，不再重复发帧或报错
    const countBefore = events.length;
    control.handleControlCancelRequest('cli-perm-1');
    expect(events.length).toBe(countBefore);
  });

  it('settlePermissionsForTurn / abandonOpenPermissions 发裸 resolved 且不向 CLI 伪造应答', () => {
    const { control, events, sent } = setup();
    const req1 = decodeClaudeInboundObject({
      type: 'control_request',
      request_id: 'cli-perm-settle',
      request: { subtype: 'can_use_tool', tool_name: 'Edit', input: {} },
    }).event;
    if (req1.kind === 'control_request') control.handleControlRequest(req1);
    control.settlePermissionsForTurn('interrupted');
    expect(control.pendingPermissions.size).toBe(0);
    expect(sent).toHaveLength(0);
    expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(1);

    const req2 = decodeClaudeInboundObject({
      type: 'control_request',
      request_id: 'cli-perm-abandon',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} },
    }).event;
    if (req2.kind === 'control_request') control.handleControlRequest(req2);
    control.abandonOpenPermissions();
    expect(control.pendingPermissions.size).toBe(0);
    expect(sent).toHaveLength(0);
    expect(events.filter((e) => e.type === 'permission.resolved')).toHaveLength(2);
  });

  it('dispose 会拒绝并收口仍挂起的普通权限卡（发 deny + 裸 permission.resolved）', () => {
    const { control, events, sent } = setup();
    const reqEv = decodeClaudeInboundObject({
      type: 'control_request',
      request_id: 'cli-perm-dispose',
      request: { subtype: 'can_use_tool', tool_name: 'Bash', input: {} },
    }).event;
    if (reqEv.kind === 'control_request') control.handleControlRequest(reqEv);
    const req = events.find((e) => e.type === 'permission.request') as Extract<EngineEvent, { type: 'permission.request' }>;

    control.dispose();

    expect(control.pendingPermissions.size).toBe(0);
    expect(sent.at(-1)).toMatchObject({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'cli-perm-dispose', response: { behavior: 'deny', message: 'session disposed' } },
    });
    expect(events.some((e) => e.type === 'permission.resolved' && e.requestId === req.requestId)).toBe(true);
  });
});
