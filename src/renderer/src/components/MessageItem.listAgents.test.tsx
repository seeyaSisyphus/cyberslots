/**
 * @vitest-environment jsdom
 *
 * 桌面端 ListAgents（Agent Team 花名册）**工具行**接线回归锚点（契约 351 / 431）。
 *
 * 背景：claude 的 `ListAgents` 结果是**纯文本花名册**。旧口径在 `ToolCallItem` 里
 * early-return 成独立 `TeamRosterCard`，工具行整个消失；本变更为「一次性查询只成行」：
 * 行上出 `Listed N agents · M peers` 计数，展开看引擎原文花名册，绝不渲染空花名册。
 *
 * 每条用例都写明「还原哪一行会红」（契约 203）：
 *  · 恢复 `ToolCallItem` 里被删掉的 ListAgents 早退分派（`return <TeamRosterCard …/>;`
 *    以及 TeamRosterCard / RosterRow 整块）→「不是卡片」用例红；
 *  · 把 `ToolLine` 的 `agentMessageDetail(msg) ?? msg.content?.text` 改成不渲染 detail
 *    →「展开见原文」用例红；
 *  · 恢复 TeamRosterCard 的空态文案（「暂无成员」）→ 空查询用例红。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';

import { afterEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import type { UnifiedMessage } from '../../../../src/shared/types';

/** 真实花名册样本（2026-10-03 本机会话落盘；见 @shared/turnFold 的 parseAgentRoster 注释）。 */
const REAL_ROSTER =
  'This session is cyberslots-f9 [42ba04] — the name other sessions use to message it.\n\n' +
  'Subagents (1):\n' +
  '  a6315e02e249b1966  ·  racer-opus  ·  running  ·  started 6m ago\n\n' +
  'Peer sessions (3):\n' +
  '  cyberslots-ab [c863fd]  ·  interactive  ·  busy  ·  started 7m ago\n' +
  '  cyberslots-c2 [4606e7]  ·  interactive  ·  idle  ·  started 3m ago\n' +
  '  cyberslots-0b [de783b]  ·  interactive  ·  busy  ·  started 6m ago';

const roots: Root[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => { root.unmount(); });
  document.body.innerHTML = '';
});

function listAgentsMsg(text: string): Extract<UnifiedMessage, { kind: 'tool_call' }> {
  return {
    kind: 'tool_call',
    id: 'm-roster',
    turnId: 1,
    toolCallId: 'tu-roster',
    toolKind: 'other',
    toolName: 'ListAgents',
    title: 'ListAgents',
    status: 'completed',
    createdAt: 1000,
    content: { text },
  } as unknown as Extract<UnifiedMessage, { kind: 'tool_call' }>;
}

async function render(msg: Extract<UnifiedMessage, { kind: 'tool_call' }>): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="test-session" />);
  });
  return host;
}

function clickButtonWithText(host: HTMLElement, text: string): void {
  const button = [...host.querySelectorAll('button')].find((el) => el.textContent?.includes(text));
  if (!button) throw new Error(`button containing ${JSON.stringify(text)} not found`);
  act(() => {
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('桌面端 ListAgents：工具行（不是独立卡片）', () => {
  it('行上有 `Listed 1 agent · 3 peers` 计数，不渲染花名册卡标题/刚性列', async () => {
    const host = await render(listAgentsMsg(REAL_ROSTER));
    const text = host.textContent ?? '';
    // 行由「动词」「计数」两个 span 组成（视觉上由 gap 分隔，textContent 无空格）。
    expect(text).toContain('Listed');
    expect(text).toContain('1 agent · 3 peers');
    // 卡片专属文案与列宽（TeamRosterCard / RosterRow）都不该出现。
    expect(text).not.toContain('协作网络');
    expect(text).not.toContain('Agent network');
    expect(host.querySelector('.w-\\[150px\\]'), '花名册卡的定宽 ref 列仍在 —— 仍是卡片而不是工具行').toBeNull();
    expect(host.querySelector('.w-\\[58px\\]'), '花名册卡的定宽年龄列仍在 —— 仍是卡片而不是工具行').toBeNull();
  });

  it('展开行看到引擎原文花名册（成员名 / 会话名 / 原文 header）', async () => {
    const host = await render(listAgentsMsg(REAL_ROSTER));
    // 收起态：只有行标签，没有原文正文。
    expect(host.textContent).not.toContain('This session is cyberslots-f9');
    clickButtonWithText(host, 'Listed');
    const text = host.textContent ?? '';
    expect(text).toContain('This session is cyberslots-f9');
    expect(text).toContain('racer-opus');
    expect(text).toContain('cyberslots-ab');
  });

  it('空查询（header-only + 原因句）：计数 0 agents · 0 peers，展开见原因，无「暂无成员」空态', async () => {
    const host = await render(
      listAgentsMsg(
        'This session is cyberslots-f9 [42ba04] — the name other sessions use to message it.\n\n' +
          'No reachable agents or peer sessions.',
      ),
    );
    const text = host.textContent ?? '';
    expect(text).toContain('Listed');
    expect(text).toContain('0 agents · 0 peers');
    expect(text).not.toContain('暂无成员');
    expect(text).not.toContain('No members');
    clickButtonWithText(host, 'Listed');
    expect(host.textContent).toContain('No reachable agents or peer sessions.');
  });

  it('无 header 的裸原因句：行仍是 `Listed`（不揣造计数），展开回退原文，不渲染空花名册', async () => {
    const host = await render(listAgentsMsg('No reachable agents or peer sessions.'));
    const text = host.textContent ?? '';
    expect(text).toContain('Listed');
    expect(text).not.toContain('0 agents');
    expect(text).not.toContain('暂无成员');
    expect(text).not.toContain('No members');
    clickButtonWithText(host, 'Listed');
    expect(host.textContent).toContain('No reachable agents or peer sessions.');
  });
});
