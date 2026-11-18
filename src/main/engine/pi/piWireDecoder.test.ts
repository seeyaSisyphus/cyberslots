import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@shared/types';
import {
  DEFAULT_QUESTION_KERNEL_PROFILE,
  EngineSessionPipeline,
  ShadowDualRunComparator,
  TurnLifecycleKernel,
  createLegacyKernelModes,
  defineProtocolProfile,
  validateCanonicalFrame,
  type CanonicalFrame,
  type PureWireDecoder,
} from '../ir';
import {
  decodePiCommandsFrame,
  decodePiErrorFrame,
  decodePiModesFrame,
  decodePiModelsFrame,
  decodePiNoticeFrame,
  decodePiRetryExhaustedFrame,
  decodePiRetryRecoveredFrame,
  decodePiRetryScheduledFrame,
  decodePiThinkingFrame,
  decodePiToolEndFrame,
  decodePiToolStartFrame,
  decodePiToolUpdateFrame,
  decodePiTurnEndFrame,
  decodePiUsageFrame,
  decodePiWireRecord,
  decodePiWireRecordWithIssues,
  decodePiWireResult,
  type PiWireDecodeContext,
} from './piWireDecoder';

const PI_SNAPSHOT_ROOT = join(process.cwd(), 'test', 'snapshots', 'pi');

function readWireLines(scenario: string): unknown[] {
  const wirePath = join(PI_SNAPSHOT_ROOT, scenario, 'wire.jsonl');
  return readFileSync(wirePath, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.trim().length > 0 && !line.startsWith('//'))
    .map((line) => JSON.parse(line));
}

describe('piWireDecoder (pure wire -> CanonicalFrame)', () => {
  it('converges tool.upsert to explicit patch mode matching pre-IR Pi terminal semantics', () => {
    const start = decodePiToolStartFrame({
      turnId: 1,
      toolCallId: 'tc-pi-1',
      toolName: 'edit',
      args: { path: 'src/a.ts', edits: [{ oldText: 'old', newText: 'new' }] },
    });
    expect(start).toMatchObject({
      kind: 'tool.upsert',
      mode: 'patch',
      toolKind: 'edit',
      locations: ['src/a.ts'],
      status: 'in_progress',
    });
    expect(validateCanonicalFrame(start)).toEqual({ ok: true });

    const update = decodePiToolUpdateFrame({
      turnId: 1,
      toolCallId: 'tc-pi-1',
      toolName: 'edit',
      partialResult: { content: [{ type: 'text', text: 'applying...' }] },
    });
    expect(update).toMatchObject({
      kind: 'tool.upsert',
      mode: 'patch',
      status: 'in_progress',
      content: { text: 'applying...' },
    });
    expect(validateCanonicalFrame(update)).toEqual({ ok: true });

    const end = decodePiToolEndFrame({
      turnId: 1,
      toolCallId: 'tc-pi-1',
      toolName: 'edit',
      isError: false,
      result: { content: [{ type: 'text', text: 'applied' }] },
    });
    expect(end).toMatchObject({
      kind: 'tool.upsert',
      mode: 'patch',
      status: 'completed',
      content: { text: 'applied' },
    });
    expect(validateCanonicalFrame(end)).toEqual({ ok: true });

    const emitted: EngineEvent[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 'pi-wire-test',
      engine: 'pi',
      emit: (ev) => emitted.push(ev),
    });
    kernel.ingest(start);
    if (update) kernel.ingest(update);
    kernel.ingest(end);

    const terminal = emitted.at(-1);
    expect(terminal).toMatchObject({
      type: 'tool.upsert',
      toolCallId: 'tc-pi-1',
      status: 'completed',
      content: {
        text: 'applied',
      },
    });
    expect(kernel.toolCards.get('tc-pi-1')).toMatchObject({
      status: 'completed',
      locations: ['src/a.ts'],
      content: {
        diff: { path: 'src/a.ts', oldText: 'old', newText: 'new' },
        text: 'applied',
      },
    });
  });

  it('produces valid CanonicalFrames for models, modes, thinking, usage, commands, retries, errors, and turn.ended', () => {
    const frames: CanonicalFrame[] = [
      decodePiModelsFrame('openai/gpt-5', ['openai/gpt-5']),
      decodePiModesFrame(),
      decodePiThinkingFrame('max', ['off', 'high', 'max'], 'openai/gpt-5'),
      decodePiUsageFrame(1200, 200000, 0.02, 'model-switch'),
      decodePiCommandsFrame([{ name: 'compact', description: 'Compact history' }]),
      decodePiNoticeFrame(1, 'Retry notice'),
      decodePiRetryScheduledFrame({ turnId: 1, attempt: 1, maxAttempts: 3, delayMs: 500, nextAt: 1500, message: '429' }),
      decodePiRetryRecoveredFrame(1, 1),
      decodePiRetryExhaustedFrame(1, 3, 'gave up'),
      decodePiErrorFrame({ turnId: 1, source: 'provider', message: 'boom', code: 'E_BOOM', transient: true }),
      decodePiTurnEndFrame({ turnId: 1, stopReason: 'end_turn', usage: undefined, turnStartAt: 100, now: 350 }),
    ];
    for (const frame of frames) {
      expect(validateCanonicalFrame(frame), `frame ${frame.kind} failed IR validation`).toEqual({ ok: true });
    }
  });

  it('decodes all real recorded pi wire.jsonl fixtures into schema-valid CanonicalFrames', () => {
    expect(existsSync(PI_SNAPSHOT_ROOT)).toBe(true);
    const scenarios = readdirSync(PI_SNAPSHOT_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(scenarios.length).toBeGreaterThanOrEqual(6);

    for (const scenario of scenarios) {
      const records = readWireLines(scenario);
      const frames: CanonicalFrame[] = [];
      for (const rec of records) {
        for (const frame of decodePiWireRecord(rec, { turnId: 1, now: 1000 })) {
          expect(validateCanonicalFrame(frame), `${scenario} -> ${frame.kind}`).toEqual({ ok: true });
          frames.push(frame);
        }
      }
      expect(frames.some((f) => f.kind === 'turn.ended'), `${scenario} should decode turn.ended`).toBe(true);
      if (scenario === 'edit' || scenario === 'shell') {
        const terminalTools = frames.filter(
          (f): f is Extract<CanonicalFrame, { kind: 'tool.upsert' }> =>
            f.kind === 'tool.upsert' && f.status === 'completed',
        );
        expect(terminalTools.length).toBeGreaterThan(0);
        expect(terminalTools.every((f) => f.mode === 'patch')).toBe(true);
      }
    }
  });

  it('recognizes non-zero numeric exitCode in tool result even when isError=false', () => {
    const f1 = decodePiToolEndFrame({
      turnId: 1,
      toolCallId: 'bash-1',
      toolName: 'bash',
      isError: false,
      result: { details: { exitCode: 2 }, content: [{ type: 'text', text: 'err' }] },
    });
    expect(f1.status).toBe('failed');

    const f2 = decodePiToolEndFrame({
      turnId: 1,
      toolCallId: 'bash-2',
      toolName: 'bash',
      isError: false,
      result: { structuredContent: { exit_code: 127 }, content: [] },
    });
    expect(f2.status).toBe('failed');

    const ok = decodePiToolEndFrame({
      turnId: 1,
      toolCallId: 'bash-0',
      toolName: 'bash',
      isError: false,
      result: { details: { exitCode: 0 }, content: [{ type: 'text', text: 'ok' }] },
    });
    expect(ok.status).toBe('completed');
  });

  it('classifies safe-ignore, unsupported, unknown, and parse-fail protocol issues', () => {
    const safe = decodePiWireRecordWithIssues({ type: 'entry_appended', id: 'e1' }, { turnId: 1 });
    expect(safe.frames).toHaveLength(0);
    expect(safe.issues).toMatchObject([{ kind: 'safe-ignore', engine: 'pi', detail: 'event:entry_appended' }]);

    const unsupported = decodePiWireRecordWithIssues(
      { type: 'extension_error', event: 'tool_call', error: 'boom' },
      { turnId: 1 },
    );
    expect(unsupported.issues).toMatchObject([{ kind: 'unsupported', engine: 'pi', detail: 'extension-error:tool_call' }]);

    const unknown = decodePiWireRecordWithIssues({ type: 'brand_new_future_event' }, { turnId: 1 });
    expect(unknown.issues).toMatchObject([{ kind: 'unknown', engine: 'pi', detail: 'event:brand_new_future_event' }]);

    const parseFail = decodePiWireRecordWithIssues('{not-json', { turnId: 1 });
    expect(parseFail.issues).toMatchObject([{ kind: 'parse-fail', engine: 'pi', detail: 'invalid-pi-wire-record' }]);
  });

  it('exposes PureWireDecoder contract via decodePiWireResult + TurnLifecycleKernel', async () => {
    const decoder: PureWireDecoder<unknown, PiWireDecodeContext> = decodePiWireResult;
    const emitted: EngineEvent[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 'pi-tk-test',
      engine: 'pi',
      emit: (ev) => emitted.push(ev),
    });

    const handle = kernel.beginPrompt({ turnId: 1 });
    expect(handle.initial.status).toBe('commandAccepted');

    const decoded = decoder({ type: 'agent_settled', aborted: false }, { turnId: 1, now: 1200 });
    expect(decoded.issues).toEqual([]);
    kernel.applyDecodeResult(decoded);
    await expect(handle.whenSettled()).resolves.toMatchObject({
      status: 'turnSettled',
      turnId: 1,
      stopReason: 'end_turn',
    });

    const nextHandle = kernel.beginPrompt({ turnId: 2 });
    kernel.advanceEpoch();
    await expect(nextHandle.whenSettled()).resolves.toMatchObject({
      status: 'commandRejected',
      staleEpoch: true,
    });
  });

  it('matches legacy decode path with zero ShadowDualRunComparator mismatches across recorded pi snapshots', () => {
    const scenariosDir = join(process.cwd(), 'test', 'snapshots', 'pi');
    if (!existsSync(scenariosDir)) return;
    const scenarios = readdirSync(scenariosDir).filter((s) =>
      existsSync(join(scenariosDir, s, 'wire.jsonl')),
    );
    expect(scenarios.length).toBeGreaterThan(0);

    const piProfile = defineProtocolProfile({
      kernels: createLegacyKernelModes({
        turnSettlement: 'authoritative',
        usage: 'authoritative',
        compaction: 'authoritative',
        retry: 'authoritative',
        question: 'authoritative',
      }),
      background: {
        keyed: false,
        pendingChannel: false,
        pendingTtlMs: 0,
        retiredMax: 64,
        underflowPolicy: 'ignore',
        exemptTaskKinds: [],
        survivableAcrossTurnKinds: [],
      },
      turnSettlement: {
        quietWindowMs: 2_000,
        selfResumedQuietMs: 0,
        noOpVerifyMs: 45_000,
        supportsSpontaneousTurns: true,
        spontaneousStopReason: 'background',
        continuationFlagMode: 'spontaneous',
        supportsNoOpReplayGuard: false,
        watchdogKillStopReason: 'error',
        settleOpenQuestionsOnTurnEnd: false,
      },
      usage: {
        accountingSource: 'delta',
        rawInputIncludesCache: false,
        foldSubagentIntoParent: false,
        allowApproxFallback: false,
        contextResetOnCompaction: true,
        supportsNegativeResetDetection: false,
      },
      compaction: {
        mode: 'control-rpc',
        autoTriggersSpontaneousTurn: false,
        noopMeansCancel: true,
        requiresProjectionRefreshAfter: false,
        emitsCard: false,
      },
      retry: {
        ownership: 'engine-frames',
        maxEngineAttempts: 3,
        supportsCancelRetry: true,
        retryableStopReasons: ['error'],
        emitsRetryFrames: true,
        noticeMode: 'none',
        settleOpenOnTurnEnd: false,
        defaultMaxAttempts: 3,
        requireActiveOnEnd: false,
        emitsCancelOnAbort: false,
      },
      question: {
        ...DEFAULT_QUESTION_KERNEL_PROFILE,
      },
      subagentCard: {
        cardMode: 'snapshot',
        closeDebounceMs: 0,
        splitCardsSupported: false,
        supportsCards: false,
      },
    });

    for (const scenario of scenarios) {
      const comparator = new ShadowDualRunComparator({
        sessionId: `pi-shadow-${scenario}`,
        engine: 'pi',
        kernel: 'turnSettlement',
      });
      const legacyEvents: EngineEvent[] = [];
      const legacyKernel = new TurnLifecycleKernel({
        sessionId: `pi-shadow-legacy-${scenario}`,
        engine: 'pi',
        emit: (e) => {
          legacyEvents.push(e);
          comparator.recordLegacy(e);
        },
      });
      const pipeline = new EngineSessionPipeline({
        engine: 'pi',
        sessionId: `pi-shadow-pipe-${scenario}`,
        profile: piProfile,
        emit: () => undefined,
        shadowComparator: comparator,
      });

      const lines = readFileSync(join(scenariosDir, scenario, 'wire.jsonl'), 'utf8')
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('//'));
      legacyKernel.beginPrompt({ turnId: 1 });
      pipeline.beginPrompt({ turnId: 1 });
      for (const line of lines) {
        const parsed = JSON.parse(line) as { direction?: string; payload?: unknown };
        const raw =
          parsed && typeof parsed === 'object' && typeof parsed.direction === 'string' && 'payload' in parsed
            ? parsed.direction === 'in'
              ? parsed.payload
              : undefined
            : parsed;
        if (raw === undefined) continue;
        const res = decodePiWireResult(raw, { turnId: 1 });
        legacyKernel.applyDecodeResult(res);
        pipeline.applyDecodeResult(res);
      }
      expect(comparator.summary().mismatched, `scenario ${scenario}`).toBe(0);
      pipeline.dispose({ settleOpenTurn: false });
      expect(pipeline.isDisposed()).toBe(true);
    }
  });
});
