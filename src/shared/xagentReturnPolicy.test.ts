import { describe, expect, it } from 'vitest';
import { evaluateReturnPolicy, formatMergedReturnPrompt } from './xagentReturnPolicy';

describe('xagentReturnPolicy', () => {
  it('dispatches auto return only when mode=always, idle, user not typing, and not yet returned this round', () => {
    const now = 100_000;
    expect(
      evaluateReturnPolicy({
        returnMode: 'always',
        parentStatus: 'idle',
        pendingCount: 2,
        alreadyAutoReturnedThisRound: false,
        now,
      }),
    ).toEqual({ action: 'dispatch', mode: 'auto' });

    expect(
      evaluateReturnPolicy({
        returnMode: 'always',
        parentStatus: 'running',
        pendingCount: 1,
        alreadyAutoReturnedThisRound: false,
        now,
      }),
    ).toMatchObject({ action: 'defer', reason: 'parent_busy' });

    expect(
      evaluateReturnPolicy({
        returnMode: 'always',
        parentStatus: 'idle',
        composerPresence: { sessionId: 'p1', active: true, updatedAt: now - 1000 },
        pendingCount: 1,
        alreadyAutoReturnedThisRound: false,
        now,
      }),
    ).toMatchObject({ action: 'defer', reason: 'user_typing' });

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
        alreadyAutoReturnedThisRound: false,
        now,
      }),
    ).toEqual({ action: 'dispatch', mode: 'prompt_user' });

    expect(
      evaluateReturnPolicy({
        returnMode: 'off',
        parentStatus: 'idle',
        pendingCount: 1,
        alreadyAutoReturnedThisRound: false,
        now,
      }),
    ).toEqual({ action: 'skip', reason: 'mode_off' });
  });

  it('formats and safely truncates merged task summaries', () => {
    const text = formatMergedReturnPrompt(
      [
        {
          taskId: 't1',
          engine: 'claude',
          modelId: 'sonnet',
          role: 'auditor',
          status: 'completed',
          elapsedMs: 12_300,
          resultSummary: 'A'.repeat(2_000),
        },
        {
          taskId: 't2',
          engine: 'kimi',
          status: 'failed',
          elapsedMs: 4_000,
          error: 'boom',
        },
      ],
      1_200,
    );
    expect(text).toContain('t1');
    expect(text).toContain('auditor (claude/sonnet)');
    expect(text).toContain('t2');
    expect(text).toContain('Error: boom');
    expect(text.length).toBeLessThanOrEqual(1_200);
  });
});
