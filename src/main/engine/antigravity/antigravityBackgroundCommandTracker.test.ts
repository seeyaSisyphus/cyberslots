import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import type { OpenExecuteToolSummary } from './antigravityBackgroundTask';
import { AntigravityBackgroundCommandTracker } from './antigravityBackgroundCommandTracker';
import { BackgroundLedger } from '../backgroundLedger';

function makeTracker(options?: {
  turnActive?: () => boolean;
  commandArgs?: Record<string, string>;
  openTools?: OpenExecuteToolSummary<'in_progress'>[];
}) {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'ag-bg-tracker-test',
    engine: 'antigravity',
    emit: (ev) => events.push(ev),
  });
  const upserts: Array<{
    update: Record<string, unknown>;
    isUpdate: boolean;
    extraContent?: Record<string, unknown>;
    forcedStatus?: string;
  }> = [];
  const continueReasons: string[] = [];
  let failureLatchCleared = 0;

  const background = new BackgroundLedger(
    { emit: (s) => kernel.applyIntent({ kind: 'background.status', ...s }), log: () => undefined },
    { pendingChannel: true, pendingTtlMs: 5_000 },
  );

  const tracker = new AntigravityBackgroundCommandTracker({
    background,
    emitFrame: (frame) => kernel.applyIntent(frame),
    upsertTool: (update, isUpdate, extraContent, forcedStatus) => {
      upserts.push({ update, isUpdate, extraContent: extraContent as Record<string, unknown> | undefined, forcedStatus });
    },
    getCommandArg: (callId) => options?.commandArgs?.[callId],
    listOpenExecuteTools: () => options?.openTools ?? [],
    isTurnActive: options?.turnActive ?? (() => true),
    clearFailureLatch: () => {
      failureLatchCleared += 1;
    },
    continueTurn: (reason) => continueReasons.push(reason),
  });

  return { tracker, background, events, upserts, continueReasons, getFailureLatchCleared: () => failureLatchCleared };
}

describe('AntigravityBackgroundCommandTracker', () => {
  it('tracks task-<n> background execute commands, settles on completion, and resets cleanly', () => {
    const ctx = makeTracker({ commandArgs: { 'call-1': 'npm run build' } });

    ctx.tracker.track(
      {
        toolCallId: 'call-1',
        content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: sess/task-7\nTask Description: build' } }],
      },
      'in_progress',
      'Run build',
    );
    expect(ctx.tracker.hasCall('call-1')).toBe(true);
    expect(ctx.background.hasPending()).toBe(true);
    expect(ctx.events.some((e) => e.type === 'background.task.upsert' && e.task.id === 'sess/task-7' && e.task.status === 'running')).toBe(true);

    // Non-terminal update keeps background tracking intact
    const keep = ctx.tracker.resolveToolUpdateExtra('call-1', 'in_progress', { toolCallId: 'call-1' }, { text: 'working' });
    expect(keep).toEqual({ text: 'working' });

    // Waiting input updates task view to waiting
    ctx.tracker.markWaiting({ taskId: 'sess/task-7', text: 'Continue? [y/N]' });
    expect(ctx.events.some((e) => e.type === 'background.task.upsert' && e.task.id === 'sess/task-7' && e.task.status === 'waiting')).toBe(true);

    // Task completion closes card, settles detail/ledger, clears failure latch, and continues turn
    ctx.tracker.settle({ taskId: 'sess/task-7', text: 'done', output: 'ok', exitCode: 0 }, true);
    expect(ctx.tracker.hasCall('call-1')).toBe(false);
    expect(ctx.getFailureLatchCleared()).toBe(1);
    expect(ctx.continueReasons).toEqual(['background-task']);
    expect(ctx.upserts.some((u) => u.update.toolCallId === 'call-1' && u.forcedStatus === 'completed')).toBe(true);
    expect(ctx.events.some((e) => e.type === 'background.task.settled' && e.taskId === 'sess/task-7' && e.status === 'completed')).toBe(true);

    // Track a second active task so clear() resets open detail entries
    ctx.tracker.track(
      {
        toolCallId: 'call-2',
        content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: sess/task-8\nTask Description: test' } }],
      },
      'in_progress',
      'Run test',
    );
    ctx.tracker.clear();
    expect(ctx.events.some((e) => e.type === 'background.task.reset')).toBe(true);
  });

  it('promotes open execute tools at turn end, links late task-<n>, and strips background on direct terminal update', () => {
    const promoteCtx = makeTracker({
      openTools: [{ id: 'call-open', title: 'sleep 20', command: 'sleep 20', status: 'in_progress' }],
    });

    promoteCtx.tracker.promoteAtTurnEnd([]);
    expect(promoteCtx.tracker.hasCall('call-open')).toBe(true);
    expect(promoteCtx.tracker.unlinked).toHaveLength(1);
    expect(promoteCtx.upserts.some((u) => u.update.toolCallId === 'call-open' && u.extraContent?.background === true)).toBe(true);

    // Late task-<n> links cleanly without changing ledger key
    promoteCtx.tracker.linkUnlinked('sess/task-99');
    expect(promoteCtx.tracker.unlinked).toHaveLength(0);
    expect(promoteCtx.tracker.byTask.get('sess/task-99')?.ledgerKey).toBe('call:call-open');

    // Direct terminal update without receipt strips background and settles ledger
    const stripped = promoteCtx.tracker.resolveToolUpdateExtra('call-open', 'failed', { toolCallId: 'call-open' }, { text: 'boom' });
    expect(stripped).toEqual({ background: false, text: 'boom' });
    expect(promoteCtx.tracker.hasCall('call-open')).toBe(false);
    expect(promoteCtx.events.some((e) => e.type === 'background.task.settled' && e.taskId === 'call:call-open' && e.status === 'failed')).toBe(true);

    // Prevent unused vi import warning check
    expect(vi).toBeDefined();
  });

  it('canceled task revokes ledger without terminated/continueTurn, and sanitizes multiline titles', () => {
    const multilineCmd = 'bash -lc "\necho step1\necho step2\n"';
    const ctx = makeTracker({
      commandArgs: { 'call-cancel': multilineCmd },
      openTools: [{ id: 'call-promote', title: multilineCmd, command: multilineCmd, status: 'in_progress' }],
    });

    ctx.tracker.track(
      {
        toolCallId: 'call-cancel',
        content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: sess/task-10' } }],
      },
      'in_progress',
      multilineCmd,
    );
    const startedEv = ctx.events.find(
      (e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status' && e.change === 'started',
    );
    expect(startedEv?.title).not.toContain('\n');

    ctx.tracker.settle({ taskId: 'sess/task-10', text: 'cancelled', output: '', canceled: true }, true);
    expect(ctx.continueReasons).toEqual([]);
    expect(ctx.events.some((e) => e.type === 'background.status' && e.change === 'terminated')).toBe(false);
    expect(ctx.events.some((e) => e.type === 'background.status' && e.change === 'reset')).toBe(true);
    expect(ctx.events.some((e) => e.type === 'background.task.settled' && e.taskId === 'sess/task-10' && e.status === 'canceled')).toBe(true);

    // Direct canceled tool update & promoted multiline title
    ctx.tracker.promoteAtTurnEnd([]);
    const promotedEv = ctx.events.filter(
      (e): e is Extract<EngineEvent, { type: 'background.status' }> => e.type === 'background.status' && e.change === 'started',
    ).at(-1);
    expect(promotedEv?.title).not.toContain('\n');

    const beforeTerminated = ctx.events.filter((e) => e.type === 'background.status' && e.change === 'terminated').length;
    ctx.tracker.resolveToolUpdateExtra('call-promote', 'canceled', { toolCallId: 'call-promote' }, { text: 'aborted' });
    expect(ctx.events.filter((e) => e.type === 'background.status' && e.change === 'terminated')).toHaveLength(beforeTerminated);
    expect(ctx.events.filter((e) => e.type === 'background.status').at(-1)).toMatchObject({ change: 'reset', alive: 0, pending: 0 });
    expect(ctx.events.some((e) => e.type === 'background.task.settled' && e.taskId === 'call:call-promote' && e.status === 'canceled')).toBe(true);
  });
});
