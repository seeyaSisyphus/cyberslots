/**
 * @vitest-environment jsdom
 *
 * 桌面端 Agent Team 花名册卡（TeamRosterCard）接线回归锚点（契约 24 / 81）。
 *
 * 背景：claude 的 `ListAgents` 结果是**纯文本花名册**（非 JSON），旧口径下落到通用
 * `ToolLine` 只渲染一行「Listed agents」，成员名 / 角色 / 状态 / 年龄整块丢失
 * （`@shared/turnFold` 的 `parseAgentRoster` 是本变更新增的解析器）。
 *
 * 「能红」自检：注释掉 `ToolCallItem` 首行 `if (isTeamRosterTool(msg)) return <TeamRosterCard …/>;`
 * 后本用例必须失败 —— 花名册会话名 / 角色名不再出现（落到 ToolLine 的「Listed」）。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it } from 'vitest';

import MessageItem, { ToolLine } from './MessageItem';
import type { UnifiedMessage } from '../../../../src/shared/types';

const REAL_ROSTER =
  'This session is cyberslots-f9 [42ba04] — the name other sessions use to message it.\n\n' +
  'Subagents (1):\n' +
  '  a6315e02e249b1966  ·  racer-opus  ·  running  ·  started 6m ago\n\n' +
  'Peer sessions (3):\n' +
  '  cyberslots-ab [c863fd]  ·  interactive  ·  busy  ·  started 7m ago\n' +
  '  cyberslots-c2 [4606e7]  ·  interactive  ·  idle  ·  started 3m ago\n' +
  '  cyberslots-0b [de783b]  ·  interactive  ·  busy  ·  started 6m ago';

function listAgentsMsg(): Extract<UnifiedMessage, { kind: 'tool_call' }> {
  return {
    kind: 'tool_call',
    id: 'm-roster',
    turnId: 1,
    toolCallId: 'tu-roster',
    toolKind: 'other',
    toolName: 'ListAgents',
    title: 'ListAgents',
    status: 'completed',
    createdAt: Date.now(),
    content: { text: REAL_ROSTER },
  } as unknown as Extract<UnifiedMessage, { kind: 'tool_call' }>;
}

async function render(msg: Extract<UnifiedMessage, { kind: 'tool_call' }>): Promise<{ host: HTMLDivElement; unmount: () => void }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="test-session" />);
  });
  return {
    host,
    unmount: () => {
      act(() => root.unmount());
      host.remove();
    },
  };
}

describe('桌面端 Agent Team 花名册卡', () => {
  it('toolName=ListAgents 渲染 TeamRosterCard（花名册结构化可见），不落到 ToolLine', async () => {
    const { host, unmount } = await render(listAgentsMsg());
    const text = host.textContent ?? '';
    // 花名册结构化字段只有 TeamRosterCard 会渲染
    expect(text).toContain('cyberslots-f9'); // 会话名
    expect(text).toContain('racer-opus'); // 子代理角色名
    expect(text).toContain('cyberslots-ab'); // 对等会话名
    expect(text).toContain('a6315e02e249b1966'); // 引擎 id（ref 列）
    // 不再是 ToolLine 的单行形态
    expect(text).not.toContain('Listed');
    unmount();
  });

  it('不挂星轨（花名册是快照，非「有代理正在跑」；契约 29/300）', async () => {
    const { host, unmount } = await render(listAgentsMsg());
    expect(host.querySelector('.engine-orbit-ring')).toBeNull();
    expect(host.querySelector('.brand-sparkle')).toBeNull();
    unmount();
  });

  it('刚性列对齐：ref 列定宽 150px、年龄列定宽 58px（空列以 — 占位不塌缩）', async () => {
    const { host, unmount } = await render(listAgentsMsg());
    expect(host.querySelector('.w-\\[150px\\]'), 'ref 列必须定宽 150px').toBeTruthy();
    expect(host.querySelector('.w-\\[58px\\]'), '年龄列必须定宽 58px').toBeTruthy();
    // 状态图标走 14px RowIconSlot（子代理 1 + 对等会话 3 = 4 个）
    expect(host.querySelectorAll('span.h-3\\.5.w-3\\.5').length).toBe(4);
    unmount();
  });

  it('畸形花名册（无小节）→ 渲染空态，不误报成员', async () => {
    const msg = listAgentsMsg();
    (msg as { content?: { text?: string } }).content = { text: 'not a roster at all' };
    const { host, unmount } = await render(msg);
    const text = host.textContent ?? '';
    expect(text).not.toContain('racer-opus');
    expect(text).not.toContain('cyberslots-f9');
    unmount();
  });

  it('「能红」自检：分派被删（落到 ToolLine）时花名册字段消失 —— 证明上面的断言真有判别力', async () => {
    // 等价于注释掉 ToolCallItem 的 `if (isTeamRosterTool(msg)) return <TeamRosterCard/>;`：
    // 直接渲染 ToolLine，花名册结构化字段必须消失（只有动词「Listed」）。
    // 该断言保证上面用例不是恒真（契约 203），且**无需改动并发会话正在编辑的文件**。
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(<ToolLine msg={listAgentsMsg()} />);
    });
    const text = host.textContent ?? '';
    expect(text, '落回 ToolLine 时不得再出现角色名').not.toContain('racer-opus');
    expect(text, '落回 ToolLine 时不得再出现会话名').not.toContain('cyberslots-f9');
    act(() => root.unmount());
    host.remove();
  });
});
