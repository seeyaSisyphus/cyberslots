// @vitest-environment jsdom
/**
 * MessageList 思考展开状态跨越活动窗 ↔ 完成摘要边界的回归测试：
 * 用户手动展开一条已结束的 thinking 后，迟到的 thinking 流式开始→结束
 * 不应把用户展开的正文折回单行摘要。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import MessageList from './MessageList';

const mockChat = vi.hoisted(() => ({
  sessions: [{ id: 's1', status: 'running' as const }],
  sending: {},
  dispatching: {},
  visionProgress: {},
  settings: {},
  undoing: {},
}));

const mockChatState = new Proxy(mockChat, {
  get(target, prop) {
    if (prop in target) return Reflect.get(target, prop);
    return {};
  },
});

vi.mock('../store/chatStore', () => {
  const useChatStore = (selector: (s: typeof mockChatState) => unknown): unknown => selector(mockChatState);
  useChatStore.getState = (): typeof mockChatState => mockChatState;
  return { useChatStore };
});

vi.mock('../store/raceStore', () => ({
  useRaceStore: (selector: (s: { races: Record<string, never> }) => unknown): unknown => selector({ races: {} }),
}));

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
});

beforeEach(() => {
  vi.useFakeTimers();
});

function user(id: string, turnId: number): UnifiedMessage {
  return { kind: 'user', id, turnId, text: 'go', createdAt: 1000 } as UnifiedMessage;
}

function thinking(id: string, turnId: number, streaming: boolean, text: string, createdAt: number): UnifiedMessage {
  return {
    kind: 'thinking',
    id,
    turnId,
    text,
    streaming,
    createdAt,
    durationMs: streaming ? undefined : 1000,
  } as UnifiedMessage;
}

function readTool(id: string, turnId: number, status: 'completed' | 'in_progress', createdAt: number): UnifiedMessage {
  return {
    kind: 'tool_call',
    id,
    turnId,
    toolCallId: id,
    title: id,
    toolKind: 'read',
    toolName: 'read',
    status,
    createdAt,
  } as UnifiedMessage;
}

function clickButtonWithText(container: HTMLElement, text: string): void {
  const button = [...container.querySelectorAll('button')].find((el) => el.textContent?.includes(text));
  if (!button) throw new Error(`button containing ${JSON.stringify(text)} not found`);
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('thinking expand survives activity collapse', () => {
  it('keeps a user-expanded finished thought open when a later thinking ends', async () => {
    const oldThought = thinking('th1', 1, false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 1, 'completed', 1000);
    const runningTool = readTool('t2', 1, 'in_progress', 1200);
    const initial: UnifiedMessage[] = [user('u1', 1), doneTool, oldThought, runningTool];

    const { container, root } = await mount(<MessageList sessionId="s1" messages={initial} />);

    // 活动窗内手动展开已结束的思考。
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 新的 thinking 正在流式写入同一工具组：不应覆盖用户展开的旧思考。
    const streamingThought = thinking('th2', 1, true, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...initial, streamingThought]} />);
    });
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 新 thinking 结束、工具组收拢为摘要：旧思考正文保持连续可见。
    const finishedTool = readTool('t2', 1, 'completed', 1200);
    const finishedThought = thinking('th2', 1, false, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[user('u1', 1), doneTool, oldThought, finishedTool, finishedThought]} />);
    });
    expect(container.textContent).toContain('Explored 2 files');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('keeps summary and thought expanded across a late streaming round-trip', async () => {
    const oldThought = thinking('th1', 1, false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 1, 'completed', 1000);
    const initial: UnifiedMessage[] = [user('u1', 1), doneTool, oldThought];

    const { container, root } = await mount(<MessageList sessionId="s1" messages={initial} />);

    // 完成态摘要：先展开摘要，再展开其中已结束的思考。
    clickButtonWithText(container, 'Explored 1 file');
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 迟到的 thinking 流式进入同一组：组重新切回活动窗，用户展开不能丢。
    const streamingThought = thinking('th2', 1, true, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...initial, streamingThought]} />);
    });
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 迟到 thinking 结束、组再次收拢为摘要：摘要与旧思考正文都保持展开。
    const finishedThought = thinking('th2', 1, false, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<MessageList sessionId="s1" messages={[...initial, finishedThought]} />);
    });
    expect(container.textContent).toContain('Explored 1 file');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('shows a user-expanded historical thought and the auto-opened streaming thought at the same time', async () => {
    const oldThought = thinking('th1', 1, false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 1, 'completed', 1000);
    const runningTool = readTool('t2', 1, 'in_progress', 1200);
    const streamingThought = thinking('th2', 1, true, 'NEW REASONING BODY', 2000);

    const { container } = await mount(
      <MessageList sessionId="s1" messages={[user('u1', 1), doneTool, oldThought, runningTool, streamingThought]} />,
    );

    // 最新流式思考默认自动展开。
    expect(container.textContent).toContain('NEW REASONING BODY');

    // 点击历史已结束思考：两条正文应同时可见，而不是互相挤占。
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');
    expect(container.textContent).toContain('NEW REASONING BODY');
  });
});
