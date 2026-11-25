import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import { ApprovalTracker, TOOL_APPROVAL_MAX_AGE_MS } from './approvalTracker';
import { ingestRemoteEnvelopeImpl, type RemoteEnvelopeHost } from './remoteProjectionHelpers';

/** 造一张 permission.request 卡（origin 决定它是工具类还是引擎类）。 */
function requestEnvelope(
  requestId: string,
  origin?: 'engine' | 'browser' | 'computer',
): EngineEventEnvelope {
  return {
    sessionId: 'session-1',
    event: {
      type: 'permission.request',
      turnId: 1,
      requestId,
      isQuestion: false,
      title: '动作审批',
      options: [{ optionId: 'allow', name: '允许', kind: 'allow_once' }],
      ...(origin ? { origin } : {}),
    },
  } as EngineEventEnvelope;
}

describe('ApprovalTracker 计划选项投影', () => {
  it('plan_review 的 description 全量透传到手机端', () => {
    const tracker = new ApprovalTracker();
    const meta = { id: 'session-1' } as SessionMeta;
    const env = {
      sessionId: meta.id,
      event: {
        type: 'permission.request',
        turnId: 1,
        requestId: 'approval-1',
        isQuestion: false,
        title: 'ExitPlanMode',
        planReview: true,
        options: [
          { optionId: 'plan:0', name: '方案 A', kind: 'allow_once', description: '复用现有适配层' },
          { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
        ],
      },
    } as EngineEventEnvelope;

    const card = tracker.add(meta, env);
    expect(card?.options).toEqual([
      { optionId: 'plan:0', name: '方案 A', kind: 'allow_once', description: '复用现有适配层' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once', description: undefined },
    ]);
  });
});

describe('ApprovalTracker 工具类审批卡寿命上界（resolved 推送丢失兜底）', () => {
  const meta = { id: 'session-1' } as SessionMeta;
  const T0 = 1_700_000_000_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('browser / computer 卡超过 130s 从快照淘汰；引擎卡与刚创建的卡不受影响', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const tracker = new ApprovalTracker();
    tracker.add(meta, requestEnvelope('browser:1', 'browser'));
    tracker.add(meta, requestEnvelope('computer:1', 'computer'));
    tracker.add(meta, requestEnvelope('engine:1', 'engine'));
    tracker.add(meta, requestEnvelope('legacy-no-origin'));

    // 120s（服务侧硬超时刚过、余量未到）：仍在快照里 —— 不能提前清掉还可能被答的卡。
    vi.setSystemTime(T0 + 120_000);
    expect(tracker.list().map((c) => c.requestId)).toEqual([
      'browser:1',
      'computer:1',
      'engine:1',
      'legacy-no-origin',
    ]);

    // 130s + 1ms：工具类两张淘汰，引擎/旧卡（无 origin）永久保留。
    vi.setSystemTime(T0 + TOOL_APPROVAL_MAX_AGE_MS + 1);
    expect(tracker.list().map((c) => c.requestId)).toEqual(['engine:1', 'legacy-no-origin']);
    // 幂等：再取快照仍是同一结果，不会误删引擎卡。
    vi.setSystemTime(T0 + 10 * TOOL_APPROVAL_MAX_AGE_MS);
    expect(tracker.list().map((c) => c.requestId)).toEqual(['engine:1', 'legacy-no-origin']);
  });

  it('pruneExpiredToolCards 返回被淘汰的卡（调用方可用于补发 resolved），且不误伤未过期卡', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    const tracker = new ApprovalTracker();
    tracker.add(meta, requestEnvelope('browser:old', 'browser'));

    // 边界只吃「超过」，恰好 130s 仍保留。
    vi.setSystemTime(T0 + TOOL_APPROVAL_MAX_AGE_MS);
    expect(tracker.pruneExpiredToolCards()).toEqual([]);
    expect(tracker.list().map((c) => c.requestId)).toEqual(['browser:old']);

    vi.setSystemTime(T0 + TOOL_APPROVAL_MAX_AGE_MS + 1);
    const removed = tracker.pruneExpiredToolCards();
    expect(removed.map((c) => c.requestId)).toEqual(['browser:old']);
    expect(tracker.list()).toEqual([]);
  });
});

describe('ApprovalTracker 交互策略透传与回合收尾', () => {
  const meta = { id: 'session-1' } as SessionMeta;

  function questionEnvelope(requestId: string, extra: Record<string, unknown> = {}): EngineEventEnvelope {
    return {
      sessionId: meta.id,
      ts: 0,
      event: {
        type: 'permission.request',
        turnId: 1,
        requestId,
        isQuestion: true,
        title: '提问',
        options: [{ optionId: 'opt_0', name: '允许', kind: 'allow_once' }],
        ...extra,
      },
    } as EngineEventEnvelope;
  }

  it('add 逐字段透传 blocking / persistence（background 兼容保留）', () => {
    const tracker = new ApprovalTracker();
    const bg = tracker.add(meta, questionEnvelope('q-bg', { background: true }));
    const nonBlocking = tracker.add(meta, questionEnvelope('q-nb', { blocking: false }));
    const explicit = tracker.add(meta, questionEnvelope('q-turn', { background: true, persistence: 'turn' }));

    expect(bg).toMatchObject({ background: true });
    expect(nonBlocking).toMatchObject({ blocking: false });
    expect(nonBlocking?.background).toBeUndefined();
    expect(explicit).toMatchObject({ background: true, persistence: 'turn' });
  });

  it('同 requestId 重放/原位升级只保留一张卡（远程快照去重）', () => {
    const tracker = new ApprovalTracker();
    const first = tracker.add(meta, questionEnvelope('q-up'));
    const upgraded = tracker.add(meta, questionEnvelope('q-up', { background: true, blocking: false, persistence: 'session' }));

    expect(first).toMatchObject({ requestId: 'q-up' });
    expect(upgraded).toMatchObject({ requestId: 'q-up', background: true, blocking: false, persistence: 'session' });
    expect(tracker.list().map((c) => c.requestId)).toEqual(['q-up']);
  });

  it('turn.ended ctx：非中止收尾保留会话级交互，清除回合级交互', () => {
    const tracker = new ApprovalTracker();
    tracker.add(meta, questionEnvelope('q-bg', { background: true }));
    tracker.add(meta, questionEnvelope('q-nb', { blocking: false }));
    tracker.add(meta, questionEnvelope('q-turn', { persistence: 'turn' }));
    tracker.add(meta, questionEnvelope('q-fg'));

    const cleared = tracker.clearSession(meta.id, { stopReason: 'end_turn', userStopped: false });
    expect(cleared.map((c) => c.requestId).sort()).toEqual(['q-fg', 'q-turn']);
    expect(tracker.list().map((c) => c.requestId).sort()).toEqual(['q-bg', 'q-nb']);
  });

  it('中止收尾 / 显式 userStopped / contextLost / dispose 全部清除（后台卡也不留死卡）', () => {
    for (const ctx of [
      { stopReason: 'cancelled' },
      { stopReason: 'interrupted' },
      { stopReason: 'error' },
      { stopReason: 'end_turn', userStopped: true },
      { stopReason: 'background', contextLost: true },
      { stopReason: 'background', dispose: true },
    ]) {
      const tracker = new ApprovalTracker();
      tracker.add(meta, questionEnvelope('q-bg', { background: true }));
      tracker.add(meta, questionEnvelope('q-session', { persistence: 'session' }));
      const cleared = tracker.clearSession(meta.id, ctx);
      expect(cleared.map((c) => c.requestId).sort()).toEqual(['q-bg', 'q-session']);
      expect(tracker.list()).toEqual([]);
    }
  });

  it('不传 ctx = 硬清场（dropSession 语义）：后台卡也清掉', () => {
    const tracker = new ApprovalTracker();
    tracker.add(meta, questionEnvelope('q-bg', { background: true }));
    tracker.add(meta, questionEnvelope('q-fg'));
    expect(tracker.clearSession(meta.id).map((c) => c.requestId).sort()).toEqual(['q-bg', 'q-fg']);
    expect(tracker.list()).toEqual([]);
  });
});

describe('ApprovalTracker 原位升级与已收卡去重', () => {
  const meta = { id: 'session-1' } as SessionMeta;

  function questionEnvelope(requestId: string, extra: Record<string, unknown> = {}): EngineEventEnvelope {
    return {
      sessionId: meta.id,
      ts: 0,
      event: {
        type: 'permission.request',
        turnId: 1,
        requestId,
        isQuestion: true,
        title: '提问',
        options: [{ optionId: 'opt_0', name: '允许', kind: 'allow_once' }],
        ...extra,
      },
    } as EngineEventEnvelope;
  }

  it('原位升级：background sticky，blocking/persistence 缺省回退旧值且不把 session 卡降级', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    try {
      const tracker = new ApprovalTracker();
      const first = tracker.add(meta, questionEnvelope('q-up', { blocking: false, persistence: 'session' }));
      expect(first).toMatchObject({ blocking: false, persistence: 'session' });

      // 重放只带 requestId/title：缺省字段回退旧值，session 级不得降级。
      const replay = tracker.add(meta, questionEnvelope('q-up'));
      expect(replay).toMatchObject({ blocking: false, persistence: 'session' });

      // 显式 persistence='turn' 的陈旧重放也不得把 session 卡降级。
      const stale = tracker.add(meta, questionEnvelope('q-up', { persistence: 'turn' }));
      expect(stale).toMatchObject({ blocking: false, persistence: 'session' });

      // 显式 background=true 后，后续缺省/回退 false 都保持 sticky。
      tracker.add(meta, questionEnvelope('q-up', { background: true }));
      const sticky = tracker.add(meta, questionEnvelope('q-up', { background: false }));
      expect(sticky).toMatchObject({ background: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('原位升级保持首次 createdAt（手机端审批排序不因重推跳序）', () => {
    vi.useFakeTimers();
    try {
      const tracker = new ApprovalTracker();
      vi.setSystemTime(1_700_000_000_000);
      const first = tracker.add(meta, questionEnvelope('q-time'));
      vi.setSystemTime(1_700_000_500_000);
      const upgraded = tracker.add(meta, questionEnvelope('q-time', { background: true }));

      expect(first?.createdAt).toBe(1_700_000_000_000);
      expect(upgraded?.createdAt).toBe(1_700_000_000_000);
      expect(tracker.list().map((c) => c.requestId)).toEqual(['q-time']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('已答/已取消卡重放不重新收录（remove 与 turn-end 收卡都记台账）', () => {
    const tracker = new ApprovalTracker();
    tracker.add(meta, questionEnvelope('q-answered'));
    tracker.remove(meta.id, 'q-answered');
    expect(tracker.add(meta, questionEnvelope('q-answered'))).toBeUndefined();
    expect(tracker.list()).toEqual([]);

    tracker.add(meta, questionEnvelope('q-turn-end'));
    tracker.clearSession(meta.id, { stopReason: 'end_turn' });
    expect(tracker.add(meta, questionEnvelope('q-turn-end'))).toBeUndefined();
    expect(tracker.list()).toEqual([]);
  });

  it('合法 reopen（返回上一题）清已收卡台账并重新收录；普通重放仍挡住', () => {
    const tracker = new ApprovalTracker();
    tracker.add(meta, questionEnvelope('q-back'));
    tracker.remove(meta.id, 'q-back');
    // 普通重放：已答旧卡不得复活。
    expect(tracker.add(meta, questionEnvelope('q-back'))).toBeUndefined();
    expect(tracker.list()).toEqual([]);
    // 桌面折叠层收到显式 reopen 后，移动端快照同样要重新出现可答卡。
    const reopened = tracker.add(meta, questionEnvelope('q-back', { reopen: true }));
    expect(reopened).toMatchObject({ requestId: 'q-back' });
    expect(tracker.list().map((card) => card.requestId)).toEqual(['q-back']);
    // reopen 后再次普通重放仍按同一 surface 原位合并（不重复弹卡）。
    expect(tracker.add(meta, questionEnvelope('q-back'))).toMatchObject({ requestId: 'q-back' });
    expect(tracker.list()).toHaveLength(1);
  });

  it('全新 requestId 不受已收卡台账影响；会话硬清场后台账一并摘除', () => {
    const tracker = new ApprovalTracker();
    tracker.add(meta, questionEnvelope('q-old'));
    tracker.remove(meta.id, 'q-old');

    expect(tracker.add(meta, questionEnvelope('q-new'))).toMatchObject({ requestId: 'q-new' });
    expect(tracker.list().map((c) => c.requestId).sort()).toEqual(['q-new']);

    // dropSession：卡与台账一起清；同名 id 属新会话世代，可重新收录。
    tracker.clearSession(meta.id);
    expect(tracker.add(meta, questionEnvelope('q-old'))).toMatchObject({ requestId: 'q-old' });
  });

  it('显式陈旧 blocking=true / persistence=turn 不降级已升级卡', () => {
    const tracker = new ApprovalTracker();
    tracker.add(meta, questionEnvelope('q-stale', {
      background: true,
      blocking: false,
      persistence: 'session',
    }));
    const merged = tracker.add(meta, questionEnvelope('q-stale', {
      background: false,
      blocking: true,
      persistence: 'turn',
    }));
    expect(merged).toMatchObject({ background: true, blocking: false, persistence: 'session' });
  });

  it('远程通知按共享 surface 去重，显式 reopen 不被旧 tracker 吞掉', () => {
    const tracker = new ApprovalTracker();
    const dispatchApprovalPush = vi.fn();
    const remote: RemoteEnvelopeHost = {
      envelopeCursors: new Map(),
      runtimeCache: new Map(),
      runtimeCacheEngine: new Map(),
      streamBuffers: new Map(),
      tracker,
      notifications: { markReadForRequest: vi.fn() },
      taskProgress: {
        onTurnEnded: vi.fn(),
        noteActivityInvalidate: vi.fn(),
        noteToolUpsert: vi.fn(),
      },
      metaOf: () => meta,
      runtimeFor: () => ({}),
      invalidateRuntime: vi.fn(),
      markUpdated: vi.fn(),
      pushRuntime: vi.fn(),
      push: vi.fn(),
      nextRuntimeSeq: () => ({ producerEpoch: 0, runtimeSeq: 0 }),
      flushStream: vi.fn(),
      scheduleTurnEnded: vi.fn(),
      noteStreamDivider: vi.fn(),
      noteStreamDelta: vi.fn(),
      noteToolDivider: vi.fn(),
      dispatchApprovalPush,
    };
    const request = questionEnvelope('q-remote-reopen');
    ingestRemoteEnvelopeImpl(remote, request);
    expect(dispatchApprovalPush).toHaveBeenCalledTimes(1);
    ingestRemoteEnvelopeImpl(remote, request);
    expect(dispatchApprovalPush).toHaveBeenCalledTimes(1);
    ingestRemoteEnvelopeImpl(remote, questionEnvelope('q-remote-reopen', { reopen: true }));
    expect(dispatchApprovalPush).toHaveBeenCalledTimes(2);
  });

  it('不可见会话仍然不收录', () => {
    const tracker = new ApprovalTracker();
    const invisible = { id: 'session-arch', archived: true } as SessionMeta;
    expect(tracker.add(invisible, questionEnvelope('q-arch'))).toBeUndefined();
  });
});
