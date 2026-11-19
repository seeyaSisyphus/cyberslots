import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { QuestionFlowController } from '../lifecycle/questionFlowController';
import {
  FORM_SKIP_OPTION_ID,
  OpencodeFormFlow,
  type PendingFormFlow,
  type QuestionRequestPayload,
} from './opencodeFormFlow';
import { decodeOpencodeInboundSse } from './opencodeWireDecoder';

function feedForm(forms: OpencodeFormFlow, sid: string, type: 'form.created' | 'form.replied' | 'form.cancelled', data: Record<string, unknown>): void {
  const decoded = decodeOpencodeInboundSse({ type, data });
  if (decoded.event.kind === 'form') forms.handleDecodedSse(sid, decoded.event.event);
}
interface HarnessOpts {
  unattended?: boolean;
  turnRunning?: boolean;
  api?: (path: string, init?: { method?: string; body?: string }) => Promise<{ ok: boolean; status: number; json: unknown }>;
}

function makeHarness(opts: HarnessOpts = {}) {
  const events: EngineEvent[] = [];
  const questionRequests: QuestionRequestPayload[] = [];
  const apiCalls: Array<{ path: string; init?: { method?: string; body?: string } }> = [];
  let paused = 0;
  let resumed = 0;

  const kernel = new TurnLifecycleKernel({
    sessionId: 'opencode-form-test',
    engine: 'opencode',
    emit: (ev) => events.push(ev),
  });

  const questions = new QuestionFlowController<PendingFormFlow>({
    emit: (ev) => {
      if (ev.type !== 'permission.resolved') return;
      kernel.ingest({
        kind: 'permission.resolved',
        requestId: ev.requestId,
        ...(ev.optionId !== undefined ? { optionId: ev.optionId } : {}),
        ...(ev.note !== undefined ? { note: ev.note } : {}),
      });
    },
  });

  const forms = new OpencodeFormFlow({
    getSessionId: () => 'sess_parent',
    getTurnId: () => 5,
    isTurnRunning: () => opts.turnRunning ?? true,
    isDisposed: () => false,
    isUnattended: () => opts.unattended ?? false,
    questions,
    kernel,
    emitQuestionRequest: (req) => {
      questionRequests.push(req);
      kernel.ingest({ kind: 'permission.request', ...req, isQuestion: true });
    },
    pauseWatchdog: () => {
      paused += 1;
    },
    resumeWatchdog: () => {
      resumed += 1;
    },
    api: async (path, init) => {
      apiCalls.push({ path, init });
      if (opts.api) return opts.api(path, init);
      return { ok: true, status: 200, json: {} };
    },
  });

  return { events, questionRequests, apiCalls, questions, forms, getPaused: () => paused, getResumed: () => resumed };
}

describe('OpencodeFormFlow', () => {
  it('routes child-session multi-step form with __back__, custom free text, and single aggregated reply', async () => {
    const h = makeHarness();

    feedForm(h.forms, 'sess_child', 'form.created', {
      form: {
        id: 'frm_1',
        fields: [
          {
            key: 'q0',
            title: 'Scope',
            description: 'Pick target',
            type: 'select',
            options: [
              { value: 'a', label: 'Alpha', description: 'fast' },
              { value: 'b', label: 'Beta' },
            ],
          },
          {
            key: 'q1',
            title: 'Notes',
            description: 'Add tags',
            type: 'multiselect',
            options: [{ value: 'x', label: 'Extra' }],
          },
        ],
      },
    });
    expect(h.questionRequests).toHaveLength(1);
    expect(h.questionRequests[0]).toMatchObject({
      requestId: 'frm_1#0',
      canBack: false,
      title: '(1/2) Pick target',
    });

    const step0 = h.questions.getStep('frm_1#0')!;
    h.forms.answerStep(step0, 'a');
    expect(h.questionRequests).toHaveLength(2);
    expect(h.questionRequests[1]).toMatchObject({
      requestId: 'frm_1#1',
      multiSelect: true,
      canBack: true,
      title: '(2/2) Add tags',
    });

    // Go back from step 1 -> re-opens step 0
    h.forms.answerStep(h.questions.getStep('frm_1#1')!, '__back__');
    expect(h.questionRequests).toHaveLength(3);
    expect(h.questionRequests[2]?.requestId).toBe('frm_1#0');

    // Change answer on step 0, then answer step 1 with custom free text
    h.forms.answerStep(h.questions.getStep('frm_1#0')!, 'b');
    h.forms.answerStep(h.questions.getStep('frm_1#1')!, undefined, '  custom note  ');

    await Promise.resolve();
    await Promise.resolve();

    expect(h.apiCalls).toHaveLength(1);
    expect(h.apiCalls[0]?.path).toBe('/api/session/sess_child/form/frm_1/reply');
    expect(JSON.parse(String(h.apiCalls[0]?.init?.body))).toEqual({
      answer: { q0: 'b', q1: ['custom note'] },
    });
    expect(h.events.some((e) => e.type === 'permission.resolved' && e.requestId === 'frm_1#1' && e.note === 'custom note')).toBe(true);
    expect(h.events.some((e) => e.type === 'session.status' && e.status === 'running')).toBe(true);
  });

  it('degrades required-field full skip to DELETE with message and resolves all steps', async () => {
    const h = makeHarness();

    feedForm(h.forms, 'sess_parent', 'form.created', {
      form: {
        id: 'frm_req',
        fields: [
          {
            key: 'confirm',
            description: 'Confirm?',
            type: 'select',
            required: true,
            options: [{ value: 'yes', label: 'Yes' }],
          },
        ],
      },
    });
    h.forms.answerStep(h.questions.getStep('frm_req#0')!, FORM_SKIP_OPTION_ID);
    await Promise.resolve();
    await Promise.resolve();

    expect(h.apiCalls).toHaveLength(1);
    expect(h.apiCalls[0]?.path).toMatch(/^\/api\/session\/sess_parent\/form\/frm_req\?message=/);
    expect(h.apiCalls[0]?.init?.method).toBe('DELETE');
    expect(h.events.some((e) => e.type === 'permission.resolved' && e.requestId === 'frm_req#0')).toBe(true);
  });

  it('looks up child session from /api/form in answerWithoutLedger and surfaces reply failures without resolving card', async () => {
    const h = makeHarness({
      api: async (path) => {
        if (path === '/api/form') {
          return { ok: true, status: 200, json: { data: [{ id: 'frm_orphan', sessionID: 'sess_sub' }] } };
        }
        if (path === '/api/session/sess_sub/form/frm_orphan') {
          return {
            ok: true,
            status: 200,
            json: {
              data: {
                id: 'frm_orphan',
                state: { status: 'pending' },
                fields: [{ key: 'q0', description: 'Pick?', type: 'select', options: [{ value: 'ok', label: 'OK' }] }],
              },
            },
          };
        }
        return { ok: false, status: 400, json: { error: { message: 'Unknown form field' } } };
      },
    });

    await h.forms.answerWithoutLedger('frm_orphan#0', 'ok');
    await Promise.resolve();
    await Promise.resolve();

    expect(h.apiCalls.map((c) => c.path)).toEqual([
      '/api/form',
      '/api/session/sess_sub/form/frm_orphan',
      '/api/session/sess_sub/form/frm_orphan/reply',
    ]);
    expect(h.events.some((e) => e.type === 'error' && e.code === 'form-channel-failed')).toBe(true);
    expect(h.events.some((e) => e.type === 'permission.resolved' && e.requestId === 'frm_orphan#0')).toBe(false);
    expect(h.getPaused()).toBeGreaterThanOrEqual(1);
  });

  it('resumes watchdog only after all pending form flows settle from SSE', () => {
    const h = makeHarness();

    feedForm(h.forms, 'sess_parent', 'form.created', {
      form: {
        id: 'frm_a',
        fields: [{ key: 'q0', title: 'A', type: 'select', options: [{ value: 'ok', label: 'OK' }] }],
      },
    });
    feedForm(h.forms, 'sess_parent', 'form.created', {
      form: {
        id: 'frm_b',
        fields: [{ key: 'q0', title: 'B', type: 'select', options: [{ value: 'ok', label: 'OK' }] }],
      },
    });

    feedForm(h.forms, 'sess_parent', 'form.replied', { id: 'frm_a', answer: { q0: 'ok' } });
    expect(h.getResumed()).toBe(0);

    feedForm(h.forms, 'sess_parent', 'form.cancelled', { id: 'frm_b' });
    expect(h.getResumed()).toBe(1);
  });

  it('rejects free-text note locally on custom:false form field without sending reply or DELETE, then allows valid option', async () => {
    const h = makeHarness();

    feedForm(h.forms, 'sess_parent', 'form.created', {
      form: {
        id: 'frm_strict',
        fields: [
          {
            key: 'env',
            description: 'Select environment',
            type: 'select',
            custom: false,
            options: [
              { value: 'prod', label: 'Production' },
              { value: 'stage', label: 'Staging' },
            ],
          },
        ],
      },
    });

    const req = h.events.find((e) => e.type === 'permission.request' && e.requestId === 'frm_strict#0');
    expect(req).toMatchObject({
      type: 'permission.request',
      requestId: 'frm_strict#0',
      isQuestion: true,
      allowFreeText: false,
    });

    expect(() =>
      h.forms.answerStep(h.questions.getStep('frm_strict#0')!, undefined, 'my-custom-env'),
    ).toThrow(/不支持自由文本|free-text/i);
    await Promise.resolve();
    expect(h.apiCalls).toHaveLength(0);
    expect(h.events.some((e) => e.type === 'permission.resolved' && e.requestId === 'frm_strict#0')).toBe(false);

    // 随后改选合法项 prod 正常提交
    h.forms.answerStep(h.questions.getStep('frm_strict#0')!, 'prod');
    await Promise.resolve();
    await Promise.resolve();
    expect(h.apiCalls).toHaveLength(1);
    expect(h.apiCalls[0]?.path).toBe('/api/session/sess_parent/form/frm_strict/reply');
    expect(JSON.parse(String(h.apiCalls[0]?.init?.body))).toEqual({ answer: { env: 'prod' } });
  });
});
