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

import { answeredLabel, toolResultBody, userMessageTextWithSelections } from './nativeShared';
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

describe('userMessageTextWithSelections（原生 codec 选区/纯批注合流）', () => {
  const ann = {
    id: 'a1',
    kind: 'annotation' as const,
    instruction: '把提交按钮改成品牌金',
    selector: '#submit',
    url: 'http://localhost:5173',
  };

  it('无 selections 时原样返回 text', () => {
    expect(userMessageTextWithSelections({ text: '普通提问' })).toBe('普通提问');
  });

  it('纯批注空正文（text === ""）→ 还原完整序列化信封（切引擎不丢指令）', () => {
    const out = userMessageTextWithSelections({ text: '', selections: [ann] });
    expect(out).toContain('<browser-annotation>');
    expect(out).toContain('Request: 把提交按钮改成品牌金');
    expect(out).toContain('Target: #submit');
  });

  it('非空正文 + selections → 信封前置且对历史已前置正文幂等不重复', () => {
    const first = userMessageTextWithSelections({ text: '请按批注改', selections: [ann] });
    expect(first).toContain('Request: 把提交按钮改成品牌金');
    expect(first.endsWith('请按批注改')).toBe(true);
    // 已前置过信封的历史消息再次经 codec 处理不得翻倍
    expect(userMessageTextWithSelections({ text: first, selections: [ann] })).toBe(first);
  });

  it('展开用户消息中的 ⟦SL:id⟧ 胶囊并剥除孤立标记，且补全无标记关联对话标签', () => {
    const out = userMessageTextWithSelections({
      text: 'Compare ⟦SL:l1⟧ and ⟦SL:orphan⟧',
      sessionLinks: [{ id: 'l1', targetSessionId: 's-auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' }],
    });
    expect(out).toBe('Compare [📖 Auth] and');
    expect(out).not.toContain('⟦SL:');

    const metaOnly = userMessageTextWithSelections({
      text: 'Review this',
      sessionLinks: [{ id: 'l2', targetSessionId: 's-pay', targetTitle: 'Payments', mode: 'read', readScope: 'recent_3' }],
    });
    expect(metaOnly).toBe('📖 Payments Review this');
  });
});
