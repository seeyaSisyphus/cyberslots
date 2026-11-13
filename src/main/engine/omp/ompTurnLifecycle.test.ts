import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { captureTaskPrompt } from '@shared/subagentTranscript';
import { BackgroundLedger } from '../backgroundLedger';
import { ToolCardController } from '../lifecycle/toolCardController';
import { SettledTools, buildToolCard } from '../toolCard';
import { TurnUsageAccumulator } from '../turnUsage';
import { TurnWatchdog } from '../turnWatchdog';
import { OmpApprovalMode } from './approvalMode';
import { OmpBackgroundJobs } from './ompBackgroundJobs';
import { OmpControlPlane } from './ompControlPlane';
import { OmpSubagentBatch } from './ompSubagentBatch';
import { OmpSubagentCoordinator } from './ompSubagentCoordinator';
import { OmpTurnLifecycle } from './ompTurnLifecycle';

function setup() {
  const events: EngineEvent[] = [];
  const settledTools = new SettledTools();
  const turnUsage = new TurnUsageAccumulator();
  const bgLedger = new BackgroundLedger({ emit: () => {}, log: () => {} }, { pendingChannel: false });
  const turnWatchdog = new TurnWatchdog(() => 5, () => {}, () => {});
  const approvalMode = new OmpApprovalMode('default', {
    hasActiveTurn: () => false,
    hasSession: () => true,
    isDisposed: () => false,
    emitModes: () => {},
    pendingApprovalIds: () => [],
    approve: () => {},
    respawn: async () => 'default',
    reportError: () => {},
    reportStatus: () => {},
    logError: () => {},
  });
  const toolCards = new ToolCardController({
    emit: (e) => events.push(e),
    getCwd: () => '/tmp/project',
    terminalMode: 'full',
    openMode: 'patch',
    settled: settledTools,
  });

  let coord!: OmpSubagentCoordinator;
  const batch = new OmpSubagentBatch({
    settledTools,
    turnUsage,
    getTurnId: () => 1,
    getActiveTurnId: () => 1,
    isSessionSettled: () => false,
    emitSubagentStream: (k, f) => coord.onSubagentStream(k, f),
    emitSubagentCard: (v, x) => coord.emitSubagentCard(v, x),
    emitSubagentDuration: () => {},
  });
  const background = new OmpBackgroundJobs({
    bgLedger,
    emit: (e) => events.push(e),
    getSpawnGen: () => 1,
    getToolTitle: () => undefined,
    findViewByEngineId: (id) => batch.findViewByEngineId(id),
    getSubagents: () => batch.subagents.values(),
    isAmbiguousId: (id) => batch.ambiguousIds.has(id),
    backfillSubagentResults: (t, at) => batch.backfillSubagentResults(t, at),
    emitSubagentCard: (v, x) => coord.emitSubagentCard(v, x),
    harvestSubagentUsage: () => batch.harvestSubagentUsage(),
  });
  coord = new OmpSubagentCoordinator({
    batch,
    background,
    settledTools,
    getCwd: () => '/tmp/project',
    getTurnId: () => 1,
    getActiveTurnId: () => 1,
    isSessionSettled: () => false,
    requireTransport: () => ({ request: vi.fn().mockResolvedValue({ success: true }) }),
    emitTaskToolCard: (input) => {
      const c = buildToolCard({ ...input, toolKind: 'task', toolName: 'task' }, { cwd: '/tmp/project', settled: settledTools });
      if (c) events.push(c);
    },
  });
  const controlPlane = new OmpControlPlane({
    emit: (e) => events.push(e),
    turnWatchdog,
    approvalMode,
    getCwd: () => '/tmp/project',
    getUnattended: () => false,
    getHostMcpServers: () => undefined,
    getTurnId: () => 1,
    hasActiveTurn: () => false,
    getTransport: () => undefined,
    requireTransport: () => ({ request: vi.fn().mockResolvedValue({ success: true }) }),
    emitError: (source, message, code) => events.push({ type: 'error', source, message, ...(code ? { code } : {}) }),
    emitQuestionRequest: (req) => events.push({ type: 'permission.request', ...req, isQuestion: true }),
  });

  const tl = new OmpTurnLifecycle({
    emit: (e) => events.push(e),
    turnWatchdog,
    turnUsage,
    toolCards,
    bgLedger,
    approvalMode,
    background,
    batch,
    subagentCoord: coord,
    controlPlane,
    getCwd: () => '/tmp/project',
    captureTaskPrompt,
    getLastUsageUsed: () => undefined,
    getEffectiveContextWindow: () => undefined,
    requireTransport: () => ({ request: vi.fn().mockResolvedValue({ success: true }) }),
    emitError: (source, message, code, status, transient, retry) =>
      events.push({
        type: 'error',
        source,
        message,
        ...(code ? { code } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(transient !== undefined ? { transient } : {}),
        ...(retry?.text ? { retryText: retry.text } : {}),
      }),
    refreshContextUsage: async () => undefined,
  });

  return { tl, events, bgLedger };
}

describe('OmpTurnLifecycle', () => {
  it('opens turn, promotes narration blocks, and settles with idle status', () => {
    const { tl, events } = setup();
    const id = tl.openTurn(true);
    expect(id).toBe(1);
    tl.onMessageEnd({
      type: 'message_end',
      messageId: 'm1',
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'narration reply', narration: true }],
      },
    });
    expect(events).toContainEqual({ type: 'thinking.promote', turnId: 1, text: 'narration reply', messageId: 'm1' });

    tl.settleTurn('end_turn', { backgroundPending: false });
    expect(events.some((e) => e.type === 'turn.ended' && e.turnId === 1 && e.stopReason === 'end_turn')).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'session.status', status: 'idle' });
  });

  it('tracks auto retry lifecycle and recovers cleanly', () => {
    const { tl, events } = setup();
    tl.openTurn(false);
    tl.onAutoRetryStart({ type: 'auto_retry_start', errorId: 42, attempt: 1, maxAttempts: 3, delayMs: 500 });
    tl.onAutoRetryEnd({ type: 'auto_retry_end', attempt: 1, success: true });
    expect(events.some((e) => e.type === 'turn.retry.scheduled' && e.retryId === 'omp-retry-42')).toBe(true);
    expect(events.some((e) => e.type === 'turn.retry.recovered' && e.retryId === 'omp-retry-42')).toBe(true);
  });
});
