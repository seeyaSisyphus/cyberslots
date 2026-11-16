import { describe, expect, it } from 'vitest';
import type { EngineEvent, KimiCatalogModel } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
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
  const acks: Array<{ id: string; code: number | undefined }> = [];
  const terminated: boolean[] = [];
  let genChanges = 0;
  let sendSubCalls = 0;
  let catalogEntries: KimiCatalogModel[] = [];

  const host: KapWsClientHost = {
    ingest: (frame) => kernel.ingest(frame),
    audit: (kind) => audits.push(kind),
    getServerHost: () => ({
      ensure: async () => ({
        origin: 'http://127.0.0.1:9999',
        token: 'tok',
        gen: 1,
      }),
      fetchServerMeta: async () => ({
        serverVersion: opts?.serverVersion ?? '2.5.0',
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
    onAck: (_payload, id, code) => acks.push({ id, code }),
    resetSubscriptions: () => undefined,
    sendSubscriptions: () => {
      sendSubCalls += 1;
    },
    onInteractionFrame: () => undefined,
    onTranscriptReset: () => undefined,
    onTranscriptOps: () => undefined,
    onTaskFrame: (m) => taskFrames.push(m),
    onTaskListFrame: (m) => taskListFrames.push(m),
    onWorkChanged: () => undefined,
    onUsageFrame: () => undefined,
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
    acks,
    terminated,
    getGenChanges: () => genChanges,
    getSendSubCalls: () => sendSubCalls,
    getSocket: () => createdSocket,
  };
}

describe('KapWsClient', () => {
  it('refreshWireProfile 识别合法 2.5.0 server 并拒绝旧版本', async () => {
    const okHarness = createWsHarness({ serverVersion: '2.5.1' });
    await expect(
      okHarness.client.refreshWireProfile({ origin: 'http://127.0.0.1:9', token: 't', gen: 1 }, 'start'),
    ).resolves.toBe(false);
    // server_hello 未到前 transport 为 unknown，收到 server_hello 后切到 v2
    expect(okHarness.client.wire?.transport).toBe('unknown');
    expect(okHarness.client.wire?.majorMinor).toEqual({ major: 2, minor: 5 });
    okHarness.client.onWsMessage({ type: 'server_hello', payload: { protocol_version: 2 } });
    expect(okHarness.client.wire?.transport).toBe('v2');

    const oldHarness = createWsHarness({ serverVersion: '2.4.0' });
    await expect(
      oldHarness.client.refreshWireProfile({ origin: 'http://127.0.0.1:9', token: 't', gen: 1 }, 'start'),
    ).rejects.toThrow(/2\.5\.0/);
  });

  it('onWsMessage 分发 task / task.list / ack / ping 及匹配会话的全局归档终态', () => {
    const h = createWsHarness();
    const sock = new FakeWsSocket();
    h.client.ws = sock;

    h.client.onWsMessage({ type: 'ping', payload: { ts: 123 } });
    expect(sock.sent).toEqual([{ type: 'pong', payload: { ts: 123 } }]);

    h.client.onWsMessage({ type: 'task', task_id: 't1' });
    h.client.onWsMessage({ type: 'task.list', tasks: [] });
    h.client.onWsMessage({ type: 'ack', id: 'sub-1', code: 0, payload: {} });
    expect(h.taskFrames).toHaveLength(1);
    expect(h.taskListFrames).toHaveLength(1);
    expect(h.acks).toEqual([{ id: 'sub-1', code: 0 }]);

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

  it('connectWs 完成 client_hello/server_hello 握手且 recoverColdSubscription 超过 2 次后终止会话', async () => {
    const h = createWsHarness();
    await h.client.refreshWireProfile({ origin: 'http://127.0.0.1:9', token: 't', gen: 1 }, 'start');
    h.client.server = { origin: 'http://127.0.0.1:9', token: 't', gen: 1 };

    const connecting = h.client.connectWs();
    const sock = h.getSocket()!;
    sock.emitFrame('open');
    expect(sock.sent[0]?.type).toBe('client_hello');
    sock.emitFrame('message', JSON.stringify({ type: 'server_hello', payload: { protocol_version: 2 } }));
    await connecting;
    expect(h.getSendSubCalls()).toBe(1);

    await h.client.recoverColdSubscription();
    await h.client.recoverColdSubscription();
    await h.client.recoverColdSubscription();
    expect(h.audits).toContain('v2-session-not-found');
    expect(h.events.some((e) => e.type === 'error')).toBe(true);
    expect(h.terminated).toEqual([false]);
  });
});
