/**
 * opencodeFormSteps 单测 —— 多问表单逐问出卡与答案回包（P3 第十一刀）。
 *
 * 钉住渲染层依赖的两条 kind 语义与答案守恒：
 *   · 选项一律 `allow_once`，末尾追加 `skip`（`reject_once`）—— 缺 skip 就没有整单放弃入口，
 *     kind 写错会让「跳过」掉进选项列表变成一行假答案；
 *   · 自由文本独占答案（多选回数组）、显式跳过 = 整键缺席、多选拷贝数组、单选取首项。
 */
import { describe, expect, it } from 'vitest';

import {
  FORM_SKIP_OPTION_ID,
  buildFormAnswer,
  formStepId,
  formStepOptions,
  parseFormFields,
} from './opencodeFormSteps';
import type { FormFlowLike } from './opencodeFormSteps';

const flow = (over: Partial<FormFlowLike> = {}): FormFlowLike => ({
  formId: 'frm_1',
  questions: [
    {
      key: 'q0',
      multiSelect: false,
      options: [
        { value: 'a', label: 'A' },
        { value: 'b', label: 'B' },
      ],
    },
    { key: 'q1', multiSelect: true, options: [{ value: 'x', label: 'X' }] },
  ],
  ...over,
});

describe('formStepOptions', () => {
  it('第 idx 问 → requestId + allow_once 选项 + 末尾 skip(reject_once)', () => {
    const step = formStepOptions(flow(), 0)!;
    expect(step.requestId).toBe(formStepId('frm_1', 0));
    expect(step.options).toEqual([
      { optionId: 'a', name: 'A', kind: 'allow_once' },
      { optionId: 'b', name: 'B', kind: 'allow_once' },
      { optionId: FORM_SKIP_OPTION_ID, name: '跳过', kind: 'reject_once' },
    ]);
  });

  it('下标越界 → undefined（调用方按整单收尾）', () => {
    expect(formStepOptions(flow(), 9)).toBeUndefined();
  });

  it('formStepId 形状：formId#idx（旧持久化卡片兼容）', () => {
    expect(formStepId('frm_x', 2)).toBe('frm_x#2');
  });
});

describe('buildFormAnswer', () => {
  const answers = (map: Record<string, { selected: readonly string[]; custom?: string }>) => (id: string) => map[id];

  it('单选取首项、多选拷贝数组（键 = 字段 key）', () => {
    const result = buildFormAnswer(
      flow(),
      answers({
        'frm_1#0': { selected: ['a'] },
        'frm_1#1': { selected: ['x', 'y'] },
      }),
    );
    expect(result).toEqual({ q0: 'a', q1: ['x', 'y'] });
  });

  it('★ 自由文本独占答案；多选字段回数组', () => {
    const result = buildFormAnswer(
      flow(),
      answers({
        'frm_1#0': { selected: [], custom: '自定义回答' },
        'frm_1#1': { selected: ['x'], custom: '额外说明' },
      }),
    );
    expect(result).toEqual({ q0: '自定义回答', q1: ['额外说明'] });
  });

  it('★ 显式跳过（selected 空且无 custom）= 整键缺席', () => {
    const result = buildFormAnswer(flow(), answers({ 'frm_1#0': { selected: [] } }));
    expect(result).toEqual({});
    expect('q0' in result).toBe(false);
  });

  it('没有作答记录 → 不写键（undefined 与空 selected 区分）', () => {
    const result = buildFormAnswer(flow(), answers({}));
    expect(result).toEqual({});
  });

  it('多选取值不与源数组共享引用（防 registry 快照被外部改）', () => {
    const source = ['x', 'y'];
    const result = buildFormAnswer(flow(), answers({ 'frm_1#1': { selected: source } }));
    const picked = result.q1 as string[];
    expect(picked).toEqual(['x', 'y']);
    expect(picked).not.toBe(source);
  });
});

describe('parseFormFields', () => {
  it('fields 缺失 / 非数组 → 空清单（调用方据此不出空卡）', () => {
    expect(parseFormFields({})).toEqual([]);
    expect(parseFormFields({ fields: 'nope' })).toEqual([]);
  });

  it('缺 key 的字段跳过；不因一条坏字段丢整单', () => {
    const parsed = parseFormFields({
      fields: [{ key: '', title: 'no-key' }, { key: 'q0', type: 'text' }],
    });
    expect(parsed.map((f) => f.key)).toEqual(['q0']);
  });

  it('★ optionId 必须取 value；label 缺省回落 value；description 透传', () => {
    const parsed = parseFormFields({
      fields: [
        {
          key: 'q0',
          type: 'select',
          options: [
            { value: 'a', label: 'A', description: '说明' },
            { value: 'b' },
            { label: '无 value 被丢弃' },
            { value: '' },
          ],
        },
      ],
    });
    expect(parsed[0]!.options).toEqual([
      { value: 'a', label: 'A', description: '说明' },
      { value: 'b', label: 'b', description: undefined },
    ]);
  });

  it('★ 只有 type==multiselect 才多选；required 只认显式 true', () => {
    const parsed = parseFormFields({
      fields: [
        { key: 'q0', type: 'multiselect', required: true },
        { key: 'q1', type: 'select', required: 'true' },
        { key: 'q2', required: false },
      ],
    });
    expect(parsed.map((f) => [f.multiSelect, f.required])).toEqual([
      [true, true],
      [false, false],
      [false, false],
    ]);
  });
});
