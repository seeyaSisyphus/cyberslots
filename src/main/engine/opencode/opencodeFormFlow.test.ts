import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { log } from '../../log/logger';
import { EngineSessionPipeline } from '../ir';
import { QuestionFlowController } from '../lifecycle/questionFlowController';
import { DEFAULT_OPENCODE_FALLBACK_PROFILE } from './OpencodeAdapter';
import {
  FORM_EXTERNAL_CONFIRM_OPTION_ID,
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

  // 生产同构：提问卡直接记在 pipeline 的 K6 上（单一权威账，不 private new 第二个）。
  const pipeline = new EngineSessionPipeline({
    engine: 'opencode',
    sessionId: 'opencode-form-test',
    emit: (ev) => events.push(ev),
    profile: DEFAULT_OPENCODE_FALLBACK_PROFILE,
  });
  const kernel = pipeline.turnKernel;

  const questions = new QuestionFlowController<PendingFormFlow>({
    questionKernel: pipeline.question,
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

  return {
    events,
    questionRequests,
    apiCalls,
    questions,
    forms,
    pipeline,
    getPaused: () => paused,
    getResumed: () => resumed,
  };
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

  it('K6 单一权威账：pipeline.settleQuestionsOnTurnEnd 直接收口 form 卡（本地无第二份 registry）', () => {
    const h = makeHarness();
    feedForm(h.forms, 'sess_parent', 'form.created', {
      form: {
        id: 'frm_turn',
        fields: [{ key: 'q0', description: 'Turn end?', type: 'select', options: [{ value: 'ok', label: 'OK' }] }],
      },
    });
    expect(h.questions.pendingCount()).toBe(1);

    const res = h.pipeline.settleQuestionsOnTurnEnd({ stopReason: 'end_turn', turnId: 5 });
    expect(res.settled.map((record) => record.requestId)).toEqual(['frm_turn#0']);
    expect(h.questions.getQuestion('frm_turn#0')?.status).toBe('settled');
    expect(h.questions.pendingCount()).toBe(0);
    expect(
      h.events.some((e) => e.type === 'permission.resolved' && e.requestId === 'frm_turn#0'),
    ).toBe(true);
  });

  it('已 settled 的 form.created 服务端重放不出卡、不 awaiting、不暂停看门狗', async () => {
    const h = makeHarness();
    const form = {
      id: 'frm_dup',
      fields: [{ key: 'q0', description: 'Pick?', type: 'select', options: [{ value: 'ok', label: 'OK' }] }],
    };
    feedForm(h.forms, 'sess_parent', 'form.created', { form });
    h.forms.answerStep(h.questions.getStep('frm_dup#0')!, 'ok');
    await Promise.resolve();
    await Promise.resolve();

    const requests = h.questionRequests.length;
    const paused = h.getPaused();
    const awaiting = h.events.filter((e) => e.type === 'session.status' && e.status === 'awaiting').length;
    expect(requests).toBe(1);
    expect(paused).toBe(1);

    // 服务端重放同一张已答表单：K6 duplicateIgnored，宿主不得再造卡/切 awaiting。
    feedForm(h.forms, 'sess_parent', 'form.created', { form });
    expect(h.questionRequests).toHaveLength(requests);
    expect(h.getPaused()).toBe(paused);
    expect(h.events.filter((e) => e.type === 'session.status' && e.status === 'awaiting').length).toBe(
      awaiting,
    );
  });

  it('提问出卡：普通 requested 省略 reopen，__back__ 重开才带 true', () => {
    const h = makeHarness();
    feedForm(h.forms, 'sess_parent', 'form.created', {
      form: {
        id: 'frm_back',
        fields: [
          { key: 'q0', description: '第一问', type: 'select', options: [{ value: 'a', label: 'A' }] },
          { key: 'q1', description: '第二问', type: 'select', options: [{ value: 'x', label: 'X' }] },
        ],
      },
    });
    expect(h.questionRequests[0]).toMatchObject({ requestId: 'frm_back#0' });
    expect(h.questionRequests[0]).not.toHaveProperty('reopen');

    h.forms.answerStep(h.questions.getStep('frm_back#0')!, 'a');
    expect(h.questionRequests[1]).toMatchObject({ requestId: 'frm_back#1' });
    expect(h.questionRequests[1]).not.toHaveProperty('reopen');

    h.forms.answerStep(h.questions.getStep('frm_back#1')!, '__back__');
    expect(h.questionRequests[2]).toMatchObject({ requestId: 'frm_back#0', reopen: true });

    // 改答后向前重出被 back 收掉的卡，同属本次合法导航。
    h.forms.answerStep(h.questions.getStep('frm_back#0')!, 'a');
    expect(h.questionRequests[3]).toMatchObject({ requestId: 'frm_back#1', reopen: true });
  });

  it('supports type="external" with sessionID="global", safe URL surfacing, reply boolean, cancel on skip, and server form.replied', async () => {
    const h = makeHarness();
    feedForm(h.forms, 'global', 'form.created', {
      form: {
        id: 'frm_ext',
        sessionID: 'global',
        title: 'Authorize MCP',
        metadata: { message: 'Sign in in browser' },
        fields: [{ key: 'oauth', type: 'external', url: 'https://mcp.example.com/auth' }],
      },
    });

    expect(h.questionRequests).toHaveLength(1);
    const req = h.questionRequests[0]!;
    expect(req.allowFreeText).toBe(false);
    expect(req.title).toBe('Authorize MCP');
    expect(req.body).toContain('Sign in in browser');
    expect(req.body).toContain('https://mcp.example.com/auth');
    expect(req.options.map((o) => o.optionId)).toEqual([FORM_EXTERNAL_CONFIRM_OPTION_ID, FORM_SKIP_OPTION_ID]);

    const step = h.questions.getStep('frm_ext#0')!;
    h.forms.answerStep(step, FORM_EXTERNAL_CONFIRM_OPTION_ID);
    await Promise.resolve();
    await Promise.resolve();

    expect(h.apiCalls).toHaveLength(1);
    expect(h.apiCalls[0]?.path).toBe('/api/session/global/form/frm_ext/reply');
    expect(JSON.parse(h.apiCalls[0]?.init?.body ?? '{}')).toEqual({ answer: { oauth: true } });

    // Skip on external (required=true) degrades to DELETE /cancel and logs unsafe scheme without raw URL
    const warnSpy = vi.spyOn(log, 'warn').mockImplementation(() => undefined);
    const hSkip = makeHarness();
    feedForm(hSkip.forms, 'global', 'form.created', {
      form: {
        id: 'frm_ext_skip',
        sessionID: 'global',
        fields: [{ key: 'oauth', type: 'external', url: 'javascript:alert(1)' }],
      },
    });
    expect(hSkip.questionRequests[0]?.body ?? '').not.toContain('javascript:');
    expect(warnSpy).toHaveBeenCalledWith(
      'engine.opencode',
      'external form URL rejected (unsafe scheme)',
      expect.objectContaining({ formId: 'frm_ext_skip', key: 'oauth', scheme: 'javascript:' }),
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('alert(1)');
    warnSpy.mockRestore();
    hSkip.forms.answerStep(hSkip.questions.getStep('frm_ext_skip#0')!, FORM_SKIP_OPTION_ID);
    await Promise.resolve();
    await Promise.resolve();
    expect(hSkip.apiCalls[0]?.path).toMatch(/^\/api\/session\/global\/form\/frm_ext_skip\?message=/);
    expect(hSkip.apiCalls[0]?.init?.method).toBe('DELETE');

    // Mixed form (string + external): cancelling external step immediately DELETEs instead of invalid POST /reply
    const hMixed = makeHarness();
    feedForm(hMixed.forms, 'global', 'form.created', {
      form: {
        id: 'frm_ext_mixed',
        sessionID: 'global',
        fields: [
          { key: 'env', type: 'string', options: [{ value: 'prod', label: 'Prod' }] },
          { key: 'oauth', type: 'external', url: 'https://mcp.example.com/auth' },
        ],
      },
    });
    hMixed.forms.answerStep(hMixed.questions.getStep('frm_ext_mixed#0')!, 'prod');
    hMixed.forms.answerStep(hMixed.questions.getStep('frm_ext_mixed#1')!, FORM_SKIP_OPTION_ID);
    await Promise.resolve();
    await Promise.resolve();
    expect(hMixed.apiCalls).toHaveLength(1);
    expect(hMixed.apiCalls[0]?.init?.method).toBe('DELETE');
    expect(hMixed.apiCalls[0]?.path).toMatch(/^\/api\/session\/global\/form\/frm_ext_mixed\?message=/);

    // Server-pushed form.replied with { answer: { oauth: true } } settles pending card
    const hSrv = makeHarness();
    feedForm(hSrv.forms, 'global', 'form.created', {
      form: {
        id: 'frm_ext_srv',
        sessionID: 'global',
        fields: [{ key: 'oauth', type: 'external', url: 'https://mcp.example.com/auth' }],
      },
    });
    feedForm(hSrv.forms, 'global', 'form.replied', {
      id: 'frm_ext_srv',
      answer: { oauth: true },
    });
    expect(
      hSrv.events.find((e) => e.type === 'permission.resolved' && e.requestId === 'frm_ext_srv#0'),
    ).toMatchObject({ optionId: FORM_EXTERNAL_CONFIRM_OPTION_ID });
  });

  it('validates number/integer/constraints locally without posting invalid strings, and handles hidden/when/default', async () => {
    const h = makeHarness();
    feedForm(h.forms, 'sess_parent', 'form.created', {
      form: {
        id: 'frm_typed',
        sessionID: 'sess_parent',
        metadata: { message: 'Configure options' },
        fields: [
          { key: 'secretToken', type: 'string', hidden: true, default: 'tok_hidden' },
          { key: 'enabled', type: 'boolean', description: 'Enable plugin?' },
          {
            key: 'conditionalSkipped',
            type: 'string',
            required: true,
            when: [{ key: 'enabled', op: 'eq', value: false }],
          },
          { key: 'ratio', type: 'number', description: 'Ratio', default: 1.5, minimum: 0, maximum: 10 },
          { key: 'retries', type: 'integer', description: 'Retries', minimum: 1, maximum: 50 },
        ],
      },
    });

    // hidden 字段不出卡；可见首问为 boolean (#0)，带 formMessage 且禁用自由文本
    expect(h.questionRequests[0]?.allowFreeText).toBe(false);
    expect(h.questionRequests[0]?.body).toContain('Configure options');
    expect(h.questionRequests[0]?.options.map((o) => o.optionId)).toEqual(['true', 'false', FORM_SKIP_OPTION_ID]);

    h.forms.answerStep(h.questions.getStep('frm_typed#0')!, 'true');
    // conditionalSkipped (when enabled === false) 被跳过，直接弹出 ratio (#2) 并带 prefill；formMessage 不重复出现
    expect(h.questionRequests[1]).toMatchObject({
      requestId: 'frm_typed#2',
      prefill: '1.5',
      canBack: false,
    });
    expect(h.questionRequests[1]?.body ?? '').not.toContain('Configure options');

    // number 非法/空白/超界本地拦截并抛错，绝不发 POST
    expect(() => h.forms.answerStep(h.questions.getStep('frm_typed#2')!, '   ')).toThrow();
    expect(() => h.forms.answerStep(h.questions.getStep('frm_typed#2')!, undefined, 'abc')).toThrow();
    expect(() => h.forms.answerStep(h.questions.getStep('frm_typed#2')!, undefined, '12')).toThrow();
    expect(h.apiCalls).toHaveLength(0);

    h.forms.answerStep(h.questions.getStep('frm_typed#2')!, undefined, '3.5');

    // integer 接收 '3.5'（非整数）必须在本地拦截，绝不把 raw string 发给服务端
    expect(() => h.forms.answerStep(h.questions.getStep('frm_typed#3')!, undefined, '3.5')).toThrow();
    expect(h.apiCalls).toHaveLength(0);
    expect(h.questions.getQuestion('frm_typed#3')?.status).toBe('pending');

    h.forms.answerStep(h.questions.getStep('frm_typed#3')!, undefined, '42');
    await Promise.resolve();
    await Promise.resolve();

    expect(h.apiCalls).toHaveLength(1);
    expect(JSON.parse(h.apiCalls[0]?.init?.body ?? '{}')).toEqual({
      answer: {
        secretToken: 'tok_hidden',
        enabled: true,
        ratio: 3.5,
        retries: 42,
      },
    });
  });

  it('settleFlowFromEngine records numeric/custom answers in note instead of missing optionId', () => {
    const h = makeHarness();
    feedForm(h.forms, 'sess_parent', 'form.created', {
      form: {
        id: 'frm_num_srv',
        sessionID: 'sess_parent',
        fields: [{ key: 'count', type: 'integer', description: 'Count' }],
      },
    });
    feedForm(h.forms, 'sess_parent', 'form.replied', {
      id: 'frm_num_srv',
      answer: { count: 42 },
    });
    const resolved = h.events.find(
      (e): e is Extract<EngineEvent, { type: 'permission.resolved' }> =>
        e.type === 'permission.resolved' && e.requestId === 'frm_num_srv#0',
    );
    expect(resolved).toMatchObject({ note: '42' });
    expect(resolved?.optionId).toBeUndefined();
  });
});
