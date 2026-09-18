/**
 * @vitest-environment jsdom
 *
 * 桌面端子代理任务卡「类别徽标」契约单测：
 *  ① 有 agentType → 卡头渲染 emoji + 显示名（命中内置角色表）；
 *  ② 未命中 → ◇ + 原文（不伪造角色映射）；
 *  ③ 缺省 / 空白 → 不渲染任何徽标（旧卡零变化，且不出现占位符）。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import type { UnifiedMessage } from '../../../shared/types';

function taskMsg(agentType?: string, title = '审计代码'): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: 'm-task-1',
    turnId: 1,
    toolCallId: 'tc-1',
    title,
    toolName: 'task',
    toolKind: 'task',
    status: 'completed',
    createdAt: 1,
    content: agentType === undefined ? { subagent: { model: 'haiku' } } : { subagent: { model: 'haiku', agentType } },
  } as UnifiedMessage;
}

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="test-session" />);
  });
  return host;
}

describe('桌面端任务卡类别徽标', () => {
  it('命中内置角色 → 🔍 + 显示名，与模型徽标并存', async () => {
    const host = await render(taskMsg('explore'));
    expect(host.textContent).toContain('🔍');
    expect(host.textContent).toContain('explore');
    expect(host.textContent).toContain('haiku');
  });

  it('未命中 → ◇ + 原文', async () => {
    const host = await render(taskMsg('my-custom-agent'));
    expect(host.textContent).toContain('◇ my-custom-agent');
  });

  it('缺省与空白类别不渲染徽标（旧卡零变化）', async () => {
    for (const value of [undefined, '   ']) {
      const host = await render(taskMsg(value));
      expect(host.textContent).not.toContain('◇');
      expect(host.textContent).not.toContain('🔍');
      expect(host.textContent).toContain('审计代码');
    }
  });

  it('卡标题已以类别名开头 → 不重复渲染徽标（模型徽标位不再被同字占住）', async () => {
    const host = await render(taskMsg('explore', 'explore · 盘点 shared 层'));
    expect(host.textContent).toContain('explore · 盘点 shared 层');
    expect(host.textContent).not.toContain('🔍');
  });
});
