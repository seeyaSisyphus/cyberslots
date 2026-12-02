// @vitest-environment jsdom
// desktopEventProjector + pendingMessages 合批单测：
//  - 按 (sessionId, lane) 维护单调 (producerEpoch, seq) 游标，丢弃乱序/迟到旧帧；
//  - 'tool-approval' 车道与 'session' 车道彼此隔离；
//  - producerEpoch 递增后低 seq 新代次帧放行；无序测试帧（seq 缺省）放行；
//  - 优先应用主进程下发的 runtimePatch，缺省时本地回落 foldSessionRuntime；
//  - coalesceEngineEventEnvelopes 仅在同车道且序号递增时合并 text.delta，不污染缺省键。

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';

import { rlog } from '../log/logger';
import { applyEnvelope, applyEnvelopeBatch, useChatStore } from './chatStore';
import { cleanupSessionRuntime } from './chatStoreRuntime';
import {
  applyDesktopEnvelope,
  applyDesktopEnvelopeBatch,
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
      seqStart: 1,
      seq: 2,
      event: { type: 'text.delta', text: 'hello world' },
    });
    expect(merged[1]).toMatchObject({
      lane: 'session',
      producerEpoch: 2,
      seq: 1,
      event: { type: 'text.delta', text: '!' },
    });
    expect('seqStart' in merged[1]!).toBe(false);

    // Different lanes, gaps, or non-increasing seq within the same epoch must not merge.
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
    expect('seqStart' in plain[0]!).toBe(false);
    expect('runtimePatch' in plain[0]!).toBe(false);
  });
});

describe('desktopEventProjector batch coalescing & sequence continuity', () => {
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

  it('does not trigger gap recovery or force rehydrate when streaming deltas seq=1,2,3 are coalesced in batches or via coalesce->applyEnvelope', () => {
    vi.useFakeTimers();
    const hydrateSpy = vi.fn();
    const sessionListSpy = vi.fn(async () => [baseSession()]);
    const warnSpy = vi.spyOn(rlog, 'warn');
    const origHydrate = useChatStore.getState().hydrateSession;
    try {
      const win = window as unknown as { cyberslots: Record<string, unknown> };
      win.cyberslots.sessionList = sessionListSpy;
      useChatStore.setState({
        hydrateSession: hydrateSpy,
        ui: {
          [SID]: {
            hydrated: true,
            messages: [
              { id: 'msg-1', kind: 'text', role: 'assistant', turnId: 1, text: '', createdAt: 1000 },
            ],
            models: { current: 'm0', available: ['m0'] },
            modes: { current: 'default', available: ['default'], planMode: false },
            commands: [],
            lastActivityAt: 0,
          },
        },
      } as never);

      const deltaEnv = (seq: number, text: string): EngineEventEnvelope => ({
        sessionId: SID,
        ts: 1000 + seq,
        lane: 'session',
        producerEpoch: 1,
        seq,
        event: { type: 'text.delta', turnId: 1, text, messageId: 'msg-1' },
        ops: [{ op: 'appendText', id: 'msg-1', text }],
      });

      // 1) Batch path (mirrors onEngineEvent): seq=1,2,3 then seq=4,5,6.
      applyEnvelopeBatch(
        (fn) => useChatStore.setState(fn),
        useChatStore.getState,
        [deltaEnv(1, 'A'), deltaEnv(2, 'B'), deltaEnv(3, 'C')],
      );
      applyEnvelopeBatch(
        (fn) => useChatStore.setState(fn),
        useChatStore.getState,
        [deltaEnv(4, 'D'), deltaEnv(5, 'E'), deltaEnv(6, 'F')],
      );

      // 2) Manual coalesceEngineEventEnvelopes -> applyEnvelope path: seq=7,8,9.
      for (const env of coalesceEngineEventEnvelopes([deltaEnv(7, 'G'), deltaEnv(8, 'H'), deltaEnv(9, 'I')])) {
        applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, env);
      }

      vi.advanceTimersByTime(200);

      const msg = useChatStore.getState().ui[SID]?.messages[0];
      expect(msg?.kind === 'text' ? msg.text : '').toBe('ABCDEFGHI');
      expect(hydrateSpy).not.toHaveBeenCalled();
      expect(sessionListSpy).not.toHaveBeenCalled();
      expect(
        warnSpy.mock.calls.filter(([, message]) => message === 'desktop envelope seq gap; resyncing session'),
      ).toHaveLength(0);

      // 3) Verify coalescing still reduces projector dispatches from N deltas to 1 per batch.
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
      applyDesktopEnvelopeBatch(
        (fn) => useChatStore.setState(fn),
        useChatStore.getState,
        fakeHost,
        [deltaEnv(10, 'J'), deltaEnv(11, 'K'), deltaEnv(12, 'L'), deltaEnv(13, 'M')],
      );
      expect(noteSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      useChatStore.setState({ hydrateSession: origHydrate } as never);
      vi.useRealTimers();
    }
  });

  it('still buffers and recovers genuine missing seq inside streaming batches, and handles partial overlap and intra-batch reordering cleanly', () => {
    vi.useFakeTimers();
    const hydrateSpy = vi.fn();
    const sessionListSpy = vi.fn(async () => [baseSession()]);
    const warnSpy = vi.spyOn(rlog, 'warn');
    const origHydrate = useChatStore.getState().hydrateSession;
    try {
      const win = window as unknown as { cyberslots: Record<string, unknown> };
      win.cyberslots.sessionList = sessionListSpy;
      useChatStore.setState({
        hydrateSession: hydrateSpy,
        ui: {
          [SID]: {
            hydrated: true,
            messages: [
              { id: 'msg-gap', kind: 'text', role: 'assistant', turnId: 1, text: '', createdAt: 1000 },
            ],
            models: { current: 'm0', available: ['m0'] },
            modes: { current: 'default', available: ['default'], planMode: false },
            commands: [],
            lastActivityAt: 0,
          },
        },
      } as never);

      const deltaEnv = (seq: number, text: string): EngineEventEnvelope => ({
        sessionId: SID,
        ts: 1000 + seq,
        lane: 'session',
        producerEpoch: 1,
        seq,
        event: { type: 'text.delta', turnId: 1, text, messageId: 'msg-gap' },
        ops: [{ op: 'appendText', id: 'msg-gap', text }],
      });
      const readText = (): string => {
        const msg = useChatStore.getState().ui[SID]?.messages[0];
        return msg?.kind === 'text' ? msg.text : '';
      };

      // Intra-batch reordering: [1, 3, 2] resolves without false gap recovery.
      applyEnvelopeBatch(
        (fn) => useChatStore.setState(fn),
        useChatStore.getState,
        [deltaEnv(1, '1'), deltaEnv(3, '3'), deltaEnv(2, '2')],
      );
      expect(readText()).toBe('123');

      // Partial overlap replay: [3 (dup), 4 (new), 5 (new)] drops dup 3 and applies 4,5.
      applyEnvelopeBatch(
        (fn) => useChatStore.setState(fn),
        useChatStore.getState,
        [deltaEnv(3, 'DUP'), deltaEnv(4, '4'), deltaEnv(5, '5')],
      );
      expect(readText()).toBe('12345');
      vi.advanceTimersByTime(100);
      expect(hydrateSpy).not.toHaveBeenCalled();

      // Genuine gap across batches (missing seq=6): 7,8 buffer until late 6 arrives.
      applyEnvelopeBatch(
        (fn) => useChatStore.setState(fn),
        useChatStore.getState,
        [deltaEnv(7, '7'), deltaEnv(8, '8')],
      );
      expect(readText()).toBe('12345');
      applyEnvelopeBatch((fn) => useChatStore.setState(fn), useChatStore.getState, [deltaEnv(6, '6')]);
      expect(readText()).toBe('12345678');
      vi.advanceTimersByTime(100);
      expect(hydrateSpy).not.toHaveBeenCalled();

      // Permanent missing seq=9 inside batch [10, 11] triggers grace recovery + force rehydrate.
      applyEnvelopeBatch(
        (fn) => useChatStore.setState(fn),
        useChatStore.getState,
        [deltaEnv(10, 'A'), deltaEnv(11, 'B')],
      );
      expect(readText()).toBe('12345678');
      vi.advanceTimersByTime(60);
      expect(readText()).toBe('12345678AB');
      expect(hydrateSpy).toHaveBeenCalledWith(SID, { force: true });
      expect(sessionListSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'chat',
        'desktop envelope seq gap; resyncing session',
        expect.objectContaining({
          sessionId: SID,
          expectedFromSeq: 9,
          firstBufferedSeq: 10,
          resumedAtSeq: 11,
        }),
      );
    } finally {
      warnSpy.mockRestore();
      useChatStore.setState({ hydrateSession: origHydrate } as never);
      vi.useRealTimers();
    }
  });

  it('sustained multi-batch streaming produces zero seq-gap warnings or force rehydrations', () => {
    vi.useFakeTimers();
    const hydrateSpy = vi.fn();
    const sessionListSpy = vi.fn(async () => [baseSession()]);
    const warnSpy = vi.spyOn(rlog, 'warn');
    const origHydrate = useChatStore.getState().hydrateSession;
    try {
      const win = window as unknown as { cyberslots: Record<string, unknown> };
      win.cyberslots.sessionList = sessionListSpy;
      useChatStore.setState({
        hydrateSession: hydrateSpy,
        ui: {
          [SID]: {
            hydrated: true,
            messages: [
              { id: 'msg-long', kind: 'text', role: 'assistant', turnId: 1, text: '', createdAt: 1000 },
            ],
            models: { current: 'm0', available: ['m0'] },
            modes: { current: 'default', available: ['default'], planMode: false },
            commands: [],
            lastActivityAt: 0,
          },
        },
      } as never);

      // Simulate ~10s of continuous 16ms streaming bursts (600 batches x 2..5 deltas = ~2100 frames).
      let seq = 0;
      let expectedLength = 0;
      for (let batchIdx = 0; batchIdx < 600; batchIdx += 1) {
        const count = 2 + (batchIdx % 4);
        const batch: EngineEventEnvelope[] = [];
        for (let k = 0; k < count; k += 1) {
          seq += 1;
          const chunk = `x`;
          expectedLength += chunk.length;
          batch.push({
            sessionId: SID,
            ts: 1000 + batchIdx * 16 + k,
            lane: 'session',
            producerEpoch: 1,
            seq,
            event: { type: 'text.delta', turnId: 1, text: chunk, messageId: 'msg-long' },
            ops: [{ op: 'appendText', id: 'msg-long', text: chunk }],
          });
        }
        applyEnvelopeBatch((fn) => useChatStore.setState(fn), useChatStore.getState, batch);
        vi.advanceTimersByTime(16);
      }
      vi.advanceTimersByTime(200);

      const msg = useChatStore.getState().ui[SID]?.messages[0];
      expect(msg?.kind === 'text' ? msg.text.length : 0).toBe(expectedLength);
      expect(hydrateSpy).not.toHaveBeenCalled();
      expect(sessionListSpy).not.toHaveBeenCalled();
      expect(
        warnSpy.mock.calls.filter(([, message]) => message === 'desktop envelope seq gap; resyncing session'),
      ).toHaveLength(0);
    } finally {
      warnSpy.mockRestore();
      useChatStore.setState({ hydrateSession: origHydrate } as never);
      vi.useRealTimers();
    }
  });

  it('init() onEngineEvent wiring sequences batches before coalescing and preserves genuine gap recovery', async () => {
    vi.useFakeTimers();
    const hydrateSpy = vi.fn();
    const warnSpy = vi.spyOn(rlog, 'warn');
    const origHydrate = useChatStore.getState().hydrateSession;
    let onEngineEventCb: ((payload: EngineEventEnvelope | EngineEventEnvelope[]) => void) | undefined;
    const sessionListSpy = vi.fn(async () => [baseSession()]);
    try {
      const overrides: Record<string, unknown> = {
        sessionList: sessionListSpy,
        settingsGet: async () => ({ language: 'zh', browserUse: { enabled: false }, computerUse: false }),
        outboxLoad: async () => ({}),
        onEngineEvent: (fn: (payload: EngineEventEnvelope | EngineEventEnvelope[]) => void) => {
          onEngineEventCb = fn;
          return () => {};
        },
      };
      (window as unknown as { cyberslots?: unknown }).cyberslots = new Proxy(overrides, {
        get(target, prop) {
          if (typeof prop !== 'string') return undefined;
          if (prop in target) return target[prop];
          return prop.startsWith('on') ? () => () => {} : async () => undefined;
        },
      });

      await useChatStore.getState().init();
      expect(onEngineEventCb).toBeTypeOf('function');
      // Clear initial init() sessionList call count before testing streaming events.
      sessionListSpy.mockClear();

      useChatStore.setState({
        hydrateSession: hydrateSpy,
        ui: {
          [SID]: {
            hydrated: true,
            messages: [
              { id: 'msg-init', kind: 'text', role: 'assistant', turnId: 1, text: '', createdAt: 1000 },
            ],
            models: { current: 'm0', available: ['m0'] },
            modes: { current: 'default', available: ['default'], planMode: false },
            commands: [],
            lastActivityAt: 0,
          },
        },
      } as never);

      const deltaEnv = (seq: number, text: string): EngineEventEnvelope => ({
        sessionId: SID,
        ts: 1000 + seq,
        lane: 'session',
        producerEpoch: 1,
        seq,
        event: { type: 'text.delta', turnId: 1, text, messageId: 'msg-init' },
        ops: [{ op: 'appendText', id: 'msg-init', text }],
      });

      // Normal streaming batches with 3+ deltas must NOT trigger gap recovery or force rehydrate.
      onEngineEventCb!([deltaEnv(1, '你'), deltaEnv(2, '好'), deltaEnv(3, '世界')]);
      onEngineEventCb!([deltaEnv(4, '！'), deltaEnv(5, '继续')]);
      await vi.advanceTimersByTimeAsync(100);

      const readText = (): string => {
        const msg = useChatStore.getState().ui[SID]?.messages[0];
        return msg?.kind === 'text' ? msg.text : '';
      };
      expect(readText()).toBe('你好世界！继续');
      expect(hydrateSpy).not.toHaveBeenCalled();
      expect(sessionListSpy).not.toHaveBeenCalled();
      expect(
        warnSpy.mock.calls.filter(([, message]) => message === 'desktop envelope seq gap; resyncing session'),
      ).toHaveLength(0);

      // Genuine gap (missing seq=6) still triggers recovery + force rehydrate + sessionList resync.
      onEngineEventCb!([deltaEnv(7, '跳'), deltaEnv(8, '号')]);
      expect(readText()).toBe('你好世界！继续');
      await vi.advanceTimersByTimeAsync(60);

      expect(readText()).toBe('你好世界！继续跳号');
      expect(hydrateSpy).toHaveBeenCalledWith(SID, { force: true });
      expect(sessionListSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      useChatStore.setState({ hydrateSession: origHydrate } as never);
      vi.useRealTimers();
    }
  });

  it('skips replaying overlapping prefix on gap recovery, prevents deleted-session zombie resurrection, cleans cursor on runtime cleanup, and coalesces mutateUi to 1 call per envelope', () => {
    vi.useFakeTimers();
    try {
      const readText = (): string => {
        const msg = useChatStore.getState().ui[SID]?.messages[0];
        return msg?.kind === 'text' ? msg.text : '';
      };

      // 1) Partial overlap [4..7] when cursor is at 5 (unhydrated session): must NOT duplicate 4..5 text.
      useChatStore.setState({
        ui: {
          [SID]: {
            hydrated: false,
            messages: [
              { id: 'msg-ov', kind: 'text', role: 'assistant', turnId: 1, text: '', createdAt: 1000 },
            ],
            models: { current: 'm0', available: ['m0'] },
            modes: { current: 'default', available: ['default'], planMode: false },
            commands: [],
            lastActivityAt: 0,
          },
        },
      } as never);
      applyEnvelopeBatch((fn) => useChatStore.setState(fn), useChatStore.getState, [
        {
          sessionId: SID,
          ts: 1001,
          lane: 'session',
          producerEpoch: 1,
          seqStart: 1,
          seq: 5,
          event: { type: 'text.delta', turnId: 1, text: '12345', messageId: 'msg-ov' },
          ops: [{ op: 'appendText', id: 'msg-ov', text: '12345' }],
        },
        {
          sessionId: SID,
          ts: 1002,
          lane: 'session',
          producerEpoch: 1,
          seqStart: 4,
          seq: 7,
          event: { type: 'text.delta', turnId: 1, text: '4567', messageId: 'msg-ov' },
          ops: [{ op: 'appendText', id: 'msg-ov', text: '4567' }],
        },
      ]);
      vi.advanceTimersByTime(60);
      expect(readText()).toBe('12345');

      // 2) Overlapping gap buffer intervals [9..9] superseded by [9..11]: late seq=8 drains cleanly without false resync.
      const warnSpy = vi.spyOn(rlog, 'warn');
      try {
        applyEnvelopeBatch((fn) => useChatStore.setState(fn), useChatStore.getState, [
          {
            sessionId: SID,
            ts: 1009,
            lane: 'session',
            producerEpoch: 1,
            seq: 9,
            event: { type: 'text.delta', turnId: 1, text: '9', messageId: 'msg-ov' },
            ops: [{ op: 'appendText', id: 'msg-ov', text: '9' }],
          },
          {
            sessionId: SID,
            ts: 1011,
            lane: 'session',
            producerEpoch: 1,
            seqStart: 9,
            seq: 11,
            event: { type: 'text.delta', turnId: 1, text: '9AB', messageId: 'msg-ov' },
            ops: [{ op: 'appendText', id: 'msg-ov', text: '9AB' }],
          },
          {
            sessionId: SID,
            ts: 1008,
            lane: 'session',
            producerEpoch: 1,
            seq: 8,
            event: { type: 'text.delta', turnId: 1, text: '8', messageId: 'msg-ov' },
            ops: [{ op: 'appendText', id: 'msg-ov', text: '8' }],
          },
        ]);
        vi.advanceTimersByTime(60);
        expect(readText()).toBe('1234589AB');
        expect(
          warnSpy.mock.calls.filter(([, message]) => message === 'desktop envelope seq gap; resyncing session'),
        ).toHaveLength(0);
      } finally {
        warnSpy.mockRestore();
      }

      // 3) Deleting session before gap grace fires must NOT resurrect zombie ui[SID].
      applyEnvelopeBatch((fn) => useChatStore.setState(fn), useChatStore.getState, [
        {
          sessionId: SID,
          ts: 1015,
          lane: 'session',
          producerEpoch: 1,
          seq: 15,
          event: { type: 'text.delta', turnId: 1, text: 'ZOMBIE', messageId: 'msg-ov' },
          ops: [{ op: 'appendText', id: 'msg-ov', text: 'ZOMBIE' }],
        },
      ]);
      useChatStore.setState({ sessions: [], ui: {} } as never);
      vi.advanceTimersByTime(60);
      expect(useChatStore.getState().ui[SID]).toBeUndefined();

      // 4) cleanupSessionRuntime forgets envelope cursor so recreated session accepts seq=1 cleanly,
      //    and single envelope invokes mutateUi only once (atomic lastActivityAt + ops).
      useChatStore.setState({ sessions: [baseSession()], ui: {} } as never);
      cleanupSessionRuntime(SID);
      const mutateSpy = vi.fn();
      const fakeHost: DesktopProjectorHost = {
        mutateUi: mutateSpy,
        removePendingMessage: () => {},
        clearCancelling: () => {},
        isBusyStatus: () => false,
        sessionTurnBusy: () => false,
        stampTurnStart: () => {},
        bumpSessionUpdatedAt: (sessions) => sessions,
        clearActivity: () => {},
        noteActivity: () => {},
        touchHistory: () => {},
        persistDismissMap: () => {},
        towerDismissKey: 'test-dismiss',
        activityTerminalSessions: new Set(),
        activityLatestTurn: new Map(),
        turnErrorRetryInFlight: () => false,
      };
      applyDesktopEnvelopeBatch((fn) => useChatStore.setState(fn), useChatStore.getState, fakeHost, [
        {
          sessionId: SID,
          ts: 2001,
          lane: 'session',
          producerEpoch: 1,
          seq: 1,
          event: { type: 'text.delta', turnId: 1, text: 'fresh', messageId: 'msg-new' },
          ops: [{ op: 'appendText', id: 'msg-new', text: 'fresh' }],
        },
      ]);
      expect(mutateSpy).toHaveBeenCalledTimes(1);

      // 5) Partially overlapping buffered gap intervals [4..6] and [5..8] (cursor at 2, seq 3 lost):
      //    flushGapRecovery must advance runningMaxSeq so [5..8] does NOT duplicate '56'.
      resetDesktopEnvelopeCursorsForTest();
      useChatStore.setState({
        sessions: [baseSession()],
        ui: {
          [SID]: {
            hydrated: false,
            messages: [
              { id: 'msg-po', kind: 'text', role: 'assistant', turnId: 1, text: '', createdAt: 1000 },
            ],
            models: { current: 'm0', available: ['m0'] },
            modes: { current: 'default', available: ['default'], planMode: false },
            commands: [],
            lastActivityAt: 0,
          },
        },
      } as never);
      applyEnvelopeBatch((fn) => useChatStore.setState(fn), useChatStore.getState, [
        {
          sessionId: SID,
          ts: 3001,
          lane: 'session',
          producerEpoch: 1,
          seqStart: 1,
          seq: 2,
          event: { type: 'text.delta', turnId: 1, text: '12', messageId: 'msg-po' },
          ops: [{ op: 'appendText', id: 'msg-po', text: '12' }],
        },
        {
          sessionId: SID,
          ts: 3004,
          lane: 'session',
          producerEpoch: 1,
          seqStart: 4,
          seq: 6,
          event: { type: 'text.delta', turnId: 1, text: '456', messageId: 'msg-po' },
          ops: [{ op: 'appendText', id: 'msg-po', text: '456' }],
        },
        {
          sessionId: SID,
          ts: 3005,
          lane: 'session',
          producerEpoch: 1,
          seqStart: 5,
          seq: 8,
          event: { type: 'text.delta', turnId: 1, text: '5678', messageId: 'msg-po' },
          ops: [{ op: 'appendText', id: 'msg-po', text: '5678' }],
        },
      ]);
      vi.advanceTimersByTime(60);
      expect(readText()).toBe('12456');
    } finally {
      vi.useRealTimers();
    }
  });

  it('merges interleaved multi-session batchable UI envelopes into a single set() call and maintains lightweight planProgress', () => {
    const s1 = 's-batch-1';
    const s2 = 's-batch-2';
    const s3 = 's-batch-3';
    useChatStore.setState({
      sessions: [
        baseSession({ id: s1, status: 'running' }),
        baseSession({ id: s2, status: 'running' }),
        baseSession({ id: s3, status: 'running' }),
      ],
      ui: {
        [s1]: {
          hydrated: false,
          messages: [{ kind: 'text', id: 'm1', turnId: 1, text: 'A', streaming: true, createdAt: 1 }],
          models: { current: 'm0', available: [] },
          modes: { current: 'default', available: [], planMode: false },
          commands: [],
        },
        [s2]: {
          hydrated: false,
          messages: [{ kind: 'text', id: 'm2', turnId: 1, text: 'B', streaming: true, createdAt: 1 }],
          models: { current: 'm0', available: [] },
          modes: { current: 'default', available: [], planMode: false },
          commands: [],
        },
      },
    } as never);

    let setCalls = 0;
    const countedSet: typeof useChatStore.setState = ((partial: unknown, replace?: unknown) => {
      setCalls += 1;
      return useChatStore.setState(partial as never, replace as never);
    }) as typeof useChatStore.setState;

    applyEnvelopeBatch(countedSet, useChatStore.getState, [
      {
        sessionId: s1,
        ts: 1,
        event: { type: 'text.delta', turnId: 1, text: '1' },
        ops: [{ op: 'appendText', id: 'm1', text: '1' }],
      },
      {
        sessionId: s2,
        ts: 2,
        event: { type: 'text.delta', turnId: 1, text: '2' },
        ops: [{ op: 'appendText', id: 'm2', text: '2' }],
      },
      {
        sessionId: s1,
        ts: 3,
        event: { type: 'text.delta', turnId: 1, text: '3' },
        ops: [{ op: 'appendText', id: 'm1', text: '3' }],
      },
      {
        sessionId: s3,
        ts: 4,
        event: {
          type: 'plan.update',
          turnId: 1,
          entries: [
            { content: 'a', status: 'completed' },
            { content: 'b', status: 'in_progress' },
          ],
        },
      },
      {
        sessionId: s2,
        ts: 5,
        event: { type: 'text.delta', turnId: 1, text: '4' },
        ops: [{ op: 'appendText', id: 'm2', text: '4' }],
      },
    ]);

    expect(setCalls).toBe(1);
    const st = useChatStore.getState();
    expect((st.ui[s1]?.messages[0] as { text: string }).text).toBe('A13');
    expect((st.ui[s2]?.messages[0] as { text: string }).text).toBe('B24');
    expect(st.ui[s3]?.planProgress).toEqual({ done: 1, total: 2 });
  });
});
