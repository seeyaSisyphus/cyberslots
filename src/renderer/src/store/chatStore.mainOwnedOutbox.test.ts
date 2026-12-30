// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { QueuedMessage, SessionMeta } from '@shared/types';
import type { OutboxMutationResult } from '@shared/ipc';

import { OutboxIpcTestDouble } from '../../../../test/helpers/outboxIpcTestDouble';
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

let dbl: OutboxIpcTestDouble;
let sessionPrompt: Mock;

beforeEach(() => {
  resetQueueDispatchForTest();
  useTrustStore.setState({ pendingTrust: null });
  sessionPrompt = vi.fn().mockResolvedValue({ delivered: true });

  dbl = new OutboxIpcTestDouble({
    readSessionGate: (sessionId) => {
      const m = useChatStore.getState().sessions.find((s) => s.id === sessionId);
      if (!m) return { exists: false };
      return { exists: true, status: m.status, archived: m.archived === true };
    },
  });
  dbl.seed(SID, [{ id: 'init-1', text: 'persisted' }]);
  dbl.installOnWindow({
    sessionList: vi.fn().mockResolvedValue([session()]),
    settingsGet: vi.fn().mockResolvedValue({
      language: 'zh',
      theme: 'light',
      browserUse: { enabled: false },
      computerUse: false,
    }),
    sessionPrompt,
    worktreePendingList: vi.fn().mockResolvedValue([]),
    openersDetect: vi.fn().mockResolvedValue({}),
    ompCatalog: vi.fn().mockResolvedValue(null),
    engineConfigsGet: vi.fn().mockResolvedValue({}),
    trustConfirm: vi.fn().mockResolvedValue({}),
  });

  useChatStore.setState({ sessions: [session()], queues: {}, sending: {}, dispatching: {}, undoing: {}, ui: {} });
});

afterEach(() => {
  dbl.dispose();
  resetQueueDispatchForTest();
  vi.useRealTimers();
});

describe('chatStore mainOwnedOutbox bridge', () => {
  it('hydrates outboxLoad on init, binds onOutboxSnapshot, and skips renderer remoteQueueSync', async () => {
    await useChatStore.getState().init();

    expect(useChatStore.getState().queues[SID]?.[0]).toMatchObject({ id: 'init-1', text: 'persisted' });
    expect(dbl.api.remoteQueueSync).not.toHaveBeenCalled();

    // Main pushes headless snapshot update (e.g. cron / remote) -> renderer mirrors it directly.
    dbl.pushSnapshot(SID, [
      { id: 'init-1', text: 'persisted' },
      { id: 'cron-1', text: 'from main', source: 'cron', cronTaskName: 'nightly' },
    ] satisfies QueuedMessage[]);
    expect(useChatStore.getState().queues[SID]).toHaveLength(2);

    dbl.pushSnapshot(SID, []);
    expect(useChatStore.getState().queues[SID]).toBeUndefined();
  });

  it('delegates enqueue/remove/move/steer/cancelSteer to Main outbox IPC and never calls outboxSave or renderer dispatch', async () => {
    await useChatStore.getState().init();
    dbl.pushSnapshot(SID, []);

    void useChatStore.getState().enqueueTo(SID, 'queued msg');
    expect(dbl.api.outboxEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: SID, text: 'queued msg' }),
    );
    expect(dbl.api.outboxSave).not.toHaveBeenCalled();

    await vi.waitFor(() => expect(useChatStore.getState().queues[SID]).toHaveLength(1));
    const qid = useChatStore.getState().queues[SID]![0]!.id;

    const steerOutcome = await useChatStore.getState().steerQueued(SID, qid);
    expect(steerOutcome).toBe('steering');
    expect(dbl.api.outboxSteer).toHaveBeenCalledWith(SID, qid);
    expect(useChatStore.getState().queues[SID]?.[0]?.steering).toBe(true);

    const cancelOutcome = await useChatStore.getState().cancelSteer(SID, qid);
    expect(cancelOutcome).toBe('cancelled');
    expect(dbl.api.outboxCancelSteer).toHaveBeenCalledWith(SID, qid);
    expect(useChatStore.getState().queues[SID]?.[0]?.steering).toBeUndefined();

    // Multi-item drag reorder passes target index directly to outboxMove.
    dbl.pushSnapshot(SID, [
      { id: 'a', text: 'A' },
      { id: 'b', text: 'B' },
      { id: 'c', text: 'C' },
    ]);
    useChatStore.getState().moveQueued(SID, 2, 0);
    expect(dbl.api.outboxMove).toHaveBeenCalledWith(SID, 'c', 0);
    await vi.waitFor(() => expect(useChatStore.getState().queues[SID]?.map((q) => q.id)).toEqual(['c', 'a', 'b']));

    useChatStore.getState().removeQueued(SID, 'b');
    expect(dbl.api.outboxRemove).toHaveBeenCalledWith(SID, 'b');
    await vi.waitFor(() => expect(useChatStore.getState().queues[SID]?.map((q) => q.id)).toEqual(['c', 'a']));
  });

  it('maps idle dispatch and rejected fallbackToQueue outcomes and requests trust on UNTRUSTED_WORKSPACE', async () => {
    useChatStore.setState({ sessions: [session({ status: 'idle' })], queues: { [SID]: [{ id: 'q1', text: 'hi' }] } });
    dbl.seed(SID, [{ id: 'q1', text: 'hi' }]);

    await expect(useChatStore.getState().steerQueued(SID, 'q1')).resolves.toBe('sent');
    expect(dbl.promptMock).toHaveBeenCalledTimes(1);

    useChatStore.setState({
      sessions: [session({ status: 'running' })],
      queues: { [SID]: [{ id: 'q1', text: 'first' }, { id: 'q2', text: 'fallback' }] },
    });
    dbl.seed(SID, [{ id: 'q1', text: 'first' }, { id: 'q2', text: 'fallback' }]);
    dbl.steerMock.mockResolvedValueOnce(false);
    await expect(useChatStore.getState().steerQueued(SID, 'q2')).resolves.toBe('moved');

    dbl.api.outboxSteer.mockResolvedValueOnce({
      sessionId: SID,
      items: [{ id: 'q2', text: 'fallback' }],
      outcome: 'rejected',
      error: 'UNTRUSTED_WORKSPACE',
    } satisfies OutboxMutationResult);
    await expect(useChatStore.getState().steerQueued(SID, 'q2')).resolves.toBe('none');
    expect(useTrustStore.getState().pendingTrust).toMatchObject({ engine: 'codex', cwd: '/ws' });

    // 自定义 ACP 多目录次根 + IPC 包装错误：弹出真实次根与 profileId
    useChatStore.setState({
      sessions: [session({ engine: 'acp', customAcpEngineId: 'mcode', cwd: '/ws-1', workspaceRoots: ['/ws-1', '/ws-2'] })],
      queues: { [SID]: [{ id: 'q3', text: 'acp-msg' }] },
    });
    dbl.api.outboxSteer.mockResolvedValueOnce({
      sessionId: SID,
      items: [{ id: 'q3', text: 'acp-msg' }],
      outcome: 'rejected',
      error: "Error invoking remote method 'outbox:steer': UntrustedWorkspaceError: UNTRUSTED_WORKSPACE: acp: mcode: /ws-2",
    } satisfies OutboxMutationResult);
    await expect(useChatStore.getState().steerQueued(SID, 'q3')).resolves.toBe('none');
    expect(useTrustStore.getState().pendingTrust).toMatchObject({
      engine: 'acp',
      profileId: 'mcode',
      cwd: '/ws-2',
    });

    // 自定义 ACP 纯聊天无正文路径兜底：归一为 <chat-only> 并保留 profileId
    useChatStore.setState({
      sessions: [session({ engine: 'acp', customAcpEngineId: 'mcode', chatMode: 'chat', cwd: '/tmp/scratch-chat/s1' })],
      queues: { [SID]: [{ id: 'q4', text: 'chat-msg' }] },
    });
    dbl.api.outboxSteer.mockResolvedValueOnce({
      sessionId: SID,
      items: [{ id: 'q4', text: 'chat-msg' }],
      outcome: 'rejected',
      error: 'UNTRUSTED_WORKSPACE',
    } satisfies OutboxMutationResult);
    await expect(useChatStore.getState().steerQueued(SID, 'q4')).resolves.toBe('none');
    expect(useTrustStore.getState().pendingTrust).toMatchObject({
      engine: 'acp',
      profileId: 'mcode',
      cwd: '<chat-only>',
    });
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
    expect(dbl.api.remoteQueueConsumed).not.toHaveBeenCalled();
  });
});
