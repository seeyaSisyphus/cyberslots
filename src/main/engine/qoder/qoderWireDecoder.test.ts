import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateCanonicalFrame, type CanonicalFrame } from '../ir';
import {
  decodeQoderModelsFrame,
  decodeQoderModesFrame,
  decodeQoderPermissionRequestFrame,
  decodeQoderThinkingFrame,
  decodeQoderToolFrame,
  decodeQoderTurnEndFrames,
  decodeQoderUsageFrame,
  decodeQoderWireEnvelope,
} from './qoderWireDecoder';

const QODER_SNAPSHOT_ROOT = join(process.cwd(), 'test', 'snapshots', 'qoder');

function readWireLines(scenario: string): unknown[] {
  const wirePath = join(QODER_SNAPSHOT_ROOT, scenario, 'wire.jsonl');
  const lines = readFileSync(wirePath, 'utf8')
    .trim()
    .split('\n')
    .filter((l) => l.trim().length > 0 && !l.startsWith('//'));
  return lines.map((line) => JSON.parse(line));
}

describe('qoderWireDecoder (pure wire -> CanonicalFrame)', () => {
  it('emits explicit snapshot mode across open/update/terminal tool frames and extracts plan & todos', () => {
    const opened = decodeQoderToolFrame({
      turnId: 1,
      id: 'tc-q-1',
      update: { title: 'Edit /repo/a.ts', name: 'Edit /repo/a.ts', kind: 'other', status: 'in_progress' },
      isUpdate: false,
      rawInput: {
        file_path: '/repo/a.ts',
        plan: '1. Update foo',
        todos: [{ content: 'Step 1', status: 'in_progress' }],
      },
      capturePlanDocument: true,
    });

    expect(opened.toolFrame).toMatchObject({
      kind: 'tool.upsert',
      mode: 'snapshot',
      toolCallId: 'tc-q-1',
      toolKind: 'edit',
      status: 'in_progress',
    });
    expect(opened.planDocument).toEqual({
      kind: 'plan.document',
      turnId: 1,
      text: '1. Update foo',
    });
    expect(opened.planUpdate).toMatchObject({
      kind: 'plan.update',
      turnId: 1,
    });
    expect(validateCanonicalFrame(opened.toolFrame)).toEqual({ ok: true });
    expect(validateCanonicalFrame(opened.planDocument)).toEqual({ ok: true });
    expect(validateCanonicalFrame(opened.planUpdate)).toEqual({ ok: true });

    const settled = decodeQoderToolFrame({
      turnId: 1,
      id: 'tc-q-1',
      update: { status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'done' } }] },
      isUpdate: true,
      hasExisting: true,
      existingTitle: 'Edit /repo/a.ts',
      existingToolKind: 'edit',
    });
    expect(settled.terminal).toBe(true);
    expect(settled.toolFrame.mode).toBe('snapshot');
    expect(settled.toolFrame.status).toBe('completed');
    expect(settled.toolFrame.title).toBe('Edit /repo/a.ts');
    expect(settled.toolFrame.toolKind).toBe('edit');
    expect(validateCanonicalFrame(settled.toolFrame)).toEqual({ ok: true });
  });

  it('builds turn-end (with retry recovery & self-contained error), permission, models, modes, thinking, and usage frames', () => {
    const retrySuccessEnd = decodeQoderTurnEndFrames({
      turnId: 2,
      stopReason: 'end_turn',
      recoveredFromRetry: true,
      localize: (_zh, en) => en,
    });
    expect(retrySuccessEnd.map((f) => f.kind)).toEqual(['system.notice', 'turn.ended', 'session.status']);
    for (const f of retrySuccessEnd) expect(validateCanonicalFrame(f)).toEqual({ ok: true });

    const queueErrEnd = decodeQoderTurnEndFrames({
      turnId: 3,
      stopReason: 'error',
      error: { message: 'Queue timed out', code: 'qoder-upstream-queue', transient: false },
      localize: (_zh, en) => en,
    });
    expect(queueErrEnd.map((f) => f.kind)).toEqual(['error', 'turn.ended', 'session.status']);
    expect(queueErrEnd[0]).toMatchObject({
      kind: 'error',
      source: 'provider',
      code: 'qoder-upstream-queue',
      message: 'Queue timed out',
    });
    for (const f of queueErrEnd) expect(validateCanonicalFrame(f)).toEqual({ ok: true });

    const perm = decodeQoderPermissionRequestFrame({
      turnId: 3,
      requestId: 'req-q-1',
      title: 'Run shell',
      body: 'npm test',
      toolCallId: 'tc-q-2',
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    expect(validateCanonicalFrame(perm)).toEqual({ ok: true });
    expect(validateCanonicalFrame(decodeQoderModelsFrame('qmodel', ['qmodel', 'ultimate']))).toEqual({ ok: true });
    expect(validateCanonicalFrame(decodeQoderModesFrame('auto', ['default', 'auto'], false))).toEqual({ ok: true });
    expect(validateCanonicalFrame(decodeQoderThinkingFrame({ current: 'high', available: ['low', 'high'], model: 'qmodel' }))).toEqual({ ok: true });
    expect(validateCanonicalFrame(decodeQoderUsageFrame({ used: 1200, size: 128000, costUsd: 0.02 }))).toEqual({ ok: true });
  });

  it('classifies Run-prefixed MCP tool names as other rather than execute shell cards', () => {
    const mcpOpen = decodeQoderToolFrame({
      turnId: 4,
      id: 'tc-q-mcp',
      update: {
        title: 'Run mcp_cyberslots-agents_agent_spawn',
        name: 'Run mcp_cyberslots-agents_agent_spawn',
        kind: 'other',
        status: 'in_progress',
      },
      isUpdate: false,
    });
    expect(mcpOpen.toolFrame).toMatchObject({
      kind: 'tool.upsert',
      toolKind: 'other',
    });
  });

  it('decodes all real test/snapshots/qoder/*/wire.jsonl fixtures into validated CanonicalFrames', () => {
    const scenarios = existsSync(QODER_SNAPSHOT_ROOT)
      ? readdirSync(QODER_SNAPSHOT_ROOT).filter((d) =>
          existsSync(join(QODER_SNAPSHOT_ROOT, d, 'wire.jsonl')),
        )
      : [];
    expect(scenarios.length).toBeGreaterThanOrEqual(7);

    const observedKinds = new Set<string>();
    for (const scenario of scenarios) {
      const lines = readWireLines(scenario);
      const frames: CanonicalFrame[] = [];
      for (const raw of lines) {
        const decoded = decodeQoderWireEnvelope(raw, 1);
        for (const frame of decoded) {
          expect(validateCanonicalFrame(frame), `${scenario}: ${frame.kind}`).toEqual({ ok: true });
          observedKinds.add(frame.kind);
          frames.push(frame);
        }
      }
      expect(frames.length, `${scenario} produced zero CanonicalFrames`).toBeGreaterThan(0);
    }

    expect(observedKinds.has('turn.ended')).toBe(true);
    expect(observedKinds.has('tool.upsert')).toBe(true);
    expect(observedKinds.has('permission.request')).toBe(true);
  });
});
