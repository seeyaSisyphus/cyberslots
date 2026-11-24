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
});
