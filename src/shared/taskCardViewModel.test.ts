import { describe, expect, it } from 'vitest';
import { deriveTaskCardViewModel } from './taskCardViewModel';

describe('taskCardViewModel', () => {
  it('derives briefOnly, resultLabelKey, and inferred/drift flags identically to legacy logic', () => {
    const running = deriveTaskCardViewModel({
      title: 'Explore codebase',
      active: true,
      open: false,
      wait: false,
      background: true,
      summary: 'Search files',
      progressLine: 'reading',
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
      subagent: {
        agentType: 'general',
        model: 'gpt-5',
        modelSource: 'configured',
        configured: 'gpt-4.1',
        drift: true,
      },
    });
    expect(running.briefInBubble).toBe(false);
    expect(running.briefOnly).toBe(true);
    expect(running.resultLabelKey).toBe('subagentBrief');
    expect(running.execBadge).toBe('bg-running');
    expect(running.modelBadge).toBe('gpt-5');
    expect(running.inferredSource).toBe('configured');
    expect(running.modelInferred).toBe(true);
    expect(running.modelDrift).toBe(true);
    expect(running.roleBadge).toEqual({ icon: '◇', label: 'general' });
    expect(running.statsMissing).toBe(false);
    expect(running.showSweep).toBe(true);
    expect(running.hasZoom).toBe(false);

    const preview = deriveTaskCardViewModel({
      title: 'Worker',
      active: false,
      open: false,
      wait: true,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
      transcriptIds: ['t-1'],
      subagent: {
        runEpoch: 2,
        modelsUsed: ['a', 'b'],
        resultSource: 'preview',
      },
      transcriptDeferred: true,
    });
    expect(preview.resultLabelKey).toBe('subagentResultPreview');
    expect(preview.modelBadge).toBe('a→b');
    expect(preview.modelInferred).toBe(false);
    expect(preview.modelDrift).toBe(false);
    expect(preview.statsMissing).toBe(true);
    expect(preview.execBadge).toBe('none');
    expect(preview.hasDetail).toBe(true);
    expect(preview.showSweep).toBe(false);
    expect(preview.hasZoom).toBe(true);
    expect(preview.legacyMembers).toEqual(['t-1']);

    const emptyEpoch = deriveTaskCardViewModel({
      active: false,
      open: false,
      wait: false,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
      taskPrompt: 'prompt',
      subagent: { runEpoch: 1 },
    });
    expect(emptyEpoch.hasZoom).toBe(false);
  });

  it('兜底卡保留 Brief，且不额外伪造“未回报用量”说明', () => {
    const view = deriveTaskCardViewModel({
      active: false,
      open: false,
      wait: false,
      bgFallbackSettled: true,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
      subagent: { model: 'haiku' },
    });
    expect(view.resultLabelKey).toBe('subagentBrief');
    expect(view.statsMissing).toBe(false);
    expect(view.hasDetail).toBe(true);
    expect(view.execBadge).toBe('none');
  });

  it('requires bottom content for showSweep when active', () => {
    const compactRunning = deriveTaskCardViewModel({
      active: true,
      open: false,
      wait: false,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
    });
    expect(compactRunning.hasDetail).toBe(false);
    expect(compactRunning.hasBottomContent).toBe(false);
    expect(compactRunning.showSweep).toBe(false);

    const deferredClosed = deriveTaskCardViewModel({
      active: true,
      open: true,
      wait: false,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
      transcriptDeferred: true,
    });
    expect(deferredClosed.hasDetail).toBe(true);
    expect(deferredClosed.showSweep).toBe(true);

    const deferredDetail = deriveTaskCardViewModel({
      active: false,
      open: false,
      wait: false,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
      detailDeferred: true,
    });
    expect(deferredDetail.hasDetail).toBe(true);
    expect(deferredDetail.hasBottomContent).toBe(false);
    expect(deferredDetail.briefOnly).toBe(false);

    const deferredDetailOpen = deriveTaskCardViewModel({
      active: false,
      open: true,
      wait: false,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
      detailDeferred: true,
    });
    expect(deferredDetailOpen.hasBottomContent).toBe(true);

    const deferredBriefMatch = deriveTaskCardViewModel({
      active: false,
      open: false,
      wait: false,
      taskPrompt: 'brief prompt',
      detailDeferred: true,
      detailMatchesTaskPrompt: true,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
    });
    expect(deferredBriefMatch.briefOnly).toBe(true);
    expect(deferredBriefMatch.resultLabelKey).toBe('subagentResult');
  });

  it('forwards subagent.stats presence into showResult for <usage>-enveloped summaries', () => {
    const body = 'M'.repeat(80);
    const summary = `${body}\n<usage>total_tokens: 99</usage>`;
    const common = {
      active: false,
      open: false,
      wait: false,
      summary,
      eventsCount: 0,
      tailLength: 0,
      transcript: [{ kind: 'text', text: body }],
    } as const;
    expect(deriveTaskCardViewModel({ ...common, subagent: {} }).showResult).toBe(true);
    expect(
      deriveTaskCardViewModel({ ...common, subagent: { stats: { totalTokens: 99 } } }).showResult,
    ).toBe(false);
  });

  it('derives settledStats with duration fallback and suppresses synthetic/active/detached cards', () => {
    // 1) Engine stats preserved verbatim, including explicit 0s
    const exactZero = deriveTaskCardViewModel({
      active: false,
      open: false,
      wait: false,
      durationMs: 5_000,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
      subagent: { stats: { totalTokens: 0, totalDurationMs: 0, totalToolUseCount: 0 } },
    });
    expect(exactZero.settledStats).toEqual({ totalTokens: 0, totalDurationMs: 0, totalToolUseCount: 0 });
    expect(exactZero.hasBottomContent).toBe(true);

    // 2) Partial engine stats (e.g. OpenCode tokens only) falls back to positive card durationMs
    const openCodeFallback = deriveTaskCardViewModel({
      active: false,
      open: false,
      wait: false,
      durationMs: 12_300,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
      subagent: { stats: { totalTokens: 1_250 } },
    });
    expect(openCodeFallback.settledStats).toEqual({ totalTokens: 1_250, totalDurationMs: 12_300 });

    // 3) Wait card (no subagent) uses card durationMs when settled without creating fake detail
    const waitSettled = deriveTaskCardViewModel({
      active: false,
      open: false,
      wait: true,
      durationMs: 9_000,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
    });
    expect(waitSettled.settledStats).toEqual({ totalDurationMs: 9_000 });
    expect(waitSettled.hasDetail).toBe(false);
    expect(waitSettled.hasBottomContent).toBe(true);

    // 4) Legacy batch drops last-writer member stats while retaining card wall-clock durationMs
    const legacyBatch = deriveTaskCardViewModel({
      active: false,
      open: false,
      wait: false,
      durationMs: 8_400,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
      transcriptIds: ['a', 'b'],
      subagent: { transcriptIds: ['a', 'b'], stats: { totalTokens: 999, totalToolUseCount: 4 } },
    });
    expect(legacyBatch.settledStats).toEqual({ totalDurationMs: 8_400 });

    // 5) Suppressed for active, expanded, receipt, fallback-settled, and detached cards
    expect(
      deriveTaskCardViewModel({
        active: true,
        open: false,
        wait: false,
        durationMs: 4_000,
        eventsCount: 0,
        tailLength: 0,
        transcript: [],
        subagent: { stats: { totalTokens: 100 } },
      }).settledStats,
    ).toBeUndefined();
    expect(
      deriveTaskCardViewModel({
        active: false,
        open: true,
        wait: false,
        durationMs: 4_000,
        eventsCount: 0,
        tailLength: 0,
        transcript: [],
        subagent: { stats: { totalTokens: 100 } },
      }).hasBottomContent,
    ).toBe(true);
    for (const extra of [{ receipt: true }, { bgFallbackSettled: true }, { bgTracking: 'detached' as const }]) {
      expect(
        deriveTaskCardViewModel({
          active: false,
          open: false,
          wait: false,
          durationMs: 4_000,
          eventsCount: 0,
          tailLength: 0,
          transcript: [],
          subagent: { stats: { totalTokens: 100, totalDurationMs: 2_000, totalToolUseCount: 3 } },
          ...extra,
        }).settledStats,
      ).toBeUndefined();
    }

    // 6) Empty stats: {} behaves as absent (does not suppress statsMissing or fabricate detail/settledStats)
    const emptyStatsOnly = deriveTaskCardViewModel({
      active: false,
      open: false,
      wait: false,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
      subagent: { stats: {} },
    });
    expect(emptyStatsOnly.settledStats).toBeUndefined();
    expect(emptyStatsOnly.expandedStats).toBeUndefined();
    expect(emptyStatsOnly.statsMissing).toBe(true);
    expect(emptyStatsOnly.statsPresent).toBe(false);

    // 7) durationMs fallback alone populates settledStats/expandedStats without setting statsPresent (so <usage> dedup is not fooled)
    const durationFallbackOnly = deriveTaskCardViewModel({
      active: false,
      open: false,
      wait: false,
      durationMs: 2_300,
      eventsCount: 0,
      tailLength: 0,
      summary: '正文\n<usage>total_tokens: 99</usage>',
      transcript: [{ kind: 'text', text: '正文' }],
      subagent: { stats: {} },
    });
    expect(durationFallbackOnly.settledStats).toEqual({ totalDurationMs: 2_300 });
    expect(durationFallbackOnly.expandedStats).toEqual({ totalDurationMs: 2_300 });
    expect(durationFallbackOnly.statsPresent).toBe(false);
    expect(durationFallbackOnly.showResult).toBe(true);

    // 8) expandedStats keeps settled durationMs fallback aligned with collapsed footer
    expect(openCodeFallback.expandedStats).toEqual({ totalTokens: 1_250, totalDurationMs: 12_300 });
    expect(openCodeFallback.statsPresent).toBe(true);
    expect(legacyBatch.expandedStats).toBeUndefined();
    expect(legacyBatch.statsPresent).toBe(false);
  });

  it('derives terminalBadge honestly across active, done, failed, canceled, fallback, and non-terminal states', () => {
    const base = {
      open: false,
      wait: false,
      eventsCount: 0,
      tailLength: 0,
      transcript: [],
    } as const;

    expect(deriveTaskCardViewModel({ ...base, active: true, status: 'in_progress' }).terminalBadge).toBe('none');
    expect(deriveTaskCardViewModel({ ...base, active: true, status: 'completed' }).terminalBadge).toBe('none');
    expect(deriveTaskCardViewModel({ ...base, active: false, status: 'completed' }).terminalBadge).toBe('done');
    expect(
      deriveTaskCardViewModel({ ...base, active: false, status: 'completed', background: true }).terminalBadge,
    ).toBe('done');
    expect(
      deriveTaskCardViewModel({ ...base, active: false, wait: true, status: 'completed' }).terminalBadge,
    ).toBe('done');
    expect(deriveTaskCardViewModel({ ...base, active: false, status: 'failed' }).terminalBadge).toBe('failed');
    expect(
      deriveTaskCardViewModel({ ...base, active: false, status: 'failed', receipt: true }).terminalBadge,
    ).toBe('failed');
    expect(deriveTaskCardViewModel({ ...base, active: false, status: 'canceled' }).terminalBadge).toBe('canceled');

    // Honesty boundaries: never show green done badge on unknown/detached/receipt/proposed/missing status
    expect(
      deriveTaskCardViewModel({ ...base, active: false, status: 'in_progress', bgFallbackSettled: true }).terminalBadge,
    ).toBe('unknown');
    expect(
      deriveTaskCardViewModel({ ...base, active: false, status: 'completed', bgFallbackSettled: true }).terminalBadge,
    ).toBe('unknown');
    expect(
      deriveTaskCardViewModel({ ...base, active: false, status: 'completed', receipt: true }).terminalBadge,
    ).toBe('none');
    expect(
      deriveTaskCardViewModel({ ...base, active: false, status: 'completed', bgTracking: 'detached' }).terminalBadge,
    ).toBe('none');
    expect(deriveTaskCardViewModel({ ...base, active: false, status: 'proposed' }).terminalBadge).toBe('none');
    expect(deriveTaskCardViewModel({ ...base, active: false }).terminalBadge).toBe('none');
  });
});
