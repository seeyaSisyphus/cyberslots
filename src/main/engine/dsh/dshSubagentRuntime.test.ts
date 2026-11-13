import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent } from '@shared/types';
import type { ToolCardFrame } from '../toolCard';
import { compatAudit } from '../compatAudit';
import {
  DshSubagentRuntime,
  type DshChildUsageAccOpts,
  type DshChildUsageBuckets,
  type DshSubagentRuntimeHost,
} from './dshSubagentRuntime';
import type { DshNormalizedEvent } from './protocol';

function createHarness() {
  const events: EngineEvent[] = [];
  const opens: ToolCardFrame[] = [];
  const settles: ToolCardFrame[] = [];
  const bgRegisters: Array<{ id: string; title: string }> = [];
  const railStarts: Array<{ id: string; label: string }> = [];
  const subagentBgCalls = {
    registered: [] as Array<{ childId?: string; label: string }>,
    settled: [] as Array<string | undefined>,
    boundaries: [] as Array<{ childId: string; kind: string }>,
    jobNotices: [] as Array<string | undefined>,
  };
  const turnAdds: Array<{ raw: DshChildUsageBuckets; opts: DshChildUsageAccOpts }> = [];
  const bgAdds: Array<{ raw: DshChildUsageBuckets; opts: DshChildUsageAccOpts }> = [];
  const streamListeners = new Map<string, (evt: DshNormalizedEvent) => void>();
  const streamUnsubs: string[] = [];

  const hydratedCalls: Array<{ childId: string; callId: string; opts?: { skipProgress?: boolean; usageOnly?: boolean } }> = [];

  let disposed = false;
  let turnRunning = true;
  let turnId = 2;

  const host: DshSubagentRuntimeHost = {
    subscribeSubagent: (_parentSessionId, childId, _mode, cb) => {
      streamListeners.set(childId, cb);
      return () => {
        streamListeners.delete(childId);
        streamUnsubs.push(childId);
      };
    },
    isDisposed: () => disposed,
    getSessionId: () => 'parent-ses',
    getTurnId: () => turnId,
    isTurnRunning: () => turnRunning,
    emit: (e) => events.push(e),
    emitToolOpen: (frame) => opens.push(frame),
    emitToolSettle: (frame) => settles.push(frame),
    registerBg: (id, opts) => bgRegisters.push({ id, title: opts.title }),
    railSubagentStart: (id, label) => railStarts.push({ id, label }),
    subagentBg: {
      register: (childId, label) => subagentBgCalls.registered.push({ childId, label }),
      settle: (childId) => subagentBgCalls.settled.push(childId),
      onTurnBoundary: (childId, kind) => subagentBgCalls.boundaries.push({ childId, kind }),
      settleJobNotice: (text) => subagentBgCalls.jobNotices.push(text),
    },
    addTurnUsage: (raw, opts) => turnAdds.push({ raw, opts }),
    addBackgroundUsage: (raw, opts) => bgAdds.push({ raw, opts }),
    hydrateSubagent: async (childId, callId, opts) => {
      hydratedCalls.push({ childId, callId, opts });
    },
  };

  return {
    rt: new DshSubagentRuntime(host),
    events,
    opens,
    settles,
    bgRegisters,
    railStarts,
    subagentBgCalls,
    turnAdds,
    bgAdds,
    hydratedCalls,
    streamListeners,
    streamUnsubs,
    setDisposed: (v: boolean) => {
      disposed = v;
    },
    setTurnRunning: (v: boolean) => {
      turnRunning = v;
    },
    setTurnId: (v: number) => {
      turnId = v;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DshSubagentRuntime', () => {
  it('按 label 精确认领 catalog，unclaimed / unknown mode / external / one-shot 分支正确', () => {
    const h = createHarness();
    const auditSpy = vi.spyOn(compatAudit, 'record');

    h.rt.recordPending({ callId: 'call-1', label: 'worker-a', turnId: 2 });
    // label 缺失时绝不错误认领队列中的 call-1
    h.rt.attachSubagentCatalog('child-wf', undefined, 'one-shot');
    expect(auditSpy).toHaveBeenCalledWith('dsh', 'unknown-event', 'subagent/catalog:unclaimed', expect.any(Object));
    expect(h.rt.pendingSubagents).toHaveLength(1);

    // unknown mode 需补发 bgTracking: 'detached'
    h.rt.attachSubagentCatalog('child-1', 'worker-a', 'unknown', 'reviewer');
    expect(h.rt.pendingSubagents).toHaveLength(0);
    expect(h.subagentBgCalls.registered).toEqual([{ childId: 'child-1', label: 'worker-a' }]);
    expect(
      h.opens.some((f) => f.content?.bgTracking === 'detached' && f.content?.subagent?.name === 'reviewer'),
    ).toBe(true);
    expect(h.streamListeners.has('child-1')).toBe(true);

    // external 不开子流，one-shot 不记入 subagentBackground
    h.rt.recordPending({ callId: 'call-ext', label: 'ext', turnId: 2 });
    h.rt.attachSubagentCatalog('child-ext', 'ext', 'external');
    expect(h.streamListeners.has('child-ext')).toBe(false);

    h.rt.recordPending({ callId: 'call-one', label: 'oneshot', turnId: 2 });
    h.rt.attachSubagentCatalog('child-one', 'oneshot', 'one-shot');
    expect(h.subagentBgCalls.registered.map((r) => r.childId)).toEqual(['child-1', 'child-ext']);
    expect(h.streamListeners.has('child-one')).toBe(true);
  });

  it('settleSubagentDispatch 区分后台作业、continuable 回执、旧版 UUID 与前台结果', () => {
    const h = createHarness();

    h.rt.recordPending({ callId: 'call-job', label: 'job-lbl', turnId: 2 });
    expect(h.rt.settleSubagentDispatch('call-job', 'started background subagent job job-99', false)).toBe(true);
    expect(h.bgRegisters).toEqual([{ id: 'job-99', title: 'background subagent' }]);
    expect(h.railStarts).toEqual([{ id: 'job-99', label: 'background subagent' }]);

    h.rt.recordPending({ callId: 'call-legacy', label: 'legacy-lbl', turnId: 2 });
    const legacyUuid = '12345678-1234-1234-1234-1234567890ab';
    expect(h.rt.settleSubagentDispatch('call-legacy', `started subagent ${legacyUuid}`, false)).toBe(true);
    expect(h.subagentBgCalls.registered).toEqual([{ childId: legacyUuid, label: 'background subagent' }]);

    h.rt.recordPending({ callId: 'call-fg', label: 'fg-lbl', turnId: 2 });
    expect(h.rt.settleSubagentDispatch('call-fg', 'direct result body', true)).toBe(true);
    expect(h.settles).toHaveLength(1);
    expect(h.settles[0]).toMatchObject({ toolCallId: 'call-fg', status: 'failed' });
    expect(h.rt.pendingSubagents.some((p) => p.callId === 'call-fg')).toBe(false);
  });

  it('子流去重、增量/baseline 防双显，及结算后请求 hydrateSubagent 并传入 skipProgress', async () => {
    const h = createHarness();
    h.rt.recordPending({ callId: 'call-s', label: 'streamer', turnId: 2 });
    h.rt.attachSubagentCatalog('child-s', 'streamer', 'continuable');
    const feed = h.streamListeners.get('child-s')!;

    feed({
      kind: 'followSnapshot',
      sessionId: 'child-s',
      cursor: 5,
      events: [{ kind: 'assistantBaseline', sessionId: 'child-s', attemptId: 'att-1', text: 'Hel', thinking: '' }],
      modelSelection: { provider: 'anthropic', model: 'claude' },
    });
    // seq <= cursor 被丢弃
    feed({ kind: 'textDelta', sessionId: 'child-s', text: 'stale', seq: 4 });
    // assistantBaseline 只补增量后尚未入流的后缀
    feed({ kind: 'assistantBaseline', sessionId: 'child-s', attemptId: 'att-1', text: 'Hello ', thinking: '' });
    feed({ kind: 'textDelta', sessionId: 'child-s', attemptId: 'att-1', text: 'world' });
    // deltaSeen=true 时 assistantSettled 不重复推送全文
    feed({ kind: 'assistantSettled', sessionId: 'child-s', turn: 1, step: 1, text: 'Hello world', thinking: 'ponder', seq: 6 });

    h.rt.settleSubagent('child-s', 'Background subagent child-s finished and will do no further work unless you send it more.', 'final result');
    expect(h.streamUnsubs).toEqual(['child-s']);
    expect(h.settles[0]).toMatchObject({ toolCallId: 'call-s', status: 'completed' });
    expect(h.hydratedCalls).toEqual([{ childId: 'child-s', callId: 'call-s', opts: { skipProgress: true } }]);

    // 已结算卡再次收到终态帧只做 usageOnly hydrate
    h.rt.settleSubagent('child-s', 'Background subagent child-s finished and will do no further work unless you send it more.', 'late');
    expect(h.hydratedCalls[1]).toEqual({ childId: 'child-s', callId: 'call-s', opts: { skipProgress: true, usageOnly: true } });
  });

  it('bookChildUsage 累计差、重置容错、二次结算不双计与 settleJobNotice', async () => {
    const h = createHarness();
    h.rt.recordPending({ callId: 'call-j', label: 'worker-job', turnId: 1 });
    h.rt.attachSubagentCatalog('child-j', 'worker-job', 'one-shot');

    h.rt.bookChildUsage('child-j', {
      totalTokens: 150,
      usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50 },
      calls: 2,
      toolCalls: 1,
    }, 'turn-or-background');
    // 同快照重复入账增量 0
    h.rt.bookChildUsage('child-j', {
      totalTokens: 150,
      usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: 50 },
      calls: 2,
      toolCalls: 1,
    }, 'turn-or-background');
    // 上游回退重置时按新全量入账
    h.rt.bookChildUsage('child-j', {
      totalTokens: 40,
      usage: { input: 30, cacheRead: 0, cacheWrite: 0, output: 10 },
      calls: 1,
      toolCalls: 0,
    }, 'background');

    expect(h.turnAdds).toHaveLength(0); // view.turnId (1) !== host.getTurnId() (2) -> 进 backgroundUsage
    expect(h.bgAdds).toHaveLength(2);
    expect(h.bgAdds[0]!.raw.input).toBe(100);
    expect(h.bgAdds[1]!.raw.input).toBe(30);
    expect(h.rt.childTotalTokens('child-j')).toBe(40);

    h.rt.settleJobNotice('Background job for subagent worker-job [status: completed]', 'job text');
    expect(h.subagentBgCalls.jobNotices).toEqual(['job text']);
    expect(h.settles[0]).toMatchObject({ toolCallId: 'call-j', status: 'completed' });
  });
});
