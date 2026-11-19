import { describe, expect, it } from 'vitest';

import type { ToolCardState } from '../lifecycle/toolCardRegistry';
import type { ElicitationField, ElicitationForm } from './antigravityElicitation';
import { elicitationAnswersOf, subagentViewOf, toolCardFrameOf } from './antigravityToolViews';

function state(patch: Partial<ToolCardState> = {}): ToolCardState {
  return {
    toolCallId: 'tool-1',
    status: 'in_progress',
    ...patch,
  } as ToolCardState;
}

function field(key: string, patch: Partial<ElicitationField> = {}): ElicitationField {
  return { key, title: key, options: [], multiSelect: false, number: false, ...patch };
}

describe('toolCardFrameOf', () => {
  it('全字段投影：turnId / toolCallId / 名称 / 类型 / 标题 / 状态 / 内容 / 位置', () => {
    const frame = toolCardFrameOf(
      state({
        toolName: 'run_command',
        toolKind: 'execute',
        title: 'ls',
        content: { text: 'x' },
        locations: ['/tmp/a'],
      }),
      7,
    );
    expect(frame).toMatchObject({
      turnId: 7,
      toolCallId: 'tool-1',
      toolName: 'run_command',
      toolKind: 'execute',
      title: 'ls',
      status: 'in_progress',
    });
    expect(frame.locations).toEqual(['/tmp/a']);
  });

  it('undefined 字段一律省略（下游按 key 存在与否判“本次是否更新”）', () => {
    const frame = toolCardFrameOf(state(), 3);
    expect('toolName' in frame).toBe(false);
    expect('toolKind' in frame).toBe(false);
    expect('title' in frame).toBe(false);
    expect('content' in frame).toBe(false);
    expect('locations' in frame).toBe(false);
    expect(frame.status).toBe('in_progress');
  });
});

describe('subagentViewOf', () => {
  it('只有 agentType：进行中仍带空 ids（与迁移前一致：ids 存在=可订阅，内容可能暂空）', () => {
    expect(subagentViewOf({ subagent_type: 'explore' }, {}, 'in_progress')).toEqual({
      agentType: 'explore',
      ids: [],
    });
  });

  it('进行中 + conversation_id：agentType 与 ids 都在', () => {
    expect(
      subagentViewOf({ type_name: 'builder' }, { rawOutput: { conversation_id: 'conv-9' } }, 'in_progress'),
    ).toEqual({ agentType: 'builder', ids: ['conv-9'], transcriptIds: ['conv-9'] });
  });

  it('pending 同样带 ids；completed 不带 ids 但保留 transcriptIds（终态不再订阅）', () => {
    expect(subagentViewOf({ role: 'reviewer' }, { rawOutput: { conversationId: 'c2' } }, 'pending')).toEqual({
      agentType: 'reviewer',
      ids: ['c2'],
      transcriptIds: ['c2'],
    });
    expect(subagentViewOf({ role: 'reviewer' }, { rawOutput: { conversationId: 'c2' } }, 'completed')).toEqual({
      agentType: 'reviewer',
      transcriptIds: ['c2'],
    });
  });

  it('真实 agy 回执正文也能提取 conversationId（不只是 rawOutput 对象）', () => {
    const id = 'b411d8e7-3b91-4cf0-a7ff-e0eb31dac841';
    const update = {
      content: [{
        type: 'content',
        content: { type: 'text', text: `Created the following subagent:\n{\n  "conversationId": "${id}"\n}` },
      }],
    };
    expect(subagentViewOf({ Role: 'Track 1 Auditor' }, update, 'completed')).toEqual({
      agentType: 'Track 1 Auditor',
      transcriptIds: [id],
    });
  });

  it('detached 回执只保留历史寻址，不给双端暴露不可实现的取消 id', () => {
    const id = 'b411d8e7-3b91-4cf0-a7ff-e0eb31dac841';
    expect(subagentViewOf(
      { Prompt: 'audit', Role: 'Auditor', TypeName: 'code-auditor' },
      { rawOutput: { conversationId: id } },
      'in_progress',
    )).toEqual({ agentType: 'Auditor', ids: [], transcriptIds: [id] });
  });

  it('三键名都认（subagent_type / type_name / role）；都没有返回 undefined', () => {
    expect(subagentViewOf({ role: 'r1' }, {}, 'completed')).toEqual({ agentType: 'r1' });
    expect(subagentViewOf({}, {}, 'completed')).toBeUndefined();
    expect(subagentViewOf(undefined, {}, undefined)).toBeUndefined();
    expect(subagentViewOf({}, {}, 'completed', { fallbackModel: 'gemini-4-argon' })).toBeUndefined();
  });

  it('模型字段：缺省或 inherit 标 inherited，显式传 Model 标 configured，已有 engine 权威值不退回推断', () => {
    expect(
      subagentViewOf(
        { Prompt: 'audit', Role: 'Auditor', TypeName: 'self' },
        {},
        'in_progress',
        { fallbackModel: 'gemini-4-hydrogen' },
      ),
    ).toEqual({
      agentType: 'Auditor',
      model: 'gemini-4-hydrogen',
      modelSource: 'inherited',
      ids: [],
    });

    expect(
      subagentViewOf(
        { Prompt: 'audit', Role: 'Auditor', TypeName: 'self', Model: 'inherit' },
        {},
        'in_progress',
        { fallbackModel: 'gemini-4-hydrogen' },
      ),
    ).toEqual({
      agentType: 'Auditor',
      model: 'gemini-4-hydrogen',
      modelSource: 'inherited',
      ids: [],
    });

    expect(
      subagentViewOf(
        { Prompt: 'quick scan', Role: 'Scanner', TypeName: 'research', Model: 'flash' },
        {},
        'in_progress',
        { fallbackModel: 'gemini-4-hydrogen' },
      ),
    ).toEqual({
      agentType: 'Scanner',
      model: 'flash',
      modelSource: 'configured',
      ids: [],
    });

    expect(
      subagentViewOf(
        { Prompt: 'quick scan', Role: 'Scanner', TypeName: 'research', Model: 'flash' },
        {},
        'completed',
        {
          fallbackModel: 'gemini-4-hydrogen',
          existingSubagent: {
            agentType: 'Scanner',
            model: 'gemini-3.8-flash-high',
            modelSource: 'engine',
            modelsUsed: ['gemini-3.8-flash-low', 'gemini-3.8-flash-high'],
          },
        },
      ),
    ).toEqual({
      agentType: 'Scanner',
      model: 'gemini-3.8-flash-high',
      modelSource: 'engine',
      modelsUsed: ['gemini-3.8-flash-low', 'gemini-3.8-flash-high'],
    });
  });
});

describe('elicitationAnswersOf', () => {
  const form: ElicitationForm = {
    title: 't',
    fields: [
      field('pick', { options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }] }),
      field('note'),
      field('tags', { multiSelect: true }),
      field('count', { number: true }),
    ],
  };

  it('只把已作答字段写进回包；未作答的 key 不出现', () => {
    const answers = elicitationAnswersOf({ id: 'elicitation-1', form }, (_id, index) =>
      index === 0 ? { selected: ['a'] } : undefined,
    );
    expect(answers).toEqual({ pick: 'a' });
    expect('note' in answers).toBe(false);
    expect('tags' in answers).toBe(false);
  });

  it('多选：selected 原样回喂数组；空数组按“未选”处理', () => {
    const answers = elicitationAnswersOf({ id: 'e2', form }, (_id, index) => {
      if (index === 2) return { selected: ['x', 'y'] };
      if (index === 3) return { selected: [], custom: '12' };
      return undefined;
    });
    expect(answers.tags).toEqual(['x', 'y']);
    // number 字段 + custom 文本 → 数值
    expect(answers.count).toBe(12);
  });

  it('custom 文本：无选项普通字段回文本、有伴生 otherKey 的字段路由到 otherKey，无 otherKey 的严格枚举/布尔字段不塞入 custom', () => {
    const customForm: ElicitationForm = {
      title: 't',
      fields: [
        field('free'),
        field('yesno', {
          options: [
            { optionId: 'true', name: 'Yes', kind: 'allow_once' },
            { optionId: 'false', name: 'No', kind: 'reject_once' },
          ],
        }),
        field('q1', {
          otherKey: 'q1_other',
          options: [{ optionId: 'A', name: 'A', kind: 'allow_once' }],
        }),
      ],
    };
    const answers = elicitationAnswersOf({ id: 'e3', form: customForm }, (_id, index) => {
      if (index === 0) return { selected: [], custom: 'hello' };
      if (index === 1) return { selected: ['false'], custom: 'ignored-free-text' };
      return { selected: [], custom: 'custom-via-other' };
    });
    expect(answers.free).toBe('hello');
    expect(answers.yesno).toBe(false);
    expect(answers.q1_other).toBe('custom-via-other');
    expect('q1' in answers).toBe(false);
  });

  it('跳过的字段（skip）沿用迁移前语义：选项值原样回喂', () => {
    const skipForm: ElicitationForm = {
      title: 't',
      fields: [field('pick', { options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }] })],
    };
    const answers = elicitationAnswersOf({ id: 'e4', form: skipForm }, () => ({ selected: ['skip'] }));
    expect(answers.pick).toBe('skip');
  });

  it('★ multiSelect 附带自由文本 note：有伴生 otherKey 或无枚举约束时保留自由文本，无 otherKey 的严格枚举数组不混入非法枚举值', () => {
    const multiForm: ElicitationForm = {
      title: 't',
      fields: [
        field('tags', {
          multiSelect: true,
          options: [],
        }),
        field('strictTags', {
          multiSelect: true,
          options: [
            { optionId: 'a', name: 'A', kind: 'allow_once' },
            { optionId: 'b', name: 'B', kind: 'allow_once' },
          ],
        }),
      ],
    };
    const answers = elicitationAnswersOf({ id: 'e5', form: multiForm }, (_id, index) =>
      index === 0
        ? { selected: ['a'], custom: '  extra tag  ' }
        : { selected: ['a'], custom: '  not-in-enum  ' },
    );
    expect(answers.tags).toEqual(['a', '  extra tag  ']);
    expect(answers.strictTags).toEqual(['a']);
    const onlyCustom = elicitationAnswersOf({ id: 'e6', form: multiForm }, (_id, index) =>
      index === 0 ? { selected: [], custom: 'custom-only' } : undefined,
    );
    expect(onlyCustom.tags).toEqual(['custom-only']);
  });

  it('★ 折叠伴生 otherKey：选选项不回填 other、填自由文本路由到 otherKey、跳过不写 skip', () => {
    const q1 = field('q1', {
      otherKey: 'q1_other',
      options: [
        { optionId: '1', name: 'Opt 1', kind: 'allow_once' },
        { optionId: '2', name: 'Opt 2', kind: 'allow_once' },
      ],
    });
    const q2 = field('q2', {
      otherKey: 'q2_other',
      multiSelect: true,
      options: [
        { optionId: '1', name: 'A', kind: 'allow_once' },
        { optionId: '2', name: 'B', kind: 'allow_once' },
      ],
    });
    const q3Standalone = field('q3_other');
    const foldedForm: ElicitationForm = { title: 't', fields: [q1, q2, q3Standalone] };

    const picked = elicitationAnswersOf({ id: 'eq1', form: foldedForm }, (_id, index) => {
      if (index === 0) return { selected: ['1'] };
      if (index === 1) return { selected: ['skip'] };
      return { selected: [], custom: 'free text' };
    });
    expect(picked).toEqual({ q1: '1', q3_other: 'free text' });
    expect('q1_other' in picked).toBe(false);
    expect('q2' in picked).toBe(false);
    expect('q2_other' in picked).toBe(false);

    const customOnly = elicitationAnswersOf({ id: 'eq2', form: { title: 't', fields: [q1] } }, () => ({
      selected: [],
      custom: '  my custom answer  ',
    }));
    expect(customOnly).toEqual({ q1_other: '  my custom answer  ' });
    expect('q1' in customOnly).toBe(false);

    const multiWithNote = elicitationAnswersOf({ id: 'eq3', form: { title: 't', fields: [q2] } }, () => ({
      selected: ['1', '2'],
      custom: 'extra note',
    }));
    expect(multiWithNote).toEqual({ q2: ['1', '2'], q2_other: 'extra note' });
  });
});
