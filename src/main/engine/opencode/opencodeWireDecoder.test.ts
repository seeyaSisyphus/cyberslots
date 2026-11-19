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
  type PureWireDecoder,
} from '../ir';
import { DEFAULT_OPENCODE_FALLBACK_PROFILE } from './OpencodeAdapter';
import { mapToolKind } from './opencodeFrames';
import {
  decodeOpencodeModesFrame,
  decodeOpencodeModelsFrame,
  decodeOpencodeToolUpsertFrame,
  decodeOpencodeWireFrame,
  decodeOpencodeWireRecord,
  decodeOpencodeWireResult,
  type OpencodeWireDecodeContext,
} from './opencodeWireDecoder';

const OPENCODE_SNAPSHOT_ROOT = join(process.cwd(), 'test', 'snapshots', 'opencode');

function readWireLines(scenario: string): unknown[] {
  const wirePath = join(OPENCODE_SNAPSHOT_ROOT, scenario, 'wire.jsonl');
  return readFileSync(wirePath, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.trim().length > 0 && !line.startsWith('//'))
    .map((line) => JSON.parse(line));
}

describe('opencodeWireDecoder (pure wire -> CanonicalFrame)', () => {
  it('converges non-terminal tool.upsert to patch mode and terminal tool.upsert to snapshot mode', () => {
    const start = decodeOpencodeToolUpsertFrame({
      turnId: 1,
      toolCallId: 'call-1',
      toolName: 'write',
      toolKind: 'edit',
      title: 'write a.ts',
      status: 'in_progress',
      locations: ['a.ts'],
    });
    expect(start.mode).toBe('patch');
    expect(validateCanonicalFrame(start)).toEqual({ ok: true });

    const end = decodeOpencodeToolUpsertFrame({
      turnId: 1,
      toolCallId: 'call-1',
      toolName: 'write',
      toolKind: 'edit',
      title: 'write a.ts',
      status: 'completed',
      content: { text: 'written' },
    });
    expect(end.mode).toBe('snapshot');
    expect(validateCanonicalFrame(end)).toEqual({ ok: true });

    const emitted: EngineEvent[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 'opencode-wire-test',
      engine: 'opencode',
      emit: (ev) => emitted.push(ev),
      toolCardOptions: { cleanTitle: 'never' },
    });
    kernel.ingest(start);
    kernel.ingest(end);

    expect(emitted.at(-1)).toMatchObject({
      type: 'tool.upsert',
      toolCallId: 'call-1',
      status: 'completed',
      locations: ['a.ts'],
      content: { text: 'written' },
    });
    expect(mapToolKind('cyberslots-agents_agent_spawn')).toBe('other');
    expect(mapToolKind('mcp__cyberslots-browser__find')).toBe('other');
  });

  it('produces schema-valid CanonicalFrames for modes, models, errors, compaction, and permissions', async () => {
    const frames: CanonicalFrame[] = [
      decodeOpencodeModesFrame('default', false),
      decodeOpencodeModelsFrame('openai/gpt-5', ['openai/gpt-5']),
      ...decodeOpencodeWireFrame({ type: 'session.execution.started', data: {} }, { turnId: 2 }),
      ...decodeOpencodeWireFrame({ type: 'session.text.delta', data: { delta: 'hi' } }, { turnId: 2 }),
      ...decodeOpencodeWireFrame({ type: 'session.reasoning.delta', data: { delta: 'thinking' } }, { turnId: 2 }),
      ...decodeOpencodeWireFrame({ type: 'session.compaction.started', data: {} }, { turnId: 2, compactionCardId: 'cmp-1' }),
      ...decodeOpencodeWireFrame({ type: 'session.compaction.ended', data: {} }, { turnId: 2, compactionCardId: 'cmp-1' }),
      ...decodeOpencodeWireFrame({ type: 'permission.asked', data: { id: 'per-1', action: 'run', resources: ['/tmp/a'] } }, { turnId: 2 }),
      ...decodeOpencodeWireFrame({ type: 'session.execution.succeeded', data: {} }, { turnId: 2 }),
    ];
    for (const frame of frames) {
      expect(validateCanonicalFrame(frame), `invalid ${frame.kind}`).toEqual({ ok: true });
    }

    const decoder: PureWireDecoder<unknown, OpencodeWireDecodeContext> = decodeOpencodeWireResult;
    const emitted: EngineEvent[] = [];
    const tk = new TurnLifecycleKernel({ sessionId: 'opencode-tk-test', engine: 'opencode', emit: (e) => emitted.push(e) });
    const h = tk.beginPrompt({ turnId: 1 });
    expect(h.initial.status).toBe('commandAccepted');
    const decoded = decoder({ type: 'session.execution.succeeded', data: {} }, { turnId: 1 });
    expect(decoded.issues).toEqual([]);
    tk.applyDecodeResult(decoded);
    await expect(h.whenSettled()).resolves.toMatchObject({ status: 'turnSettled', turnId: 1, stopReason: 'end_turn' });

    const nextHandle = tk.beginPrompt({ turnId: 2 });
    tk.advanceEpoch();
    await expect(nextHandle.whenSettled()).resolves.toMatchObject({ status: 'commandRejected', staleEpoch: true });
  });

  it('decodes every recorded wire.jsonl scenario into valid CanonicalFrames', () => {
    const scenarios = readdirSync(OPENCODE_SNAPSHOT_ROOT).filter((entry) =>
      existsSync(join(OPENCODE_SNAPSHOT_ROOT, entry, 'wire.jsonl')),
    );
    expect(scenarios.length).toBeGreaterThan(0);

    let totalDecoded = 0;
    for (const scenario of scenarios) {
      const records = readWireLines(scenario);
      const toolNames = new Map<string, string>();
      const toolTitles = new Map<string, string>();
      for (const rec of records) {
        if (typeof rec === 'object' && rec !== null) {
          const payload = (rec as Record<string, unknown>).payload as Record<string, unknown> | undefined;
          const data = payload?.data as Record<string, unknown> | undefined;
          const id = typeof data?.id === 'string' ? data.id : '';
          const name = typeof data?.name === 'string' ? data.name : '';
          if (id && name) toolNames.set(id, name);
        }
        const frames = decodeOpencodeWireRecord(rec, { turnId: 1, contextWindow: 128000, toolNames, toolTitles });
        for (const frame of frames) {
          expect(validateCanonicalFrame(frame), `${scenario}: ${frame.kind}`).toEqual({ ok: true });
          totalDecoded += 1;
        }
      }
    }
    expect(totalDecoded).toBeGreaterThan(20);
  });

  it('matches legacy TurnLifecycleKernel path with zero ShadowDualRunComparator mismatches across recorded opencode snapshots', () => {
    const scenarios = readdirSync(OPENCODE_SNAPSHOT_ROOT).filter((entry) =>
      existsSync(join(OPENCODE_SNAPSHOT_ROOT, entry, 'wire.jsonl')),
    );
    expect(scenarios.length).toBeGreaterThan(0);

    for (const scenario of scenarios) {
      const comparator = new ShadowDualRunComparator({
        sessionId: `opencode-shadow-${scenario}`,
        engine: 'opencode',
        kernel: 'turnSettlement',
      });
      const legacyKernel = new TurnLifecycleKernel({
        sessionId: `opencode-shadow-legacy-${scenario}`,
        engine: 'opencode',
        emit: (ev) => comparator.recordLegacy(ev),
      });
      const pipeline = new EngineSessionPipeline({
        engine: 'opencode',
        sessionId: `opencode-shadow-pipe-${scenario}`,
        profile: DEFAULT_OPENCODE_FALLBACK_PROFILE,
        emit: () => undefined,
        shadowComparator: comparator,
      });

      legacyKernel.beginPrompt({ turnId: 1 });
      pipeline.beginPrompt({ turnId: 1 });
      const records = readWireLines(scenario);
      const toolNames = new Map<string, string>();
      const toolTitles = new Map<string, string>();
      for (const rec of records) {
        if (typeof rec === 'object' && rec !== null) {
          const payload = (rec as Record<string, unknown>).payload as Record<string, unknown> | undefined;
          const data = payload?.data as Record<string, unknown> | undefined;
          const id = typeof data?.id === 'string' ? data.id : '';
          const name = typeof data?.name === 'string' ? data.name : '';
          if (id && name) toolNames.set(id, name);
        }
        const res = decodeOpencodeWireResult(rec, { turnId: 1, contextWindow: 128000, toolNames, toolTitles });
        legacyKernel.applyDecodeResult(res);
        pipeline.applyDecodeResult(res);
      }
      expect(comparator.summary().mismatched, `scenario ${scenario}`).toBe(0);
      pipeline.dispose({ settleOpenTurn: false });
      expect(pipeline.isDisposed()).toBe(true);
    }
  });
});
