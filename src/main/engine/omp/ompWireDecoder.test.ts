import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@shared/types';
import {
  CanonicalLifecycleKernel,
  EngineSessionPipeline,
  ShadowDualRunComparator,
  TurnLifecycleKernel,
  validateCanonicalFrame,
  type CanonicalFrame,
} from '../ir';
import { DEFAULT_OMP_FALLBACK_PROFILE } from './OmpAdapter';
import {
  decodeOmpCompactCardFrame,
  decodeOmpErrorFrame,
  decodeOmpGoalUpdateFrame,
  decodeOmpModesFrame,
  decodeOmpModelsFrame,
  decodeOmpNoticeFrame,
  decodeOmpPlanUpdateFrame,
  decodeOmpSessionStatusFrame,
  decodeOmpTaskToolCardFrame,
  decodeOmpThinkingUpdateFrame,
  decodeOmpToolCardPayload,
  decodeOmpTurnEndedFrame,
  decodeOmpTurnStartedFrame,
  decodeOmpUsageFrame,
  decodeOmpWireRecord,
  decodeOmpWireResult,
} from './ompWireDecoder';

const OMP_SNAPSHOT_ROOT = join(process.cwd(), 'test', 'snapshots', 'omp');

function readWireLines(scenario: string): unknown[] {
  const wirePath = join(OMP_SNAPSHOT_ROOT, scenario, 'wire.jsonl');
  return readFileSync(wirePath, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.trim().length > 0 && !line.startsWith('//'))
    .map((line) => JSON.parse(line));
}

describe('ompWireDecoder (pure wire -> CanonicalFrame)', () => {
  it('converges non-terminal tool.upsert to patch mode and terminal tool.upsert to snapshot mode', () => {
    const start = decodeOmpToolCardPayload({
      turnId: 1,
      toolCallId: 'tc-omp-1',
      toolName: 'edit',
      cwd: '/repo',
      args: { path: 'src/a.ts' },
      title: 'src/a.ts',
      status: 'in_progress',
      content: { diff: { path: 'src/a.ts', oldText: 'a', newText: 'b' } },
      locations: ['src/a.ts'],
    });
    expect(start).toMatchObject({
      kind: 'tool.upsert',
      mode: 'patch',
      toolKind: 'edit',
      status: 'in_progress',
    });
    expect(validateCanonicalFrame(start)).toEqual({ ok: true });

    const end = decodeOmpToolCardPayload({
      turnId: 1,
      toolCallId: 'tc-omp-1',
      toolName: 'edit',
      cwd: '/repo',
      status: 'completed',
      content: { text: 'edited' },
    });
    expect(end).toMatchObject({
      kind: 'tool.upsert',
      mode: 'snapshot',
      status: 'completed',
    });
    expect(validateCanonicalFrame(end)).toEqual({ ok: true });

    const emitted: EngineEvent[] = [];
    const kernel = new CanonicalLifecycleKernel({ emit: (ev) => emitted.push(ev), toolCardOptions: { getCwd: () => '/repo' } });
    kernel.ingest(start);
    kernel.ingest(end);

    const terminal = emitted.at(-1);
    expect(terminal).toMatchObject({
      type: 'tool.upsert',
      toolCallId: 'tc-omp-1',
      status: 'completed',
      locations: ['src/a.ts'],
      content: {
        diff: { path: 'src/a.ts', oldText: 'a', newText: 'b' },
        text: 'edited',
      },
    });
  });

  it('produces schema-valid CanonicalFrames for compact, task, status, modes, models, usage, retry, and turn boundaries', () => {
    const frames: CanonicalFrame[] = [
      decodeOmpSessionStatusFrame('running'),
      decodeOmpTurnStartedFrame(1),
      decodeOmpModesFrame('default'),
      decodeOmpModelsFrame('anthropic/claude-4', ['anthropic/claude-4']),
      decodeOmpThinkingUpdateFrame('high', ['low', 'high'], 'claude-4'),
      decodeOmpUsageFrame(1500, 200000, 'model-switch'),
      decodeOmpPlanUpdateFrame(1, [{ content: 'step 1', status: 'completed' }]),
      decodeOmpGoalUpdateFrame(null),
      decodeOmpNoticeFrame(1, 'info notice'),
      decodeOmpErrorFrame({ turnId: 1, source: 'engine', message: 'boom', code: 'omp-err', transient: true }),
      decodeOmpCompactCardFrame({ turnId: 1, toolCallId: 'compact-1', status: 'in_progress', title: 'Compacting...' }),
      decodeOmpCompactCardFrame({ turnId: 1, toolCallId: 'compact-1', status: 'completed', title: 'Compacted' }),
      decodeOmpTaskToolCardFrame({ turnId: 1, toolCallId: 'task-1', status: 'completed', title: 'Explore' }),
      decodeOmpTurnEndedFrame({ turnId: 1, stopReason: 'end_turn', durationMs: 420 }),
    ];
    for (const frame of frames) {
      expect(validateCanonicalFrame(frame), `frame ${frame.kind} failed IR validation`).toEqual({ ok: true });
    }
  });

  it('decodes all real recorded omp wire.jsonl fixtures into schema-valid CanonicalFrames', () => {
    expect(existsSync(OMP_SNAPSHOT_ROOT)).toBe(true);
    const scenarios = readdirSync(OMP_SNAPSHOT_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(scenarios.length).toBeGreaterThanOrEqual(12);

    for (const scenario of scenarios) {
      const records = readWireLines(scenario);
      const frames: CanonicalFrame[] = [];
      for (const rec of records) {
        for (const frame of decodeOmpWireRecord(rec, { turnId: 1, cwd: '/repo', availableModels: ['claude'] })) {
          expect(validateCanonicalFrame(frame), `${scenario} -> ${frame.kind}`).toEqual({ ok: true });
          frames.push(frame);
        }
      }
      expect(frames.some((f) => f.kind === 'turn.started'), `${scenario} should decode turn.started`).toBe(true);
      expect(frames.some((f) => f.kind === 'turn.ended'), `${scenario} should decode turn.ended`).toBe(true);
    }
  });

  it('matches legacy TurnLifecycleKernel path with zero ShadowDualRunComparator mismatches across recorded omp snapshots', () => {
    expect(existsSync(OMP_SNAPSHOT_ROOT)).toBe(true);
    const scenarios = readdirSync(OMP_SNAPSHOT_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && existsSync(join(OMP_SNAPSHOT_ROOT, entry.name, 'wire.jsonl')))
      .map((entry) => entry.name)
      .sort();
    expect(scenarios.length).toBeGreaterThanOrEqual(12);

    for (const scenario of scenarios) {
      const comparator = new ShadowDualRunComparator({
        sessionId: `omp-shadow-${scenario}`,
        engine: 'omp',
        kernel: 'turnSettlement',
      });
      const legacyKernel = new TurnLifecycleKernel({
        sessionId: `omp-shadow-legacy-${scenario}`,
        engine: 'omp',
        emit: (ev) => comparator.recordLegacy(ev),
      });
      const pipeline = new EngineSessionPipeline({
        engine: 'omp',
        sessionId: `omp-shadow-pipe-${scenario}`,
        profile: DEFAULT_OMP_FALLBACK_PROFILE,
        emit: () => undefined,
        shadowComparator: comparator,
      });

      legacyKernel.beginPrompt({ turnId: 1 });
      pipeline.beginPrompt({ turnId: 1 });
      const records = readWireLines(scenario);
      for (const rec of records) {
        const res = decodeOmpWireResult(rec, { turnId: 1, cwd: '/repo', availableModels: ['claude'] });
        legacyKernel.applyDecodeResult(res);
        pipeline.applyDecodeResult(res);
      }
      expect(comparator.summary().mismatched, `scenario ${scenario}`).toBe(0);
      pipeline.dispose({ settleOpenTurn: false });
      expect(pipeline.isDisposed()).toBe(true);
    }
  });
});
