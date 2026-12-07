// @vitest-environment jsdom
/**
 * SessionUsageChip 缓存生命周期回归锚点：
 *  - 同一会话的流式 text.delta 与无关 store 变更不重跑 summarizeMessages；
 *  - 实例级 ref 随会话切换/卸载释放：重挂载同 sessionId 遇到同长度同 id 的新消息数组时，
 *    必须消费新引用（若是旧模块级 Map，会命中残留在模块缓存里的旧数组引用）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import * as usageSummary from '@shared/usageSummary';
import { useChatStore } from '../store/chatStore';
import { SessionUsageChip } from './SessionUsageChip';

let host: HTMLDivElement;
let root: Root;
const INITIAL_STORE = useChatStore.getState();

function turnEndMsg(tokens: number): UnifiedMessage {
  return {
    kind: 'turn_end',
    id: `te-${tokens}`,
    turnId: 1,
    stopReason: 'end_turn',
    usage: { inputTokens: tokens, outputTokens: 10 },
    createdAt: 100,
  } as UnifiedMessage;
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    sessionUsageCost: vi.fn(async () => null),
    turnUsageCosts: vi.fn(async () => []),
  };
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useChatStore.setState(INITIAL_STORE, true);
  delete (window as unknown as { cyberslots?: unknown }).cyberslots;
  vi.restoreAllMocks();
});

describe('SessionUsageChip · 实例级缓存随会话切换释放', () => {
  it('流式增量与无关 store 更新不重算 summarizeMessages；卸载重挂载释放旧数组引用（不命中旧模块缓存）', async () => {
    const summarizeSpy = vi.spyOn(usageSummary, 'summarizeMessages');
    const sharedTurnEnd = turnEndMsg(1200);
    const s1Msgs: UnifiedMessage[] = [
      { kind: 'text', id: 't1', turnId: 1, text: 'before-unmount', streaming: true, createdAt: 10 },
      sharedTurnEnd,
    ];
    useChatStore.setState({
      settings: { language: 'zh', displayCurrency: 'usd', cnyRate: 7.2 },
      sidebarCollapsed: false,
      sessions: [
        { id: 's-a', createdAt: 0 },
        { id: 's-b', createdAt: 0 },
      ],
      ui: {
        's-a': { messages: s1Msgs, hydrated: true },
        's-b': { messages: [turnEndMsg(500)], hydrated: true },
      },
    } as never);

    await act(async () => root.render(<SessionUsageChip key="s-a" sessionId="s-a" />));
    expect(host.textContent).toContain('1.2k');
    const callsAfterMount = summarizeSpy.mock.calls.length;
    expect(callsAfterMount).toBe(1);

    // 1. 流式 delta 更新 text.text（id/kind/turnId/createdAt 不变）→ 不触发重算 summarizeMessages
    await act(async () => {
      useChatStore.setState((s) => ({
        ui: {
          ...s.ui,
          's-a': {
            ...s.ui['s-a']!,
            messages: [
              { kind: 'text', id: 't1', turnId: 1, text: 'streaming-delta', streaming: true, createdAt: 10 },
              sharedTurnEnd,
            ],
          },
        },
      }));
    });
    expect(summarizeSpy).toHaveBeenCalledTimes(callsAfterMount);

    // 2. 无关 store 字段更新（命中 O(1) lastInput 快路径）→ 不触发重算 summarizeMessages
    await act(async () => {
      useChatStore.setState({ sidebarCollapsed: true });
    });
    expect(summarizeSpy).toHaveBeenCalledTimes(callsAfterMount);

    // 3. 切到 s-b 卸载 s-a 实例，并给 s-a 放入同长度、同 id 的新数组（旧模块级 Map 会把旧 s1Msgs 钉在缓存里）
    await act(async () => root.render(<SessionUsageChip key="s-b" sessionId="s-b" />));
    expect(host.textContent).toContain('510');
    const freshAfterRemount: UnifiedMessage[] = [
      { kind: 'text', id: 't1', turnId: 1, text: 'after-remount', streaming: false, createdAt: 10 },
      sharedTurnEnd,
    ];
    await act(async () => {
      useChatStore.setState((s) => ({
        ui: {
          ...s.ui,
          's-a': { ...s.ui['s-a']!, messages: freshAfterRemount, hydrated: true },
        },
      }));
    });

    // 4. 重挂载 s-a：summarizeMessages 必须收到新数组 freshAfterRemount（而非卸载前的 s1Msgs）
    await act(async () => root.render(<SessionUsageChip key="s-a-2" sessionId="s-a" />));
    const lastArg = summarizeSpy.mock.calls.at(-1)?.[0] as UnifiedMessage[] | undefined;
    expect(lastArg?.[0]).toMatchObject({ kind: 'text', id: 't1', text: 'after-remount' });

    // 5. 清空 s-a 后重挂载：不再残留旧 1.2k
    await act(async () => {
      useChatStore.setState((s) => ({
        ui: {
          ...s.ui,
          's-a': { ...s.ui['s-a']!, messages: [], hydrated: false },
        },
      }));
    });
    await act(async () => root.render(<SessionUsageChip key="s-a-3" sessionId="s-a" />));
    expect(host.textContent).not.toContain('1.2k');
  });
});
