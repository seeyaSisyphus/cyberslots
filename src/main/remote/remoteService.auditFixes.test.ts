/**
 * B6 & F3(服务端游标) 对抗审计回归测试：
 *  1) B6: 非删除路径的 `dropSession(sid)`（如长时间闲置回收进程）保留 `queueMirror`，
 *     仅 `dropSession(sid, { deleted: true })` 真正删除队列镜像；
 *  2) F3 server: `usage.update` 递增 `runtimeSeq`，且 `sessionGetRuntime` 返回匹配的
 *     `{ producerEpoch, runtimeSeq }` 游标供移动端防乱序覆盖。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => '/tmp/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';
import { sessionGetRuntime, type RpcSessionReadHost } from './rpcSessionReadHandlers';

function makeMeta(id: string): SessionMeta {
  return {
    id,
    engine: 'claude',
    title: 'Session ' + id,
    cwd: '/tmp/ws',
    chatMode: 'chat',
    modelId: 'sonnet',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
  };
}

function makeHarness() {
  const pushed: Array<{ method: string; params: unknown }> = [];
  const meta = makeMeta('s1');
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({
        remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
      }),
      set: () => ({
        remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
      }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [meta],
      getMessages: () => [],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: { markReadForRequest: vi.fn() } as unknown as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  (svc as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    pushed.push({ method, params });
  };
  return { svc, pushed, deps };
}

describe('RemoteService B6 & F3(服务端游标) 回归', () => {
  it('B6: 非删除态 dropSession 保留 queueMirror；deleted=true 时才清理', () => {
    const { svc } = makeHarness();
    svc.handleQueuesSync([{ sessionId: 's1', items: [{ id: 'q1', text: 'keep-me' }] }]);
    expect(svc.getQueuedSnapshot('s1')).toHaveLength(1);

    // 进程回收 / 关闭等非删除销毁：queueMirror 不得丢失
    svc.dropSession('s1');
    expect(svc.getQueuedSnapshot('s1').map((x) => x.id)).toEqual(['q1']);

    // 真正删除会话时清理镜像
    svc.dropSession('s1', { deleted: true });
    expect(svc.getQueuedSnapshot('s1')).toEqual([]);
  });

  it('F3 server: usage.update 推送递增 runtimeSeq，且 sessionGetRuntime 回传同一游标', async () => {
    const { svc, pushed, deps } = makeHarness();

    svc.ingestEngineEvents([
      {
        sessionId: 's1',
        ts: Date.now(),
        event: { type: 'usage.update', used: 420, size: 1000 },
      } satisfies EngineEventEnvelope,
    ]);

    const usagePush = pushed.find((p) => p.method === 'usage.update')?.params as
      | { producerEpoch?: number; runtimeSeq?: number; used?: number }
      | undefined;
    expect(usagePush).toBeDefined();
    expect(typeof usagePush?.producerEpoch).toBe('number');
    expect(typeof usagePush?.runtimeSeq).toBe('number');

    const rpcHost: RpcSessionReadHost = {
      deps: { ...deps, service: svc } as unknown as RpcSessionReadHost['deps'],
      digestCache: new Map(),
      compactingSessions: new Set(),
      hydrateEngineCatalog: vi.fn(async () => undefined),
    };
    const view = (await sessionGetRuntime(rpcHost, { sessionId: 's1' })) as {
      producerEpoch?: number;
      runtimeSeq?: number;
    };
    expect(view.producerEpoch).toBe(usagePush?.producerEpoch);
    expect(view.runtimeSeq).toBe(usagePush?.runtimeSeq);
  });
});
