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
    ).toEqual({ agentType: 'builder', ids: ['conv-9'] });
  });

  it('pending 同样带 ids；completed 不带（终态不再订阅）', () => {
    expect(subagentViewOf({ role: 'reviewer' }, { rawOutput: { conversationId: 'c2' } }, 'pending')).toEqual({
      agentType: 'reviewer',
      ids: ['c2'],
    });
    expect(subagentViewOf({ role: 'reviewer' }, { rawOutput: { conversationId: 'c2' } }, 'completed')).toEqual({
      agentType: 'reviewer',
    });
  });

  it('三键名都认（subagent_type / type_name / role）；都没有返回 undefined', () => {
    expect(subagentViewOf({ role: 'r1' }, {}, 'completed')).toEqual({ agentType: 'r1' });
    expect(subagentViewOf({}, {}, 'completed')).toBeUndefined();
    expect(subagentViewOf(undefined, {}, undefined)).toBeUndefined();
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

  it('custom 文本优先于选项：普通字段回文本、布尔样式字段回 true/false', () => {
    const customForm: ElicitationForm = {
      title: 't',
      fields: [field('free'), field('yesno', { options: [
        { optionId: 'true', name: 'Yes', kind: 'allow_once' },
        { optionId: 'false', name: 'No', kind: 'reject_once' },
      ] })],
    };
    const answers = elicitationAnswersOf({ id: 'e3', form: customForm }, (_id, index) =>
      index === 0 ? { selected: [], custom: 'hello' } : { selected: [], custom: 'no' },
    );
    expect(answers.free).toBe('hello');
    expect(answers.yesno).toBe(false);
  });

  it('跳过的字段（skip）沿用迁移前语义：选项值原样回喂', () => {
    const skipForm: ElicitationForm = {
      title: 't',
      fields: [field('pick', { options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }] })],
    };
    const answers = elicitationAnswersOf({ id: 'e4', form: skipForm }, () => ({ selected: ['a'] }));
    expect(answers.pick).toBe('a');
  });
});
