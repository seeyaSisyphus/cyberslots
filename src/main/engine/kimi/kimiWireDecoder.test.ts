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
  decodeKapToolResultFrame,
  decodeKapToolStartedFrame,
  decodeKimiWireEnvelope,
  decodeKimiWireResult,
} from './kimiWireDecoder';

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

  it('decodes KAP 1.0 context feed identically to usage feed with no protocol issues', () => {
    const contextRes = decodeKimiWireResult(
      { type: 'context', session_id: 's1', agent_id: 'main', context_tokens: 1200, max_context_tokens: 8192 },
      { turnId: 1 },
    );
    const usageRes = decodeKimiWireResult(
      { type: 'usage', session_id: 's1', agent_id: 'main', context_tokens: 1200, max_context_tokens: 8192 },
      { turnId: 1 },
    );
    expect(contextRes.issues).toEqual([]);
    expect(contextRes.intents).toEqual(usageRes.intents);
  });
});
