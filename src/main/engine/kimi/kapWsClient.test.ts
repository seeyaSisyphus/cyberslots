import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent, KimiCatalogModel } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import type { ConversationWsFrame, KapControlResponseFrame, KapFeedFrame } from './kapTranscriptTypes';
import { KAP_GLOBAL_SESSION_ID, KapWsClient, type KapWsClientHost } from './kapWsClient';
import type { KimiWireSocket } from './wireSocket';

type Json = Record<string, unknown>;

class FakeWsSocket implements KimiWireSocket {
  readyState = 1;
  readonly sent: Json[] = [];
  closed = false;
  private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();

  on(event: string, listener: (...args: unknown[]) => void): unknown {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Json);
  }

  close(): void {
    this.closed = true;
  }

  emitFrame(event: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(event) ?? []) fn(...args);
  }
}

function createWsHarness(opts?: {
  serverVersion?: string;
  serverId?: string;
  api?: (method: string, path: string) => Promise<Json>;
}) {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'kap-ws-test',
    engine: 'kimi',
    emit: (e) => events.push(e),
  });
  const audits: string[] = [];
  const taskFrames: Json[] = [];
  const taskListFrames: Json[] = [];
  const convFrames: ConversationWsFrame[] = [];
  const feedFrames: KapFeedFrame[] = [];
  const responses: Array<{ id: string; code: number }> = [];
  const terminated: boolean[] = [];
  let genChanges = 0;
  let sendSubCalls = 0;
  let catalogEntries: KimiCatalogModel[] = [];

  const host: KapWsClientHost = {
    emitFrame: (frame) => kernel.applyIntent(frame),
    audit: (kind) => audits.push(kind),
    getServerHost: () => ({
      ensure: async () => ({
        origin: 'http://127.0.0.1:9999',
        token: 'tok',
        gen: 1,
      }),
      fetchServerMeta: async () => ({
        serverVersion: opts?.serverVersion ?? '2.7.2',
        serverId: opts?.serverId ?? 'srv-1',
        startedAt: '2026-10-01T00:00:00Z',
        capabilities: {},
        fetchedAt: Date.now(),
      }),
    }),
    getSessionId: () => 'sess-1',
    isDisposed: () => false,
    api: opts?.api ?? (async () => ({})),
    feedWatchdog: () => undefined,
    onControlResponse: (msg: KapControlResponseFrame) =>
      responses.push({ id: msg.request_id, code: msg.code }),
    resetSubscriptions: () => undefined,
    sendSubscriptions: () => {
      sendSubCalls += 1;
    },
    onInteractionFrame: () => undefined,
    onConversationFrame: (msg) => convFrames.push(msg),
    onAgentFeedFrame: (msg) => feedFrames.push(msg),
    onTaskFrame: (m) => taskFrames.push(m),
    onTaskListFrame: (m) => taskListFrames.push(m),
    onWorkChanged: () => undefined,
    onContextFrame: () => undefined,
    onSessionTerminated: (archived) => terminated.push(archived),
    onGenerationChanged: () => {
      genChanges += 1;
    },
    onWsClosed: () => undefined,
    refreshCatalog: async () => {
      catalogEntries = [{ model: 'kimi-k2', displayName: 'Kimi K2' }];
    },
    refreshSkills: async () => undefined,
    refreshStatus: async () => undefined,
    reconcileActivePrompt: async () => undefined,
    getCurModel: () => 'kimi-k2',
    getCatalogEntries: () => catalogEntries,
    emitModels: (current) => events.push({ type: 'models.update', current, available: ['kimi-k2'] }),
  };

  let createdSocket: FakeWsSocket | undefined;
  const client = new KapWsClient(
    host,
    () => {
      createdSocket = new FakeWsSocket();
      return createdSocket;
    },
    { onTick: () => undefined },
  );

  return {
    client,
    events,
    audits,
    taskFrames,
    taskListFrames,
    convFrames,
    feedFrames,
    responses,
    terminated,
    getGenChanges: () => genChanges,
    getSendSubCalls: () => sendSubCalls,
    getSocket: () => createdSocket,
  };
}

describe('KapWsClient (Conversation v1)', () => {
  it('refreshWireProfile 识别 2.7.2+ server 并拒绝低于 2.7.2 的旧版本', async () => {
    const okHarness = createWsHarness({ serverVersion: '2.7.2' });
    await expect(
      okHarness.client.refreshWireProfile({ origin: 'http://127.0.0.1:9', token: 't', gen: 1 }, 'start'),
    ).resolves.toBe(false);
    expect(okHarness.client.wire?.transport).toBe('v1');
    expect(okHarness.client.wire?.majorMinor).toEqual({ major: 2, minor: 7 });

    const oldHarness = createWsHarness({ serverVersion: '2.5.2' });
    await expect(
      oldHarness.client.refreshWireProfile({ origin: 'http://127.0.0.1:9', token: 't', gen: 1 }, 'start'),
    ).rejects.toThrow(/2\.7\.2/);
  });

  it('onWsMessage 分发 conversation / feed / task / task.list / response / 裸 pong 及匹配会话的全局归档终态', () => {
    const h = createWsHarness();
    const sock = new FakeWsSocket();
    h.client.ws = sock;

    h.client.onWsMessage({ type: 'ping' });
    expect(sock.sent).toEqual([{ type: 'pong' }]);

    h.client.onWsMessage({ type: 'task', task_id: 't1' });
    h.client.onWsMessage({ type: 'task.list', tasks: [] });
    h.client.onWsMessage({ type: 'response', request_id: 'sub-1', code: 0 });
    h.client.onWsMessage({
      type: 'turns',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-16T00:00:00Z',
      turns: [],
      has_more: false,
    });
    h.client.onWsMessage({
      type: 'agent',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: '2026-11-16T00:00:00Z',
      status: 'idle',
      compacting: false,
      plan_mode: false,
      swarm_mode: false,
      tower_mode: false,
    });

    expect(h.taskFrames).toHaveLength(1);
    expect(h.taskListFrames).toHaveLength(1);
    expect(h.responses).toEqual([{ id: 'sub-1', code: 0 }]);
    expect(h.convFrames).toHaveLength(1);
    expect(h.feedFrames).toHaveLength(1);

    // 不匹配的全局归档不触发终止；匹配的触发
    h.client.onWsMessage({
      type: 'event.session.archived',
      session_id: KAP_GLOBAL_SESSION_ID,
      payload: { sessionId: 'other' },
    });
    expect(h.terminated).toEqual([]);
    h.client.onWsMessage({
      type: 'event.session.archived',
      session_id: KAP_GLOBAL_SESSION_ID,
      payload: { sessionId: 'sess-1' },
    });
    expect(h.terminated).toEqual([true]);
  });

  it('connectWs open 直接发送订阅并于 response 收敛；遇到 40930 或 server_hello 拒连；recoverColdSubscription 超 2 次终止', async () => {
    const h = createWsHarness();
    await h.client.refreshWireProfile({ origin: 'http://127.0.0.1:9', token: 't', gen: 1 }, 'start');
    h.client.server = { origin: 'http://127.0.0.1:9', token: 't', gen: 1 };

    const connecting = h.client.connectWs();
    const sock = h.getSocket()!;
    sock.emitFrame('open');
    expect(h.getSendSubCalls()).toBe(1);
    sock.emitFrame('message', JSON.stringify({ type: 'response', request_id: 'sub-1', code: 0 }));
    await connecting;

    await h.client.recoverColdSubscription();
    await h.client.recoverColdSubscription();
    await h.client.recoverColdSubscription();
    expect(h.audits).toContain('v1-session-not-found');
    expect(h.events.some((e) => e.type === 'error')).toBe(true);
    expect(h.terminated).toEqual([false]);

    // 40930 → 拒绝旧服务端
    const legacyHarness = createWsHarness();
    legacyHarness.client.server = { origin: 'http://127.0.0.1:9', token: 't', gen: 1 };
    const legConnecting = legacyHarness.client.connectWs();
    const legSock = legacyHarness.getSocket()!;
    legSock.emitFrame('open');
    legSock.emitFrame('message', JSON.stringify({ type: 'response', request_id: 'r1', code: 40930 }));
    await expect(legConnecting).rejects.toThrow(/2\.7\.2/);
  });
});

describe('KapWsClient KAP 1.0 全局广播与 context 帧', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function makeKap10WsClient() {
    const calls: string[] = [];
    const usageFrames: Json[] = [];
    const workChanged: Json[] = [];
    const terminated: boolean[] = [];
    const kernel = new TurnLifecycleKernel({
      sessionId: 'kap10-ws-test',
      engine: 'kimi',
      emit: () => undefined,
    });
    const client = new KapWsClient(
      {
        emitFrame: (frame) => kernel.applyIntent(frame),
        audit: () => undefined,
        getServerHost: () => ({
          ensure: async () => ({ origin: 'http://127.0.0.1:9', token: 't', gen: 1 }),
          fetchServerMeta: async () => ({ serverVersion: '2.7.2', capabilities: {}, fetchedAt: Date.now() }),
        }),
        getSessionId: () => 'sess-1',
        isDisposed: () => false,
        api: async () => ({}),
        feedWatchdog: () => undefined,
        onControlResponse: () => undefined,
        resetSubscriptions: () => undefined,
        sendSubscriptions: () => undefined,
        onInteractionFrame: () => undefined,
        onConversationFrame: () => undefined,
        onAgentFeedFrame: () => undefined,
        onTaskFrame: () => undefined,
        onTaskListFrame: () => undefined,
        onWorkChanged: (p) => workChanged.push(p),
        onContextFrame: (frame) => usageFrames.push(frame),
        onSessionTerminated: (archived) => terminated.push(archived),
        onGenerationChanged: () => undefined,
        onWsClosed: () => undefined,
        refreshCatalog: async (force) => {
          calls.push(`catalog:${String(force)}`);
        },
        refreshSkills: async () => {
          calls.push('skills');
        },
        refreshStatus: async () => {
          calls.push('status');
        },
        reconcileActivePrompt: async () => undefined,
        getCurModel: () => 'deepseek/deepseek-flash',
        getCatalogEntries: () => [],
        emitModels: () => undefined,
      },
      () => new FakeWsSocket(),
      { onTick: () => undefined },
    );
    return { client, calls, usageFrames, workChanged, terminated };
  }

  it('context 帧触发 onContextFrame；invalidated(models/plugins) 并存去抖不互盖；config(warnings) 跳过刷新', async () => {
    vi.useFakeTimers();
    const h = makeKap10WsClient();

    h.client.onWsMessage({
      type: 'context',
      session_id: 'sess-1',
      agent_id: 'main',
      context_tokens: 512,
      max_context_tokens: 8192,
    });
    expect(h.usageFrames).toHaveLength(1);

    // invalidated 没有 session_id，且同一窗口内的 models 与 plugins 不能共享同一去抖键。
    h.client.onWsMessage({ type: 'invalidated', kind: 'models' });
    h.client.onWsMessage({ type: 'invalidated', kind: 'plugins' });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(h.calls).toContain('catalog:true');
    expect(h.calls).toContain('skills');
    expect(h.client.globalDialectCensus.snapshot().frames.invalidated?.classification).toBe('handled');

    h.calls.length = 0;
    // config 带 warnings 时仅告警 telemetry，不触发全量刷新
    h.client.onWsMessage({ type: 'config', config: {}, warnings: ['bad config'] });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(h.calls).toEqual([]);

    // config 无 warnings / changedFields 时全量刷新目录、skills 与 status
    h.client.onWsMessage({ type: 'config', config: {} });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(h.calls).toEqual(['catalog:true', 'skills', 'status']);
  });

  it('session 全局帧按 target 隔离、传递 work_changed 并在 archived/deleted 时终止', () => {
    const h = makeKap10WsClient();

    h.client.onWsMessage({
      type: 'session',
      change: 'updated',
      session: { id: 'sess-other', archived: false, pending_interaction: 'approval' },
    });
    expect(h.workChanged).toHaveLength(0);
    expect(h.terminated).toEqual([]);

    h.client.onWsMessage({
      type: 'session',
      change: 'updated',
      session: { id: 'sess-1', archived: false, pending_interaction: 'approval' },
    });
    expect(h.workChanged).toHaveLength(1);
    expect(h.terminated).toEqual([]);

    h.client.onWsMessage({
      type: 'session',
      change: 'archived',
      session: { id: 'sess-1', archived: true },
    });
    expect(h.terminated).toEqual([true]);
  });
});
