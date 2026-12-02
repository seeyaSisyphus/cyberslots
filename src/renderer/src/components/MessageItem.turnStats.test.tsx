/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import { useChatStore } from '../store/chatStore';
import type { UnifiedMessage } from '../../../shared/types';

function turnEnd(outputDurationMs: number): UnifiedMessage {
  return {
    kind: 'turn_end',
    id: `te-${outputDurationMs}`,
    turnId: 1,
    stopReason: 'end_turn',
    createdAt: 12_000,
    durationMs: 12_000,
    apiDurationMs: 8_000,
    outputDurationMs,
    usage: { inputTokens: 1_200, outputTokens: 340 },
  };
}

describe('TurnStats · 桌面端纯输出速率', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useChatStore.setState({ settings: { language: 'zh' }, sessions: [], ui: {} } as never);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  async function render(msg: UnifiedMessage): Promise<void> {
    await act(async () => {
      root.render(<MessageItem msg={msg} sessionId="s-rate" />);
    });
  }

  it('优先使用输出区间，不用 API 或回合墙钟作分母', async () => {
    await render(turnEnd(4_000));
    const text = host.textContent ?? '';
    expect(text).toContain('↓ 340');
    expect(text).toContain('85.0 t/s');
    expect(text).toContain('12s');
  });

  it('outputDurationMs=0 时保留 token 与用时，但不回退墙钟显示速率', async () => {
    await render(turnEnd(0));
    const text = host.textContent ?? '';
    expect(text).toContain('↓ 340');
    expect(text).toContain('12s');
    expect(text).not.toContain('t/s');
  });

  it('outputDurationMs 与 apiDurationMs 均缺省时不回退墙钟 durationMs 冒算 t/s', async () => {
    await render({
      kind: 'turn_end',
      id: 'te-no-timing',
      turnId: 1,
      stopReason: 'end_turn',
      createdAt: 12_000,
      durationMs: 12_000,
      usage: { inputTokens: 1_200, outputTokens: 340 },
    });
    const text = host.textContent ?? '';
    expect(text).toContain('↓ 340');
    expect(text).toContain('12s');
    expect(text).not.toContain('t/s');
  });

  it('outputDurationMs 缺省而 apiDurationMs 在位时使用 apiDurationMs 计算 t/s', async () => {
    await render({
      kind: 'turn_end',
      id: 'te-api-only',
      turnId: 1,
      stopReason: 'end_turn',
      createdAt: 12_000,
      durationMs: 12_000,
      apiDurationMs: 4_000,
      usage: { inputTokens: 1_200, outputTokens: 340 },
    });
    const text = host.textContent ?? '';
    expect(text).toContain('85.0 t/s');
  });
});
