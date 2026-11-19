/**
 * omp 提问（ask 富帧 / 单值帧）解析与应答构造单测。
 *
 * 帧样本取自 10 号探针真机原文（`.dev/omp-onboard/10-probe-rpcui.md` §4/§5/§7）。
 * 钉住的契约：
 *   · `questions[].{id,question,header?,options[{label,description?}],multi?,recommended?}`；
 *   · `recommended` 是 **question 级 0-based 数字**（label 无 `(Recommended)` 后缀）；
 *   · 作答 `{id,selectedOptions[],customInput?}`：**单选下 selected 与 customInput 互斥**
 *     （同给引擎抛错）；跳过 = `selectedOptions: []`（回合继续），
 *     `cancelled` 才是 abort 整回合（适配器侧负责区分）；
 *   · 无人值守取推荐项（**越界索引必须回落首项**，不产生空答案）。
 */
import { describe, expect, it } from 'vitest';

import {
  OTHER_OPTION,
  SKIP_OPTION_ID,
  askAnswerFor,
  autoAnswerFor,
  findSelectOtherOption,
  isOptionalInput,
  parseAskQuestions,
  parseGenericQuestion,
  recommendedLabel,
  type AskQuestion,
} from './askForm';

/** 10 号探针 §4 的两问整单原文。 */
const ASK_FRAME = {
  type: 'extension_ui_request',
  id: '15a8ae5a735e711a',
  method: 'ask',
  questions: [
    {
      id: 'color',
      question: 'Which color do you prefer?',
      header: 'Color',
      options: [{ label: 'Red' }, { label: 'Green' }, { label: 'Blue' }],
      recommended: 1,
    },
    {
      id: 'size',
      question: 'Which size do you prefer?',
      header: 'Size',
      options: [{ label: 'S' }, { label: 'M' }, { label: 'L' }],
    },
  ],
};

const q = (over: Partial<AskQuestion> = {}): AskQuestion => ({
  id: 'q1',
  question: 'Pick',
  options: [{ label: 'A' }, { label: 'B' }],
  multi: false,
  ...over,
});

describe('omp ask 富帧解析', () => {
  it('整单两问（header / recommended / options）逐字段落位', () => {
    const { questions, dropped } = parseAskQuestions(ASK_FRAME);
    expect(dropped).toBe(0);
    expect(questions).toEqual([
      {
        id: 'color',
        question: 'Which color do you prefer?',
        header: 'Color',
        options: [{ label: 'Red' }, { label: 'Green' }, { label: 'Blue' }],
        multi: false,
        recommended: 1,
      },
      {
        id: 'size',
        question: 'Which size do you prefer?',
        header: 'Size',
        options: [{ label: 'S' }, { label: 'M' }, { label: 'L' }],
        multi: false,
      },
    ]);
  });

  it('选项 description 保留；结构不合法的**条目**计 dropped，但「有效题干 + 坏选项」的问题必须保留（answers 长度契约）', () => {
    const { questions, dropped } = parseAskQuestions({
      questions: [
        { id: 'q', question: 'Q', options: [{ label: 'A', description: 'opt A' }, { label: 'B' }] },
        { id: '', question: 'X', options: [] },
        { id: 'y', question: 'Y', options: [{ nope: 1 }] },
        'not-an-object',
      ],
    });
    // `y` 必须留下（哪怕选项全坏）：引擎要求 `answers[]` 与 questions **等长且顺序对应**，
    // 丢掉一问会让整单回包被引擎抛错。
    expect(questions).toEqual([
      { id: 'q', question: 'Q', options: [{ label: 'A', description: 'opt A' }, { label: 'B' }], multi: false },
      { id: 'y', question: 'Y', options: [], multi: false },
    ]);
    expect(dropped).toBe(3);
  });

  it('recommended 越界 / 负数 / 非整数一律视为无推荐', () => {
    expect(recommendedLabel(q({ recommended: 9 }))).toBeUndefined();
    const parsed = parseAskQuestions({ questions: [{ id: 'q', question: 'Q', options: [{ label: 'A' }], recommended: -1 }] });
    expect(parsed.questions[0]!.recommended).toBeUndefined();
    const fractional = parseAskQuestions({ questions: [{ id: 'q', question: 'Q', options: [{ label: 'A' }], recommended: 1.5 }] });
    expect(fractional.questions[0]!.recommended).toBeUndefined();
    expect(recommendedLabel(q({ recommended: 1 }))).toBe('B');
  });

  it('multi:true 透传', () => {
    const { questions } = parseAskQuestions({
      questions: [{ id: 'q', question: 'Q', options: [{ label: 'A' }, { label: 'B' }], multi: true }],
    });
    expect(questions[0]!.multi).toBe(true);
  });
});

describe('omp ask 作答构造', () => {
  it('单选：选中项 → selectedOptions 单值；写回多值也只取首项（引擎单选会抛错）', () => {
    expect(askAnswerFor(q(), { options: ['A'] })).toEqual({ id: 'q1', selectedOptions: ['A'] });
    expect(askAnswerFor(q(), { options: ['A', 'B'] })).toEqual({ id: 'q1', selectedOptions: ['A'] });
  });

  it('多选：原样保留多值；可与自由文本叠加', () => {
    const multi = q({ multi: true });
    expect(askAnswerFor(multi, { options: ['A', 'B'] })).toEqual({ id: 'q1', selectedOptions: ['A', 'B'] });
    expect(askAnswerFor(multi, { options: ['A'], note: '补充' })).toEqual({
      id: 'q1',
      selectedOptions: ['A'],
      customInput: '补充',
    });
  });

  it('单选 + 自由文本：互斥（selectedOptions 必须清空）', () => {
    expect(askAnswerFor(q(), { options: ['A'], note: '  自定义  ' })).toEqual({
      id: 'q1',
      selectedOptions: [],
      customInput: '自定义',
    });
  });

  it('跳过：selectedOptions 为空数组（**不是** cancelled —— cancelled 会 abort 整回合）', () => {
    expect(askAnswerFor(q(), {})).toEqual({ id: 'q1', selectedOptions: [] });
    expect(SKIP_OPTION_ID).toBe('skip');
  });

  it('无人值守：取推荐项；越界或无选项时回落首项 / 空', () => {
    expect(autoAnswerFor(q({ recommended: 1 }))).toEqual({ id: 'q1', selectedOptions: ['B'] });
    expect(autoAnswerFor(q({ recommended: 7 }))).toEqual({ id: 'q1', selectedOptions: ['A'] });
    expect(autoAnswerFor(q({ options: [] }))).toEqual({ id: 'q1', selectedOptions: [] });
  });
});

describe('omp 单值帧解析', () => {
  it('select：候选 label（含回退路径的 Other）', () => {
    expect(
      parseGenericQuestion({
        method: 'select',
        title: 'Which color do you prefer?',
        options: ['Red', 'Green', 'Blue', OTHER_OPTION],
      }),
    ).toEqual({
      method: 'select',
      title: 'Which color do you prefer?',
      options: ['Red', 'Green', 'Blue', OTHER_OPTION],
      optional: false,
    });
    expect(OTHER_OPTION).toBe('Other (type your own)');
  });

  it('select 无选项 → undefined（调用方记账后取消，不静默悬挂）', () => {
    expect(parseGenericQuestion({ method: 'select', title: 'x', options: [] })).toBeUndefined();
  });

  it('confirm / input / editor 出各自的卡信息', () => {
    expect(parseGenericQuestion({ method: 'confirm', title: 'Apply?', message: 'detail text' })).toEqual({
      method: 'confirm',
      title: 'Apply?',
      options: [],
      message: 'detail text',
      optional: false,
    });
    expect(parseGenericQuestion({ method: 'input', title: 'Name', placeholder: 'optional' })).toEqual({
      method: 'input',
      title: 'Name',
      options: [],
      placeholder: 'optional',
      optional: true,
    });
    expect(parseGenericQuestion({ method: 'editor', title: 'Edit', prefill: 'x' })).toEqual({
      method: 'editor',
      title: 'Edit',
      options: [],
      prefill: 'x',
      optional: false,
    });
  });

  it('placeholder 的 optional/skip 判定', () => {
    expect(isOptionalInput('Optional comment')).toBe(true);
    expect(isOptionalInput('press skip to dismiss')).toBe(true);
    expect(isOptionalInput('Type the path')).toBe(false);
    expect(isOptionalInput(undefined)).toBe(false);
  });

  it('未知方法 → undefined', () => {
    expect(parseGenericQuestion({ method: 'setWidget' })).toBeUndefined();
  });

  it('findSelectOtherOption：命中末尾常规与撞名消歧 Other，普通选项与审批返回 undefined', () => {
    expect(findSelectOtherOption(['A', 'B', OTHER_OPTION])).toBe(OTHER_OPTION);
    expect(findSelectOtherOption(['A', OTHER_OPTION, '✓ Done selecting'])).toBe(OTHER_OPTION);
    expect(findSelectOtherOption(['Other (type your own)', 'A', 'Other (type your own) (2)'])).toBe(
      'Other (type your own) (2)',
    );
    expect(findSelectOtherOption(['A', 'B'])).toBeUndefined();
    expect(findSelectOtherOption(['Approve', 'Deny'])).toBeUndefined();
  });

  it('askAnswerFor：过滤不在 question.options 内的非法 selectedOptions 字面量', () => {
    const q = {
      id: 'q1',
      question: 'Pick one',
      multi: true,
      options: [{ label: 'Alpha' }, { label: 'Beta' }],
    };
    expect(askAnswerFor(q, { options: ['Alpha', 'ForgedOption', 'Beta'] })).toEqual({
      id: 'q1',
      selectedOptions: ['Alpha', 'Beta'],
    });
    expect(
      askAnswerFor(
        { ...q, multi: false },
        { options: ['ForgedOnly'] },
      ),
    ).toEqual({
      id: 'q1',
      selectedOptions: [],
    });
  });
});
