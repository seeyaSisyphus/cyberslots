// @vitest-environment jsdom
/**
 * 手机会话用量抽屉：合并行「≥」下限（costPartial）必须上屏。
 */

import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PublicSettings, RemoteMessage, SessionUsageCost } from '../rpc/protocol';
import { SessionUsageSheet } from './SessionUsageSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const messages: RemoteMessage[] = [
  { kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1000 },
  {
    kind: 'turn_end',
    id: 'te1',
    turnId: 1,
    stopReason: 'stop',
    usage: { inputTokens: 150, outputTokens: 15 },
    createdAt: 2000,
  },
];

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({
    settings: { language: 'zh', displayCurrency: 'usd', cnyRate: 7.2 } as unknown as PublicSettings,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('SessionUsageSheet 合并行下限', () => {
  it('costPartial 行显示「≥」而不是确定金额', async () => {
    const cost: SessionUsageCost = {
      costUsd: 1.5,
      costPartial: false,
      byModel: [{ model: 'mixed-model', costUsd: 1.5, input: 100, output: 10, cached: 0, costPartial: true }],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };
    vi.spyOn(client, 'call').mockResolvedValue(cost);

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionUsageSheet open={true} onClose={vi.fn()} sessionId="s1" messages={messages} />);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(host.textContent).toContain('mixed-model');
    expect(host.textContent).toContain('≥');
    await act(async () => root.unmount());
    host.remove();
  });
});
