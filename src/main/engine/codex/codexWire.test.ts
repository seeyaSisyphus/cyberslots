import { describe, expect, it } from 'vitest';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  agentDisplayName,
  applyCompactContextGuard,
  buildPlanEntries,
  buildPromptInput,
  classifyError,
  codexErrorCode,
  codexUserMessageText,
  hasClaimableNewTask,
  isAgentMessageRecord,
  lastLine,
  mapItemStatus,
  readRolloutHead,
  readRolloutText,
  settleUsageFromSnapshots,
  toBreakdown,
} from './codexWire';

describe('codexWire', () => {
  it('extracts error codes, classifies errors, and maps item status', () => {
    expect(codexErrorCode({ codexErrorInfo: 'modelNotFound' })).toBe('modelNotFound');
    expect(codexErrorCode({ codexErrorInfo: '' })).toBeUndefined();
    expect(codexErrorCode(undefined)).toBeUndefined();

    expect(classifyError(new Error('HTTP 401 unauthorized'))).toBe('provider');
    expect(classifyError(new Error('spawn codex ENOENT'))).toBe('client');
    expect(classifyError(new Error('timeout waiting response'))).toBe('client');
    expect(classifyError(new Error('unexpected schema'))).toBe('engine');

    expect(mapItemStatus('inProgress')).toBe('in_progress');
    expect(mapItemStatus('completed')).toBe('completed');
    expect(mapItemStatus('failed')).toBe('failed');
    expect(mapItemStatus('declined')).toBe('failed');
    expect(mapItemStatus('unknown')).toBe('pending');
  });

  it('normalizes token usage, plans, and compact guard', () => {
    expect(toBreakdown(undefined)).toBeUndefined();
    expect(toBreakdown({ inputTokens: 120, cachedInputTokens: 20, outputTokens: 30 })).toEqual({
      inputTokens: 120,
      cachedInputTokens: 20,
      outputTokens: 30,
    });

    const settled = settleUsageFromSnapshots(
      { inputTokens: 250, cachedInputTokens: 50, outputTokens: 80 },
      { inputTokens: 50, outputTokens: 10, contextUsed: 900, contextMax: 200_000 },
      { inputTokens: 100, cachedInputTokens: 10, outputTokens: 20 },
      2,
    );
    expect(settled).toEqual({
      inputTokens: 150,
      cachedInputTokens: 40,
      outputTokens: 60,
      totalTokens: 210,
      apiCalls: 2,
      contextUsed: 900,
      contextMax: 200_000,
    });

    expect(applyCompactContextGuard(settled, undefined)).toBe(settled);
    expect(applyCompactContextGuard(settled, 123_456)?.contextUsed).toBe(123_456);
    expect(applyCompactContextGuard(undefined, 777)).toEqual({ contextUsed: 777 });

    expect(buildPlanEntries([{ step: 'Analyze', status: 'inProgress' }, { step: 'Fix' }])).toEqual([
      { content: 'Analyze', status: 'in_progress' },
      { content: 'Fix', status: 'pending' },
    ]);
  });

  it('extracts user message text, display name, and prompt attachments', async () => {
    expect(lastLine('first\n  second  \n\n')).toBe('second');
    expect(lastLine('\n  \n')).toBe('');
    expect(agentDisplayName('/root/audit_worker')).toBe('audit_worker');

    expect(
      codexUserMessageText({
        text: 'hello',
        content: [{ text: 'block1' }],
        fragments: [{ text: 'frag1' }],
      }),
    ).toBe('hello\nblock1\nfrag1');

    const dir = await mkdtemp(join(tmpdir(), 'codex-wire-'));
    try {
      const img = join(dir, 'shot.png');
      const rollout = join(dir, 'rollout.jsonl');
      await writeFile(img, 'png-bytes');
      await writeFile(
        rollout,
        `${JSON.stringify({ type: 'response_item', payload: { type: 'agent_message', content: [{ text: 'Message Type: NEW_TASK\nDo work' }] } })}\n`,
      );

      expect(buildPromptInput('hi', [img, join(dir, 'missing.png'), '/tmp/readme.txt'])).toEqual([
        { type: 'text', text: 'hi' },
        { type: 'localImage', path: img },
        { type: 'text', text: `[附件] ${join(dir, 'missing.png')}` },
        { type: 'text', text: '[附件] /tmp/readme.txt' },
      ]);

      const head = await readRolloutHead(rollout);
      expect(head).toContain('NEW_TASK');
      expect(await readRolloutText(rollout)).toContain('NEW_TASK');
      expect(hasClaimableNewTask(head!)).toBe(true);
      expect(isAgentMessageRecord(JSON.parse(head!.trim()))).toBe(true);
      expect(isAgentMessageRecord({ payload: { type: 'other' } })).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
