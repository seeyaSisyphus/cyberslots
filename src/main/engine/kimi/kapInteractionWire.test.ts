/**
 * kapInteractionWire 纯函数回归：帧映射 / 应答体 / question.id 键 /
 * skip 与 dismissed / __back__ / plan label 原文 / 错误码整码分类。
 */
import { describe, expect, it } from 'vitest';

import {
  KAP_INTERACTION_CODES,
  buildApprovalBody,
  buildQuestionAnswer,
  buildQuestionAnswers,
  buildQuestionBody,
  buildUnattendedApproval,
  classifyInteractionError,
  isQuestionBack,
  resolveQuestionBack,
  toApprovalItem,
  toQuestionItem,
  type KapInteractionFrame,
} from './kapInteractionWire';

function frame(overrides: Partial<KapInteractionFrame> = {}): KapInteractionFrame {
  return {
    type: 'interaction',
    session_id: 'sess-1',
    agent_id: 'main',
    event_created_at: '2026-10-30T00:00:00.000Z',
    interaction_id: 'int-1',
    status: 'pending',
    kind: 'approval',
    ...overrides,
  };
}

describe('kapInteractionWire approval 映射', () => {
  it('把 request 字段与顶层 tool_call_id 映射到审批卡，display 原样保留', () => {
    const display = {
      kind: 'plan_review',
      plan: '# 计划全文',
      options: [
        { label: ' 方案 A  ', description: '保留空白' },
        { label: '方案 B (Recommended)', description: '推荐' },
      ],
    };
    const item = toApprovalItem(
      frame({
        tool_call_id: 'call-9',
        request: {
          tool_name: 'ExitPlanMode',
          action: 'plan',
          tool_input_display: display,
          expires_at: '2026-10-30T01:00:00.000Z',
        },
      }),
    );
    expect(item).toEqual({
      approval_id: 'int-1',
      tool_name: 'ExitPlanMode',
      action: 'plan',
      tool_input_display: display,
      tool_call_id: 'call-9',
      expires_at: '2026-10-30T01:00:00.000Z',
      agentId: 'main',
    });
    // plan 选项 label 原文不 trim（引擎按全等匹配 selected_label）。
    expect(item?.tool_input_display?.options).toEqual(display.options);
  });

  it('非 pending / 非 approval / 缺 request 一律不产卡', () => {
    expect(toApprovalItem(frame({ status: 'ended' }))).toBeUndefined();
    expect(toApprovalItem(frame({ kind: 'question' }))).toBeUndefined();
    expect(toApprovalItem(frame({ request: undefined }))).toBeUndefined();
    expect(toApprovalItem(frame({ interaction_id: '' }))).toBeUndefined();
  });

  it('可选字段缺失时不伪造空 action / 空 tool_call_id', () => {
    const item = toApprovalItem(frame({ request: { tool_name: 'Bash' } }));
    expect(item).toEqual({ approval_id: 'int-1', tool_name: 'Bash', agentId: 'main' });
  });
});

describe('kapInteractionWire question 映射', () => {
  it('question_id 用 interaction id，question.id / options[].id / multi_select 原样保留', () => {
    const questions = [
      {
        id: 'q_0',
        question: '选一个',
        header: 'H',
        body: 'B',
        multi_select: false,
        allow_other: true,
        options: [{ id: 'opt_0_0', label: 'A' }],
      },
      {
        id: 'q_1',
        question: '多选',
        multi_select: true,
        options: [
          { id: 'opt_1_0', label: 'X' },
          { id: 'opt_1_1', label: 'Y' },
        ],
      },
    ];
    const item = toQuestionItem(
      frame({ kind: 'question', agent_id: 'sub-1', tool_call_id: 'tool-ask-1', request: { questions, turn_id: 7 } }),
    );
    expect(item).toEqual({
      question_id: 'int-1',
      questions,
      agent_id: 'sub-1',
      turn_id: 7,
      tool_call_id: 'tool-ask-1',
    });
    expect(item?.questions[0]?.id).toBe('q_0');
    expect(item?.questions[1]?.multi_select).toBe(true);
  });

  it('空 questions / 非数组 / 非 question 帧不产 flow', () => {
    expect(toQuestionItem(frame({ kind: 'question', request: { questions: [] } }))).toBeUndefined();
    expect(toQuestionItem(frame({ kind: 'question', request: { questions: {} } }))).toBeUndefined();
    expect(toQuestionItem(frame({ request: { questions: [{ id: 'q_0' }] } }))).toBeUndefined();
    expect(
      toQuestionItem(frame({ kind: 'question', status: 'ended', request: { questions: [{ id: 'q_0' }] } })),
    ).toBeUndefined();
  });
});

describe('kapInteractionWire 应答体', () => {
  it('approval：cancelled / rejected+feedback / session / selected_label 原文', () => {
    expect(buildApprovalBody({})).toEqual({ kind: 'approval', decision: 'cancelled' });
    expect(buildApprovalBody({ optionId: '' })).toEqual({ kind: 'approval', decision: 'cancelled' });
    expect(buildApprovalBody({ optionId: 'reject', note: '  改一下  ' })).toEqual({
      kind: 'approval',
      decision: 'rejected',
      feedback: '改一下',
    });
    expect(buildApprovalBody({ optionId: 'reject', note: '   ' })).toEqual({
      kind: 'approval',
      decision: 'rejected',
    });
    expect(buildApprovalBody({ optionId: 'approve_session' })).toEqual({
      kind: 'approval',
      decision: 'approved',
      scope: 'session',
    });
    expect(buildApprovalBody({ optionId: 'plan:1', selectedLabel: '  方案 B (Recommended) ' })).toEqual({
      kind: 'approval',
      decision: 'approved',
      selected_label: '  方案 B (Recommended) ',
    });
    expect(buildApprovalBody({ optionId: 'approve' })).toEqual({ kind: 'approval', decision: 'approved' });
  });

  it('question：answers+method=click；dismissed 不带 answers（取消 ≠ 跳过）', () => {
    const body = buildQuestionBody({
      answers: { q_0: { kind: 'single', option_id: 'opt_0_0' } },
    });
    expect(body).toEqual({
      kind: 'question',
      answers: { q_0: { kind: 'single', option_id: 'opt_0_0' } },
      method: 'click',
    });
    expect(buildQuestionBody({ dismissed: true, answers: { q_0: { kind: 'skipped' } } })).toEqual({
      kind: 'question',
      dismissed: true,
    });
  });

  it('答案构造覆盖单选 / 多选 / 自定义 / 多选+自定义 / skip', () => {
    expect(buildQuestionAnswer({ multi_select: false }, { optionId: 'opt_0_1' })).toEqual({
      kind: 'single',
      option_id: 'opt_0_1',
    });
    expect(buildQuestionAnswer({ multi_select: true }, { optionId: ['opt_1_0', 'opt_1_2'] })).toEqual({
      kind: 'multi',
      option_ids: ['opt_1_0', 'opt_1_2'],
    });
    expect(buildQuestionAnswer({ multi_select: true }, { note: '  自定义  ' })).toEqual({
      kind: 'other',
      text: '自定义',
    });
    expect(
      buildQuestionAnswer(
        { multi_select: true },
        { optionId: ['opt_1_0', 'opt_1_1'], note: ' 补充 ' },
      ),
    ).toEqual({
      kind: 'multi_with_other',
      option_ids: ['opt_1_0', 'opt_1_1'],
      other_text: '补充',
    });
    expect(buildQuestionAnswer({ multi_select: true }, { optionId: [] })).toEqual({ kind: 'skipped' });
    expect(buildQuestionAnswer({}, { optionId: 'skip' })).toEqual({ kind: 'skipped' });
    expect(buildQuestionAnswer({}, {})).toEqual({ kind: 'skipped' });
  });

  it('answers 键取 question.id（q_0），不是 interaction id / 数组下标', () => {
    const answers = buildQuestionAnswers(
      [
        { id: 'q_0', multi_select: false },
        { id: 'q_1', multi_select: true },
        { question: '坏问题无 id' },
      ],
      [{ optionId: 'opt_0_0' }, { optionId: ['opt_1_0'] }, { optionId: 'opt_2_0' }],
    );
    expect(answers).toEqual({
      q_0: { kind: 'single', option_id: 'opt_0_0' },
      q_1: { kind: 'multi', option_ids: ['opt_1_0'] },
    });
  });

  it('__back__ 是本地行为；首题回退按 skip 兜底', () => {
    expect(isQuestionBack('__back__')).toBe(true);
    expect(isQuestionBack('skip')).toBe(false);
    expect(isQuestionBack(['__back__'])).toBe(false);
    expect(resolveQuestionBack(0)).toBe('skip');
    expect(resolveQuestionBack(1)).toBe('back');
  });
});

describe('kapInteractionWire 错误码整码分类（契约 496）', () => {
  const withCode = (code: unknown) => ({ code, msg: 'nope', method: 'POST', path: '/api/v1/sessions/s/interactions/i' });

  it('枚举常量与上游 error-codes 全等', () => {
    expect(KAP_INTERACTION_CODES).toEqual({
      VALIDATION_FAILED: 40001,
      INTERACTION_NOT_FOUND: 40404,
      INTERACTION_ENDED: 40902,
      APPROVAL_EXPIRED: 41001,
      QUESTION_EXPIRED: 41002,
    });
  });

  it('40001 可见校验错误；40404/40902 收卡；41001/41002 收卡+提示', () => {
    expect(classifyInteractionError(withCode(40001)).action).toBe('validation');
    expect(classifyInteractionError(withCode(40404)).action).toBe('resolve');
    expect(classifyInteractionError(withCode(40902)).action).toBe('resolve');
    expect(classifyInteractionError(withCode(41001)).action).toBe('resolve-notice');
    expect(classifyInteractionError(withCode(41002)).action).toBe('resolve-notice');
    const validation = classifyInteractionError(withCode(40001));
    expect(validation.code).toBe(40001);
    expect(validation.message).toContain('/api/v1/sessions/s/interactions/i');
  });

  it('网络错误保留卡；5xx/未知码不误判为收卡；字符串 code 不参与整码分派', () => {
    expect(classifyInteractionError(new TypeError('fetch failed'))).toEqual(
      expect.objectContaining({ action: 'keep', message: 'fetch failed' }),
    );
    expect(classifyInteractionError(withCode(500))).toEqual(
      expect.objectContaining({ code: 500, action: 'keep' }),
    );
    expect(classifyInteractionError(withCode(40405))).toEqual(
      expect.objectContaining({ code: 40405, action: 'unknown' }),
    );
    expect(classifyInteractionError(withCode('40404'))).toEqual(
      expect.objectContaining({ action: 'keep' }),
    );
  });

  it('message 文本含 40404 但 code 缺失 → 不按子串收卡', () => {
    expect(classifyInteractionError(new Error('HTTP 40404 interaction not found'))).toEqual(
      expect.objectContaining({ action: 'keep' }),
    );
  });
});

describe('kapInteractionWire unattended 规则', () => {
  it('plan_review：推荐 label 原文 + 计划全文；Reject 不参与自动批准', () => {
    const item = toApprovalItem(
      frame({
        request: {
          tool_name: 'ExitPlanMode',
          tool_input_display: {
            kind: 'plan_review',
            plan: '# 完整方案',
            options: [
              { label: ' 方案 A ', description: 'a' },
              { label: ' 方案 B (Recommended)', description: 'b' },
            ],
          },
        },
      }),
    );
    const auto = buildUnattendedApproval(item!);
    expect(auto.selectedLabel).toBe(' 方案 B (Recommended)');
    expect(auto.body).toEqual({
      kind: 'approval',
      decision: 'approved',
      selected_label: ' 方案 B (Recommended)',
    });
    expect(auto.planText).toBe('# 完整方案');
  });

  it('无 (Recommended) 标记时首项兜底，label 仍取原文', () => {
    const auto = buildUnattendedApproval({
      approval_id: 'a-3',
      tool_name: 'ExitPlanMode',
      tool_input_display: {
        kind: 'plan_review',
        plan: '# 方案',
        options: [{ label: ' 首项方案 ' }, { label: '次项' }],
      },
    });
    expect(auto.selectedLabel).toBe(' 首项方案 ');
    expect(auto.body).toEqual({
      kind: 'approval',
      decision: 'approved',
      selected_label: ' 首项方案 ',
    });
  });

  it('普通审批：approve，无 selected_label / planText；无 options 时首项兜底不适用', () => {
    const auto = buildUnattendedApproval({
      approval_id: 'a-1',
      tool_name: 'Bash',
      tool_input_display: { kind: 'command', command: 'ls' },
    });
    expect(auto).toEqual({ body: { kind: 'approval', decision: 'approved' } });
    const noOptions = buildUnattendedApproval({
      approval_id: 'a-2',
      tool_name: 'ExitPlanMode',
      tool_input_display: { kind: 'plan_review', plan: '', options: [] },
    });
    expect(noOptions.body).toEqual({ kind: 'approval', decision: 'approved' });
    expect(noOptions.planText).toBeUndefined();
  });
});
