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

import { buildElicitationStep, type ElicitationForm } from './antigravityElicitation';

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
    expect(step.event.title).toBe('选模式');
    expect(step.event.canBack).toBe(false);
    expect(step.options.map((option) => option.optionId)).toEqual(['fast', 'safe', 'skip']);
    expect(step.options.at(-1)?.kind).toBe('reject_once');
    // 未声明时值必须是 undefined（multiSelect 键恒在但值为 undefined，与迁移前逐字一致；
    // prefill / body 走的是展开，键不存在）。
    expect(step.event.multiSelect).toBeUndefined();
    expect('prefill' in step.event).toBe(false);
    expect('body' in step.event).toBe(false);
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
    expect(first.kind === 'field' && first.event.title).toBe('(1/2) 第一问');
    expect(second.kind === 'field' && second.event.title).toBe('(2/2) 第二问');
    expect(second.kind === 'field' && second.event.canBack).toBe(true);
  });

  it('body = 表单说明 + 字段说明（空段不占行）', () => {
    const withBody = form({ body: '整单说明' });
    withBody.fields[0]!.description = '字段说明';
    const step = buildElicitationStep({ flowId: 'f1', form: withBody, index: 0, turnId: 1 });
    expect(step.kind === 'field' && step.event.body).toBe('整单说明\n\n字段说明');

    const onlyFieldDescription = form();
    onlyFieldDescription.fields[0]!.description = '只有字段说明';
    const second = buildElicitationStep({ flowId: 'f1', form: onlyFieldDescription, index: 0, turnId: 1 });
    expect(second.kind === 'field' && second.event.body).toBe('只有字段说明');
  });

  it('multiSelect / prefill 按字段声明透传（multi 也回给调用方入 registry）', () => {
    const multi = form();
    multi.fields[0]!.multiSelect = true;
    multi.fields[0]!.prefill = '预设值';
    const step = buildElicitationStep({ flowId: 'f1', form: multi, index: 0, turnId: 1 });
    expect(step.kind).toBe('field');
    if (step.kind !== 'field') return;
    expect(step.multi).toBe(true);
    expect(step.event.multiSelect).toBe(true);
    expect(step.event.prefill).toBe('预设值');
  });
});
