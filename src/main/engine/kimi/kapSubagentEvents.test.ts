import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { buildTranscriptMessages } from '@shared/subagentTranscript';
import { TurnLifecycleKernel } from '../ir';
import { KAP_MAIN_AGENT_ID, KapSubagentEvents, type KapSubagentEventsHost } from './kapSubagentEvents';
import { displayViewCore } from './kapToolView';
import type { TranscriptTask } from './kapTranscriptIngress';

function createSubagentHarness() {
  const events: EngineEvent[] = [];
  const appliedFrames: Array<{ task: TranscriptTask; meta: unknown }> = [];
  const appliedLists: Array<{ owner: string; count: number }> = [];
  const audits: Array<{ kind: string; summary: unknown }> = [];
  let watchdogFeeds = 0;

  const kernel = new TurnLifecycleKernel({
    sessionId: 'kap-subagent-test',
    engine: 'kimi',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/repo', cleanTitle: 'always' },
  });

  const host: KapSubagentEventsHost = {
    emitFrame: (frame) => kernel.applyIntent(frame),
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

  const sub = new KapSubagentEvents(host);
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

  it('★ 子代理同 toolCallId 二次 tool.call.started（裸名 → enriched）原地 patch 同 seq，不产重复幽灵 in_progress', () => {
    const h = createSubagentHarness();
    h.sub.onSubagentLifecycle('subagent.spawned', {
      subagentId: 'sub-enrich',
      subagentName: 'explore',
      description: '审核阶段一行为契约',
      swarmIndex: 0,
    });
    const view = h.sub.subagents.get('sub-enrich')!;
    // 复用真实 displayViewCore 逻辑：覆盖 display.kind=command/file_io → execute/read
    const hostWithDisplay = (h.sub as unknown as { host: KapSubagentEventsHost }).host;
    hostWithDisplay.displayView = (d) => displayViewCore(d);

    // 1. 裸 started（尚无 display / args）
    h.sub.onSubagentStream('tool.call.started', { toolCallId: 'tc-1', name: 'Bash' }, view);
    // 2. enriched started（display 与 args 就绪，同 toolCallId）
    h.sub.onSubagentStream(
      'tool.call.started',
      {
        toolCallId: 'tc-1',
        name: 'Bash',
        display: { kind: 'command', command: 'git diff' },
        args: { command: 'git diff' },
      },
      view,
    );
    // 3. 意外的迟到裸帧不得把已 enriched 的条目降级回 Bash / other
    h.sub.onSubagentStream('tool.call.started', { toolCallId: 'tc-1', name: 'Bash' }, view);
    // 4. tool.result 收尾
    h.sub.onSubagentStream(
      'tool.result',
      { toolCallId: 'tc-1', name: 'Bash', output: 'diff ok', isError: false },
      view,
    );

    const tx = view.stream.transcript;
    expect(tx.filter((e) => e.kind === 'tool_call')).toHaveLength(1);
    expect(tx[0]).toMatchObject({
      seq: 1,
      kind: 'tool_call',
      toolCallId: 'tc-1',
      text: 'git diff',
      toolName: 'Bash',
      toolKind: 'execute',
      input: '{"command":"git diff"}',
    });
    expect(tx[1]).toMatchObject({
      seq: 2,
      kind: 'tool_result',
      toolCallId: 'tc-1',
      output: 'diff ok',
      ok: true,
    });

    const msgs = buildTranscriptMessages(tx, { closed: false });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      kind: 'tool_call',
      title: 'git diff',
      toolName: 'Bash',
      toolKind: 'execute',
      status: 'completed',
    });
  });
});
