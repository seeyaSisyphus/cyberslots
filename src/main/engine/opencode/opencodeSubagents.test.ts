import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import type { OpencodeSseEvent } from './OpencodeEventHub';
import { TurnUsageAccumulator } from '../turnUsage';
import { DEFAULT_OPENCODE_FALLBACK_PROFILE } from '../plugins/opencode.plugin';
import { OpencodeSubagents, type OpencodeSubagentsHost } from './opencodeSubagents';
import { decodeOpencodeInboundSse } from './opencodeWireDecoder';
function createHarness() {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'opencode-subagents-test',
    engine: 'opencode',
    emit: (ev) => events.push(ev),
    toolCardOptions: {
      cleanTitle: 'never',
      settledGuard: true,
    },
  });
  const toolCards = kernel.toolCards;
  const toolSingles: Array<{ turnId: number; toolCallId: string; status: string; text?: string }> = [];
  const bgRegistered: Array<{ id: string; title?: string }> = [];
  const bgSettled: Array<{ key: string; title?: string }> = [];
  const turnUsage = new TurnUsageAccumulator({
    profile: DEFAULT_OPENCODE_FALLBACK_PROFILE.usage,
    emit: (frame) => kernel.applyIntent(frame),
  });
  turnUsage.openTurn(3);
  const permissionsForwarded: Array<{ sid: string; id: string }> = [];
  const formsForwarded: Array<{ sid: string; type: string }> = [];
  const childListeners = new Map<string, (evt: OpencodeSseEvent) => void>();
  const childUnsubs: string[] = [];

  let disposed = false;
  let turnId = 3;
  let turnStartedAt = 1000;
  let stepUsageMarked = 0;

  const host: OpencodeSubagentsHost = {
    getDirectory: () => '/repo',
    getSessionId: () => 'parent-1',
    getTurnId: () => turnId,
    getTurnStartedAt: () => turnStartedAt,
    isDisposed: () => disposed,
    subscribeHub: (_dir, childId, fn) => {
      childListeners.set(childId, fn);
      return () => {
        childListeners.delete(childId);
        childUnsubs.push(childId);
      };
    },
    toolCards,
    emitFrame: (frame) => kernel.applyIntent(frame),
    emitToolSingle: (f) => toolSingles.push({ turnId: f.turnId, toolCallId: f.toolCallId, status: f.status, text: f.content?.text }),
    registerBg: (id, opts) => bgRegistered.push({ id, title: opts.title }),
    settleBg: (opts) => bgSettled.push({ key: opts.key, title: opts.title }),
    turnUsage,
    markStepUsage: () => {
      stepUsageMarked++;
    },
    onChildPermissionAsked: (sid, p) => permissionsForwarded.push({ sid, id: p.id }),
    onChildFormEvent: (sid, ev) => formsForwarded.push({ sid, type: ev.kind }),
  };

  return {
    sub: new OpencodeSubagents(host),
    events,
    toolSingles,
    bgRegistered,
    bgSettled,
    turnUsage,
    permissionsForwarded,
    formsForwarded,
    childListeners,
    childUnsubs,
    getStepUsageMarked: () => stepUsageMarked,
    setDisposed: (v: boolean) => {
      disposed = v;
    },
    setTurnStartedAt: (v: number) => {
      turnStartedAt = v;
      if (v === 0) turnUsage.finishTurn(3);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('OpencodeSubagents', () => {
  it('订阅子会话、归并 text/reasoning/tool 进度并防双计 step + cumulative usage', () => {
    const h = createHarness();
    expect(h.sub.markOpened('call-1', 3)).toBe(true);
    expect(h.sub.markOpened('call-1', 3)).toBe(false);

    h.sub.subscribeChild('child-1', 'call-1', 'explore');
    const feed = h.childListeners.get('child-1')!;

    feed({
      type: 'session.model.selected',
      data: { sessionID: 'child-1', model: { providerID: 'openai', modelID: 'gpt-5' } },
    });
    feed({
      type: 'session.step.ended',
      data: { tokens: { input: 100, output: 20, reasoning: 5, cacheRead: 10, cacheWrite: 0 } },
    });
    // 已有 step.ended 正源后，usage.updated 差分必须被抑制
    feed({
      type: 'session.usage.updated',
      data: { tokens: { input: 100, output: 25, reasoning: 0, cacheRead: 10, cacheWrite: 0 } },
    });
    feed({
      type: 'session.usage.updated',
      data: { tokens: { input: 300, output: 50, reasoning: 0, cacheRead: 10, cacheWrite: 0 } },
    });

    const turnSnap = h.turnUsage.finishTurn(3);
    expect(turnSnap).toMatchObject({ inputTokens: 100, outputTokens: 25, apiCalls: 1 });
    expect(h.getStepUsageMarked()).toBe(1);
    expect(h.sub.subagentMetaFor('call-1', 'child-1')).toEqual({
      model: 'openai/gpt-5',
      modelSource: 'engine',
      stats: { totalTokens: 125 },
    });

    feed({ type: 'permission.asked', data: { id: 'per-9' } });
    feed({ type: 'form.created', data: { form: { id: 'frm-9' } } });
    expect(h.permissionsForwarded).toEqual([{ sid: 'child-1', id: 'per-9' }]);
    expect(h.formsForwarded).toEqual([{ sid: 'child-1', type: 'form.created' }]);

    h.sub.releaseChild('child-1');
    expect(h.childUnsubs).toEqual(['child-1']);
    expect(h.sub.childModels.get('child-1')).toBe('openai/gpt-5');
  });

  it('后台派发走回执卡，session.created 自动绑定未匹配后台卡并在 turnEnd 后进携带池', () => {
    const h = createHarness();
    expect(
      h.sub.emitBackgroundReceiptIfNeeded('call-bg', 3, 'subagent', { background: true, description: 'bg worker' }, undefined),
    ).toBe(true);
    expect(h.bgRegistered).toEqual([{ id: 'call-bg', title: 'bg worker' }]);

    const c1 = decodeOpencodeInboundSse({
      type: 'session.created',
      data: {
        sessionID: 'child-bg',
        parentID: 'parent-1',
        agent: 'research',
        model: { providerID: 'anthropic', modelID: 'claude-sonnet' },
      },
    });
    if (c1.event.kind === 'session.created') h.sub.onSessionCreated(c1.event);

    // 父回合已结束（turnStartedAt = 0）：子代理用量进入 backgroundUsage 携带池
    h.setTurnStartedAt(0);
    const feed = h.childListeners.get('child-bg')!;
    feed({
      type: 'session.model.selected',
      data: { sessionID: 'child-bg', model: { providerID: 'anthropic', modelID: 'claude-sonnet' } },
    });
    feed({
      type: 'session.step.ended',
      data: { tokens: { input: 40, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0 } },
    });
    expect(h.turnUsage.takeBackground()).toMatchObject({
      inputTokens: 40,
      outputTokens: 10,
      apiCalls: 1,
      byModel: [{ model: 'anthropic/claude-sonnet', inputTokens: 40, outputTokens: 10 }],
    });

    // synthetic 终态一次结算后台卡并防重复收卡
    const syn1 = decodeOpencodeInboundSse({
      type: 'session.synthetic',
      data: { text: '<subagent sessionID="child-bg" state="completed">done body</subagent>' },
    });
    if (syn1.event.kind === 'session.synthetic') h.sub.settleBackgroundOnSynthetic(syn1.event.synthetic);
    expect(h.toolSingles[0]).toMatchObject({ toolCallId: 'call-bg', status: 'completed', text: 'done body' });
  });

  it('interruptBackgroundOnExit 仅取消未结算后台卡并清理 disposeAll', () => {
    const h = createHarness();
    h.sub.emitBackgroundReceiptIfNeeded('call-exit', 3, 'subagent', { background: true, description: 'alive' }, undefined);
    h.sub.subscribeChild('child-live', 'call-exit');
    h.sub.interruptBackgroundOnExit();
    expect(h.toolSingles[0]).toMatchObject({ toolCallId: 'call-exit', status: 'canceled' });

    h.sub.disposeAll();
    expect(h.childUnsubs).toContain('child-live');
  });

  it('v2.3.0 恒后台：tool.success status=running 自动晋级后台且保持子订阅，仅由 inbox synthetic 元数据结算', () => {
    const h = createHarness();
    h.sub.markOpened('call-230', 3);
    const c2 = decodeOpencodeInboundSse({
      type: 'session.created',
      data: {
        sessionID: 'child-230',
        parentID: 'parent-1',
        agent: 'general',
        model: { providerID: 'google-vertex', id: 'gemini-3.8-flash' },
      },
    });
    if (c2.event.kind === 'session.created') h.sub.onSessionCreated(c2.event);
    h.sub.subscribeChild('child-230', 'call-230', 'general');

    // v2.3.0: input 无 background，但 tool.success 回 status='running'
    const toolOk = decodeOpencodeInboundSse({
      type: 'session.tool.success',
      data: { id: 'call-230', name: 'subagent', metadata: { sessionID: 'child-230', status: 'running' } },
    });
    if (toolOk.event.kind === 'tool' && toolOk.event.event.kind === 'session.tool.success') {
      h.sub.settleToolSubagent(
        'call-230',
        3,
        'subagent',
        { childSessionId: toolOk.event.event.childSessionId, subagentStatus: toolOk.event.event.subagentStatus },
        'The subagent is working in the background',
        false,
        'Explore codebase',
      );
    }
    // 仍在运行中，绝不可提前退订子会话
    expect(h.childUnsubs).toEqual([]);
    const runningCard = h.events
      .filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert' && e.toolCallId === 'call-230')
      .at(-1)!;
    expect(runningCard.status).toBe('in_progress');
    expect(runningCard.content).toMatchObject({ receipt: true, background: true });

    // 脱敏场景下 text 无 <subagent> 标签，靠 metadata.childID + metadata.state 结算
    const syn2 = decodeOpencodeInboundSse({
      type: 'session.synthetic',
      data: {
        text: '<text:length=126>',
        metadata: { source: 'subagent', childID: 'child-230', agent: 'General', state: 'completed' },
      },
    });
    if (syn2.event.kind === 'session.synthetic') h.sub.settleBackgroundOnSynthetic(syn2.event.synthetic);
    expect(h.bgSettled).toEqual([{ key: 'call-230', title: 'Explore codebase' }]);
    expect(h.toolSingles.at(-1)).toMatchObject({
      toolCallId: 'call-230',
      status: 'completed',
      text: '<text:length=126>',
    });
  });

  it('tracks first-step duration from subscribeChild and resets on session.step.started across steps', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000);
      const h = createHarness();
      h.sub.markOpened('call-time', 3);
      h.sub.subscribeChild('child-time', 'call-time', 'explore');
      const feed = h.childListeners.get('child-time')!;

      // Step 1 started at subscribeChild(1000) and ended at 1350 -> 350ms
      vi.setSystemTime(1_350);
      feed({
        type: 'session.step.ended',
        data: { tokens: { input: 50, output: 10, reasoning: 0, cacheRead: 0, cacheWrite: 0 } },
      });

      // Idle between steps (1350 -> 2000) must be excluded when session.step.started resets clock at 2000
      vi.setSystemTime(2_000);
      feed({ type: 'session.step.started', data: {} });
      vi.setSystemTime(2_250);
      feed({
        type: 'session.step.ended',
        data: { tokens: { input: 40, output: 15, reasoning: 0, cacheRead: 0, cacheWrite: 0 } },
      });

      const durEvents = h.events.filter(
        (e): e is Extract<EngineEvent, { type: 'usage.subagent-duration' }> => e.type === 'usage.subagent-duration',
      );
      expect(durEvents).toEqual([
        { type: 'usage.subagent-duration', turnId: 3, durationMs: 350 },
        { type: 'usage.subagent-duration', turnId: 3, durationMs: 250 },
      ]);
      expect(h.turnUsage.finishTurn(3)).toMatchObject({
        subagentGenMs: 600,
        genMs: 600,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('routes child usage for a closed/untracked ownerTurn to background instead of orphaned root slot', () => {
    const h = createHarness();
    h.sub.markOpened('call-orphan', 3);
    // Turn 3 finishes before child reports usage (so turnSlots has no open turn 3)
    h.turnUsage.finishTurn(3);
    h.sub.subscribeChild('child-orphan', 'call-orphan', 'explore');
    const feed = h.childListeners.get('child-orphan')!;
    feed({
      type: 'session.step.ended',
      data: { tokens: { input: 70, output: 20, reasoning: 0, cache: { read: 10, write: 0 } } },
    });
    expect(h.turnUsage.takeBackground()).toMatchObject({
      inputTokens: 80,
      cachedInputTokens: 10,
      outputTokens: 20,
    });
  });
});
