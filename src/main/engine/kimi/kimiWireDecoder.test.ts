import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@shared/types';
import {
  EngineSessionPipeline,
  ShadowDualRunComparator,
  TurnLifecycleKernel,
  validateCanonicalFrame,
  type CanonicalFrame,
} from '../ir';
import { DEFAULT_KIMI_FALLBACK_PROFILE } from './KimiKapAdapter';
import {
  decodeKapCompactFrame,
  decodeKapErrorFrame,
  decodeKapInternalFrame,
  decodeKapNotifyUserFrame,
  decodeKapPlanFrame,
  decodeKapStreamDeltaFrame,
  decodeKapSubagentCancelFrame,
  decodeKapSubagentModelFrame,
  decodeKapSubagentProgressFrame,
  decodeKapSubagentSpawnFrame,
  decodeKapSubagentTerminalFrame,
  decodeKapToolProgressFrame,
  parseKapErrorNoticeDetail,
  decodeKapToolResultFrame,
  decodeKapToolStartedFrame,
  decodeKimiWireEnvelope,
  decodeKimiWireResult,
  isKapDetachedQuestionToolItem,
} from './kimiWireDecoder';
import type { ConversationToolCallItem } from './kapTranscriptTypes';

const KIMI_SNAPSHOT_ROOT = join(process.cwd(), 'test', 'snapshots', 'kimi');

function readWireLines(scenario: string): unknown[] {
  const wirePath = join(KIMI_SNAPSHOT_ROOT, scenario, 'wire.jsonl');
  const raw = readFileSync(wirePath, 'utf8').trim().split('\n').slice(1);
  return raw.map((line) => JSON.parse(line));
}

describe('kimiWireDecoder (pure wire -> CanonicalFrame)', () => {
  it('decodes internal retry and permission.resolved frames with strict validation', () => {
    const scheduled = decodeKapInternalFrame('turn.retry', {
      turnId: 2,
      retryId: 'main:s1:0',
      phase: 'scheduled',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 500,
      nextAt: 1000,
      message: 'rate limited',
    });
    expect(scheduled).toMatchObject({
      kind: 'turn.retry.scheduled',
      turnId: 2,
      retryId: 'main:s1:0',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 500,
    });
    expect(validateCanonicalFrame(scheduled)).toEqual({ ok: true });

    const cancelled = decodeKapInternalFrame('turn.retry', {
      turnId: 2,
      retryId: 'main:s1:0',
      phase: 'cancelled',
    });
    expect(cancelled).toEqual({ kind: 'turn.retry.cancelled', turnId: 2, retryId: 'main:s1:0' });

    expect(decodeKapInternalFrame('turn.retry', { turnId: 2, retryId: ' ', phase: 'started' })).toBeUndefined();

    const resolved = decodeKapInternalFrame('permission.resolved', {
      requestId: 'req-1',
      optionId: ['a', 'b'],
      note: 'ok',
    });
    expect(resolved).toEqual({
      kind: 'permission.resolved',
      requestId: 'req-1',
      optionId: ['a', 'b'],
      note: 'ok',
    });
    expect(validateCanonicalFrame(resolved)).toEqual({ ok: true });
  });

  it('decodes deltas, plan updates, and explicit patch/snapshot tool lifecycle frames', () => {
    const textDelta = decodeKapStreamDeltaFrame('assistant.delta', { delta: 'hi' }, 1);
    const thinkDelta = decodeKapStreamDeltaFrame('thinking.delta', { delta: 'hmm' }, 1);
    expect(textDelta).toEqual({ kind: 'text.delta', turnId: 1, text: 'hi' });
    expect(thinkDelta).toEqual({ kind: 'thinking.delta', turnId: 1, text: 'hmm' });
    expect(decodeKapStreamDeltaFrame('assistant.delta', { delta: '' }, 1)).toBeUndefined();

    const plan = decodeKapPlanFrame(
      { name: 'TodoList', args: { todos: [{ id: '1', title: 'Test', status: 'in_progress' }] } },
      3,
    );
    expect(plan?.kind).toBe('plan.update');
    expect(validateCanonicalFrame(plan)).toEqual({ ok: true });

    const notify = decodeKapNotifyUserFrame({
      turnId: 1,
      toolCallId: 'n1',
      args: { title: 'Step', message: 'Running' },
      fallbackTitle: 'Progress',
    });
    expect(notify).toMatchObject({ kind: 'tool.upsert', mode: 'patch', toolCallId: 'n1', title: 'Step' });

    const started = decodeKapToolStartedFrame({
      turnId: 1,
      toolCallId: 'tc1',
      title: 'Bash',
      toolName: 'Bash',
      toolKind: 'execute',
      content: { command: 'ls' },
      locations: ['src/index.ts'],
    });
    expect(started?.mode).toBe('patch');
    expect(validateCanonicalFrame(started)).toEqual({ ok: true });

    const progress = decodeKapToolProgressFrame({ toolCallId: 'tc1', update: { text: 'a\nb' } }, 1);
    expect(progress).toMatchObject({ kind: 'tool.upsert', mode: 'patch', content: { progress: { line: 'b' } } });
    expect(decodeKapToolProgressFrame({ toolCallId: '', update: { text: 'x' } }, 1)).toBeUndefined();

    const receiptMerged = decodeKapToolResultFrame({
      turnId: 1,
      toolCallId: 'tc1',
      isError: false,
      toolName: 'Agent',
      receipt: { brief: 'bg', merged: true, existingStatus: 'in_progress' },
    });
    expect(receiptMerged).toMatchObject({
      kind: 'tool.upsert',
      mode: 'snapshot',
      status: 'in_progress',
      content: { receipt: true, background: true, text: 'bg' },
    });

    const settled = decodeKapToolResultFrame({
      turnId: 1,
      toolCallId: 'tc1',
      isError: true,
      output: 'boom',
    });
    expect(settled).toMatchObject({ kind: 'tool.upsert', mode: 'snapshot', status: 'failed' });

    const compactOpen = decodeKapCompactFrame({
      turnId: 4,
      toolCallId: 'c1',
      title: 'Compacting',
      status: 'in_progress',
    });
    const compactDone = decodeKapCompactFrame({
      turnId: 4,
      toolCallId: 'c1',
      title: 'Compacted',
      status: 'completed',
    });
    expect(compactOpen?.mode).toBe('patch');
    expect(compactDone?.mode).toBe('snapshot');

    const err = decodeKapErrorFrame({ code: 'rate_limit', message: 'slow down', retryable: true }, 1, 'Unknown');
    expect(err).toMatchObject({ kind: 'error', transient: true, message: 'slow down' });
    expect(validateCanonicalFrame(err)).toEqual({ ok: true });

    const quotaErr = decodeKapErrorFrame(
      {
        code: 'provider.api_error',
        name: 'APIProviderQuotaExhaustedError',
        status_code: 429,
        retryable: false,
        message: "You've reached your monthly usage limit.",
      },
      1,
      'Unknown',
    );
    expect(quotaErr).toMatchObject({
      kind: 'error',
      source: 'provider',
      transient: false,
      quotaExhausted: true,
      status: 429,
      message: "You've reached your monthly usage limit.",
    });
    expect(validateCanonicalFrame(quotaErr)).toEqual({ ok: true });

    const invalidStatusErr = decodeKapErrorFrame(
      { code: 'provider.api_error', status_code: 0, message: 'zero status' },
      1,
      'Unknown',
    );
    expect(invalidStatusErr.kind === 'error' ? invalidStatusErr.status : 'bad').toBeUndefined();

    expect(
      parseKapErrorNoticeDetail(
        JSON.stringify({
          name: 'APIProviderQuotaExhaustedError',
          retryable: false,
          details: { statusCode: 429 },
        }),
      ),
    ).toEqual({
      name: 'APIProviderQuotaExhaustedError',
      retryable: false,
      status: 429,
    });
    expect(parseKapErrorNoticeDetail('{"status_code":503}')).toEqual({
      name: undefined,
      retryable: undefined,
      status: 503,
    });
    expect(parseKapErrorNoticeDetail('{"status_code":0}')).toBeUndefined();
    expect(parseKapErrorNoticeDetail('plain detail')).toBeUndefined();
    expect(parseKapErrorNoticeDetail('{broken')).toBeUndefined();
    expect(parseKapErrorNoticeDetail('{}')).toBeUndefined();

    const envEnded = decodeKimiWireEnvelope({
      type: 'turn.ended',
      turn: {
        ordinal: 3,
        outcome: 'failed',
        error: {
          code: 'provider.api_error',
          name: 'APIProviderQuotaExhaustedError',
          status_code: 429,
          retryable: false,
          message: "You've reached your monthly usage limit.",
        },
      },
    });
    expect(envEnded).toHaveLength(2);
    expect(envEnded[0]).toMatchObject({
      kind: 'error',
      turnId: 3,
      quotaExhausted: true,
      status: 429,
    });
    expect(envEnded[1]).toMatchObject({
      kind: 'turn.ended',
      turnId: 3,
      stopReason: 'error',
      quotaExhausted: true,
    });

    const envNotice = decodeKimiWireEnvelope({
      type: 'notice',
      level: 'error',
      code: 'provider.api_error',
      title: "You've reached your monthly usage limit.",
      detail: JSON.stringify({
        name: 'APIProviderQuotaExhaustedError',
        retryable: false,
        details: { statusCode: 429 },
      }),
    });
    expect(envNotice[0]).toMatchObject({
      kind: 'error',
      source: 'provider',
      quotaExhausted: true,
      status: 429,
      transient: false,
      message: "You've reached your monthly usage limit.",
    });

    const envUnknownJsonNotice = decodeKimiWireEnvelope({
      type: 'notice',
      level: 'error',
      code: 'provider.api_error',
      title: 'Clean Notice Title',
      detail: '{"extra":true}',
    });
    expect(envUnknownJsonNotice[0]).toMatchObject({
      kind: 'error',
      message: 'Clean Notice Title',
    });

    const envPlainDetailNotice = decodeKimiWireEnvelope({
      type: 'notice',
      level: 'error',
      code: 'provider.connection_error',
      title: 'Socket Closed',
      detail: 'EOF on stream',
    });
    expect(envPlainDetailNotice[0]).toMatchObject({
      kind: 'error',
      source: 'provider',
      transient: true,
      message: 'Socket Closed: EOF on stream',
    });

    const envTopLevelOverrideNotice = decodeKimiWireEnvelope({
      type: 'notice',
      level: 'error',
      code: 'provider.api_error',
      name: 'APIProviderError',
      source: 'engine',
      retryable: true,
      quotaExhausted: false,
      status_code: 503,
      title: 'Top level wins',
      detail: JSON.stringify({
        name: 'APIProviderQuotaExhaustedError',
        retryable: false,
        details: { statusCode: 429 },
      }),
    });
    expect(envTopLevelOverrideNotice[0]).toMatchObject({
      kind: 'error',
      source: 'engine',
      transient: true,
      quotaExhausted: false,
      status: 503,
      message: 'Top level wins',
    });

    const envCodeFallbackNotice = decodeKimiWireEnvelope({
      type: 'notice',
      level: 'error',
      code: 'provider.timeout',
      detail: '{"name":"TimeoutError"}',
    });
    expect(envCodeFallbackNotice[0]).toMatchObject({
      kind: 'error',
      code: 'provider.timeout',
      source: 'provider',
      transient: true,
      message: 'provider.timeout',
    });
  });

  it('decodes subagent spawn/model/progress/terminal/cancel frames with valid IR modes', () => {
    const frames = [
      decodeKapSubagentSpawnFrame({
        turnId: 2,
        toolCallId: 'sub-1',
        title: 'Researcher',
        accepted: true,
        model: 'm1',
        rawName: 'worker',
        runInBackground: false,
        adopt: false,
        childAgentId: 'child-1',
      }),
      decodeKapSubagentModelFrame({ turnId: 2, toolCallId: 'sub-1', model: 'm2', agentType: 'worker' }),
      decodeKapSubagentProgressFrame({
        turnId: 2,
        toolCallId: 'sub-1',
        progress: { line: 'reading file' },
      }),
      decodeKapSubagentTerminalFrame({
        turnId: 2,
        toolCallId: 'sub-1',
        status: 'completed',
        summaryText: 'done',
      }),
      decodeKapSubagentCancelFrame({
        turnId: 2,
        toolCallId: 'sub-2',
        cancelText: 'lost',
      }),
    ];
    expect(frames.map((f) => f?.mode)).toEqual(['patch', 'patch', 'patch', 'snapshot', 'snapshot']);
    for (const frame of frames) {
      expect(frame).toBeDefined();
      expect(validateCanonicalFrame(frame)).toEqual({ ok: true });
    }
  });

  it('replays all real test/snapshots/kimi/*/wire.jsonl fixtures into validated CanonicalFrames', () => {
    const scenarios = existsSync(KIMI_SNAPSHOT_ROOT)
      ? readdirSync(KIMI_SNAPSHOT_ROOT).filter((d) =>
          existsSync(join(KIMI_SNAPSHOT_ROOT, d, 'wire.jsonl')),
        )
      : [];
    expect(scenarios.length).toBeGreaterThanOrEqual(8);

    for (const scenario of scenarios) {
      const entries = readWireLines(scenario);
      const decoded: CanonicalFrame[] = [];
      for (const entry of entries) {
        for (const frame of decodeKimiWireEnvelope(entry, { turnId: 1 })) {
          expect(validateCanonicalFrame(frame), `${scenario}: invalid frame ${frame.kind}`).toEqual({ ok: true });
          decoded.push(frame);
        }
      }
      expect(decoded.length, `${scenario} produced zero CanonicalFrames`).toBeGreaterThan(0);
      if (scenario === 'approval' || scenario === 'question') {
        expect(decoded.some((f) => f.kind === 'permission.request')).toBe(true);
        expect(decoded.some((f) => f.kind === 'permission.resolved')).toBe(true);
      }

      const events: EngineEvent[] = [];
      const kernel = new TurnLifecycleKernel({
        sessionId: `kimi-${scenario}`,
        engine: 'kimi',
        emit: (event) => events.push(event),
      });
      const result = decodeKimiWireResult(entries, { turnId: 1 });
      expect(result.issues).toEqual([]);
      expect(result.intents).toEqual(decoded);
      kernel.applyDecodeResult(result);
      expect(events.length, `${scenario} produced zero kernel events`).toBeGreaterThan(0);
    }
  });

  it('matches legacy TurnLifecycleKernel path with zero ShadowDualRunComparator mismatches across recorded kimi snapshots', () => {
    const scenarios = existsSync(KIMI_SNAPSHOT_ROOT)
      ? readdirSync(KIMI_SNAPSHOT_ROOT).filter((d) =>
          existsSync(join(KIMI_SNAPSHOT_ROOT, d, 'wire.jsonl')),
        )
      : [];
    expect(scenarios.length).toBeGreaterThanOrEqual(8);

    for (const scenario of scenarios) {
      const comparator = new ShadowDualRunComparator({
        sessionId: `kimi-shadow-${scenario}`,
        engine: 'kimi',
        kernel: 'turnSettlement',
      });
      const legacyKernel = new TurnLifecycleKernel({
        sessionId: `kimi-shadow-legacy-${scenario}`,
        engine: 'kimi',
        emit: (ev) => comparator.recordLegacy(ev),
      });
      const pipeline = new EngineSessionPipeline({
        engine: 'kimi',
        sessionId: `kimi-shadow-pipe-${scenario}`,
        profile: DEFAULT_KIMI_FALLBACK_PROFILE,
        emit: () => undefined,
        shadowComparator: comparator,
      });

      legacyKernel.beginPrompt({ turnId: 1 });
      pipeline.beginPrompt({ turnId: 1 });
      const entries = readWireLines(scenario);
      const result = decodeKimiWireResult(entries, { turnId: 1 });
      legacyKernel.applyDecodeResult(result);
      pipeline.applyDecodeResult(result);
      expect(comparator.summary().mismatched, `scenario ${scenario}`).toBe(0);
      pipeline.dispose({ settleOpenTurn: false });
      expect(pipeline.isDisposed()).toBe(true);
    }
  });

  it('decodes KAP 1.0 context feed with no protocol issues（2.5 扁平 usage 帧已下线）', () => {
    const contextRes = decodeKimiWireResult(
      { type: 'context', session_id: 's1', agent_id: 'main', context_tokens: 1200, max_context_tokens: 8192 },
      { turnId: 1 },
    );
    expect(contextRes.issues).toEqual([]);
    expect(contextRes.intents).toEqual([{ kind: 'usage.update', used: 1200, size: 8192 }]);
  });

  it('distinguishes detached background AskUserQuestion from foreground AskUserQuestion', () => {
    const baseItem = (over: Partial<ConversationToolCallItem> = {}): ConversationToolCallItem => ({
      type: 'tool_call',
      item_id: 'tc-ask',
      status: 'running',
      created_at: '2026-11-24T02:08:38.532Z',
      started_at: '2026-11-24T02:08:38.532Z',
      name: 'AskUserQuestion',
      interaction_id: 'question_bf5c',
      stage: 'executing',
      ...over,
    });

    // Foreground pending: executing -> not detached.
    expect(isKapDetachedQuestionToolItem(baseItem())).toBe(false);

    // Foreground completed: ended with JSON answers -> a normal tool end, still not detached
    // （终态不再由本函数推断；interaction 收口只认服务端 ending/POST/权威列表）。
    const fgEnded = baseItem({ status: 'ended', outcome: 'completed', output: '{"answers":{"q_0":"A"}}' });
    expect(isKapDetachedQuestionToolItem(fgEnded)).toBe(false);

    // Background detached: task_id / input.background / input_text.background / strict receipt -> detached.
    const bgByTaskId = baseItem({ status: 'ended', outcome: 'completed', task_id: 'askuserquestion-4i7qvw3n' });
    const bgByInput = baseItem({ status: 'ended', outcome: 'completed', input: { background: true, questions: [] } });
    const bgByInputText = baseItem({
      status: 'ended',
      outcome: 'completed',
      input_text: '{"background":true,"questions":[]}',
    });
    const bgByOutput = baseItem({
      status: 'ended',
      outcome: 'completed',
      output: 'task_id: askuserquestion-4i7qvw3n\nstatus: running\nnext_step: Continue your work.',
    });
    for (const item of [bgByTaskId, bgByInput, bgByInputText, bgByOutput]) {
      expect(isKapDetachedQuestionToolItem(item)).toBe(true);
    }

    // 回执兜底必须严格行首：正文里顺带出现的同形文本不算后台派发。
    const inlineReceipt = baseItem({
      status: 'ended',
      outcome: 'completed',
      output: 'note: task_id: askuserquestion-4i7qvw3n status: running',
    });
    expect(isKapDetachedQuestionToolItem(inlineReceipt)).toBe(false);
    const runningOnly = baseItem({
      status: 'ended',
      outcome: 'completed',
      output: 'task_id: askuserquestion-4i7qvw3n\nstatus: completed',
    });
    expect(isKapDetachedQuestionToolItem(runningOnly)).toBe(false);

    // Background failed/interrupted -> 工具自身失败/中断，不再算挂起的后台提问。
    const bgFailed = baseItem({ status: 'ended', outcome: 'failed', task_id: 'askuserquestion-4i7qvw3n' });
    expect(isKapDetachedQuestionToolItem(bgFailed)).toBe(false);
    const bgInterrupted = baseItem({ status: 'ended', outcome: 'interrupted', task_id: 'askuserquestion-4i7qvw3n' });
    expect(isKapDetachedQuestionToolItem(bgInterrupted)).toBe(false);

    // 非提问工具即便带 task_id 也不能被认成后台提问。
    const shellTask = baseItem({ name: 'Bash', interaction_id: undefined, task_id: 'shell-1' });
    expect(isKapDetachedQuestionToolItem(shellTask)).toBe(false);
  });
});
