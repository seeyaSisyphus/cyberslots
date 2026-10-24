// @vitest-environment jsdom
/**
 * 会话用量明细卡：合并行的「≥」下限与「—」未知价必须仍可达。
 *
 * 合并会把多来源并成 1 行 —— 若明细门仍只看 `length > 1 || unpriced`，
 * 单行 `costPartial` 的 `≥` 分支永远不可达（死代码）。本文件钉住门已含 costPartial。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionUsageCost, UnifiedMessage } from '../../../shared/types';
import { useChatStore } from '../store/chatStore';
import { SessionUsageChip } from './SessionUsageChip';

const SID = 's-costpartial';

const COST: SessionUsageCost = {
  costUsd: 1.5,
  costPartial: false,
  byModel: [{ model: 'mixed-model', costUsd: 1.5, input: 100, output: 10, cached: 0, costPartial: true }],
  ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0 },
  race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
};

let host: HTMLDivElement;
let root: Root;

function messages(): UnifiedMessage[] {
  return [
    {
      kind: 'turn_end',
      id: 'te',
      turnId: 1,
      stopReason: 'end_turn',
      usage: { inputTokens: 150, outputTokens: 15 },
      createdAt: Date.now(),
    },
  ] as UnifiedMessage[];
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useChatStore.setState({
    settings: { language: 'zh', displayCurrency: 'usd', cnyRate: 7.2 },
    sessions: [{ id: SID, createdAt: 0 }],
    ui: { [SID]: { messages: messages(), hydrated: true } },
  } as never);
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    sessionUsageCost: vi.fn(async () => COST),
    turnUsageCosts: vi.fn(async () => []),
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  });
}

describe('SessionUsageChip 合并行下限', () => {
  it('单行 costPartial 仍展开明细并显示「≥」（门已含 costPartial）', async () => {
    await act(async () => root.render(<SessionUsageChip sessionId={SID} />));
    await flush();
    const chip = host.querySelector('button');
    expect(chip).not.toBeNull();
    await act(async () => chip!.click());
    await flush();
    const text = `${document.body.textContent ?? ''} ${[...document.body.querySelectorAll('[aria-label]')]
      .map((e) => e.getAttribute('aria-label') ?? '')
      .join(' ')}`;
    expect(text).toContain('mixed-model');
    expect(text).toContain('≥');
  });
});
