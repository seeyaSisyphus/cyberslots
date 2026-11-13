import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { ToolCardController } from '../lifecycle/toolCardController';
import { SettledTools } from '../toolCard';
import { TurnUsageAccumulator } from '../turnUsage';
import { ClaudeWorkflows } from './claudeWorkflows';

function setup() {
  const events: EngineEvent[] = [];
  const toolCards = new ToolCardController({ emit: (e) => events.push(e), getCwd: () => '/tmp/proj' });
  const backgroundUsage = new TurnUsageAccumulator();
  const settled = new Set<string>();
  let bgDurationMs = 0;
  const workflows = new ClaudeWorkflows({
    emit: (e) => events.push(e),
    toolCards,
    backgroundUsage,
    getCwd: () => '/tmp/proj',
    getTurnId: () => 1,
    registerBackground: () => true,
    settleBackground: ({ key }) => {
      if (key) settled.add(key);
    },
    revokeBackground: vi.fn(),
    isBackgroundAlive: () => true,
    onMonitorSettled: vi.fn(),
    addBackgroundDurationMs: (ms) => {
      bgDurationMs += ms;
    },
  });
  return { workflows, events, backgroundUsage, settled, getBgDurationMs: () => bgDurationMs };
}

describe('ClaudeWorkflows', () => {
  it('tracks workflow phases, agents, authoritative title, and background calls on notification', () => {
    const { workflows, events, backgroundUsage, settled, getBgDurationMs } = setup();
    workflows.ensureWorkflowView('wf-tool-1', 'Workflow');
    workflows.handleWorkflowTaskStarted({
      task_id: 'task-wf-1',
      tool_use_id: 'wf-tool-1',
      workflow_name: 'Audit Codebase',
    });
    expect(workflows.isWorkflowTask({ task_id: 'task-wf-1' })).toBe(true);

    workflows.handleWorkflowTaskProgress({
      task_id: 'task-wf-1',
      usage: { total_tokens: 1500, tool_uses: 3, duration_ms: 4200 },
      workflow_progress: [
        { type: 'workflow_phase', index: 1, title: 'Scan' },
        { type: 'workflow_agent', agentId: 'a1', phaseIndex: 1, phaseTitle: 'Scan', state: 'running', toolCalls: 2, tokens: 500 },
      ],
    });
    workflows.handleWorkflowTaskNotification({
      task_id: 'task-wf-1',
      status: 'completed',
      summary: 'All clear',
    });

    expect(settled.has('wf-tool-1')).toBe(true);
    expect(getBgDurationMs()).toBe(4200);
    expect(backgroundUsage.finish()?.apiCalls).toBe(3);
    const last = events.filter((e) => e.type === 'tool.upsert').at(-1);
    expect(last && 'title' in last ? last.title : '').toBe('Audit Codebase');
  });

  it('routes Monitor events and settles Monitor card once without failing on unmapped events', () => {
    const { workflows, events, settled } = setup();
    const settledTools = new SettledTools();
    expect(settledTools).toBeDefined();
    workflows.monitorCards.set('mon-1', {
      title: 'Watch logs',
      monitor: { kind: 'command', target: 'tail -f app.log', timeoutMs: 30000, startedAt: Date.now() },
      taskId: 't-mon-1',
      eventCount: 0,
    });
    workflows.monitorTaskIdToToolUse.set('t-mon-1', 'mon-1');

    expect(workflows.handleMonitorUserEvent({
      monitorEvent: { watchId: 't-mon-1' },
      value: { body: '<event>ready</event>' },
    })).toBe(true);
    expect(workflows.countAliveMonitors()).toBe(1);

    expect(workflows.tryHandleMonitorNotification({ task_id: 't-mon-1', status: 'stopped', summary: 'stopped' })).toBe(true);
    expect(settled.has('mon-1')).toBe(true);
    const upserts = events.filter((e) => e.type === 'tool.upsert');
    expect(upserts.at(-1)).toMatchObject({ toolCallId: 'mon-1', status: 'canceled' });
  });

  it('handles Workflow and Monitor tool_result paths including transcriptDir and dispatch receipts', () => {
    const { workflows, events, settled } = setup();
    workflows.ensureWorkflowView('wf-2', 'Workflow');
    expect(workflows.handleWorkflowToolResult('wf-2', false, 'Transcript dir: /tmp/transcripts/wf2', undefined)).toBe(true);
    expect(workflows.workflowViews.get('wf-2')?.transcriptDir).toBe('/tmp/transcripts/wf2');
    expect(workflows.handleWorkflowToolResult('wf-2', true, 'denied by user', undefined)).toBe(true);
    expect(workflows.workflowViews.has('wf-2')).toBe(false);

    workflows.monitorCards.set('mon-2', {
      title: 'Monitor tail',
      monitor: { kind: 'command', target: 'tail -f x', timeoutMs: 1000, startedAt: 10 },
      eventCount: 0,
    });
    expect(workflows.handleMonitorToolResult('mon-2', 1, false, 'Monitor started (task t-m2)', { taskId: 't-m2', timeoutMs: 5000 })).toBe(true);
    expect(workflows.monitorTaskIdToToolUse.get('t-m2')).toBe('mon-2');
    expect(workflows.handleMonitorToolResult('mon-2', 1, false, 'line1\nline2', { exitCode: 0 })).toBe(true);
    expect(settled.has('mon-2')).toBe(true);
    expect(events.filter((e) => e.type === 'tool.upsert').at(-1)).toMatchObject({ toolCallId: 'mon-2', status: 'completed' });
  });
});
