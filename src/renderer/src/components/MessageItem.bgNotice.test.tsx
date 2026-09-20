/**
 * @vitest-environment jsdom
 *
 * 桌面端两处后台任务表达的回归：
 *  ① 系统公告（notice.type='bgDone'）按**当前语言**重渲染，无 notice 的老记录回退 text；
 *  ② 命令卡的后台/派发回执微标签（in background / dispatched）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import { useChatStore } from '../store/chatStore';
import type { UnifiedMessage } from '../../../shared/types';

const sysMsg = (notice?: { type: 'bgDone'; names: string[]; count: number }): UnifiedMessage =>
  ({
    kind: 'system',
    id: 'sys-1',
    turnId: -1,
    text: '后台任务已完成：跑全量测试（共 2 个），结果将在本轮结束后自动接续。',
    createdAt: 1,
    ...(notice ? { notice } : {}),
  }) as UnifiedMessage;

const shellMsg = (content: Record<string, unknown>, status: UnifiedMessage extends { status?: infer S } ? S : never = 'in_progress' as never): UnifiedMessage =>
  ({
    kind: 'tool_call',
    id: 'tc-1',
    turnId: 1,
    toolCallId: 'tc-1',
    title: 'npx vitest run',
    toolName: 'Bash',
    toolKind: 'execute',
    status,
    createdAt: 1,
    content,
  }) as unknown as UnifiedMessage;

let host: HTMLDivElement;
let root: Root;

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="s-test" />);
  });
  return host;
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useChatStore.setState({ settings: { language: 'zh' } } as never);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('桌面端系统公告（bgDone 结构化）', () => {
  it('按当前语言重渲染（语言由 zh 切到 en 后不沿用定型 text）', async () => {
    useChatStore.setState({ settings: { language: 'en' } } as never);
    const el = await render(sysMsg({ type: 'bgDone', names: ['run full suite', 'review frame'], count: 2 }));
    expect(el.textContent).toContain('Background tasks finished: run full suite, review frame (2 total)');
    expect(el.textContent).not.toContain('后台任务已完成');
  });

  it('中文设置 → 合并文案（顿号 + 计数）', async () => {
    const el = await render(sysMsg({ type: 'bgDone', names: ['跑全量测试', 'Review WS'], count: 2 }));
    expect(el.textContent).toContain('后台任务已完成：跑全量测试、Review WS（共 2 个）');
  });

  it('无 notice 的老记录 → 回退落盘 text', async () => {
    const el = await render(sysMsg());
    expect(el.textContent).toContain('后台任务已完成：跑全量测试（共 2 个）');
  });
});

describe('桌面端命令卡后台/派发回执微标签', () => {
  it('background → in background；receipt → dispatched', async () => {
    const el = await render(shellMsg({ background: true, receipt: true, command: 'npx vitest run' }));
    expect(el.textContent).toContain('in background');
    expect(el.textContent).toContain('dispatched');
  });

  it('普通命令卡不带这两个标签', async () => {
    const el = await render(shellMsg({ command: 'ls' }, 'completed' as never));
    expect(el.textContent).not.toContain('in background');
    expect(el.textContent).not.toContain('dispatched');
  });
});
