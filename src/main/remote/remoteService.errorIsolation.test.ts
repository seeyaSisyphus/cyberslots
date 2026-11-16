/**
 * Phase 0.3 · RemoteService.ingestEngineEvents 单条错误隔离与 resync 自愈信号验证：
 *  1) 同一批 envelope 中前一条在 ingestEnvelope 内抛错时，仅跳过该条并记 warn，
 *     后续其它会话的 envelope 必须正常投影与推送，不得整批中断；
 *  2) 收到主进程折叠降级标记 `resync: true` 时，立即清本地 runtime 缓存、触发
 *     `session.updated` 与可见会话的 `session.invalidate`。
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
import { log } from '../log/logger';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

function metaOf(id: string): SessionMeta {
  return {
    id,
    engine: 'kimi',
    title: `Session ${id}`,
    cwd: '/tmp/proj',
    chatMode: 'chat',
    modelId: 'kimi-k2',
    permissionMode: 'default',
    planMode: false,
    status: 'running',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
  };
}

function makeService(metas: SessionMeta[]) {
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => metas,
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

  const pushed: Array<{ method: string; params: unknown }> = [];
  (svc as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    pushed.push({ method, params });
  };
  const marked: string[] = [];
  (svc as unknown as { markUpdated: (id: string) => void }).markUpdated = (id) => {
    marked.push(id);
  };
  return { svc, pushed, marked };
}

describe('RemoteService.ingestEngineEvents error isolation', () => {
  it('单条信封在 ingestEnvelope 内抛错时仅记录跳过，同一批后续其他会话信封照常处理', () => {
    const { svc, pushed, marked } = makeService([metaOf('s1'), metaOf('s2')]);

    // 构造一条会在 `background.tasks` 分支读取 `ev.snapshot.tasks` 抛出 TypeError 的损坏信封。
    const badEnv = {
      sessionId: 's1',
      ts: Date.now(),
      event: { type: 'background.tasks', snapshot: null },
    } as unknown as EngineEventEnvelope;
    const goodEnv: EngineEventEnvelope = {
      sessionId: 's2',
      ts: Date.now(),
      event: { type: 'usage.update', used: 1200, size: 8000 },
    };

    expect(() => svc.ingestEngineEvents([badEnv, goodEnv])).not.toThrow();
    expect(log.warn).toHaveBeenCalled();

    const runtimePush = pushed.find(
      (p) => p.method === 'session.runtime' && (p.params as { sessionId: string }).sessionId === 's2',
    );
    expect(runtimePush).toBeDefined();
    expect((runtimePush!.params as { runtime: { usage?: { used: number; size: number } } }).runtime.usage).toEqual({
      used: 1200,
      size: 8000,
    });
    expect(marked).not.toContain('s1');
  });

  it('envelope.resync === true 时触发 runtime 失效、markUpdated 与可见会话的 session.invalidate', () => {
    const { svc, pushed, marked } = makeService([metaOf('s1')]);
    const invSpy = vi.spyOn(svc, 'invalidateRuntime');

    const env: EngineEventEnvelope = {
      sessionId: 's1',
      ts: Date.now(),
      resync: true,
      event: { type: 'text.delta', turnId: 1, text: 'lost' },
    };
    svc.ingestEngineEvents([env]);

    expect(invSpy).toHaveBeenCalledWith('s1');
    expect(marked).toContain('s1');
    expect(pushed).toContainEqual({ method: 'session.invalidate', params: { sessionId: 's1' } });
  });

  it('envelope.resync === true 时不继续推 session.stream 或折叠残缺 runtime，且失败事件不预烧 sequence 游标', () => {
    const { svc, pushed } = makeService([metaOf('s1')]);

    svc.ingestEngineEvents([
      {
        sessionId: 's1',
        ts: Date.now(),
        lane: 'session',
        producerEpoch: 1,
        seq: 1,
        resync: true,
        event: { type: 'text.delta', turnId: 1, text: 'half-baked-delta' },
      },
    ]);
    expect(pushed.some((p) => p.method === 'session.stream')).toBe(false);
    expect(pushed).toContainEqual({ method: 'session.invalidate', params: { sessionId: 's1' } });

    const badSeq2 = {
      sessionId: 's1',
      ts: Date.now(),
      lane: 'session',
      producerEpoch: 1,
      seq: 2,
      event: { type: 'background.tasks', snapshot: null },
    } as unknown as EngineEventEnvelope;
    svc.ingestEngineEvents([badSeq2]);

    // 同一 seq=2 重放正常信封时不得被先前失败的抛错当作 stale 吞掉
    svc.ingestEngineEvents([
      {
        sessionId: 's1',
        ts: Date.now(),
        lane: 'session',
        producerEpoch: 1,
        seq: 2,
        event: { type: 'usage.update', used: 512, size: 4000 },
      },
    ]);
    const usagePush = pushed.find((p) => p.method === 'session.runtime');
    expect(usagePush).toBeDefined();
    expect((usagePush!.params as { runtime: { usage?: { used: number; size: number } } }).runtime.usage).toEqual({
      used: 512,
      size: 4000,
    });
  });

  it('dropSession 发送的 partial retry 清账帧经 JSON 往返后仍保留显式 retry: null', () => {
    const { svc, pushed } = makeService([metaOf('s1')]);
    svc.dropSession('s1');
    const runtimePush = pushed.find((p) => p.method === 'session.runtime');
    expect(runtimePush).toBeDefined();
    const wire = JSON.parse(JSON.stringify(runtimePush!.params)) as {
      partial?: boolean;
      runtime?: Record<string, unknown>;
    };
    expect(wire.partial).toBe(true);
    expect(wire.runtime).toEqual({ retry: null });
  });
});
