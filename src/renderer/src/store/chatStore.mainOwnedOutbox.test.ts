// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { QueuedMessage, SessionMeta } from '@shared/types';
import type { OutboxMutationResult } from '@shared/ipc';

import { applyEnvelope, resetQueueDispatchForTest, useChatStore } from './chatStore';
import { useTrustStore } from './trustStore';

const SID = 's-main-outbox';

const session = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: SID,
  engine: 'codex',
  title: SID,
  cwd: '/ws',
  chatMode: 'work',
  modelId: 'gpt-5',
  permissionMode: 'default',
  planMode: false,
  status: 'running',
  capabilities: { goal: false, steer: true, steerCancel: true, fork: false, compact: false },
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...over,
});

let snapshotListener: ((sessionId: string, items: QueuedMessage[]) => void) | undefined;
let outboxEnqueue: Mock;
let outboxRemove: Mock;
let outboxMove: Mock;
let outboxSteer: Mock;
let outboxCancelSteer: Mock;
let outboxSave: Mock;
let remoteQueueSync: Mock;
let remoteQueueConsumed: Mock;
let sessionPrompt: Mock;

beforeEach(() => {
  resetQueueDispatchForTest();
  useTrustStore.setState({ pendingTrust: null });
  snapshotListener = undefined;

  outboxEnqueue = vi.fn().mockImplementation(async (req: { sessionId: string; id?: string; text: string }) => ({
    sessionId: req.sessionId,
    items: [{ id: req.id ?? 'q1', text: req.text }],
  } satisfies OutboxMutationResult));
  outboxRemove = vi.fn().mockResolvedValue({ sessionId: SID, items: [] } satisfies OutboxMutationResult);
  outboxMove = vi.fn().mockResolvedValue({ sessionId: SID, items: [] } satisfies OutboxMutationResult);
  outboxSteer = vi.fn().mockResolvedValue({
    sessionId: SID,
    items: [{ id: 'q1', text: 'hello', steering: true, steerAcked: true }],
    outcome: 'steered',
  } satisfies OutboxMutationResult);
  outboxCancelSteer = vi.fn().mockResolvedValue({
    sessionId: SID,
    items: [{ id: 'q1', text: 'hello' }],
    cancelResult: 'cancelled',
  } satisfies OutboxMutationResult);
  outboxSave = vi.fn().mockResolvedValue(undefined);
  remoteQueueSync = vi.fn();
  remoteQueueConsumed = vi.fn();
  sessionPrompt = vi.fn().mockResolvedValue({ delivered: true });

  const apiBase: Record<string, unknown> = {
    mainOwnedOutbox: true,
    sessionList: vi.fn().mockResolvedValue([session()]),
    settingsGet: vi.fn().mockResolvedValue({
      language: 'zh',
      theme: 'light',
      browserUse: { enabled: false },
      computerUse: false,
    }),
    outboxLoad: vi.fn().mockResolvedValue({ [SID]: [{ id: 'init-1', text: 'persisted' }] }),
    outboxSave,
    outboxEnqueue,
    outboxRemove,
    outboxMove,
    outboxSteer,
    outboxCancelSteer,
    onOutboxSnapshot: vi.fn((cb: (sessionId: string, items: QueuedMessage[]) => void) => {
      snapshotListener = cb;
      return () => {
        if (snapshotListener === cb) snapshotListener = undefined;
      };
    }),
    onEngineEvent: vi.fn(() => () => undefined),
    onSessionActivate: vi.fn(() => () => undefined),
    onSessionMetasChanged: vi.fn(() => () => undefined),
    onWorktreePendingChanged: vi.fn(() => () => undefined),
    onDeviceMetrics: vi.fn(() => () => undefined),
    onAntigravityWarmupUpdated: vi.fn(() => () => undefined),
    remoteQueueSync,
    remoteQueueConsumed,
    sessionPrompt,
    worktreePendingList: vi.fn().mockResolvedValue([]),
    openersDetect: vi.fn().mockResolvedValue({}),
    ompCatalog: vi.fn().mockResolvedValue(null),
    engineConfigsGet: vi.fn().mockResolvedValue({}),
    trustConfirm: vi.fn().mockResolvedValue({}),
  };

  window.cyberslots = new Proxy(apiBase, {
    get(target, prop) {
      if (typeof prop !== 'string') return undefined;
      if (prop in target) return target[prop];
      return prop.startsWith('on') ? () => () => undefined : async () => undefined;
    },
  }) as unknown as typeof window.cyberslots;

  useChatStore.setState({ sessions: [session()], queues: {}, sending: {}, dispatching: {}, undoing: {}, ui: {} });
});

afterEach(() => {
  resetQueueDispatchForTest();
  vi.useRealTimers();
});

describe('chatStore mainOwnedOutbox bridge', () => {
  it('hydrates outboxLoad on init, binds onOutboxSnapshot, and skips renderer remoteQueueSync', async () => {
    await useChatStore.getState().init();

    expect(useChatStore.getState().queues[SID]?.[0]).toMatchObject({ id: 'init-1', text: 'persisted' });
    expect(remoteQueueSync).not.toHaveBeenCalled();
    expect(snapshotListener).toBeTypeOf('function');

    // Main pushes headless snapshot update (e.g. cron / remote) -> renderer mirrors it directly.
    snapshotListener?.(SID, [
      { id: 'init-1', text: 'persisted' },
      { id: 'cron-1', text: 'from main', source: 'cron', cronTaskName: 'nightly' },
    ]);
    expect(useChatStore.getState().queues[SID]).toHaveLength(2);

    snapshotListener?.(SID, []);
    expect(useChatStore.getState().queues[SID]).toBeUndefined();
  });

  it('delegates enqueue/remove/move/steer/cancelSteer to Main outbox IPC and never calls outboxSave or renderer dispatch', async () => {
    await useChatStore.getState().init();
    snapshotListener?.(SID, []);

    useChatStore.getState().enqueueTo(SID, 'queued msg');
    expect(outboxEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SID, text: 'queued msg' }),
    );
    expect(outboxSave).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(useChatStore.getState().queues[SID]).toHaveLength(1));
    const qid = useChatStore.getState().queues[SID]![0]!.id;

    const steerOutcome = await useChatStore.getState().steerQueued(SID, qid);
    expect(steerOutcome).toBe('steering');
    expect(outboxSteer).toHaveBeenCalledWith(SID, qid);
    expect(useChatStore.getState().queues[SID]?.[0]?.steering).toBe(true);

    const cancelOutcome = await useChatStore.getState().cancelSteer(SID, qid);
    expect(cancelOutcome).toBe('cancelled');
    expect(outboxCancelSteer).toHaveBeenCalledWith(SID, qid);
    expect(useChatStore.getState().queues[SID]?.[0]?.steering).toBeUndefined();

    // Multi-item drag reorder passes target index directly to outboxMove.
    snapshotListener?.(SID, [
      { id: 'a', text: 'A' },
      { id: 'b', text: 'B' },
      { id: 'c', text: 'C' },
    ]);
    outboxMove.mockResolvedValueOnce({
      sessionId: SID,
      items: [
        { id: 'c', text: 'C' },
        { id: 'a', text: 'A' },
        { id: 'b', text: 'B' },
      ],
    });
    useChatStore.getState().moveQueued(SID, 2, 0);
    expect(outboxMove).toHaveBeenCalledWith(SID, 'c', 0);

    useChatStore.getState().removeQueued(SID, 'b');
    expect(outboxRemove).toHaveBeenCalledWith(SID, 'b');
  });

  it('maps idle dispatch and rejected fallbackToQueue outcomes and requests trust on UNTRUSTED_WORKSPACE', async () => {
    useChatStore.setState({ queues: { [SID]: [{ id: 'q1', text: 'hi' }] } });

    outboxSteer.mockResolvedValueOnce({
      sessionId: SID,
      items: [],
      outcome: 'dispatched',
    });
    await expect(useChatStore.getState().steerQueued(SID, 'q1')).resolves.toBe('sent');

    useChatStore.setState({ queues: { [SID]: [{ id: 'q2', text: 'fallback' }] } });
    outboxSteer.mockResolvedValueOnce({
      sessionId: SID,
      items: [{ id: 'q2', text: 'fallback' }],
      outcome: 'rejected',
      fallbackToQueue: 'moved',
    });
    await expect(useChatStore.getState().steerQueued(SID, 'q2')).resolves.toBe('moved');

    outboxSteer.mockResolvedValueOnce({
      sessionId: SID,
      items: [{ id: 'q2', text: 'fallback' }],
      outcome: 'rejected',
      error: 'UNTRUSTED_WORKSPACE',
    });
    await expect(useChatStore.getState().steerQueued(SID, 'q2')).resolves.toBe('none');
    expect(useTrustStore.getState().pendingTrust).toMatchObject({ engine: 'codex', cwd: '/ws' });
  });

  it('ignores renderer queue event handlers (cron.enqueue, remote.*, turn.ended auto-dispatch) when Main owns outbox', () => {
    const set = useChatStore.setState.bind(useChatStore);
    const get = useChatStore.getState.bind(useChatStore);

    useChatStore.setState({
      sessions: [session({ status: 'idle' })],
      queues: { [SID]: [{ id: 'q1', text: 'main-managed' }] },
    });

    applyEnvelope(set, get, {
      sessionId: SID,
      ts: 1,
      event: { type: 'cron.enqueue', text: 'cron-dup', taskName: 't1' },
    });
    applyEnvelope(set, get, {
      sessionId: SID,
      ts: 2,
      event: { type: 'remote.enqueue', text: 'remote-dup', clientId: 'r1' },
    });
    applyEnvelope(set, get, {
      sessionId: SID,
      ts: 3,
      event: { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
    });

    expect(useChatStore.getState().queues[SID]).toEqual([{ id: 'q1', text: 'main-managed' }]);
    expect(sessionPrompt).not.toHaveBeenCalled();
    expect(remoteQueueConsumed).not.toHaveBeenCalled();
  });
});
