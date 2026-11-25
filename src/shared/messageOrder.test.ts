import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from './types';
import { hoistLateQuestionPreamble, pendingQuestionInsertIndex } from './messageOrder';

function msg(partial: Partial<UnifiedMessage> & { kind: UnifiedMessage['kind']; id?: string }): UnifiedMessage {
  const id = partial.id ?? 'm';
  if (partial.kind === 'ask_user') {
    return {
      id,
      turnId: 1,
      requestId: 'q',
      question: 'Q?',
      options: [],
      createdAt: 0,
      ...partial,
    } as UnifiedMessage;
  }
  if (partial.kind === 'text') {
    return { id, turnId: 1, text: 'text', streaming: false, createdAt: 0, ...partial } as UnifiedMessage;
  }
  if (partial.kind === 'thinking') {
    return { id, turnId: 1, text: 'think', streaming: false, createdAt: 0, ...partial } as UnifiedMessage;
  }
  return { id, turnId: 1, createdAt: 0, ...partial } as UnifiedMessage;
}

const text = (over: Partial<Extract<UnifiedMessage, { kind: 'text' }>> = {}): UnifiedMessage =>
  msg({ kind: 'text', ...over });
const think = (over: Partial<Extract<UnifiedMessage, { kind: 'thinking' }>> = {}): UnifiedMessage =>
  msg({ kind: 'thinking', ...over });
const ask = (over: Partial<Extract<UnifiedMessage, { kind: 'ask_user' }>> = {}): UnifiedMessage =>
  msg({ kind: 'ask_user', ...over });
const tool = (over: Partial<Extract<UnifiedMessage, { kind: 'tool_call' }>> = {}): UnifiedMessage =>
  msg({ kind: 'tool_call', ...over });

describe('pendingQuestionInsertIndex', () => {
  it('targets the first unanswered same-turn question card', () => {
    const messages = [text(), tool(), ask({ id: 'q1', answeredOptionId: 'skip' }), ask({ id: 'q2' })];
    expect(pendingQuestionInsertIndex(messages, 1)).toBe(3);
  });

  it('ignores answered cards, background questions, non-blocking cards, and other turns', () => {
    expect(pendingQuestionInsertIndex([ask({ answeredOptionId: 'a' })], 1)).toBe(-1);
    expect(pendingQuestionInsertIndex([ask({ background: true })], 1)).toBe(-1);
    expect(pendingQuestionInsertIndex([ask({ blocking: false })], 1)).toBe(-1);
    expect(pendingQuestionInsertIndex([ask({})], 2)).toBe(-1);
    expect(pendingQuestionInsertIndex([text()], 1)).toBe(-1);
  });
});

describe('hoistLateQuestionPreamble', () => {
  it('moves text that arrived before the answer in front of the question card', () => {
    const messages = [
      tool(),
      ask({ id: 'q', createdAt: 100, resolvedAt: 900 }),
      text({ id: 'p', createdAt: 101 }),
    ];
    const next = hoistLateQuestionPreamble(messages);

    expect(next.map((m) => m.id)).toEqual([messages[0]!.id, 'p', 'q']);
  });

  it('also moves a contiguous late thinking segment', () => {
    const messages = [
      ask({ id: 'q', createdAt: 100, resolvedAt: 900 }),
      text({ id: 'p1', createdAt: 101 }),
      think({ id: 'p2', createdAt: 102 }),
    ];
    const next = hoistLateQuestionPreamble(messages);

    expect(next.map((m) => m.id)).toEqual(['p1', 'p2', 'q']);
  });

  it('keeps post-answer continuation and background question continuation after the question card', () => {
    const messages = [
      ask({ id: 'q', createdAt: 100, resolvedAt: 200 }),
      text({ id: 'after', createdAt: 201 }),
    ];
    expect(hoistLateQuestionPreamble(messages)).toBe(messages);

    const bgMessages = [
      ask({ id: 'q-bg', background: true, createdAt: 100, resolvedAt: 900 }),
      text({ id: 'during-bg', createdAt: 150 }),
    ];
    expect(hoistLateQuestionPreamble(bgMessages)).toBe(bgMessages);

    const nonBlockingMessages = [
      ask({ id: 'q-nb', blocking: false, createdAt: 100, resolvedAt: 900 }),
      text({ id: 'during-nb', createdAt: 150 }),
    ];
    expect(hoistLateQuestionPreamble(nonBlockingMessages)).toBe(nonBlockingMessages);
  });

  it('stops the contiguous scan at another message kind', () => {
    const messages = [
      ask({ id: 'q', createdAt: 100, resolvedAt: 900 }),
      tool({ id: 't', createdAt: 150 }),
      text({ id: 'late', createdAt: 160 }),
    ];

    expect(hoistLateQuestionPreamble(messages)).toBe(messages);
  });

  it('returns the same reference when nothing needs repair', () => {
    const messages = [text(), ask({ answeredOptionId: 'a' })];
    expect(hoistLateQuestionPreamble(messages)).toBe(messages);
  });
});
