/**
 * @vitest-environment jsdom
 *
 * 手机端 RpcClient 的跨端同步通道回归：
 * - `attachRpcSync` / `readRpcSync` 把响应级 sync 元数据挂在 Promise 上供拉取方读取；
 * - `readClientResumeEpoch` 暴露 auth/ping 捕获的宿主 epoch，并在 clear/reset 后失效；
 * - `device.revoked` 必须清 token/deviceId 并通知 onRevoked 监听器；
 * - 业务推送与 auth `replayed` 恢复事件都必须把第 3 个 `sync` 参数原样透传。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteSyncEnvelopeMeta } from '@shared/remoteSync';
import { RpcClient, attachRpcSync, readClientResumeEpoch, readRpcSync } from './client';

class FakeWS {
  static instances: FakeWS[] = [];
  static OPEN = 1;
  readyState = 1;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string) {
    FakeWS.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(String(data));
  }
  close(): void {}
}

interface WireFrame {
  v?: number;
  relay?: boolean;
  rpc?: {
    jsonrpc?: string;
    id?: number;
    method?: string;
    params?: Record<string, unknown>;
    result?: unknown;
    error?: unknown;
    sync?: unknown;
  };
}

const live = (): FakeWS => FakeWS.instances[FakeWS.instances.length - 1]!;
const parse = (raw: string): WireFrame => JSON.parse(raw) as WireFrame;
const frames = (ws: FakeWS): WireFrame[] => ws.sent.map(parse);

function lastFrame(ws: FakeWS, method: string): WireFrame {
  const matches = frames(ws).filter((frame) => frame.rpc?.method === method);
  expect(matches.length, `${method} frame`).toBeGreaterThan(0);
  return matches[matches.length - 1]!;
}

function respond(ws: FakeWS, id: number, result: unknown, sync?: RemoteSyncEnvelopeMeta): void {
  ws.onmessage!({
    data: JSON.stringify({
      v: 1,
      rpc: { jsonrpc: '2.0', id, result, ...(sync ? { sync } : {}) },
    }),
  });
}

function push(ws: FakeWS, method: string, params: unknown, sync?: RemoteSyncEnvelopeMeta): void {
  ws.onmessage!({
    data: JSON.stringify({
      v: 1,
      rpc: { jsonrpc: '2.0', method, params, ...(sync ? { sync } : {}) },
    }),
  });
}

function pushRelay(ws: FakeWS, method: string, params: unknown): void {
  ws.onmessage!({ data: JSON.stringify({ v: 1, relay: true, rpc: { method, params } }) });
}

const clients: RpcClient[] = [];

function makeClient(token = 'device-token-1'): RpcClient {
  const client = new RpcClient();
  client.configure('wss://relay.example.com/ws', 'host-1', token, 'device-1');
  clients.push(client);
  client.connect();
  return client;
}

function sync(over: Partial<RemoteSyncEnvelopeMeta> = {}): RemoteSyncEnvelopeMeta {
  return { lane: 'approvals', producerEpoch: 'epoch-1', revision: 1, key: 's1\nr1', ...over };
}

beforeEach(() => {
  FakeWS.instances = [];
  vi.stubGlobal('WebSocket', FakeWS);
});

afterEach(() => {
  for (const client of clients.splice(0)) client.disconnect();
  vi.unstubAllGlobals();
});

describe('attachRpcSync / readRpcSync', () => {
  it('把 sync 元数据挂到同一 Promise 上；无 sync 时不写、未知 Promise 读 undefined', async () => {
    const promise = Promise.resolve(1);
    expect(readRpcSync(promise)).toBeUndefined();

    const meta = sync({ revision: 7 });
    expect(attachRpcSync(promise, meta)).toBe(promise);
    expect(readRpcSync(promise)).toBe(meta);
    await expect(promise).resolves.toBe(1);

    const withoutSync = Promise.resolve(2);
    expect(attachRpcSync(withoutSync, undefined)).toBe(withoutSync);
    expect(readRpcSync(withoutSync)).toBeUndefined();
    await expect(withoutSync).resolves.toBe(2);

    expect(readRpcSync(Promise.resolve(3))).toBeUndefined();
  });

  it('call 的响应级 sync 也能经 readRpcSync 读取（与 pull 侧同一通道）', async () => {
    const client = makeClient();
    const ws = live();
    const promise = client.call('settings.get');
    const request = lastFrame(ws, 'settings.get');
    const meta = sync({ lane: 'settings', key: '*', revision: 9, authoritative: true });

    respond(ws, request.rpc!.id!, { language: 'zh' }, meta);

    await expect(promise).resolves.toEqual({ language: 'zh' });
    expect(readRpcSync(promise)).toEqual(meta);
  });
});

describe('readClientResumeEpoch', () => {
  it('ping 回包携带 hostEpoch/seq 时捕获 epoch；非法形状不污染，resetResumeCursor 清除', async () => {
    const client = makeClient();
    const ws = live();
    expect(readClientResumeEpoch(client)).toBeUndefined();

    const ping = client.pingOnce();
    respond(ws, lastFrame(ws, 'device.ping').rpc!.id!, { hostEpoch: 'epoch-1', seq: 7 });
    await ping;
    expect(readClientResumeEpoch(client)).toBe('epoch-1');

    const malformed = client.pingOnce();
    respond(ws, lastFrame(ws, 'device.ping').rpc!.id!, { hostEpoch: 'epoch-2', seq: -1 });
    await malformed;
    expect(readClientResumeEpoch(client)).toBe('epoch-1');

    client.resetResumeCursor();
    expect(readClientResumeEpoch(client)).toBeUndefined();
  });
});

describe('device.revoked', () => {
  it('清空 token/deviceId、通知 onRevoked，且不再走业务事件通道；退订后不再通知', () => {
    const client = makeClient();
    const ws = live();
    const revoked = vi.fn();
    const events = vi.fn();
    const off = client.onRevoked(revoked);
    client.onEvent(events);

    push(ws, 'device.revoked', {});
    expect(client.token).toBe('');
    expect(client.deviceId).toBe('');
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(events).not.toHaveBeenCalled();

    off();
    push(ws, 'device.revoked', {});
    expect(revoked).toHaveBeenCalledTimes(1);
  });
});

describe('handleMessage · sync 透传', () => {
  it('实时业务事件把 rpc.sync 作为第 3 个参数转发；无 sync 时为 undefined', () => {
    const client = makeClient();
    const ws = live();
    const events = vi.fn();
    client.onEvent(events);

    const meta = sync({ lane: 'approvals', revision: 4, key: 's1\nr1' });
    push(ws, 'approval.new', { sessionId: 's1', requestId: 'r1' }, meta);
    expect(events).toHaveBeenLastCalledWith(
      'approval.new',
      { sessionId: 's1', requestId: 'r1' },
      meta,
    );

    push(ws, 'session.turnEnded', { sessionId: 's1', turnId: 3 });
    expect(events).toHaveBeenLastCalledWith(
      'session.turnEnded',
      { sessionId: 's1', turnId: 3 },
      undefined,
    );
  });

  it('auth replayed 的恢复事件逐条透传 sync，并更新 resume epoch/ready 状态', async () => {
    const client = makeClient('');
    const ws = live();
    ws.onopen!();
    expect(client.state).toBe('connecting');

    // 先经 ping 捕获可恢复游标。
    const ping = client.pingOnce();
    respond(ws, lastFrame(ws, 'device.ping').rpc!.id!, { hostEpoch: 'epoch-1', seq: 3 });
    await ping;
    expect(readClientResumeEpoch(client)).toBe('epoch-1');

    // 注入允许 1-RTT 恢复的判据，并用 relay 控制帧触发重新 auth。
    client.setCanResume(() => true);
    client.token = 'device-token-1';
    const events = vi.fn();
    const refresh = vi.fn();
    client.onEvent(events);
    client.onRefresh(refresh);

    pushRelay(ws, 'relay.peerConnected', { role: 'host' });
    const authRequest = lastFrame(ws, 'auth');
    expect(authRequest.rpc!.params).toMatchObject({
      token: 'device-token-1',
      type: 'device',
      resume: { hostEpoch: 'epoch-1', seq: 3 },
    });

    const replaySync = sync({
      lane: 'approvals',
      producerEpoch: 'epoch-2',
      revision: 9,
      key: 's1\nr1',
    });
    respond(ws, authRequest.rpc!.id!, {
      ok: true,
      protocolVersion: 1,
      deviceId: 'device-1',
      deviceName: 'Browser',
      hostName: 'host-1',
      appVersion: '1.0.0',
      resume: {
        status: 'replayed',
        hostEpoch: 'epoch-2',
        seq: 5,
        events: [
          {
            method: 'approval.new',
            params: { sessionId: 's1', requestId: 'r1' },
            sync: replaySync,
          },
        ],
      },
    });

    await actMicrotasks();

    expect(readClientResumeEpoch(client)).toBe('epoch-2');
    expect(client.state).toBe('ready');
    expect(events).toHaveBeenCalledWith(
      'approval.new',
      { sessionId: 's1', requestId: 'r1' },
      replaySync,
    );
    // replayed 分支不触发全量刷新。
    expect(refresh).not.toHaveBeenCalled();
  });
});

async function actMicrotasks(): Promise<void> {
  await Promise.resolve();
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await Promise.resolve();
}
