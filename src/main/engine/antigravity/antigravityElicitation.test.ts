/**
 * buildElicitationStep 单测 —— 逐问出卡的载荷构造（P3 第四刀的验收锚点）。
 *
 * 这些不是「字段拷贝」测试，每条都对应一个真实交互语义：
 *   · 字段耗尽 = 整单取消（调用方据此 resolve cancel）；
 *   · 多字段才带 `(n/N)` 进度、`canBack` 从第二问起才为真；
 *   · `skip` 永远追加（跳过是显式结论，不是取消）；
 *   · body 由「表单说明 + 字段说明」拼成，空段不占行；
 *   · 缺省 `multiSelect` / `prefill` 与迁移前事件形状完全同构（字段未声明时不附加 `prefill`）。
 */
import { describe, expect, it } from 'vitest';

import { buildElicitationStep, parseElicitationForm, type ElicitationForm } from './antigravityElicitation';

function form(over: Partial<ElicitationForm> = {}): ElicitationForm {
  return {
    title: '任务设置',
    fields: [
      {
        key: 'q0',
        title: '选模式',
        options: [
          { optionId: 'fast', name: 'Fast', kind: 'allow_once' },
          { optionId: 'safe', name: 'Safe', kind: 'allow_once' },
        ],
        multiSelect: false,
        number: false,
      },
    ],
    ...over,
  };
}

describe('buildElicitationStep', () => {
  it('下标越界 → exhausted（调用方按整单取消收尾）', () => {
    expect(buildElicitationStep({ flowId: 'f1', form: form(), index: 9, turnId: 3 })).toEqual({
      kind: 'exhausted',
    });
  });

  it('单字段：标题不加进度前缀、canBack=false、skip 追加在末尾', () => {
    const step = buildElicitationStep({ flowId: 'f1', form: form(), index: 0, turnId: 3 });
    expect(step.kind).toBe('field');
    if (step.kind !== 'field') return;
    expect(step.requestId).toBe('f1:0');
    expect(step.frame.title).toBe('选模式');
    expect(step.frame.canBack).toBe(false);
    expect(step.options.map((option) => option.optionId)).toEqual(['fast', 'safe', 'skip']);
    expect(step.options.at(-1)?.kind).toBe('reject_once');
    // 未声明时值必须是 undefined（multiSelect 键恒在但值为 undefined，与迁移前逐字一致；
    // prefill / body 走的是展开，键不存在）。
    expect(step.frame.multiSelect).toBeUndefined();
    expect('prefill' in step.frame).toBe(false);
    expect('body' in step.frame).toBe(false);
  });

  it('多字段：标题带 (n/N)，第二问起 canBack=true', () => {
    const twoFields = form({
      fields: [
        { key: 'q0', title: '第一问', options: [], multiSelect: false, number: false },
        { key: 'q1', title: '第二问', options: [], multiSelect: false, number: false },
      ],
    });
    const first = buildElicitationStep({ flowId: 'f1', form: twoFields, index: 0, turnId: 1 });
    const second = buildElicitationStep({ flowId: 'f1', form: twoFields, index: 1, turnId: 1 });
    expect(first.kind === 'field' && first.frame.title).toBe('(1/2) 第一问');
    expect(second.kind === 'field' && second.frame.title).toBe('(2/2) 第二问');
    expect(second.kind === 'field' && second.frame.canBack).toBe(true);
  });

  it('body = 表单说明 + 字段说明（空段不占行）', () => {
    const withBody = form({ body: '整单说明' });
    withBody.fields[0]!.description = '字段说明';
    const step = buildElicitationStep({ flowId: 'f1', form: withBody, index: 0, turnId: 1 });
    expect(step.kind === 'field' && step.frame.body).toBe('整单说明\n\n字段说明');

    const onlyFieldDescription = form();
    onlyFieldDescription.fields[0]!.description = '只有字段说明';
    const second = buildElicitationStep({ flowId: 'f1', form: onlyFieldDescription, index: 0, turnId: 1 });
    expect(second.kind === 'field' && second.frame.body).toBe('只有字段说明');
  });

  it('multiSelect / prefill 按字段声明透传（multi 也回给调用方入 registry）', () => {
    const multi = form();
    multi.fields[0]!.multiSelect = true;
    multi.fields[0]!.prefill = '预设值';
    const step = buildElicitationStep({ flowId: 'f1', form: multi, index: 0, turnId: 1 });
    expect(step.kind).toBe('field');
    if (step.kind !== 'field') return;
    expect(step.multi).toBe(true);
    expect(step.frame.multiSelect).toBe(true);
    expect(step.frame.prefill).toBe('预设值');
  });
});

describe('parseElicitationForm', () => {
  it('把 agy 配对的 q{n}_other（含多问乱序键与多选 items.anyOf）折叠进主问题字段', () => {
    const parsed = parseElicitationForm({
      sessionId: 's1',
      mode: 'form',
      message: 'Please answer',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'string',
            title: '第一问？',
            oneOf: [
              { const: '1', title: '选项 A' },
              { const: '2', title: '选项 B' },
            ],
          },
          q10: {
            type: 'array',
            title: '第十问（多选）？',
            items: {
              anyOf: [
                { const: '1', title: '多选 X' },
                { const: '2', title: '多选 Y' },
              ],
            },
          },
          q10_other: {
            type: 'string',
            title: 'Other',
            description: 'Optional free-form answer to: 第十问（多选）？',
          },
          q1_other: {
            type: 'string',
            title: 'Other',
            description: 'Optional free-form answer to: 第一问？',
          },
        },
      },
    });

    expect(parsed?.fields).toHaveLength(2);
    expect(parsed?.fields[0]).toMatchObject({
      key: 'q1',
      otherKey: 'q1_other',
      title: '第一问？',
      multiSelect: false,
    });
    expect(parsed?.fields[0]?.options.map((o) => o.optionId)).toEqual(['1', '2']);
    expect(parsed?.fields[1]).toMatchObject({
      key: 'q10',
      otherKey: 'q10_other',
      title: '第十问（多选）？',
      multiSelect: true,
    });
    expect(parsed?.fields[1]?.options.map((o) => o.optionId)).toEqual(['1', '2']);
  });

  it('单问配对折叠后只出 1 张卡且标题不再带 (1/2) 编号；脱敏回放夹具同样折叠', () => {
    const parsed = parseElicitationForm({
      sessionId: 's1',
      mode: 'form',
      message: '<text:length=25>',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: {
            type: 'string',
            title: '<text:length=26>',
            oneOf: [{ const: '<text:length=1>', title: '<text:length=17>' }],
          },
          q1_other: {
            type: 'string',
            title: '<text:length=5>',
            description: '<text:length=56>',
          },
        },
      },
    });
    expect(parsed?.fields).toHaveLength(1);
    const step = buildElicitationStep({ flowId: 'e1', form: parsed!, index: 0, turnId: 1 });
    expect(step.kind === 'field' && step.frame.title).toBe('<text:length=26>');
  });

  it('没有对应选项题的独立 q1_other（无选项自由输入题）与非 Other 语义字段不被误折叠', () => {
    const parsed = parseElicitationForm({
      sessionId: 's1',
      mode: 'form',
      message: 'Please answer',
      requestedSchema: {
        type: 'object',
        properties: {
          q1_other: { type: 'string', title: '请输入自定义路径' },
          mode: { type: 'string', enum: ['fast', 'safe'], title: '模式' },
          mode_other: { type: 'string', title: '附言理由' },
        },
      },
    });
    expect(parsed?.fields.map((f) => ({ key: f.key, otherKey: f.otherKey }))).toEqual([
      { key: 'q1_other', otherKey: undefined },
      { key: 'mode', otherKey: undefined },
      { key: 'mode_other', otherKey: undefined },
    ]);
  });

  it('buildElicitationStep：有伴生 otherKey 或无枚举选项的字段 allowFreeText=true，无 otherKey 的严格枚举字段 allowFreeText=false', () => {
    const parsed = parseElicitationForm({
      sessionId: 's1',
      mode: 'form',
      message: 'Survey',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: { type: 'string', enum: ['A', 'B'], title: 'With companion other' },
          q1_other: { type: 'string', title: 'Other' },
          strictEnum: { type: 'string', enum: ['X', 'Y'], title: 'Strict enum' },
          freeText: { type: 'string', title: 'Open text' },
        },
      },
    })!;
    const step0 = buildElicitationStep({ flowId: 'f1', form: parsed, index: 0, turnId: 1 });
    const step1 = buildElicitationStep({ flowId: 'f1', form: parsed, index: 1, turnId: 1 });
    const step2 = buildElicitationStep({ flowId: 'f1', form: parsed, index: 2, turnId: 1 });
    expect(step0.kind === 'field' && step0.frame.allowFreeText).toBe(true);
    expect(step1.kind === 'field' && step1.frame.allowFreeText).toBe(false);
    expect(step2.kind === 'field' && step2.frame.allowFreeText).toBe(true);
  });
});
