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
} from '../ir';
import { DEFAULT_CODEX_FALLBACK_PROFILE } from './CodexAdapter';
import {
  decodeCodexToolUpsertFrame,
  decodeCodexWireFrame,
  decodeCodexWireRecord,
  decodeCodexWireResult,
} from './codexWireDecoder';

const CODEX_SNAPSHOT_ROOT = join(process.cwd(), 'test', 'snapshots', 'codex');

function readWireLines(scenario: string): unknown[] {
  const wirePath = join(CODEX_SNAPSHOT_ROOT, scenario, 'wire.jsonl');
  return readFileSync(wirePath, 'utf8')
    .trim()
    .split('\n')
    .filter((line) => line.trim().length > 0 && !line.startsWith('//'))
    .map((line) => JSON.parse(line));
}

describe('codexWireDecoder (pure wire -> CanonicalFrame)', () => {
  it('converges codex open tool.upsert to snapshot mode and terminal tool.upsert to patch mode without retaining dropped keys', () => {
    const start = decodeCodexToolUpsertFrame({
      turnId: 1,
      toolCallId: 'cmd-1',
      title: 'npm test',
      toolKind: 'execute',
      status: 'in_progress',
      content: { command: 'npm test' },
    });
    expect(start.mode).toBe('snapshot');
    expect(validateCanonicalFrame(start)).toEqual({ ok: true });

    const end = decodeCodexToolUpsertFrame({
      turnId: 1,
      toolCallId: 'cmd-1',
      title: 'npm test',
      toolKind: 'execute',
      status: 'completed',
      content: { command: 'npm test', text: 'all passed' },
    });
    expect(end.mode).toBe('patch');
    expect(validateCanonicalFrame(end)).toEqual({ ok: true });

    const emitted: EngineEvent[] = [];
    const kernel = new CanonicalLifecycleKernel({
      emit: (ev) => emitted.push(ev),
      toolCardOptions: { getCwd: () => '/repo', cleanTitle: 'execute-only' },
    });
    kernel.ingest(start);
    kernel.ingest(end);

    expect(emitted[0]).toMatchObject({
      type: 'tool.upsert',
      toolCallId: 'cmd-1',
      status: 'in_progress',
      content: { command: 'npm test' },
    });
    expect(emitted.at(-1)).toMatchObject({
      type: 'tool.upsert',
      toolCallId: 'cmd-1',
      status: 'completed',
      content: { command: 'npm test', text: 'all passed' },
    });
  });

  it('produces schema-valid CanonicalFrames for item, plan, goal, usage, error, and turn frames', async () => {
    const frames = [
      ...decodeCodexWireFrame({ method: 'item/agentMessage/delta', params: { delta: 'hello' } }, { turnId: 1 }),
      ...decodeCodexWireFrame({ method: 'item/reasoning/textDelta', params: { delta: 'thinking' } }, { turnId: 1 }),
      ...decodeCodexWireFrame(
        {
          method: 'item/started',
          params: { item: { type: 'fileChange', id: 'fc-1', status: 'inProgress', changes: [{ path: '/repo/a.ts' }] } },
        },
        { turnId: 1 },
      ),
      ...decodeCodexWireFrame(
        {
          method: 'item/completed',
          params: { item: { type: 'fileChange', id: 'fc-1', status: 'completed', changes: [{ path: '/repo/a.ts' }] } },
        },
        { turnId: 1 },
      ),
      ...decodeCodexWireFrame(
        { method: 'turn/plan/updated', params: { plan: [{ step: 'step 1', status: 'inProgress' }] } },
        { turnId: 1 },
      ),
      ...decodeCodexWireFrame(
        { method: 'item/completed', params: { item: { type: 'plan', id: 'p-1', text: 'full plan' } } },
        { turnId: 1 },
      ),
      ...decodeCodexWireFrame(
        { method: 'thread/goal/updated', params: { goal: { status: 'active', objective: 'ship', tokensUsed: 10, timeUsedSeconds: 2 } } },
        { turnId: 1 },
      ),
      ...decodeCodexWireFrame(
        { method: 'thread/tokenUsage/updated', params: { tokenUsage: { last: { totalTokens: 50 }, modelContextWindow: 1000 } } },
        { turnId: 1 },
      ),
      ...decodeCodexWireFrame(
        { method: 'error', params: { error: { message: 'bad model', codexErrorInfo: 'modelNotFound' } } },
        { turnId: 1 },
      ),
      ...decodeCodexWireFrame({ method: 'turn/completed', params: { turn: { status: 'completed' } } }, { turnId: 1 }),
    ];

    expect(frames.map((f) => f.kind)).toEqual([
      'text.delta',
      'thinking.delta',
      'tool.upsert',
      'tool.upsert',
      'plan.update',
      'plan.document',
      'goal.update',
      'usage.update',
      'error',
      'turn.ended',
    ]);
    for (const frame of frames) {
      expect(validateCanonicalFrame(frame)).toEqual({ ok: true });
    }
    const decoded = decodeCodexWireResult(
      [{ method: 'item/agentMessage/delta', params: { delta: 'hi' } }],
      { turnId: 1 },
    );
    expect(decoded.issues).toEqual([]);
    expect(decoded.intents).toEqual([{ kind: 'text.delta', turnId: 1, text: 'hi' }]);

    const emitted: EngineEvent[] = [];
    const tk = new TurnLifecycleKernel({ sessionId: 'codex-tk-test', engine: 'codex', emit: (e) => emitted.push(e) });
    const h = tk.beginPrompt({ turnId: 1 });
    expect(h.initial.status).toBe('commandAccepted');
    tk.advanceEpoch();
    await expect(h.whenSettled()).resolves.toMatchObject({ status: 'commandRejected', staleEpoch: true });
  });

  it('extracts MCP tool call result content, structuredContent, error message, and durationMs', () => {
    const completed = decodeCodexWireFrame(
      {
        method: 'item/completed',
        params: {
          item: {
            type: 'mcpToolCall',
            id: 'mcp-1',
            server: 'cyberslots-agents',
            tool: 'agent_wait',
            status: 'completed',
            durationMs: 1450,
            result: {
              content: [{ type: 'text', text: '{"ok":true,"settled":true,"tasks":[]}' }],
            },
          },
        },
      },
      { turnId: 2 },
    );
    expect(completed[0]).toMatchObject({
      kind: 'tool.upsert',
      toolCallId: 'mcp-1',
      toolName: 'cyberslots-agents.agent_wait',
      toolKind: 'other',
      status: 'completed',
      content: {
        text: '{"ok":true,"settled":true,"tasks":[]}',
        elapsedMs: 1450,
      },
    });

    const structured = decodeCodexWireFrame(
      {
        method: 'item/completed',
        params: {
          item: {
            type: 'mcpToolCall',
            id: 'mcp-2',
            server: 'cyberslots-agents',
            tool: 'agent_spawn',
            status: 'completed',
            result: { content: [], structuredContent: { ok: true, taskId: 'xa_9' } },
          },
        },
      },
      { turnId: 2 },
    );
    expect(structured[0]).toMatchObject({
      kind: 'tool.upsert',
      content: { text: '{"ok":true,"taskId":"xa_9"}' },
    });

    const failed = decodeCodexWireFrame(
      {
        method: 'item/completed',
        params: {
          item: {
            type: 'mcpToolCall',
            id: 'mcp-3',
            server: 'cyberslots-agents',
            tool: 'agent_send',
            status: 'failed',
            error: { message: 'task not found' },
          },
        },
      },
      { turnId: 2 },
    );
    expect(failed[0]).toMatchObject({
      kind: 'tool.upsert',
      status: 'failed',
      content: { text: 'task not found' },
    });
  });

  it('decodes every recorded wire.jsonl scenario into valid CanonicalFrames', () => {
    if (!existsSync(CODEX_SNAPSHOT_ROOT)) return;
    const scenarios = readdirSync(CODEX_SNAPSHOT_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();

    expect(scenarios.length).toBeGreaterThan(0);
    for (const scenario of scenarios) {
      const frames = decodeCodexWireRecord(readWireLines(scenario), { turnId: 1 });
      for (const frame of frames) {
        expect(validateCanonicalFrame(frame)).toEqual({ ok: true });
      }
    }
  });

  it('matches legacy TurnLifecycleKernel path with zero ShadowDualRunComparator mismatches across recorded codex snapshots', () => {
    if (!existsSync(CODEX_SNAPSHOT_ROOT)) return;
    const scenarios = readdirSync(CODEX_SNAPSHOT_ROOT, { withFileTypes: true })
      .filter((d) => d.isDirectory() && existsSync(join(CODEX_SNAPSHOT_ROOT, d.name, 'wire.jsonl')))
      .map((d) => d.name)
      .sort();

    expect(scenarios.length).toBeGreaterThan(0);
    for (const scenario of scenarios) {
      const comparator = new ShadowDualRunComparator({
        sessionId: `codex-shadow-${scenario}`,
        engine: 'codex',
        kernel: 'turnSettlement',
      });
      const legacyKernel = new TurnLifecycleKernel({
        sessionId: `codex-shadow-legacy-${scenario}`,
        engine: 'codex',
        emit: (ev) => comparator.recordLegacy(ev),
      });
      const pipeline = new EngineSessionPipeline({
        engine: 'codex',
        sessionId: `codex-shadow-pipe-${scenario}`,
        profile: DEFAULT_CODEX_FALLBACK_PROFILE,
        emit: () => undefined,
        shadowComparator: comparator,
      });

      legacyKernel.beginPrompt({ turnId: 1 });
      pipeline.beginPrompt({ turnId: 1 });
      for (const rec of readWireLines(scenario)) {
        const res = decodeCodexWireResult(rec, { turnId: 1 });
        legacyKernel.applyDecodeResult(res);
        pipeline.applyDecodeResult(res);
      }
      expect(comparator.summary().mismatched, `scenario ${scenario}`).toBe(0);
      pipeline.dispose({ settleOpenTurn: false });
      expect(pipeline.isDisposed()).toBe(true);
    }
  });
});
