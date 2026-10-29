import { describe, expect, it } from 'vitest';
import type { RaceContextSnapshot } from '@shared/raceContext';
import { textRaceHandover, nativeRaceHandover } from './raceHistoryInjector';

const snapshot: RaceContextSnapshot = {
  version: 1, raceId: 'r', mode: 'conversation', turns: 1, seedCount: 2, createdAt: 1,
  messages: [
    { kind: 'user', id: 'u', text: 'question', turnId: 1, createdAt: 1 },
    { kind: 'text', id: 'a', text: 'answer', turnId: 1, streaming: false, createdAt: 2 },
  ],
};

describe('raceHistoryInjector · 交接计划', () => {
  it('文本档复用 historySeed，消息与 seedCount 保持冻结，携带真实回执', () => {
    const out = textRaceHandover(snapshot, 128_000);
    expect(out.handover.channel).toBe('text');
    expect(out.messages).toBe(snapshot.messages);
    expect(out.receipt).toMatchObject({ channel: 'text', turns: 1, seedCount: 2, droppedTurns: 0, truncated: false, pending: true });
    expect(out.receipt.chars).toBeGreaterThan(0);
    if (out.handover.channel === 'text') expect(out.handover.seed).toContain('question');
  });

  it('文件级成功写 engineSessionId；失败回落文本；协议级只落待注入', () => {
    const file = nativeRaceHandover(snapshot, 'codex', 'm', '/work', 128_000, undefined, () => ({
      engineSessionId: 'engine-1', chars: 99,
      stats: { turns: 1, toolCalls: 0, images: 0, imagesSkipped: 0, skipped: { thinking: 0, turnEnd: 0, system: 0 } },
    }));
    expect(file.handover).toEqual({ channel: 'native-file', engineSessionId: 'engine-1' });
    expect(file.receipt.channel).toBe('native');
    expect(file.receipt.turns).toBe(1);

    const fallback = nativeRaceHandover(snapshot, 'codex', 'm', '/work', undefined, undefined, () => undefined);
    expect(fallback.handover.channel).toBe('text');

    const pending = nativeRaceHandover(snapshot, 'opencode', 'm', '/work', 128_000, undefined, () => {
      throw new Error('protocol codec must not encode');
    });
    expect(pending.handover).toEqual({ channel: 'native-pending' });
    expect(pending.receipt.pending).toBe(true);
  });

  it('空模型不回写原生会话文件，文件级回执采用 codec 实际轮数', () => {
    const empty = nativeRaceHandover(snapshot, 'codex', '', '/work', 128_000, undefined, () => {
      throw new Error('empty model must not encode');
    });
    expect(empty.handover.channel).toBe('text');
    const file = nativeRaceHandover(snapshot, 'codex', 'm', '/work', 128_000, undefined, () => ({
      engineSessionId: 'engine-1', chars: 99,
      stats: { turns: 0, toolCalls: 0, images: 0, imagesSkipped: 0, skipped: { thinking: 1, turnEnd: 0, system: 1 } },
    }));
    expect(file.receipt.turns).toBe(0);
  });

  it('文本视觉桥只登记成功转写，命中视觉桥时不再走原生编码', () => {
    const images = new Map([
      ['ok.png', { ok: true, text: 'image description' }],
      ['bad.png', { ok: false, error: 'unreadable' }],
    ]);
    const imageSnapshot: RaceContextSnapshot = {
      ...snapshot,
      messages: [
        { kind: 'user', id: 'u', text: 'question', turnId: 1, attachments: ['ok.png', 'bad.png'], createdAt: 1 },
        snapshot.messages[1]!,
      ],
    };
    const out = textRaceHandover(imageSnapshot, 128_000, images);
    expect(out.textedImages).toEqual(['ok.png']);
    if (out.handover.channel === 'text') expect(out.handover.seed).toContain('image description');
    const bridged = nativeRaceHandover(imageSnapshot, 'codex', 'm', '/work', 128_000, undefined, () => {
      throw new Error('vision-bridged history must not use native encoding');
    }, true, images);
    expect(bridged.handover.channel).toBe('text');
    expect(bridged.textedImages).toEqual(['ok.png']);
  });

  it('被预算省略轮次的图片不提前登记已转写，留给首条任务补注', () => {
    const recent = [2, 3, 4, 5, 6, 7, 8, 9].flatMap((turnId): RaceContextSnapshot['messages'] => [
      { kind: 'user', id: `new-${turnId}`, text: 'new question', turnId, createdAt: turnId * 10 },
      { kind: 'text', id: `new-a-${turnId}`, text: 'x'.repeat(30_000), turnId, streaming: false, createdAt: turnId * 10 + 1 },
    ]);
    const large: RaceContextSnapshot = {
      ...snapshot,
      turns: 9,
      seedCount: 18,
      messages: [
        { kind: 'user', id: 'old', text: 'old image', turnId: 1, attachments: ['old.png'], createdAt: 1 },
        { kind: 'text', id: 'old-a', text: 'old answer', turnId: 1, streaming: false, createdAt: 2 },
        ...recent,
      ],
    };
    const out = textRaceHandover(large, 1, new Map([['old.png', { ok: true, text: 'unique-old-image-description' }]]));
    expect(out.receipt.droppedTurns).toBeGreaterThan(0);
    expect(out.textedImages).not.toContain('old.png');
  });
});
