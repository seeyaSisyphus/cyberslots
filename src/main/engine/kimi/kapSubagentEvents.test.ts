import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { ToolCardController } from '../lifecycle/toolCardController';
import { KAP_MAIN_AGENT_ID, KapSubagentEvents, type KapSubagentEventsHost } from './kapSubagentEvents';
import type { TranscriptTask } from './kapTranscriptIngress';

function createSubagentHarness() {
  const events: EngineEvent[] = [];
  const appliedFrames: Array<{ task: TranscriptTask; meta: unknown }> = [];
  const appliedLists: Array<{ owner: string; count: number }> = [];
  const audits: Array<{ kind: string; summary: unknown }> = [];
  let watchdogFeeds = 0;

  const toolCards = new ToolCardController({
    emit: (e) => events.push(e),
    getCwd: () => '/repo',
    cleanTitle: 'always',
    terminalMode: 'full',
    openMode: 'patch',
  });

  const host: KapSubagentEventsHost = {
    emitBackgroundStatus: (s) => events.push({ type: 'background.status', ...s }),
    emitBackgroundTaskUpsert: (task) => events.push({ type: 'background.task.upsert', task }),
    emitBackgroundTaskSettled: (taskId, status) =>
      events.push({ type: 'background.task.settled', taskId, status }),
    emitBackgroundTaskReset: () => events.push({ type: 'background.task.reset' }),
    emitTowerMembers: (running, total) => events.push({ type: 'tower.members', running, total }),
    emitPlanUpdate: (turnId, entries) => events.push({ type: 'plan.update', turnId, entries }),
    emitCardPatch: (card) => events.push(card),
    displayView: (d) => ({ title: String(d?.kind ?? 'tool'), toolKind: 'other' }),
    getCwd: () => '/repo',
    getSessionId: () => 'sess-1',
    getTurnId: () => 2,
    getCurrentTurn: () => 2,
    getWireGen: () => 1,
    isDisposed: () => false,
    isTerminated: () => false,
    feedWatchdog: () => {
      watchdogFeeds += 1;
    },
    audit: (kind, summary) => audits.push({ kind, summary }),
    api: vi.fn(async () => ({ items: [] })),
    markSubagentHistoryReady: () => undefined,
    applyTaskFrame: (task, meta) => appliedFrames.push({ task, meta }),
    applyTaskList: (ownerAgentId, entries) => appliedLists.push({ owner: ownerAgentId, count: entries.length }),
    addStepUsage: () => undefined,
  };

  const sub = new KapSubagentEvents(host, toolCards);
  return {
    sub,
    events,
    appliedFrames,
    appliedLists,
    audits,
    getWatchdogFeeds: () => watchdogFeeds,
  };
}

describe('KapSubagentEvents', () => {
  it('后台任务 started/completed 幂等去重并在换代时清空 tombstone', () => {
    const h = createSubagentHarness();
    h.sub.onBackgroundTask('background.task.started', { info: { taskId: 't1', description: '索引代码' } });
    h.sub.onBackgroundTask('background.task.completed', { info: { taskId: 't1' } });
    // 同代重复 completed 不重复记账，但 drainLedgerForGeneration 后清空 tombstone
    h.sub.onBackgroundTask('background.task.completed', { info: { taskId: 't1' } });
    expect(h.sub.terminalTaskTombstones.has('g1:t1')).toBe(true);
    expect(h.sub.hasPendingBackground()).toBe(true); // pending channel awaiting claim

    h.sub.drainLedgerForGeneration();
    expect(h.sub.terminalTaskTombstones.size).toBe(0);
    expect(h.sub.hasPendingBackground()).toBe(false);
    expect(h.events.some((e) => e.type === 'background.status' && e.change === 'started')).toBe(true);
  });

  it('未注册 parentToolCallId 的扁平 task 帧先挂起，parent 到来后按序 flush，task.list 清理陈旧挂起', () => {
    const h = createSubagentHarness();
    h.sub.onTaskFrame({
      session_id: 'sess-1',
      agent_id: KAP_MAIN_AGENT_ID,
      task_id: 'task-9',
      kind: 'subagent',
      child_agent_id: 'child-9',
      parent_tool_call_id: 'tc-parent',
      status: 'running',
    });
    expect(h.appliedFrames).toHaveLength(0);
    expect(h.sub.pendingTaskFrames.has('task-9')).toBe(true);

    h.sub.agentToolCalls.add('tc-parent');
    h.sub.flushPendingTaskFrames('tc-parent');
    expect(h.appliedFrames).toHaveLength(1);
    expect(h.appliedFrames[0]?.task.taskId).toBe('task-9');

    // task.list 到达时清除同 owner 未冲刷的陈旧缓冲
    h.sub.onTaskFrame({
      session_id: 'sess-1',
      agent_id: KAP_MAIN_AGENT_ID,
      task_id: 'task-stale',
      kind: 'subagent',
      child_agent_id: 'child-stale',
      parent_tool_call_id: 'tc-missing',
      status: 'running',
    });
    expect(h.sub.pendingTaskFrames.has('task-stale')).toBe(true);

    h.sub.onTaskListFrame({
      session_id: 'sess-1',
      agent_id: KAP_MAIN_AGENT_ID,
      tasks: [],
    });
    expect(h.sub.pendingTaskFrames.has('task-stale')).toBe(false);
    expect(h.appliedLists).toEqual([{ owner: KAP_MAIN_AGENT_ID, count: 0 }]);
    expect(h.getWatchdogFeeds()).toBeGreaterThan(0);
  });

  it('terminateCleanup 取消在途子代理卡并重置背景台账', () => {
    const h = createSubagentHarness();
    h.sub.onSubagentLifecycle('subagent.spawned', {
      subagentId: 'sub-1',
      parentToolCallId: 'tc-1',
      description: '分析架构',
      swarmIndex: 0,
    });
    expect(h.sub.subagents.has('sub-1')).toBe(true);

    h.sub.terminateCleanup();
    expect(h.sub.subagents.size).toBe(0);
    expect(
      h.events.some(
        (e) =>
          e.type === 'tool.upsert' &&
          e.toolCallId === 'subagent:sub-1' &&
          e.status === 'canceled',
      ),
    ).toBe(true);
  });
});
