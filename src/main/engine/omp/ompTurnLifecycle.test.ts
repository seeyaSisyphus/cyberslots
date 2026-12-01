import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { BackgroundLedger } from '../backgroundLedger';
import { QuestionKernelController, TurnLifecycleKernel } from '../ir';
import { SettledTools } from '../toolCard';
import { TurnUsageAccumulator } from '../turnUsage';
import { TurnWatchdog } from '../turnWatchdog';
import { OmpApprovalMode } from './approvalMode';
import { OmpBackgroundJobs } from './ompBackgroundJobs';
import { OmpControlPlane } from './ompControlPlane';
import { OmpSubagentBatch } from './ompSubagentBatch';
import { OmpSubagentCoordinator } from './ompSubagentCoordinator';
import { OmpTurnLifecycle } from './ompTurnLifecycle';
import { decodeOmpTaskToolCardFrame } from './ompWireDecoder';

function setup() {
  const events: EngineEvent[] = [];
  const settledTools = new SettledTools();
  const kernel = new TurnLifecycleKernel({
    sessionId: 'omp-tl-test',
    engine: 'omp',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/project', settled: settledTools },
  });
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
    emitFrame: (f) => kernel.applyIntent(f),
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
    emitTaskToolCard: (input) => kernel.ingest(decodeOmpTaskToolCardFrame(input)),
  });
  const questionKernel = new QuestionKernelController(
    { flow: 'multi-step-form', settleOpenOnTurnEnd: true, supportsBackNavigation: true, defaultSkipOptionId: 'skip' },
    kernel,
  );
  const controlPlane = new OmpControlPlane({
    kernel,
    applyDecodeResult: (result) => kernel.applyDecodeResult(result),
    questionKernel,
    settleQuestionsOnTurnEnd: (opts) =>
      questionKernel.submit({
        kind: 'question.control',
        op: 'turn-ended',
        reason: opts?.reason ?? 'turn-end',
        ...(opts?.turnId === undefined ? {} : { turnId: opts.turnId }),
        forceSettle: true,
        emitResolved: opts?.emitResolved !== false,
      }),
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
    emitQuestionRequest: (req) => kernel.ingest({ kind: 'permission.request', ...req, isQuestion: true }),
  });

  const tl = new OmpTurnLifecycle({
    kernel,
    turnWatchdog,
    turnUsage,
    bgLedger,
    approvalMode,
    background,
    batch,
    subagentCoord: coord,
    controlPlane,
    getCwd: () => '/tmp/project',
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

  return { tl, kernel, events, bgLedger };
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

  it('routes prompt settlement through TurnLifecycleKernel and isolates stale epochs', async () => {
    const { tl, kernel, events } = setup();
    const pending = tl.beginPrompt('p-1');
    expect(kernel.key()).toEqual({ sessionId: 'omp-tl-test', adapterEpoch: 1 });
    expect(kernel.state()).toBe('running');

    const waitPromise = tl.waitPromptSettled(pending);
    tl.settleTurn('end_turn', { backgroundPending: false });
    await expect(waitPromise).resolves.toBeUndefined();
    expect(kernel.state()).toBe('idle');

    // Advancing epoch isolates any in-flight prompt opened in the previous epoch.
    const stale = tl.beginPrompt('p-2');
    const staleWait = tl.waitPromptSettled(stale);
    expect(kernel.advanceEpoch()).toBe(2);
    await expect(staleWait).rejects.toThrow('adapter-epoch-advanced');
    // Previous epoch turn.ended emitted only once (no duplicate on stale rejection).
    expect(events.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
  });

  it('stop 后紧跟 todo_reminder 发出精确 text.continued，重复提醒不重复发且支持 narration 提升与缺省 messageId 回落', () => {
    const { tl, events } = setup();
    tl.openTurn(true);
    tl.onMessageFrame({
      type: 'message_update',
      messageId: 'm-stop',
      assistantMessageEvent: { type: 'text_delta', delta: '完整方案' },
    });
    tl.onMessageEnd({
      type: 'message_end',
      messageId: 'm-stop',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: '完整方案' }],
      },
    });
    // OMP 真实线序：turn_end 夹在 message_end(stop) 与 todo_reminder 之间，不得清空暂存。
    tl.onTurnEnd({
      type: 'turn_end',
      message: { role: 'assistant', stopReason: 'stop', duration: 120 },
    });
    tl.onTodoReminder({
      type: 'todo_reminder',
      todos: [{ content: '收尾项', status: 'pending' }],
    });
    const continued = events.filter((e) => e.type === 'text.continued');
    expect(continued).toEqual([
      { type: 'text.continued', turnId: 1, messageId: 'm-stop', reason: 'todo_reminder' },
    ]);

    // 同一消息已消费，紧接第二条 todo_reminder 不重复补发。
    tl.onTodoReminder({
      type: 'todo_reminder',
      todos: [{ content: '收尾项', status: 'pending' }],
    });
    expect(events.filter((e) => e.type === 'text.continued')).toHaveLength(1);

    // narration:true 提升的正文且 message_end 缺省顶层 messageId → 回落 currentMessageId。
    tl.onMessageFrame({
      type: 'message_update',
      messageId: 'm-narr',
      assistantMessageEvent: { type: 'thinking_delta', delta: '直接交付的正文' },
    });
    tl.onMessageEnd({
      type: 'message_end',
      message: {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'thinking', thinking: '直接交付的正文', narration: true }],
      },
    });
    tl.onTodoReminder({
      type: 'todo_reminder',
      todos: [{ content: '另一待办', status: 'in_progress' }],
    });
    expect(events.filter((e) => e.type === 'text.continued')).toEqual([
      { type: 'text.continued', turnId: 1, messageId: 'm-stop', reason: 'todo_reminder' },
      { type: 'text.continued', turnId: 1, messageId: 'm-narr', reason: 'todo_reminder' },
    ]);
  });

  it('toolUse / error / aborted / length / 空白 / 在途重试 / 后续工具或消息打断 / 空 todos / 无活跃回合均不发 text.continued', () => {
    const reminder = { type: 'todo_reminder', todos: [{ content: 't', status: 'pending' }] };

    // 1) 无活跃回合
    {
      const { tl, events } = setup();
      tl.onMessageEnd({
        type: 'message_end',
        messageId: 'm0',
        message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'body' }] },
      });
      tl.onTodoReminder(reminder);
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }

    // 2) 非 stop 收尾 / errorStatus / 空白正文
    for (const msg of [
      { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: '先调工具' }] },
      { role: 'assistant', stopReason: 'error', content: [{ type: 'text', text: 'err' }] },
      { role: 'assistant', stopReason: 'stop', errorStatus: 500, content: [{ type: 'text', text: 'http err' }] },
      { role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: 'abort' }] },
      { role: 'assistant', stopReason: 'length', content: [{ type: 'text', text: 'cut' }] },
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '   \n  ' }] },
      {
        role: 'assistant',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'text' }, { type: 'toolCall', id: 'tc1', name: 'bash', arguments: {} }],
      },
    ]) {
      const { tl, events } = setup();
      tl.openTurn(true);
      tl.onMessageEnd({ type: 'message_end', messageId: 'm-neg', message: msg });
      tl.onTodoReminder(reminder);
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }

    // 3) 在途 auto_retry
    {
      const { tl, events } = setup();
      tl.openTurn(true);
      tl.onAutoRetryStart({ type: 'auto_retry_start', errorId: 7, attempt: 1, maxAttempts: 3, delayMs: 100 });
      tl.onMessageEnd({
        type: 'message_end',
        messageId: 'm-retry',
        message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'retry' }] },
      });
      tl.onTodoReminder(reminder);
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }

    // 4) message_end(stop) 后遇新 message_update / onToolStart / role:'user' steer / 空 todos
    const emitStop = (tl: OmpTurnLifecycle) => {
      tl.openTurn(true);
      tl.onMessageEnd({
        type: 'message_end',
        messageId: 'm-ok',
        message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '完整方案' }] },
      });
    };
    {
      const { tl, events } = setup();
      emitStop(tl);
      tl.onMessageFrame({ type: 'message_update', messageId: 'm-next', assistantMessageEvent: { type: 'text_delta', delta: 'x' } });
      tl.onTodoReminder(reminder);
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }
    {
      const { tl, events } = setup();
      emitStop(tl);
      tl.onToolStart({ type: 'tool_execution_start', toolCallId: 'tc-2', toolName: 'bash', args: { command: 'ls' } });
      tl.onTodoReminder(reminder);
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }
    {
      const { tl, events } = setup();
      emitStop(tl);
      tl.onMessageEnd({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: 'steer' }] } });
      tl.onTodoReminder(reminder);
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }
    {
      const { tl, events } = setup();
      emitStop(tl);
      tl.onTodoReminder({ type: 'todo_reminder', todos: [] });
      expect(events.some((e) => e.type === 'text.continued')).toBe(false);
    }
  });
});
