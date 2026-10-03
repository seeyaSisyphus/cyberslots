/**
 * @vitest-environment jsdom
 *
 * 手机端动态工作流卡（WorkflowCard）接线 + 渲染回归锚点（契约 76 / 300）：
 *
 * 背景：移动端 `ToolStandalone` 原只分派 compact/task/edit/execute，`toolKind='workflow'`
 * 落到通用 `ToolLine`（一行明细、不可展开）；且主进程 `toRemoteMessages` 根本不投影
 * `workflow` 字段（数据层也缺，契约 76 范式）。本用例钉住两端接线。
 *
 * 「能红」自检：删掉 `ToolStandalone` 首行 `if (isWorkflowTool(msg)) return <WorkflowCard …/>;`
 * 后本用例必须失败（phase/agent 标记都不再出现）。
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ToolStandalone } from './TurnParts';
import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';

type ToolCallMsg = Extract<RemoteMessage, { kind: 'tool_call' }>;

const WF: ToolCallMsg = {
  kind: 'tool_call',
  id: 'm-wf',
  turnId: 1,
  title: 'deep-research',
  toolKind: 'workflow',
  toolName: 'Workflow',
  status: 'in_progress',
  createdAt: 1,
  workflow: {
    name: 'deep-research',
    status: 'in_progress',
    phases: [
      {
        title: 'Scope-阶段标记',
        agents: [{ id: 'a1', label: 'agent-标签标记', state: 'running', model: 'MiniMax-M3', tokens: 1200 }],
      },
    ],
    agentsTotal: 1,
    agentsDone: 0,
    usage: { totalTokens: 1200, toolUses: 3, durationMs: 8000 },
  },
};

describe('手机端动态工作流卡接线', () => {
  let host: HTMLDivElement;
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    document.body.appendChild(host);
  });
  afterEach(() => {
    host.remove();
  });

  it('toolKind=workflow 渲染 WorkflowCard（phase + agent 可见），不落到通用工具行', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<ToolStandalone msg={WF} />);
    });
    const text = host.textContent ?? '';
    expect(text).toContain('Scope-阶段标记');
    expect(text).toContain('agent-标签标记');
    root.unmount();
  });
});
