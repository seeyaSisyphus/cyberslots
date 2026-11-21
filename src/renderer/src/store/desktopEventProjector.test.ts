// @vitest-environment jsdom
// desktopEventProjector + pendingMessages 合批单测：
//  - 按 (sessionId, lane) 维护单调 (producerEpoch, seq) 游标，丢弃乱序/迟到旧帧；
//  - 'tool-approval' 车道与 'session' 车道彼此隔离；
//  - producerEpoch 递增后低 seq 新代次帧放行；无序测试帧（seq 缺省）放行；
//  - 优先应用主进程下发的 runtimePatch，缺省时本地回落 foldSessionRuntime；
//  - coalesceEngineEventEnvelopes 仅在同车道且序号递增时合并 text.delta，不污染缺省键。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';

import { applyEnvelope, useChatStore } from './chatStore';
import {
  applyDesktopEnvelope,
  resetDesktopEnvelopeCursorsForTest,
  type DesktopProjectorHost,
} from './desktopEventProjector';
import { coalesceEngineEventEnvelopes } from './pendingMessages';

const SID = 's-projector';

function baseSession(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: SID,
    engine: 'kimi',
    title: 'Projector Session',
    cwd: '/tmp/work',
    chatMode: 'work',
    modelId: 'm0',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 2000,
    pinned: false,
    ...over,
  };
}

describe('desktopEventProjector', () => {
  beforeEach(() => {
    resetDesktopEnvelopeCursorsForTest();
    (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
      sessionMarkRead: vi.fn(async () => {}),
      sessionMessagesGet: vi.fn(async () => []),
    };
    useChatStore.setState({
      sessions: [baseSession()],
      ui: {},
      goals: {},
      turnRetry: {},
      dispatching: {},
      queues: {},
    });
  });

  it('drops stale sequence numbers, isolates tool-approval lane, and accepts epoch bumps + unsequenced frames', () => {
    const feed = (env: Partial<EngineEventEnvelope> & Pick<EngineEventEnvelope, 'event'>) => {
      applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
        sessionId: SID,
        ts: Date.now(),
        ...env,
      });
    };

    feed({
      lane: 'session',
      producerEpoch: 1,
      seq: 5,
      event: { type: 'models.update', current: 'm5', available: ['m1', 'm5'] },
    });
    expect(useChatStore.getState().ui[SID]?.models.current).toBe('m5');

    // Out-of-order / duplicate on same lane & epoch is dropped before mutating state.
    feed({
      lane: 'session',
      producerEpoch: 1,
      seq: 4,
      event: { type: 'models.update', current: 'm4-stale', available: ['m4-stale'] },
    });
    expect(useChatStore.getState().ui[SID]?.models.current).toBe('m5');
    expect(useChatStore.getState().sessions[0]?.modelId).toBe('m5');

    // Separate lane ('tool-approval') with seq=1 is NOT blocked by 'session' lane seq=5.
    const noteSpy = vi.fn();
    const fakeHost: DesktopProjectorHost = {
      mutateUi: () => {},
      removePendingMessage: () => {},
      clearCancelling: () => {},
      isBusyStatus: () => false,
      sessionTurnBusy: () => false,
      stampTurnStart: () => {},
      bumpSessionUpdatedAt: (sessions) => sessions,
      clearActivity: () => {},
      noteActivity: noteSpy,
      touchHistory: () => {},
      persistDismissMap: () => {},
      towerDismissKey: 'test-dismiss',
      activityTerminalSessions: new Set(),
      activityLatestTurn: new Map(),
      turnErrorRetryInFlight: () => false,
    };
    applyDesktopEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, fakeHost, {
      sessionId: SID,
      ts: Date.now(),
      lane: 'tool-approval',
      producerEpoch: 1,
      seq: 1,
      event: { type: 'permission.resolved', requestId: 'browser:r1', optionId: 'allow_once' },
    });
    expect(noteSpy).toHaveBeenCalledTimes(1);

    // Higher producerEpoch resets monotonic seq cursor.
    feed({
      lane: 'session',
      producerEpoch: 2,
      seq: 1,
      event: { type: 'models.update', current: 'm-reboot', available: ['m1', 'm-reboot'] },
    });
    expect(useChatStore.getState().ui[SID]?.models.current).toBe('m-reboot');

    // Unsequenced frames (tests / synthetic internal notes) bypass sequence cursor.
    feed({
      event: { type: 'models.update', current: 'm-unseq', available: ['m1', 'm-unseq'] },
    });
    expect(useChatStore.getState().ui[SID]?.models.current).toBe('m-unseq');
  });

  it('prefers precomputed envelope.runtimePatch and falls back to foldSessionRuntime when omitted', () => {
    // 1. Precomputed runtimePatch takes precedence over local re-folding.
    applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
      sessionId: SID,
      ts: 100,
      lane: 'session',
      producerEpoch: 1,
      seq: 1,
      event: { type: 'usage.update', used: 10, size: 8000 },
      runtimePatch: { usage: { used: 1234, size: 8000 } },
    });
    expect(useChatStore.getState().ui[SID]?.usage).toEqual({ used: 1234, size: 8000 });

    // 2. Absent runtimePatch still folds locally via foldSessionRuntime.
    applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
      sessionId: SID,
      ts: 101,
      lane: 'session',
      producerEpoch: 1,
      seq: 2,
      event: { type: 'thinking.update', current: 'high', available: ['low', 'high'] },
    });
    expect(useChatStore.getState().ui[SID]?.thinking).toEqual({ current: 'high', available: ['low', 'high'] });
  });

  it('buffers seq N+1 on gap, applies late seq N then drains N+1 without losing N', () => {
    vi.useFakeTimers();
    const hydrateSpy = vi.fn();
    const origHydrate = useChatStore.getState().hydrateSession;
    try {
      useChatStore.setState({ hydrateSession: hydrateSpy } as never);
      const feed = (env: Partial<EngineEventEnvelope> & Pick<EngineEventEnvelope, 'event'>) => {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: SID,
          ts: Date.now(),
          lane: 'session',
          producerEpoch: 1,
          ...env,
        });
      };

      feed({ seq: 1, event: { type: 'models.update', current: 'm1', available: ['m1', 'm3'] } });
      expect(useChatStore.getState().ui[SID]?.models.current).toBe('m1');

      // seq=3 arrives before seq=2 -> held pending until seq=2 arrives.
      feed({ seq: 3, event: { type: 'models.update', current: 'm3', available: ['m1', 'm3'] } });
      expect(useChatStore.getState().ui[SID]?.models.current).toBe('m1');

      // Late seq=2 (e.g. goal.update) is NOT rejected as stale and triggers ordered drain 2 -> 3.
      feed({
        seq: 2,
        event: {
          type: 'goal.update',
          goal: {
            status: 'active',
            objective: 'recover-goal',
            maxGoalRounds: 5,
            roundsStarted: 1,
            tokensUsed: 0,
            timeUsedSeconds: 0,
          },
        },
      });
      expect(useChatStore.getState().goals[SID]?.objective).toBe('recover-goal');
      expect(useChatStore.getState().ui[SID]?.models.current).toBe('m3');

      vi.advanceTimersByTime(100);
      expect(hydrateSpy).not.toHaveBeenCalled();
    } finally {
      useChatStore.setState({ hydrateSession: origHydrate } as never);
      vi.useRealTimers();
    }
  });

  it('triggers force rehydrate and sessionList resync when missing seq never arrives within grace window', async () => {
    vi.useFakeTimers();
    const hydrateSpy = vi.fn();
    const origHydrate = useChatStore.getState().hydrateSession;
    try {
      const win = window as unknown as { cyberslots: Record<string, unknown> };
      win.cyberslots.sessionList = vi.fn(async () => [baseSession({ modelId: 'm-snapshot', permissionMode: 'yolo' })]);
      useChatStore.setState({
        hydrateSession: hydrateSpy,
        ui: {
          [SID]: {
            hydrated: true,
            messages: [],
            models: { current: 'm1', available: ['m1', 'm-snapshot'] },
            modes: { current: 'default', available: ['default', 'yolo'], planMode: false },
            commands: [],
            unread: false,
            unreadCount: 0,
            lastActivityAt: 0,
          },
        },
      } as never);

      const feed = (env: Partial<EngineEventEnvelope> & Pick<EngineEventEnvelope, 'event'>) => {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
          sessionId: SID,
          ts: Date.now(),
          lane: 'session',
          producerEpoch: 1,
          ...env,
        });
      };

      feed({ seq: 1, event: { type: 'models.update', current: 'm1', available: ['m1', 'm-snapshot'] } });
      feed({ seq: 3, event: { type: 'usage.update', used: 500, size: 8000 } });
      expect(useChatStore.getState().ui[SID]?.usage).toBeUndefined();

      vi.advanceTimersByTime(60);
      expect(useChatStore.getState().ui[SID]?.usage).toEqual({ used: 500, size: 8000 });
      expect(hydrateSpy).toHaveBeenCalledWith(SID, { force: true });

      await Promise.resolve();
      await Promise.resolve();
      expect(useChatStore.getState().ui[SID]?.models.current).toBe('m-snapshot');
      expect(useChatStore.getState().ui[SID]?.modes.current).toBe('yolo');
    } finally {
      useChatStore.setState({ hydrateSession: origHydrate } as never);
      vi.useRealTimers();
    }
  });

  it('defers unread and completedAt on turn.ended while backgroundPending or active host tasks are running, and suppresses unread when active session receives session.meta', () => {
    const markReadSpy = vi.fn(async () => {});
    const win = window as unknown as { cyberslots: Record<string, unknown> };
    win.cyberslots.sessionMarkRead = markReadSpy;
    useChatStore.setState({ activeSessionId: 'other-session' });

    const feed = (env: Partial<EngineEventEnvelope> & Pick<EngineEventEnvelope, 'event'>) => {
      applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
        sessionId: SID,
        ts: Date.now(),
        ...env,
      });
    };

    feed({ event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true } });
    expect(useChatStore.getState().sessions[0]?.unread).toBe(false);
    expect(useChatStore.getState().sessions[0]?.completedAt).toBeUndefined();

    // Subsequent plain turn.ended sets unread=true and stamps completedAt for inactive session.
    feed({ event: { type: 'turn.ended', turnId: 2, stopReason: 'background', backgroundKind: 'task', backgroundPending: false } });
    expect(useChatStore.getState().sessions[0]?.unread).toBe(true);
    expect(useChatStore.getState().sessions[0]?.completedAt).toEqual(expect.any(Number));

    // Active host background task in ui.backgroundTasks also defers unread/completedAt.
    useChatStore.setState({
      sessions: [baseSession({ unread: false })],
      ui: {
        [SID]: {
          hydrated: true,
          messages: [],
          models: { current: 'm0', available: [] },
          modes: { current: 'default', available: [], planMode: false },
          commands: [],
          lastActivityAt: 0,
          backgroundTasks: {
            sessionId: SID,
            revision: 1,
            structuralRevision: 1,
            generation: 1,
            activeCount: 1,
            updatedAt: 100,
            tasks: [
              {
                id: 'xagent:t1',
                engine: 'claude',
                kind: 'subagent',
                status: 'running',
                title: 'worker',
                updatedAt: 100,
                cancellable: true,
                tracking: 'live',
                source: 'derived',
                owner: 'host',
              },
            ],
          },
        },
      },
    });
    feed({ event: { type: 'turn.ended', turnId: 3, stopReason: 'end_turn' } });
    expect(useChatStore.getState().sessions[0]?.unread).toBe(false);
    expect(useChatStore.getState().sessions[0]?.completedAt).toBeUndefined();

    // Deferred realization via session.meta keeps unread=false and calls markRead when user is currently viewing the session.
    useChatStore.setState({ activeSessionId: SID });
    feed({ event: { type: 'session.meta', patch: { unread: true, completedAt: 9999 } } });
    expect(useChatStore.getState().sessions[0]?.unread).toBe(false);
    expect(useChatStore.getState().sessions[0]?.completedAt).toBe(9999);
    expect(markReadSpy).toHaveBeenCalledWith(SID);

    // Authoritative completionDeferred flag from main keeps unread=false & completedAt cleared even when ui has no active tasks.
    useChatStore.setState({
      activeSessionId: 'other-session',
      sessions: [baseSession({ unread: false })],
      ui: {
        ...useChatStore.getState().ui,
        [SID]: {
          ...useChatStore.getState().ui[SID]!,
          backgroundTasks: undefined,
        },
      },
    });
    feed({
      event: {
        type: 'turn.ended',
        turnId: 4,
        stopReason: 'end_turn',
        backgroundPending: false,
        completionDeferred: true,
      },
    });
    expect(useChatStore.getState().sessions[0]?.unread).toBe(false);
    expect(useChatStore.getState().sessions[0]?.completedAt).toBeUndefined();

    // User-stopped turn with backgroundPending=true never defers completedAt.
    feed({
      event: {
        type: 'turn.ended',
        turnId: 5,
        stopReason: 'cancelled',
        userStopped: true,
        backgroundPending: true,
      },
    });
    expect(useChatStore.getState().sessions[0]?.completedAt).toEqual(expect.any(Number));
  });
});

describe('coalesceEngineEventEnvelopes metadata preservation', () => {
  it('merges monotonic same-lane deltas with latest seq and blocks cross-lane or cross-epoch merges', () => {
    const merged = coalesceEngineEventEnvelopes([
      {
        sessionId: SID,
        ts: 10,
        lane: 'session',
        producerEpoch: 1,
        seq: 1,
        event: { type: 'text.delta', turnId: 1, text: 'hello ', messageId: 'm1' },
      },
      {
        sessionId: SID,
        ts: 11,
        lane: 'session',
        producerEpoch: 1,
        seq: 2,
        event: { type: 'text.delta', turnId: 1, text: 'world', messageId: 'm1' },
      },
      {
        sessionId: SID,
        ts: 12,
        lane: 'session',
        producerEpoch: 2,
        seq: 1,
        event: { type: 'text.delta', turnId: 1, text: '!', messageId: 'm1' },
      },
    ]);

    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({
      lane: 'session',
      producerEpoch: 1,
      seq: 2,
      event: { type: 'text.delta', text: 'hello world' },
    });
    expect(merged[1]).toMatchObject({
      lane: 'session',
      producerEpoch: 2,
      seq: 1,
      event: { type: 'text.delta', text: '!' },
    });

    // Different lanes or non-increasing seq within the same epoch must not merge.
    const unmerged = coalesceEngineEventEnvelopes([
      {
        sessionId: SID,
        ts: 13,
        lane: 'session',
        producerEpoch: 2,
        seq: 5,
        event: { type: 'text.delta', turnId: 1, text: 'later' },
      },
      {
        sessionId: SID,
        ts: 14,
        lane: 'session',
        producerEpoch: 2,
        seq: 4,
        event: { type: 'text.delta', turnId: 1, text: 'stale' },
      },
      {
        sessionId: SID,
        ts: 15,
        lane: 'tool-approval',
        producerEpoch: 2,
        seq: 6,
        event: { type: 'text.delta', turnId: 1, text: 'other-lane' },
      },
    ]);
    expect(unmerged).toHaveLength(3);

    // Unsequenced deltas keep undefined keys absent on output object.
    const plain = coalesceEngineEventEnvelopes([
      { sessionId: SID, ts: 20, event: { type: 'text.delta', turnId: 2, text: 'a' } },
      { sessionId: SID, ts: 21, event: { type: 'text.delta', turnId: 2, text: 'b' } },
    ]);
    expect(plain).toHaveLength(1);
    expect('lane' in plain[0]!).toBe(false);
    expect('producerEpoch' in plain[0]!).toBe(false);
    expect('seq' in plain[0]!).toBe(false);
    expect('runtimePatch' in plain[0]!).toBe(false);
  });
});
