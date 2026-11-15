// @vitest-environment jsdom
// 需要 jsdom：chatStore 依赖链（logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { EngineEvent, UnifiedMessage } from '@shared/types';

import { foldMessages as foldMessage } from '@shared/messageFold';

const textDelta = (text: string, turnId = 1): Extract<EngineEvent, { type: 'text.delta' }> => ({
  type: 'text.delta',
  turnId,
  text,
});

const thinkDelta = (text: string, turnId = 1): Extract<EngineEvent, { type: 'thinking.delta' }> => ({
  type: 'thinking.delta',
  turnId,
  text,
});

const askCard = (over: Partial<Extract<UnifiedMessage, { kind: 'ask_user' }>> = {}): UnifiedMessage => ({
  kind: 'ask_user',
  id: 'q',
  turnId: 1,
  requestId: 'r',
  question: 'Q?',
  options: [],
  createdAt: 0,
  ...over,
});

describe('foldMessage question preamble ordering', () => {
  it('inserts a late text delta before an unanswered question card', () => {
    const messages: UnifiedMessage[] = [askCard()];

    const next = foldMessage(messages, textDelta('正文先说：'));

    expect(next.map((m) => m.kind)).toEqual(['text', 'ask_user']);
    expect(next[0]?.kind === 'text' && next[0].text).toBe('正文先说：');
  });

  it('merges consecutive late text deltas into the segment before the card', () => {
    const first = foldMessage([askCard()], textDelta('正文'));
    const second = foldMessage(first, textDelta('继续'));

    expect(second.map((m) => m.kind)).toEqual(['text', 'ask_user']);
    expect(second[0]?.kind === 'text' && second[0].text).toBe('正文继续');
  });

  it('also hoists late thinking deltas', () => {
    const next = foldMessage([askCard()], thinkDelta('推理收尾'));

    expect(next.map((m) => m.kind)).toEqual(['thinking', 'ask_user']);
  });

  it('keeps post-answer text after an answered question card', () => {
    const messages: UnifiedMessage[] = [askCard({ answeredOptionId: 'yes', resolvedAt: 1 })];
    const next = foldMessage(messages, textDelta('回答后的续写'));

    expect(next.map((m) => m.kind)).toEqual(['ask_user', 'text']);
  });

  describe('foldMessage turn.started backfill', () => {
    it('回填主进程 user.echo（turnId=0）到真实回合号', () => {
      const messages: UnifiedMessage[] = [
        { kind: 'user', id: 'echo-1', turnId: 0, text: '手机提问', createdAt: 1 },
      ];
      const next = foldMessage(messages, { type: 'turn.started', turnId: 7 }, { dispatchOwner: { messageId: 'echo-1', origin: 'user' } });
      expect(next[0]).toMatchObject({ kind: 'user', turnId: 7 });
    });

    it('仍回填乐观写入的 turnId=-1 用户气泡', () => {
      const messages: UnifiedMessage[] = [
        { kind: 'user', id: 'local-1', turnId: -1, text: '本地提问', createdAt: 1 },
      ];
      const next = foldMessage(messages, { type: 'turn.started', turnId: 8 }, { dispatchOwner: { messageId: 'local-1', origin: 'user' } });
      expect(next[0]).toMatchObject({ kind: 'user', turnId: 8 });
    });
  });
});
