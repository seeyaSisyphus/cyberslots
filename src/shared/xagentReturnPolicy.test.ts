import { describe, expect, it } from 'vitest';
import { XAGENT_MAX_AUTO_RETURNS_PER_ROUND } from './xagent';
import { evaluateReturnPolicy, formatMergedReturnPrompt } from './xagentReturnPolicy';

describe('xagentReturnPolicy', () => {
  it('dispatches auto return when mode=always, idle, user not typing, and within per-round cap', () => {
    const now = 100_000;
    expect(
      evaluateReturnPolicy({
        returnMode: 'always',
        parentStatus: 'idle',
        pendingCount: 2,
        autoReturnCountThisRound: 0,
        now,
      }),
    ).toEqual({ action: 'dispatch', mode: 'auto' });

    expect(
      evaluateReturnPolicy({
        returnMode: 'always',
        parentStatus: 'idle',
        pendingCount: 1,
        autoReturnCountThisRound: XAGENT_MAX_AUTO_RETURNS_PER_ROUND - 1,
        now,
      }),
    ).toEqual({ action: 'dispatch', mode: 'auto' });

    expect(
      evaluateReturnPolicy({
        returnMode: 'always',
        parentStatus: 'idle',
        pendingCount: 1,
        autoReturnCountThisRound: XAGENT_MAX_AUTO_RETURNS_PER_ROUND,
        now,
      }),
    ).toEqual({ action: 'skip', reason: 'already_returned_this_round' });

    expect(
      evaluateReturnPolicy({
        returnMode: 'always',
        parentStatus: 'idle',
        pendingCount: 1,
        autoReturnCountThisRound: 2,
        maxAutoReturnsPerRound: 2,
        now,
      }),
    ).toEqual({ action: 'skip', reason: 'already_returned_this_round' });

    expect(
      evaluateReturnPolicy({
        returnMode: 'always',
        parentStatus: 'running',
        pendingCount: 1,
        autoReturnCountThisRound: 0,
        now,
      }),
    ).toMatchObject({ action: 'defer', reason: 'parent_busy' });

    // Even when at cap, defer while parent turn is still running so manual ask banner does not pop mid-turn
    expect(
      evaluateReturnPolicy({
        returnMode: 'always',
        parentStatus: 'running',
        pendingCount: 1,
        autoReturnCountThisRound: XAGENT_MAX_AUTO_RETURNS_PER_ROUND,
        now,
      }),
    ).toMatchObject({ action: 'defer', reason: 'parent_busy' });

    expect(
      evaluateReturnPolicy({
        returnMode: 'always',
        parentStatus: 'idle',
        composerPresence: { sessionId: 'p1', active: true, updatedAt: now - 1000 },
        pendingCount: 1,
        autoReturnCountThisRound: 0,
        now,
      }),
    ).toMatchObject({ action: 'defer', reason: 'user_typing' });

    // Legacy boolean flag remains supported when numeric count is omitted
    expect(
      evaluateReturnPolicy({
        returnMode: 'always',
        parentStatus: 'idle',
        pendingCount: 1,
        alreadyAutoReturnedThisRound: true,
        now,
      }),
    ).toEqual({ action: 'skip', reason: 'already_returned_this_round' });

    expect(
      evaluateReturnPolicy({
        returnMode: 'ask',
        parentStatus: 'idle',
        pendingCount: 1,
        autoReturnCountThisRound: XAGENT_MAX_AUTO_RETURNS_PER_ROUND,
        now,
      }),
    ).toEqual({ action: 'dispatch', mode: 'prompt_user' });

    expect(
      evaluateReturnPolicy({
        returnMode: 'off',
        parentStatus: 'idle',
        pendingCount: 1,
        autoReturnCountThisRound: 0,
        now,
      }),
    ).toEqual({ action: 'skip', reason: 'mode_off' });
  });

  it('formats full merged task summaries and errors without length truncation', () => {
    const longSummary = `${'START-'.repeat(1000)}${'MIDDLE-'.repeat(2000)}${'END!'.repeat(500)}`;
    const longError = `ERR-${'X'.repeat(15_000)}-TAIL`;
    expect(longSummary.length).toBeGreaterThan(12_000);
    expect(longError.length).toBeGreaterThan(12_000);

    const text = formatMergedReturnPrompt([
      {
        taskId: 't1',
        engine: 'claude',
        modelId: 'sonnet',
        role: 'auditor',
        status: 'completed',
        elapsedMs: 12_300,
        resultSummary: longSummary,
      },
      {
        taskId: 't2',
        engine: 'kimi',
        status: 'failed',
        elapsedMs: 4_000,
        error: longError,
      },
    ]);
    expect(text).toContain('t1');
    expect(text).toContain('auditor (claude/sonnet)');
    expect(text).toContain(longSummary);
    expect(text).toContain('t2');
    expect(text).toContain(`Error: ${longError}`);
    expect(text).not.toContain('…[truncated]');
  });

  it('preserves full partial output alongside error on timed_out/failed and labels cancelled partial output', () => {
    const partialLong = `PARTIAL-${'P'.repeat(12_500)}-TAIL`;
    const cancelledText = `CANCELLED-${'C'.repeat(400)}-TAIL`;

    const text = formatMergedReturnPrompt([
      {
        taskId: 't-timeout',
        engine: 'kimi',
        modelId: 'kimi/k3.1-pro',
        role: 'reviewer',
        status: 'timed_out',
        elapsedMs: 7_200_000,
        error: 'Subagent timed out after 120 minute(s)',
        resultSummary: partialLong,
      },
      {
        taskId: 't-cancel',
        engine: 'codex',
        status: 'cancelled',
        elapsedMs: 14_000,
        resultSummary: cancelledText,
      },
      {
        taskId: 't-empty',
        engine: 'claude',
        status: 'cancelled',
        elapsedMs: 1_000,
        resultSummary: '   \n ',
      },
    ]);

    expect(text).toContain('Error: Subagent timed out after 120 minute(s)');
    expect(text).toContain(`Partial output (timed_out):\n${partialLong}`);
    expect(text).toContain(`Partial output (cancelled):\n${cancelledText}`);
    expect(text).toContain('t-empty');
    expect(text).toContain('(no output text)');
    expect(text).not.toContain('…[truncated]');
  });
});
