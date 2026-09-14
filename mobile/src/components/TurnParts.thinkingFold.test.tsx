// @vitest-environment jsdom
/**
 * ActivityGroup 思考展开状态跨越活动窗 ↔ 完成摘要边界的回归测试：
 * 用户手动展开一条已结束的 thinking 后，迟到的 thinking 流式开始→结束
 * 不应把用户展开的正文折回单行摘要。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ToolGroupItemOf } from '@shared/turnFold';
import type { RemoteMessage } from '../rpc/protocol';

type ToolGroupItem = ToolGroupItemOf<RemoteMessage>;
import { ActivityGroup } from './TurnParts';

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

type Thinking = Extract<ToolGroupItem['entries'][number], { kind: 'thinking' }>;
type ReadTool = Extract<ToolGroupItem['entries'][number], { kind: 'tool_call' }>;

function thinking(id: string, streaming: boolean, text: string, createdAt: number): Thinking {
  return {
    kind: 'thinking',
    id,
    turnId: 1,
    text,
    streaming,
    createdAt,
    durationMs: streaming ? undefined : 1000,
  } as Thinking;
}

function readTool(id: string, status: 'completed' | 'in_progress', createdAt: number): ReadTool {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: id,
    title: id,
    toolKind: 'read',
    toolName: 'read',
    status,
    createdAt,
  } as ReadTool;
}

function group(entries: ToolGroupItem['entries']): ToolGroupItem {
  return { type: 'tools', id: 'tools-t1', gkind: 'explore', entries };
}

function clickButtonWithText(container: HTMLElement, text: string): void {
  const button = [...container.querySelectorAll('button')].find((el) => el.textContent?.includes(text));
  if (!button) throw new Error(`button containing ${JSON.stringify(text)} not found`);
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('mobile thinking expand survives activity collapse', () => {
  it('keeps a user-expanded finished thought open when a later thinking ends', async () => {
    const oldThought = thinking('th1', false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 'completed', 1000);
    const runningTool = readTool('t2', 'in_progress', 1200);
    const initial = group([doneTool, oldThought, runningTool]);

    const { container, root } = await mount(<ActivityGroup group={initial} />);

    // 活动窗内手动展开已结束的思考。
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 新的 thinking 正在流式写入同一工具组：不应覆盖用户展开的旧思考。
    const streamingThought = thinking('th2', true, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<ActivityGroup group={group([...initial.entries, streamingThought])} />);
    });
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 新 thinking 结束、工具组收拢为摘要：旧思考正文保持连续可见。
    const finishedTool = readTool('t2', 'completed', 1200);
    const finishedThought = thinking('th2', false, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<ActivityGroup group={group([doneTool, oldThought, finishedTool, finishedThought])} />);
    });
    expect(container.textContent).toContain('Explored 2 files');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('keeps summary and thought expanded across a late streaming round-trip', async () => {
    const oldThought = thinking('th1', false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 'completed', 1000);
    const initial = group([doneTool, oldThought]);

    const { container, root } = await mount(<ActivityGroup group={initial} />);

    // 完成态摘要：先展开摘要，再展开其中已结束的思考。
    clickButtonWithText(container, 'Explored 1 file');
    clickButtonWithText(container, 'Thought for 1s');
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 迟到的 thinking 流式进入同一组：组重新切回活动窗，用户展开不能丢。
    const streamingThought = thinking('th2', true, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<ActivityGroup group={group([...initial.entries, streamingThought])} />);
    });
    expect(container.textContent).toContain('OLD REASONING BODY');

    // 迟到 thinking 结束、组再次收拢为摘要：摘要与旧思考正文都保持展开。
    const finishedThought = thinking('th2', false, 'NEW REASONING BODY', 2000);
    await act(async () => {
      root.render(<ActivityGroup group={group([...initial.entries, finishedThought])} />);
    });
    expect(container.textContent).toContain('Explored 1 file');
    expect(container.textContent).toContain('OLD REASONING BODY');
  });

  it('shows multiple user-expanded thoughts at the same time', async () => {
    const oldThought = thinking('th1', false, 'OLD REASONING BODY', 1100);
    const doneTool = readTool('t1', 'completed', 1000);
    const runningTool = readTool('t2', 'in_progress', 1200);
    const streamingThought = thinking('th2', true, 'NEW REASONING BODY', 2000);
    const initial = group([doneTool, oldThought, runningTool, streamingThought]);

    const { container } = await mount(<ActivityGroup group={initial} />);

    // 手机端默认全折叠；先后展开历史思考和流式思考，两条正文应同时可见。
    clickButtonWithText(container, 'Thought for 1s');
    clickButtonWithText(container, 'Thinking');
    expect(container.textContent).toContain('OLD REASONING BODY');
    expect(container.textContent).toContain('NEW REASONING BODY');
  });
});
