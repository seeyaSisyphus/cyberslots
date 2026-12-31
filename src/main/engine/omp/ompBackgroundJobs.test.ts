import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { BackgroundLedger } from '../backgroundLedger';
import { TurnLifecycleKernel } from '../ir';
import { SubagentStream } from '../subagentStream';
import { OmpBackgroundJobs } from './ompBackgroundJobs';
import type { SubagentView } from './ompWire';

function makeDetachedView(id: string, parentToolCallId: string): SubagentView {
  return {
    id,
    viewKey: `${parentToolCallId}:${id}`,
    cardId: parentToolCallId,
    parentToolCallId,
    turnId: 1,
    title: id,
    detached: true,
    splitCard: false,
    stream: new SubagentStream({ emit: () => {} }),
    line: '',
    confirmed: true,
    resultLen: 0,
    terminated: false,
  };
}

function makeJobs() {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'bg-jobs-test',
    engine: 'omp',
    emit: (e) => events.push(e),
  });
  const bgLedger = new BackgroundLedger(
    { emit: (s) => kernel.ingest({ kind: 'background.status', ...s }), log: () => {} },
    { pendingChannel: false },
  );
  const backfillSubagentResults = vi.fn();
  const jobs = new OmpBackgroundJobs({
    bgLedger,
    emitFrame: (f) => kernel.applyIntent(f),
    getSpawnGen: () => 2,
    getToolTitle: () => 'Read agent://SubA',
    findViewByEngineId: () => undefined,
    getSubagents: () => [],
    isAmbiguousId: () => false,
    backfillSubagentResults,
    emitSubagentCard: vi.fn(),
    harvestSubagentUsage: vi.fn(),
  });
  return { jobs, bgLedger, events, backfillSubagentResults };
}

describe('OmpBackgroundJobs', () => {
  it('registers running async jobs with generation-isolated taskIds and keeps live jobs across isTerminal', () => {
    const { jobs, bgLedger, events } = makeJobs();
    jobs.observeAsyncJob({ details: { async: { jobId: 'bg_1', state: 'running', type: 'bash' } } }, { toolCallId: 'tc-1', title: 'npm test' });
    expect(bgLedger.alive).toBe(1);
    expect(events.some((e) => e.type === 'background.task.upsert' && e.task.id === 'async:2:bg_1')).toBe(true);

    jobs.registerAsyncWork();
    // 逐任务已出账：合成 key 只在账本无存活条目时兜底，不叠加同一份工作。
    expect(bgLedger.alive).toBe(1);

    // isTerminal=true keeps live bash async task alive
    jobs.settleBackgroundJobs({ keepLiveAsyncJobs: true });
    expect(bgLedger.alive).toBe(1);

    jobs.observeAsyncJob({ details: { async: { jobId: 'bg_1', state: 'completed', type: 'bash' } } });
    expect(bgLedger.alive).toBe(0);
    expect(events.some((e) => e.type === 'background.task.settled' && e.taskId === 'async:2:bg_1' && e.status === 'completed')).toBe(true);
  });

  it('settles unresolved async tasks as lost when session ends', () => {
    const { jobs, events } = makeJobs();
    jobs.observeAsyncJob({ details: { async: { jobId: 'bg_9', state: 'running', type: 'eval' } } });
    jobs.settleLostBackgroundTasks('exited');
    expect(events.some((e) => e.type === 'background.task.settled' && e.taskId === 'async:2:bg_9' && e.status === 'lost' && e.error === 'exited')).toBe(true);
  });

  it('scans tool result text and deduplicates non-relevant update frames', () => {
    const { jobs, backfillSubagentResults } = makeJobs();
    jobs.scanToolResultText('c1', 'bash', 'short <task-result>ignored later', 'update');
    expect(backfillSubagentResults).toHaveBeenCalledTimes(1);
    jobs.scanToolResultText('c1', 'bash', 'short', 'update');
    expect(backfillSubagentResults).toHaveBeenCalledTimes(1);
  });

  it('tracks detached subagent in bgLedger across isTerminal and settles ledger + rail together', () => {
    const { jobs, bgLedger, events } = makeJobs();
    const view = makeDetachedView('SubA', 'call_sub_1');

    jobs.ensureSubagentBackgroundTask(view);
    expect(bgLedger.alive).toBe(1);
    expect(events.some((e) => e.type === 'background.task.upsert' && e.task.id === 'subagent:call_sub_1:SubA')).toBe(
      true,
    );

    jobs.registerAsyncWork();
    // detached 子代理已按任务出账（alive=1），等价的 awaitingAsyncWork 信号不再叠合成 key。
    expect(bgLedger.alive).toBe(1);

    // isTerminal=true preserves live detached subagent key.
    jobs.settleBackgroundJobs({ keepLiveAsyncJobs: true });
    expect(bgLedger.alive).toBe(1);

    jobs.settleSubagentBackgroundTask(view, 'completed');
    expect(bgLedger.alive).toBe(0);
    expect(
      events.some(
        (e) =>
          e.type === 'background.task.settled' &&
          e.taskId === 'subagent:call_sub_1:SubA' &&
          e.status === 'completed',
      ),
    ).toBe(true);
  });

  it('drains residual bgTaskSigs keys as lost even when getSubagents no longer yields the view', () => {
    const { jobs, events } = makeJobs();
    const view = makeDetachedView('OrphanSub', 'call_orphan');

    jobs.ensureSubagentBackgroundTask(view);
    // makeJobs().getSubagents returns [] — residual key must still be settled as lost.
    jobs.settleLostBackgroundTasks('ceiling');
    expect(
      events.some(
        (e) =>
          e.type === 'background.task.settled' &&
          e.taskId === 'subagent:call_orphan:OrphanSub' &&
          e.status === 'lost' &&
          e.error === 'ceiling',
      ),
    ).toBe(true);
  });
});
