import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@shared/types';
import {
  EngineSessionPipeline,
  ShadowDualRunComparator,
  TurnLifecycleKernel,
  validateCanonicalFrame,
  type PureWireDecoder,
} from '../ir';
import { DEFAULT_CLAUDE_FALLBACK_PROFILE } from './ClaudeAdapter';
import {
  decodeClaudeToolUpsertFrame,
  decodeClaudeWireFrame,
  decodeClaudeWireRecord,
  decodeClaudeWireResult,
  type ClaudeWireDecodeContext,
} from './claudeWireDecoder';

const CLAUDE_SNAPSHOT_ROOT = join(process.cwd(), 'test', 'snapshots', 'claude');

function readWireLines(scenario: string): unknown[] {
  const wirePath = join(CLAUDE_SNAPSHOT_ROOT, scenario, 'wire.jsonl');
  return readFileSync(wirePath, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.trim().length > 0 && !line.startsWith('//'))
    .map((line) => JSON.parse(line));
}

describe('claudeWireDecoder (pure wire -> CanonicalFrame)', () => {
  it('converges claude open tool.upsert to snapshot mode and settle tool.upsert to patch mode', () => {
    const start = decodeClaudeToolUpsertFrame({
      turnId: 1,
      toolCallId: 'tool-1',
      toolName: 'Read',
      toolKind: 'read',
      title: 'src/a.ts',
      status: 'in_progress',
      locations: ['src/a.ts'],
    });
    expect(start.mode).toBe('snapshot');
    expect(validateCanonicalFrame(start)).toEqual({ ok: true });

    const end = decodeClaudeToolUpsertFrame({
      turnId: 1,
      toolCallId: 'tool-1',
      status: 'completed',
      content: { text: 'file contents' },
    });
    expect(end.mode).toBe('patch');
    expect(validateCanonicalFrame(end)).toEqual({ ok: true });

    const emitted: EngineEvent[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 'claude-test',
      engine: 'claude',
      emit: (ev) => emitted.push(ev),
      toolCardOptions: { getCwd: () => '/repo', cleanTitle: 'execute-only' },
    });
    kernel.ingest(start);
    kernel.ingest(end);

    expect(emitted[0]).toMatchObject({
      type: 'tool.upsert',
      toolCallId: 'tool-1',
      status: 'in_progress',
      locations: ['src/a.ts'],
    });
    expect(emitted.at(-1)).toMatchObject({
      type: 'tool.upsert',
      toolCallId: 'tool-1',
      status: 'completed',
      content: { text: 'file contents' },
    });
    expect(emitted.at(-1)).not.toHaveProperty('locations');
  });

  it('produces schema-valid CanonicalFrames for system, stream_event, assistant, user, and result frames', () => {
    const frames = [
      ...decodeClaudeWireFrame({ type: 'system', subtype: 'init', session_id: 'sid-1' }, { turnId: 1 }),
      ...decodeClaudeWireFrame(
        { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } },
        { turnId: 1 },
      ),
      ...decodeClaudeWireFrame(
        {
          type: 'assistant',
          message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'a.ts' } }] },
        },
        { turnId: 1 },
      ),
      ...decodeClaudeWireFrame(
        {
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'ok', is_error: false }] },
        },
        { turnId: 1 },
      ),
      ...decodeClaudeWireFrame(
        { type: 'result', is_error: false, stop_reason: 'end_turn', total_cost_usd: 0.01, usage: { input_tokens: 100 } },
        { turnId: 1, contextWindow: 200000 },
      ),
    ];
    for (const frame of frames) {
      expect(validateCanonicalFrame(frame), `invalid ${frame.kind}`).toEqual({ ok: true });
    }
  });

  it('exposes PureWireDecoder contract via decodeClaudeWireResult + TurnLifecycleKernel', async () => {
    const decoder: PureWireDecoder<unknown, ClaudeWireDecodeContext> = decodeClaudeWireResult;
    const emitted: EngineEvent[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 'claude-wire-test',
      engine: 'claude',
      emit: (ev) => emitted.push(ev),
      toolCardOptions: { getCwd: () => '/repo', cleanTitle: 'execute-only' },
    });

    const handle = kernel.beginPrompt({ turnId: 1 });
    expect(handle.initial).toEqual({
      status: 'commandAccepted',
      key: { sessionId: 'claude-wire-test', adapterEpoch: 1 },
      turnId: 1,
    });

    const res = decoder(
      { type: 'result', is_error: false, stop_reason: 'end_turn', usage: { input_tokens: 42 } },
      { turnId: 1, contextWindow: 200000 },
    );
    expect(res.issues).toEqual([]);
    expect(res.intents.length).toBeGreaterThan(0);
    kernel.applyDecodeResult(res);

    await expect(handle.whenSettled()).resolves.toMatchObject({
      status: 'turnSettled',
      turnId: 1,
      stopReason: 'end_turn',
    });

    const nextHandle = kernel.beginPrompt({ turnId: 2 });
    const bumped = kernel.advanceEpoch();
    expect(bumped).toBe(2);
    await expect(nextHandle.whenSettled()).resolves.toMatchObject({
      status: 'commandRejected',
      key: { sessionId: 'claude-wire-test', adapterEpoch: 1 },
    });
  });

  it('decodes every recorded wire.jsonl scenario into valid CanonicalFrames', () => {
    const scenarios = readdirSync(CLAUDE_SNAPSHOT_ROOT).filter((entry) =>
      existsSync(join(CLAUDE_SNAPSHOT_ROOT, entry, 'wire.jsonl')),
    );
    expect(scenarios.length).toBeGreaterThan(0);

    let totalDecoded = 0;
    for (const scenario of scenarios) {
      for (const rec of readWireLines(scenario)) {
        const frames = decodeClaudeWireRecord(rec, { turnId: 1, contextWindow: 200000, compactCardId: 'cmp-1' });
        for (const frame of frames) {
          expect(validateCanonicalFrame(frame), `${scenario}: ${frame.kind}`).toEqual({ ok: true });
          totalDecoded += 1;
        }
      }
    }
    expect(totalDecoded).toBeGreaterThan(20);
  });

  it('matches legacy TurnLifecycleKernel path with zero ShadowDualRunComparator mismatches across recorded claude snapshots', () => {
    const scenarios = readdirSync(CLAUDE_SNAPSHOT_ROOT).filter((entry) =>
      existsSync(join(CLAUDE_SNAPSHOT_ROOT, entry, 'wire.jsonl')),
    );
    expect(scenarios.length).toBeGreaterThan(0);

    for (const scenario of scenarios) {
      const comparator = new ShadowDualRunComparator({
        sessionId: `claude-shadow-${scenario}`,
        engine: 'claude',
        kernel: 'turnSettlement',
      });
      const legacyKernel = new TurnLifecycleKernel({
        sessionId: `claude-shadow-legacy-${scenario}`,
        engine: 'claude',
        emit: (ev) => comparator.recordLegacy(ev),
      });
      const pipeline = new EngineSessionPipeline({
        engine: 'claude',
        sessionId: `claude-shadow-pipe-${scenario}`,
        profile: DEFAULT_CLAUDE_FALLBACK_PROFILE,
        emit: () => undefined,
        shadowComparator: comparator,
      });

      legacyKernel.beginPrompt({ turnId: 1 });
      pipeline.beginPrompt({ turnId: 1 });
      for (const rec of readWireLines(scenario)) {
        const res = decodeClaudeWireResult(rec, { turnId: 1, contextWindow: 200000, compactCardId: 'cmp-1' });
        legacyKernel.applyDecodeResult(res);
        pipeline.applyDecodeResult(res);
      }
      expect(comparator.summary().mismatched, `scenario ${scenario}`).toBe(0);
      pipeline.dispose({ settleOpenTurn: false });
      expect(pipeline.isDisposed()).toBe(true);
    }
  });
});
