import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { EngineSessionPipeline, ShadowDualRunComparator, TurnLifecycleKernel, validateCanonicalFrame, type CanonicalFrame, type PureWireDecoder } from '../ir';
import { DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE } from './AntigravityAdapter';
import {
  decodeAntigravityModelsFrame,
  decodeAntigravityModesFrame,
  decodeAntigravityPermissionRequestFrame,
  decodeAntigravityToolFrame,
  decodeAntigravityTurnEndFrames,
  decodeAntigravityWireEnvelope,
  decodeAntigravityWireResult,
  type AntigravityWireDecodeContext,
} from './antigravityWireDecoder';

const AGY_SNAPSHOT_ROOT = join(process.cwd(), 'test', 'snapshots', 'antigravity');

function readWireLines(scenario: string): unknown[] {
  const wirePath = join(AGY_SNAPSHOT_ROOT, scenario, 'wire.jsonl');
  const raw = readFileSync(wirePath, 'utf8').trim().split('\n').slice(1);
  return raw.map((line) => JSON.parse(line));
}

describe('antigravityWireDecoder (pure wire -> CanonicalFrame)', () => {
  it('assigns explicit patch mode on tool open/update and snapshot mode on terminal tool frames', () => {
    const opened = decodeAntigravityToolFrame({
      turnId: 1,
      id: 'tc-1',
      update: { title: 'Write file', kind: 'edit', status: 'in_progress' },
      isUpdate: false,
      rawInput: { TargetFile: '/repo/a.ts', plan: '1. Edit file' },
      capturePlanDocument: true,
    });
    expect(opened.toolFrame).toMatchObject({
      kind: 'tool.upsert',
      mode: 'patch',
      toolCallId: 'tc-1',
      status: 'in_progress',
    });
    expect(opened.planDocument).toEqual({
      kind: 'plan.document',
      turnId: 1,
      text: '1. Edit file',
    });
    expect(validateCanonicalFrame(opened.toolFrame)).toEqual({ ok: true });
    expect(validateCanonicalFrame(opened.planDocument)).toEqual({ ok: true });

    const settled = decodeAntigravityToolFrame({
      turnId: 1,
      id: 'tc-1',
      update: { status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] },
      isUpdate: true,
      hasExisting: true,
      existingTitle: 'Write file',
      existingToolKind: 'edit',
    });
    expect(settled.toolFrame.mode).toBe('snapshot');
    expect(settled.toolFrame.status).toBe('completed');
    expect(validateCanonicalFrame(settled.toolFrame)).toEqual({ ok: true });
  });

  it('builds turn-end, permission, model, and mode CanonicalFrames matching validation rules', async () => {
    const endFrames = decodeAntigravityTurnEndFrames({
      turnId: 2,
      stopReason: 'error',
      selfResumed: false,
      backgroundPending: true,
      error: { message: 'boom', code: 'antigravity-stop-unknown', transient: true },
    });
    expect(endFrames.map((f) => f.kind)).toEqual(['error', 'turn.ended', 'session.status']);
    for (const f of endFrames) expect(validateCanonicalFrame(f)).toEqual({ ok: true });

    const perm = decodeAntigravityPermissionRequestFrame({
      turnId: 2,
      requestId: 'req-1',
      title: 'Run shell',
      body: 'ls -la',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    expect(validateCanonicalFrame(perm)).toEqual({ ok: true });
    expect(validateCanonicalFrame(decodeAntigravityModelsFrame('m1', ['m1', 'm2']))).toEqual({ ok: true });
    expect(validateCanonicalFrame(decodeAntigravityModesFrame('auto', true, false))).toEqual({ ok: true });

    const decoder: PureWireDecoder<unknown, AntigravityWireDecodeContext> = decodeAntigravityWireResult;
    const emitted: EngineEvent[] = [];
    const tk = new TurnLifecycleKernel({
      sessionId: 'ag-tk-test',
      engine: 'antigravity',
      emit: (ev) => emitted.push(ev),
    });
    const handle = tk.beginPrompt({ turnId: 1 });
    expect(handle.initial.status).toBe('commandAccepted');
    const decoded = decoder({ result: { stopReason: 'end_turn' } }, { turnId: 1 });
    expect(decoded.issues).toEqual([]);
    tk.applyDecodeResult(decoded);
    await expect(handle.whenSettled()).resolves.toMatchObject({
      status: 'turnSettled',
      turnId: 1,
      stopReason: 'end_turn',
    });

    const nextHandle = tk.beginPrompt({ turnId: 2 });
    tk.advanceEpoch();
    await expect(nextHandle.whenSettled()).resolves.toMatchObject({
      status: 'commandRejected',
      staleEpoch: true,
    });
  });

  it('decodes all real test/snapshots/antigravity/*/wire.jsonl fixtures into validated CanonicalFrames', () => {
    const scenarios = existsSync(AGY_SNAPSHOT_ROOT)
      ? readdirSync(AGY_SNAPSHOT_ROOT).filter((d) =>
          existsSync(join(AGY_SNAPSHOT_ROOT, d, 'wire.jsonl')),
        )
      : [];
    expect(scenarios.length).toBeGreaterThanOrEqual(8);

    for (const scenario of scenarios) {
      const entries = readWireLines(scenario);
      const decoded: CanonicalFrame[] = [];
      for (const entry of entries) {
        for (const frame of decodeAntigravityWireEnvelope(entry, { turnId: 1 })) {
          expect(validateCanonicalFrame(frame), `${scenario}: invalid ${frame.kind}`).toEqual({ ok: true });
          decoded.push(frame);
        }
      }
      expect(decoded.length, `${scenario} produced zero CanonicalFrames`).toBeGreaterThan(0);
      expect(decoded.some((f) => f.kind === 'turn.ended'), `${scenario} missing turn.ended`).toBe(true);
      if (scenario === 'approval' || scenario === 'edit') {
        expect(decoded.some((f) => f.kind === 'tool.upsert')).toBe(true);
      }
    }
  });

  it('matches legacy TurnLifecycleKernel path with zero ShadowDualRunComparator mismatches across recorded antigravity snapshots', () => {
    const scenarios = existsSync(AGY_SNAPSHOT_ROOT)
      ? readdirSync(AGY_SNAPSHOT_ROOT).filter((d) =>
          existsSync(join(AGY_SNAPSHOT_ROOT, d, 'wire.jsonl')),
        )
      : [];
    expect(scenarios.length).toBeGreaterThanOrEqual(8);

    for (const scenario of scenarios) {
      const comparator = new ShadowDualRunComparator({
        sessionId: `agy-shadow-${scenario}`,
        engine: 'antigravity',
        kernel: 'turnSettlement',
      });
      const legacyKernel = new TurnLifecycleKernel({
        sessionId: `agy-shadow-legacy-${scenario}`,
        engine: 'antigravity',
        emit: (ev) => comparator.recordLegacy(ev),
      });
      const pipeline = new EngineSessionPipeline({
        engine: 'antigravity',
        sessionId: `agy-shadow-pipe-${scenario}`,
        profile: DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE,
        emit: () => undefined,
        shadowComparator: comparator,
      });

      legacyKernel.beginPrompt({ turnId: 1 });
      pipeline.beginPrompt({ turnId: 1 });
      for (const entry of readWireLines(scenario)) {
        const res = decodeAntigravityWireResult(entry, { turnId: 1 });
        legacyKernel.applyDecodeResult(res);
        pipeline.applyDecodeResult(res);
      }
      expect(comparator.summary().mismatched, `scenario ${scenario}`).toBe(0);
    }
  });
});
