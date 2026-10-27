/**
 * nativeShared 回归锚点 —— 五个 codec 共用的 `answeredLabel` / `toolResultBody`。
 *
 * 契约 203「一个函数有几个出口就几条用例」：
 *   answeredLabel 4 个出口（未回答 / 已取消 / 命中 / 未命中）；
 *   toolResultBody 5 个出口（仅 text / 仅 patch / text===patch / text+patch 不同 / 空）。
 *
 * 这些用例直接对着共享实现断言 —— 任何一处分支被改坏（删「已取消」、把
 * `patch !== text` 改成 `patch !== ''`、去掉 trim 等）都必须立刻红。
 */

import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { answeredLabel, toolResultBody } from './nativeShared';
import { subagentResultBody } from './subagentCard';

type ToolCallMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;

const toolCall = (content?: ToolCallMsg['content']): ToolCallMsg => ({
  kind: 'tool_call',
  id: 'm1',
  turnId: 1,
  toolCallId: 'tc1',
  title: 'tool',
  toolKind: 'other',
  status: 'completed',
  createdAt: 0,
  ...(content === undefined ? {} : { content }),
});

const OPTIONS = [
  { optionId: 'allow', name: '允许' },
  { optionId: 'reject', name: '拒绝' },
];

describe('answeredLabel', () => {
  it('id 缺省（含空串）→ 未回答', () => {
    expect(answeredLabel(OPTIONS)).toBe('未回答');
    expect(answeredLabel(OPTIONS, undefined)).toBe('未回答');
    expect(answeredLabel(OPTIONS, '')).toBe('未回答');
  });

  it('__cancelled__ → 未回答（已取消）', () => {
    expect(answeredLabel(OPTIONS, '__cancelled__')).toBe('未回答（已取消）');
  });

  it('命中选项 → 选项名', () => {
    expect(answeredLabel(OPTIONS, 'allow')).toBe('允许');
    expect(answeredLabel(OPTIONS, 'reject')).toBe('拒绝');
  });

  it('未命中 → 原 id（空选项表同样兜底）', () => {
    expect(answeredLabel(OPTIONS, 'other-id')).toBe('other-id');
    expect(answeredLabel([], 'other-id')).toBe('other-id');
  });
});

describe('toolResultBody', () => {
  it('仅 text → trim 后原样', () => {
    expect(toolResultBody(toolCall({ text: '  hello  ' }))).toBe('hello');
  });

  it('仅 patch → patch 原样', () => {
    expect(toolResultBody(toolCall({ patch: 'diff --git a/x b/x' }))).toBe('diff --git a/x b/x');
  });

  it('text === patch（trim 后同值）→ 只保留一份', () => {
    expect(toolResultBody(toolCall({ text: '  same  ', patch: 'same' }))).toBe('same');
  });

  it('text 与 patch 不同 → 空行并列（text 在前）', () => {
    expect(toolResultBody(toolCall({ text: 'edited', patch: 'diff --git a/x b/x' }))).toBe(
      'edited\n\ndiff --git a/x b/x',
    );
  });

  it('两者都缺 / 都是空白 → 空串（调用方给占位）', () => {
    expect(toolResultBody(toolCall())).toBe('');
    expect(toolResultBody(toolCall({ text: '   ', patch: '  ' }))).toBe('');
  });
});


describe('subagentResultBody 委托单一真源（契约 202）', () => {
  it.each([
    ['仅 text', { text: '  hello  ' }],
    ['仅 patch', { patch: 'diff --git a/x b/x' }],
    ['text===patch', { text: 'same', patch: 'same' }],
    ['text+patch', { text: 'edited', patch: 'diff --git a/x b/x' }],
    ['空', {}],
  ] as const)('与 toolResultBody 逐字一致：%s', (_label, content) => {
    expect(subagentResultBody(toolCall(content))).toBe(toolResultBody(toolCall(content)));
  });
});
