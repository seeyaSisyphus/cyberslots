/**
 * @vitest-environment jsdom
 *
 * 桌面端动态工作流卡（WorkflowCard）接线回归锚点（契约 81 / 300）：
 *
 * 背景：`ToolCallItem` 的分派链曾在 b12af9d7 中被误删 `if (isWorkflowTool(msg)) return
 * <WorkflowCard …/>;`，导致 toolKind='workflow' 落到 ToolLine（一行通用明细，且不可展开），
 * `WorkflowCard` 与 `isWorkflowTool` 成为死代码。本用例钉住该接线不被再次删掉。
 *
 * 判别方式：WorkflowCard 是唯一渲染 phase 标题与 agent label 的分支；ToolLine 只渲染
 * 动词+对象的一行。故断言「phase 标题 + agent label 同时出现在 DOM」即可区分——
 * 若分派被删（落回 ToolLine），二者都不会出现，用例转红。
 *
 * 「能红」自检：注释掉 ToolCallItem 首行 `if (isWorkflowTool(msg)) return <WorkflowCard …/>;`
 * 后本用例必须失败（实测已确认）。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import type { UnifiedMessage } from '../../../../src/shared/types';

describe('桌面端动态工作流卡接线', () => {
  it('toolKind=workflow 渲染 WorkflowCard（phase + agent 可见），不落到 ToolLine', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const wfMsg: UnifiedMessage = {
      id: 'm-wf-desktop',
      turnId: 1,
      kind: 'tool_call',
      toolCallId: 'tu-wf-1',
      toolKind: 'workflow',
      toolName: 'Workflow',
      title: 'deep-research',
      status: 'in_progress',
      content: {
        workflow: {
          name: 'deep-research',
          status: 'in_progress',
          phases: [
            {
              title: 'Scope-阶段标记',
              agents: [
                {
                  id: 'a1',
                  label: 'agent-标签标记',
                  state: 'running',
                  model: 'MiniMax-M3',
                  tokens: 1200,
                },
              ],
            },
          ],
          agentsTotal: 1,
          agentsDone: 0,
          usage: { totalTokens: 1200, toolUses: 3, durationMs: 8000 },
        },
      },
      createdAt: Date.now(),
    };

    await act(async () => {
      root.render(<MessageItem msg={wfMsg} sessionId="test-session" />);
    });

    const text = host.textContent ?? '';
    // phase 标题与 agent label 只有 WorkflowCard 会渲染
    expect(text).toContain('Scope-阶段标记');
    expect(text).toContain('agent-标签标记');

    root.unmount();
    host.remove();
  });
});
