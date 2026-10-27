/**
 * RemoteService 权限档投影回归（M9）：未启动 adapter 的 Pi 会话不得把
 * auto/yolo 投影给手机端。
 *
 * `buildRuntimeView` 的 modes 兜底原来直接读 `meta.permissionMode` +
 * `available:[meta.permissionMode]`。全局 defaultPermissionMode=auto/yolo 时，
 * 新建/恢复的 Pi 会话（adapter 尚未启动、没有 modes.update 事件）会因此显示
 * auto/yolo；手机端据此渲染菜单，用户点选后才被 PiAdapter 拒绝。本文件钉死：
 *  - Pi 兜底 current/available 只能是 default；
 *  - 其他引擎兜底口径逐字不变（对照）；
 *  - adapter 启动后的权威 modes.update（缓存）优先，绝不被兜底覆盖。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

function metaOf(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'pi',
    modelId: 'pi/model',
    permissionMode: 'default',
    planMode: false,
    archived: false,
    sidechat: false,
    status: 'closed',
    ...over,
  } as unknown as SessionMeta;
}

function makeService(meta: SessionMeta): RemoteService {
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [meta],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  return svc;
}

const modesEvent = (current: SessionMeta['permissionMode'], available: SessionMeta['permissionMode'][]): EngineEventEnvelope => ({
  sessionId: 's1',
  ts: Date.now(),
  event: { type: 'modes.update', current, available, planMode: false },
});

describe('RemoteService buildRuntimeView · 未启动 Pi 会话的权限投影', () => {
  it('旧盘残留 auto → current/available 均收敛为 default', () => {
    const meta = metaOf({ permissionMode: 'auto' });
    const svc = makeService(meta);

    expect(svc.buildRuntimeView(meta).modes).toEqual({ current: 'default', available: ['default'], planMode: false });
  });

  it('旧盘残留 yolo → 同样只有 default', () => {
    const meta = metaOf({ permissionMode: 'yolo' });
    const svc = makeService(meta);

    expect(svc.buildRuntimeView(meta).modes).toEqual({ current: 'default', available: ['default'], planMode: false });
  });

  it('正常 default → 逐字保持 default（不因收敛改写）', () => {
    const meta = metaOf();
    const svc = makeService(meta);

    expect(svc.buildRuntimeView(meta).modes).toEqual({ current: 'default', available: ['default'], planMode: false });
  });

  it('对照：其他引擎的未启动兜底口径不变（codex auto）', () => {
    const meta = metaOf({ engine: 'codex', permissionMode: 'auto', modelId: 'gpt-x' });
    const svc = makeService(meta);

    expect(svc.buildRuntimeView(meta).modes).toEqual({ current: 'auto', available: ['auto'], planMode: false });
  });

  it('adapter 启动后的权威 modes.update 优先，不被兜底覆盖', () => {
    const meta = metaOf({ permissionMode: 'auto' });
    const svc = makeService(meta);
    // 真实 Pi 适配器只会发 default；这里用 codex 的权威缓存证明「缓存优先」链路，
    // 再单独验 Pi 的 default 缓存不被收敛逻辑改写。
    const codexMeta = metaOf({ engine: 'codex', permissionMode: 'default', modelId: 'gpt-x' });
    const codexSvc = makeService(codexMeta);
    (codexSvc as unknown as { ingestEnvelope: (env: EngineEventEnvelope) => void }).ingestEnvelope(
      modesEvent('auto', ['default', 'auto', 'yolo']),
    );
    expect(codexSvc.buildRuntimeView(codexMeta).modes).toEqual({
      current: 'auto',
      available: ['default', 'auto', 'yolo'],
      planMode: false,
    });

    (svc as unknown as { ingestEnvelope: (env: EngineEventEnvelope) => void }).ingestEnvelope(
      modesEvent('default', ['default']),
    );
    expect(svc.buildRuntimeView(meta).modes).toEqual({ current: 'default', available: ['default'], planMode: false });
  });
});
