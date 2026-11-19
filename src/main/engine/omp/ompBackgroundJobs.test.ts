import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { BackgroundLedger } from '../backgroundLedger';
import { TurnLifecycleKernel } from '../ir';
import { OmpBackgroundJobs } from './ompBackgroundJobs';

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
    expect(bgLedger.alive).toBe(2);

    // isTerminal=true settles synthetic key but keeps live bash async task alive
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
});
