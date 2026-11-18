/**
 * @vitest-environment jsdom
 *
 * 桌面端两处后台任务表达的回归：
 *  ① 系统公告（notice.type='bgDone'）按**当前语言**重渲染，无 notice 的老记录回退 text；
 *  ② 后台命令卡（双行任务卡头、i18n「后台 / 已派发」微标、Antigravity 回执清洗、仅图标复制）。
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

describe('桌面端后台命令任务卡与回执清洗', () => {
  it('background + receipt → 双行任务卡呈现「后台」与「已派发」微标，左侧图标挂载星芒环绕且不叠右下 spinner', async () => {
    const el = await render(shellMsg({ background: true, receipt: true, command: 'npx vitest run', elapsedMs: 3500 }));
    const bgBadge = el.querySelector('[data-badge="shell-bg"]');
    const receiptBadge = el.querySelector('[data-badge="shell-receipt"]');
    expect(bgBadge?.getAttribute('data-badge-kind')).toBe('bg-running');
    expect(bgBadge?.textContent).toBe('后台');
    expect(receiptBadge?.textContent).toBe('已派发');
    expect(el.textContent).toContain('3.5s');
    const iconCircle = el.querySelector('span[aria-hidden].rounded-full');
    expect(iconCircle?.className).toContain('relative');
    expect(iconCircle?.querySelector('.engine-orbit-ring')).not.toBeNull();
    expect(iconCircle?.querySelectorAll('.brand-sparkle').length).toBe(3);
    expect(el.querySelector('svg[aria-label="loading"]')).toBeNull();
  });

  it('结束后清标不留痕（契约 212）', async () => {
    const el = await render(shellMsg({ background: true, command: 'npx vitest run' }, 'completed' as never));
    expect(el.querySelector('[data-badge="shell-bg"]')).toBeNull();
    expect(el.querySelector('.engine-orbit-ring')).toBeNull();
  });

  it('清洗 Antigravity 后台回执：展示短任务号与状态摘要，剥除复读并支持日志路径复制', async () => {
    const el = await render(
      shellMsg({
        background: true,
        command: 'echo hi\nnpm test',
        text: 'Created At: 2026-11-14T23:25:33+08:00\nTool is running as a background task with task id: sess-uuid/task-221\nTask logs are available at: file:///tmp/task-221.log\nTask Description: echo hi\nnpm test',
      }),
    );
    expect(el.textContent).toContain('#task-221');
    expect(el.textContent).not.toContain('sess-uuid');

    const headerBtn = el.querySelector('button');
    await act(async () => {
      headerBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(el.textContent).toContain('已在后台运行，完成后自动汇报');
    expect(el.textContent).toContain('/tmp/task-221.log');
    expect(el.textContent).not.toContain('Created At:');
    expect(el.textContent).not.toContain('Task Description:');
    expect(el.textContent).not.toContain('Output');
    expect(el.textContent).not.toContain('复制代码');
  });

  it('普通命令卡不带这两个标签', async () => {
    const el = await render(shellMsg({ command: 'ls' }, 'completed' as never));
    expect(el.querySelector('[data-badge="shell-bg"]')).toBeNull();
    expect(el.querySelector('[data-badge="shell-receipt"]')).toBeNull();
  });
});
