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

  it('含图历史不再有视觉桥否决：文本档渲染附件路径，有 codec + full 档走原生编码', () => {
    const imageSnapshot: RaceContextSnapshot = {
      ...snapshot,
      messages: [
        { kind: 'user', id: 'u', text: 'question', turnId: 1, attachments: ['ok.png', 'bad.png'], createdAt: 1 },
        snapshot.messages[1]!,
      ],
    };
    const text = textRaceHandover(imageSnapshot, 128_000);
    if (text.handover.channel === 'text') {
      expect(text.handover.seed).toContain('附件: ok.png, bad.png');
      expect(text.handover.seed).not.toContain('已由视觉模型转写');
    }
    // 把「命中视觉桥就禁止原生编码」的短路加回 → 这里会回落 text，断言红。
    const native = nativeRaceHandover(imageSnapshot, 'codex', 'm', '/work', 128_000, undefined, () => ({
      engineSessionId: 'engine-1',
      chars: 99,
      stats: { turns: 1, toolCalls: 0, images: 2, imagesSkipped: 0, skipped: { thinking: 0, turnEnd: 0, system: 0 } },
    }));
    expect(native.handover).toEqual({ channel: 'native-file', engineSessionId: 'engine-1' });
  });

  it('★ 原生估算 > 窗口：无超窗压缩能力的引擎（如 dsh/codex）回落 fitted 文本种子，omp 仍走原生', () => {
    const bigSnapshot: RaceContextSnapshot = {
      ...snapshot,
      messages: [
        { kind: 'user', id: 'u', text: 'question', turnId: 1, createdAt: 1 },
        {
          kind: 'tool_call',
          id: 'tc1',
          turnId: 1,
          toolCallId: 'call_big',
          title: 'big.ts',
          toolKind: 'read',
          status: 'completed',
          content: { text: 'x'.repeat(500_000) },
          createdAt: 2,
        },
        { kind: 'text', id: 'a', text: 'answer', turnId: 1, streaming: false, createdAt: 3 },
      ],
    };

    const nonCompactable = nativeRaceHandover(bigSnapshot, 'dsh', 'm', '/work', 50_000, undefined, () => ({
      engineSessionId: 'should-not-encode',
      chars: 99,
      stats: { turns: 1, toolCalls: 1, images: 0, imagesSkipped: 0, skipped: { thinking: 0, turnEnd: 0, system: 0 } },
    }));
    expect(nonCompactable.handover.channel).toBe('text');

    const ompRes = nativeRaceHandover(bigSnapshot, 'omp', 'm', '/work', 50_000, undefined, () => ({
      engineSessionId: 'omp-native',
      chars: 500_000,
      stats: { turns: 1, toolCalls: 1, images: 0, imagesSkipped: 0, skipped: { thinking: 0, turnEnd: 0, system: 0 } },
    }));
    expect(ompRes.handover).toEqual({ channel: 'native-file', engineSessionId: 'omp-native' });
  });
});
