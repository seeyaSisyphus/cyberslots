import { readdirSync, readFileSync } from 'node:fs';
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
import { DEFAULT_DSH_FALLBACK_PROFILE } from './DshAdapter';
import {
  decodeDshDefaultPermissionOptions,
  decodeDshNormalizedEvent,
  decodeDshRetryNoticeText,
  decodeDshSubagentHydrateFrame,
  decodeDshSubagentOpenFrame,
  decodeDshToolCallFrame,
  decodeDshToolCardFrame,
  decodeDshToolResultFrame,
  decodeDshWireRecord,
  decodeDshWireResult,
  mapDshToolKind,
  type DshWireDecodeContext,
} from './dshWireDecoder';

describe('dshWireDecoder unit behavior', () => {
  it('maps DSH tool names to canonical tool kinds', () => {
    expect(mapDshToolKind('bash')).toBe('execute');
    expect(mapDshToolKind('apply_patch')).toBe('edit');
    expect(mapDshToolKind('grep')).toBe('search');
    expect(mapDshToolKind('read_file')).toBe('read');
    expect(mapDshToolKind('web_fetch')).toBe('fetch');
    expect(mapDshToolKind('todo')).toBe('think');
    expect(mapDshToolKind('custom_tool')).toBe('other');
    expect(mapDshToolKind('mcp__cyberslots-browser__find')).toBe('other');
    expect(mapDshToolKind('mcp__cyberslots-agents__agent_spawn')).toBe('other');
  });

  it('decodes toolCall as patch mode and toolResult as snapshot mode while TurnLifecycleKernel retains opening edit structure', () => {
    const emitted: EngineEvent[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 'dsh-wire-test',
      engine: 'dsh',
      emit: (ev) => emitted.push(ev),
    });

    const openFrame = decodeDshToolCallFrame({
      turnId: 1,
      toolCallId: 'call-patch-1',
      toolName: 'edit',
      argsText: JSON.stringify({
        file_path: 'src/demo.ts',
        old_string: 'const a = 1;\n',
        new_string: 'const a = 2;\n',
      }),
    });
    expect(openFrame.mode).toBe('patch');
    expect(validateCanonicalFrame(openFrame).ok).toBe(true);
    kernel.ingest(openFrame);

    const settleFrame = decodeDshToolResultFrame({
      turnId: 1,
      toolCallId: 'call-patch-1',
      isError: false,
      text: 'ok',
    });
    expect(settleFrame.mode).toBe('snapshot');
    expect(validateCanonicalFrame(settleFrame).ok).toBe(true);
    kernel.ingest(settleFrame);

    const upsertEvents = emitted.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');
    expect(upsertEvents).toHaveLength(2);
    const settled = upsertEvents[1];
    expect(settled).toBeDefined();
    expect(settled?.status).toBe('completed');
    expect(settled?.locations).toEqual(['src/demo.ts']);
    expect(settled?.content?.diff).toBeDefined();
    expect(settled?.content?.text).toBe('ok');
  });

  it('decodes toolResult presentationMeta patch diff, locations, exitCode, matches, and images', () => {
    const frame = decodeDshToolResultFrame({
      turnId: 2,
      toolCallId: 'call-apply-1',
      isError: false,
      text: 'Applied patch',
      meta: {
        diffs: [{ path: 'src/app.ts', oldText: 'old', newText: 'new' }],
        exitCode: 0,
        total: 3,
      },
      images: ['data:image/png;base64,AAAA'],
    });
    expect(frame.mode).toBe('snapshot');
    expect(frame.locations).toEqual(['src/app.ts']);
    expect(frame.content?.diff).toEqual({
      path: 'src/app.ts',
      oldText: 'old',
      newText: 'new',
    });
    expect(frame.content?.exitCode).toBe(0);
    expect(frame.content?.matches).toBe(3);
    expect(frame.content?.images).toEqual(['data:image/png;base64,AAAA']);
    expect(validateCanonicalFrame(frame).ok).toBe(true);
  });

  it('preserves toolResult text beyond 20,000 chars without cutting surrogate-pair emoji', () => {
    const longText = `${'a'.repeat(19_999)}🧪${'b'.repeat(250)}`;
    const frame = decodeDshToolResultFrame({
      turnId: 1,
      toolCallId: 'call-long-res',
      isError: false,
      text: longText,
    });
    expect(frame.content?.text).toBe(longText);
    expect(frame.content?.text?.length).toBe(longText.length);
  });

  it('decodes subagent open/hydrate frames with explicit patch mode and decodeDshToolCardFrame infers snapshot on terminal statuses', () => {
    const open = decodeDshSubagentOpenFrame({
      turnId: 1,
      toolCallId: 'sub-1',
      title: 'Inspect files',
      toolName: 'subagent',
      taskPrompt: 'Check src/main',
      taskPromptTruncated: false,
    });
    expect(open.mode).toBe('patch');
    expect(open.toolKind).toBe('task');
    expect(open.content?.taskPrompt).toBe('Check src/main');
    expect(validateCanonicalFrame(open).ok).toBe(true);

    const hydrate = decodeDshSubagentHydrateFrame({
      turnId: 1,
      toolCallId: 'sub-1',
      model: 'deepseek-chat',
      totalTokens: 1200,
      transcript: [{ seq: 1, kind: 'text', text: 'Done', ts: 0 }],
      lastResponseLine: 'Done',
    });
    expect(hydrate.mode).toBe('patch');
    expect(validateCanonicalFrame(hydrate).ok).toBe(true);

    const card = decodeDshToolCardFrame({
      turnId: 1,
      toolCallId: 'wf-1',
      title: 'Workflow',
      toolKind: 'workflow',
      toolName: 'workflow',
      status: 'completed',
    });
    expect(card.mode).toBe('snapshot');
    expect(validateCanonicalFrame(card).ok).toBe(true);
  });

  it('decodes followSnapshot projections, permission options, and retry notice text into valid CanonicalFrames', () => {
    const frames = decodeDshNormalizedEvent(
      {
        kind: 'followSnapshot',
        sessionId: 'ses1',
        cursor: 10,
        contextPressure: { used: 1000, size: 128000 },
        planProjection: { active: true },
        todosProjection: [{ content: 'Step 1', status: 'in_progress' }],
        goalProjection: { objective: 'Finish', status: 'active', tokensUsed: 10, timeUsedSeconds: 1 },
        events: [
          { kind: 'turnStart', sessionId: 'ses1', turn: 1 },
          { kind: 'textDelta', sessionId: 'ses1', text: 'hello' },
        ],
      },
      { turnId: 3, mode: 'auto' },
    );
    expect(frames.length).toBe(6);
    for (const f of frames) {
      expect(validateCanonicalFrame(f).ok).toBe(true);
    }

    const opts = decodeDshDefaultPermissionOptions((_zh, en) => en);
    expect(opts.map((o) => o.optionId)).toEqual(['once', 'reject']);

    const retryMsg = decodeDshRetryNoticeText({
      retry: 1,
      maxRetries: 3,
      failureMessage: 'HTTP 503',
      localize: (_zh, en) => en,
    });
    expect(retryMsg).toContain('HTTP 503');
    expect(retryMsg).toContain('1/3');
  });

  it('exposes PureWireDecoder contract via decodeDshWireResult + TurnLifecycleKernel', async () => {
    const decoder: PureWireDecoder<unknown, DshWireDecodeContext> = decodeDshWireResult;
    const emitted: EngineEvent[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 'dsh-tk-test',
      engine: 'dsh',
      emit: (ev) => emitted.push(ev),
    });

    const handle = kernel.beginPrompt({ turnId: 1 });
    expect(handle.initial.status).toBe('commandAccepted');

    const decoded = decoder(
      { kind: 'textDelta', sessionId: 'ses1', text: 'hello' },
      { turnId: 1 },
    );
    expect(decoded.issues).toEqual([]);
    kernel.applyDecodeResult(decoded);
    kernel.emitTurnEnded({ turnId: 1, stopReason: 'end_turn' });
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
});

describe('dshWireDecoder live wire.jsonl corpus replay', () => {
  const fixtureRoot = join(process.cwd(), 'test/snapshots/dsh');
  const scenarios = readdirSync(fixtureRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  it.each(scenarios)('decodes %s wire.jsonl into valid CanonicalFrames', (scenario) => {
    const raw = readFileSync(join(fixtureRoot, scenario, 'wire.jsonl'), 'utf8');
    const decodedFrames = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//')) continue;
      const parsed: unknown = JSON.parse(trimmed);
      const frames = decodeDshWireRecord(parsed, { turnId: 1 });
      for (const frame of frames) {
        const check = validateCanonicalFrame(frame);
        expect(check).toEqual({ ok: true });
        decodedFrames.push(frame);
      }
    }
    expect(decodedFrames.length).toBeGreaterThan(0);
  });

  it('matches legacy TurnLifecycleKernel path with zero ShadowDualRunComparator mismatches across recorded dsh snapshots', () => {
    for (const scenario of scenarios) {
      const comparator = new ShadowDualRunComparator({
        sessionId: `dsh-shadow-${scenario}`,
        engine: 'dsh',
        kernel: 'turnSettlement',
      });
      const legacyKernel = new TurnLifecycleKernel({
        sessionId: `dsh-shadow-legacy-${scenario}`,
        engine: 'dsh',
        emit: (ev) => comparator.recordLegacy(ev),
      });
      const pipeline = new EngineSessionPipeline({
        engine: 'dsh',
        sessionId: `dsh-shadow-pipe-${scenario}`,
        profile: DEFAULT_DSH_FALLBACK_PROFILE,
        emit: () => undefined,
        shadowComparator: comparator,
      });

      legacyKernel.beginPrompt({ turnId: 1 });
      pipeline.beginPrompt({ turnId: 1 });
      const raw = readFileSync(join(fixtureRoot, scenario, 'wire.jsonl'), 'utf8');
      for (const line of raw.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('//')) continue;
        const parsed: unknown = JSON.parse(trimmed);
        const res = decodeDshWireResult(parsed, { turnId: 1 });
        legacyKernel.applyDecodeResult(res);
        pipeline.applyDecodeResult(res);
      }
      expect(comparator.summary().mismatched, `scenario ${scenario}`).toBe(0);
      pipeline.dispose({ settleOpenTurn: false });
      expect(pipeline.isDisposed()).toBe(true);
    }
  });
});
