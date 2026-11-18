import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PermissionMode } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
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
  const sent: Array<Record<string, unknown>> = [];
  let promptActive = overrides?.promptActive ?? true;
  let paused = 0;
  let resumed = 0;
  let goalApproved = 0;
  const control = new ClaudeControlPlane({
    kernel,
    emitSteerConfirmed: (turnId, messageId) => events.push({ type: 'steer.confirmed', turnId, messageId }),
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
  });
  return {
    control,
    events,
    sent,
    setPromptActive: (v: boolean) => {
      promptActive = v;
    },
    counts: () => ({ paused, resumed, goalApproved }),
  };
}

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
});
