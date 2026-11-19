import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { BackgroundLedger } from '../backgroundLedger';
import { TurnLifecycleKernel } from '../ir';
import { SettledTools, buildToolCard } from '../toolCard';
import { TurnUsageAccumulator } from '../turnUsage';
import { OmpBackgroundJobs } from './ompBackgroundJobs';
import { OmpSubagentBatch } from './ompSubagentBatch';
import { OmpSubagentCoordinator } from './ompSubagentCoordinator';

function setup() {
  const events: EngineEvent[] = [];
  const settledTools = new SettledTools();
  const kernel = new TurnLifecycleKernel({
    sessionId: 'coord-test',
    engine: 'omp',
    emit: (e) => events.push(e),
  });
  const turnUsage = new TurnUsageAccumulator();
  const bgLedger = new BackgroundLedger({ emit: () => {}, log: () => {} }, { pendingChannel: false });
  let coord!: OmpSubagentCoordinator;

  const batch = new OmpSubagentBatch({
    settledTools,
    turnUsage,
    getTurnId: () => 1,
    getActiveTurnId: () => 1,
    isSessionSettled: () => false,
    emitSubagentStream: (viewKey, frame) => coord.onSubagentStream(viewKey, frame),
    emitSubagentCard: (view, extra) => coord.emitSubagentCard(view, extra),
    emitSubagentDuration: () => {},
  });

  const background = new OmpBackgroundJobs({
    bgLedger,
    emitFrame: (f) => kernel.applyIntent(f),
    getSpawnGen: () => 1,
    getToolTitle: () => undefined,
    findViewByEngineId: (id) => batch.findViewByEngineId(id),
    getSubagents: () => batch.subagents.values(),
    isAmbiguousId: (id) => batch.ambiguousIds.has(id),
    backfillSubagentResults: (text, at) => batch.backfillSubagentResults(text, at),
    emitSubagentCard: (view, extra) => coord.emitSubagentCard(view, extra),
    harvestSubagentUsage: () => batch.harvestSubagentUsage(),
  });

  const requestMock = vi.fn().mockResolvedValue({ success: true, data: { cancelled: true, subagents: [] } });
  coord = new OmpSubagentCoordinator({
    batch,
    background,
    settledTools,
    getCwd: () => '/tmp/project',
    getTurnId: () => 1,
    getActiveTurnId: () => 1,
    isSessionSettled: () => false,
    requireTransport: () => ({ request: requestMock }),
    emitTaskToolCard: (input) => {
      const card = buildToolCard(
        { ...input, toolKind: 'task', toolName: 'task' },
        { cwd: '/tmp/project', settled: settledTools },
      );
      if (card) events.push(card);
    },
  });

  return { coord, batch, events, requestMock };
}

describe('OmpSubagentCoordinator', () => {
  it('routes lifecycle started and completed frames and emits task card', () => {
    const { coord, events } = setup();
    coord.onSubagentFrame('subagent_lifecycle', {
      type: 'subagent_lifecycle',
      payload: { id: 'sub1', parentToolCallId: 'p1', status: 'started', agent: 'explore', detached: true },
    });
    expect(events.some((e) => e.type === 'tool.upsert' && e.status === 'in_progress')).toBe(true);

    coord.onSubagentFrame('subagent_lifecycle', {
      type: 'subagent_lifecycle',
      payload: { id: 'sub1', parentToolCallId: 'p1', status: 'completed' },
    });
    expect(events.some((e) => e.type === 'tool.upsert' && e.status === 'completed')).toBe(true);
  });

  it('calls cancelSubagent over transport', async () => {
    const { coord, requestMock } = setup();
    const cancelled = await coord.cancelSubagent('sub-99');
    expect(cancelled).toBe(true);
    expect(requestMock).toHaveBeenCalledWith(
      { type: 'cancel_subagent', subagentId: 'sub-99' },
      expect.any(Object),
    );
  });
});
