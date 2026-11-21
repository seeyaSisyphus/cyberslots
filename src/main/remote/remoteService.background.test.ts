/**
 * RemoteService 后台任务投影回归（手机端「后台运行中」徽标 / 输入占位数据源）：
 *  - background.status 事件 → runtime 投影 bg + session.runtime 推送；
 *  - 同一事件必须触发 session.updated（bg 不写消息文件、不动消息签名，少了这一下
 *    手机首页的会话行会一直显示旧态）；
 *  - buildRuntimeView 从 SessionManager 实时镜像取计数（后连接也能拿到）。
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
import type { SessionRuntimeView } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

const META = {
  id: 's1',
  engine: 'claude',
  modelId: 'm',
  permissionMode: 'default',
  planMode: false,
  archived: false,
  sidechat: false,
} as unknown as SessionMeta;

/** 实时镜像计数（SessionManager.remoteBackgroundCounts 的替身）。 */
let counts: { alive: number; pending: number } = { alive: 0, pending: 0 };
let parentSignal: { activeAt: number; active: boolean } | undefined = { activeAt: 8800, active: true };

function makeService(): RemoteService {
  counts = { alive: 0, pending: 0 };
  parentSignal = { activeAt: 8800, active: true };
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [META],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ ...counts }),
      backgroundTasksSnapshot: () => undefined,
      messageStampForRemote: () => '1',
      getMessages: () => [],
      isDispatching: () => false,
      isUndoing: () => false,
      // buildRuntimeView 同处读取判拒投影（ShadowGitPill 数据源）；本用例不涉判拒。
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
    xagent: {
      listTasksForParent: () => [],
      getParentSignal: () => parentSignal,
      dispatchPendingReturn: async () => ({ dispatched: false, count: 0 }),
      cancelTaskFromUi: async () => false,
      setComposerPresence: () => {},
      onParentUserTurn: () => {},
    },
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  return svc;
}

function capture(svc: RemoteService): { runtime: Array<SessionRuntimeView>; updated: number } {
  const out = { runtime: [] as SessionRuntimeView[], updated: 0 };
  (svc as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    if (method === 'session.runtime') out.runtime.push((params as { runtime: SessionRuntimeView }).runtime);
    if (method === 'session.updated') out.updated += 1;
  };
  return out;
}

const env = (event: EngineEventEnvelope['event']): EngineEventEnvelope => ({ sessionId: 's1', ts: Date.now(), event });
const bg = (change: 'started' | 'terminated' | 'timeout' | 'reset', alive: number, pending: number) =>
  env({ type: 'background.status', change, alive, pending, title: '跑全量测试' });

describe('RemoteService 后台任务投影', () => {
  it('started 快照 → runtime.bg 计数与 session.runtime 推送', () => {
    const svc = makeService();
    const c = capture(svc);
    svc.ingestEngineEvents([bg('started', 2, 0)]);
    expect(c.runtime).toHaveLength(1);
    expect(c.runtime[0]!.bg).toEqual({ alive: 2, pending: 0 });
  });

  it('terminated → pending 计数随快照更新', () => {
    const svc = makeService();
    const c = capture(svc);
    svc.ingestEngineEvents([bg('started', 1, 0)]);
    svc.ingestEngineEvents([bg('terminated', 0, 1)]);
    expect(c.runtime.at(-1)!.bg).toEqual({ alive: 0, pending: 1 });
  });

  it('必须 markUpdated（驱动手机端防抖刷新 digests —— bg 不写消息、不动签名）', () => {
    const svc = makeService();
    capture(svc);
    svc.ingestEngineEvents([bg('terminated', 0, 0)]);
    expect((svc as unknown as { updatedPending: Set<string> }).updatedPending.has('s1')).toBe(true);
  });

  it('无事件的冷态：buildRuntimeView 从 SessionManager 实时镜像取计数（后连接可见）', () => {
    const svc = makeService();
    counts = { alive: 3, pending: 1 };
    expect(svc.buildRuntimeView(META).bg).toEqual({ alive: 3, pending: 1 });
  });

  it('会话不在（无记录）→ 缺省 0/0，客户端按缺省隐藏徽标', () => {
    const svc = makeService();
    expect(svc.buildRuntimeView(META).bg).toEqual({ alive: 0, pending: 0 });
  });

  it('background.tasks 与 markSessionUpdated 均标记 session.updated，session.digests 投影 bgActive 与 xagentAt', async () => {
    const svc = makeService();
    svc.ingestEngineEvents([
      env({
        type: 'background.tasks',
        snapshot: {
          sessionId: 's1',
          revision: 1,
          structuralRevision: 1,
          generation: 1,
          activeCount: 1,
          updatedAt: 1000,
          tasks: [
            {
              id: 'bg-1',
              owner: 'engine',
              kind: 'subagent',
              engine: 'omp',
              title: 'sub',
              status: 'running',
              cancellable: false,
              tracking: 'live',
              source: 'engine',
              startedAt: 1000,
              updatedAt: 1000,
            },
          ],
        },
      }),
    ]);
    expect((svc as unknown as { updatedPending: Set<string> }).updatedPending.has('s1')).toBe(true);

    (svc as unknown as { updatedPending: Set<string> }).updatedPending.clear();
    svc.markSessionUpdated('s1');
    expect((svc as unknown as { updatedPending: Set<string> }).updatedPending.has('s1')).toBe(true);

    const digests = (await svc.rpc.handle('session.digests', {}, { connId: 'c1', deviceId: 'd1' })) as Array<{
      id: string;
      bgActive?: boolean;
      xagentActive?: boolean;
      xagentAt?: number;
    }>;
    expect(digests).toHaveLength(1);
    expect(digests[0]!.bgActive).toBe(true);
    expect(digests[0]!.xagentActive).toBe(true);
    expect(digests[0]!.xagentAt).toBe(8800);
  });

  it('session.digests 精确分离 xagentActive 与普通后台任务 bgActive，且消息 stamp 命中缓存时仍实时刷新', async () => {
    const svc = makeService();
    const readDigests = async () =>
      (await svc.rpc.handle('session.digests', {}, { connId: 'c1', deviceId: 'd1' })) as Array<{
        id: string;
        bgActive?: boolean;
        xagentActive?: boolean;
        xagentAt?: number;
      }>;

    // 1) 普通后台为空 + XAgent 活跃 → 两者皆 true
    parentSignal = { activeAt: 8800, active: true };
    expect(await readDigests()).toMatchObject([
      { id: 's1', bgActive: true, xagentActive: true, xagentAt: 8800 },
    ]);

    // 2) 同消息 stamp 命中 digestCache：普通后台任务仍在跑 + XAgent 已终态 → bgActive=true、xagentActive=false
    parentSignal = { activeAt: 9100, active: false };
    svc.ingestEngineEvents([
      env({
        type: 'background.tasks',
        snapshot: {
          sessionId: 's1',
          revision: 1,
          structuralRevision: 1,
          generation: 1,
          activeCount: 1,
          updatedAt: 9100,
          tasks: [
            {
              id: 'bg-1',
              owner: 'engine',
              kind: 'shell',
              engine: 'omp',
              title: 'watch',
              status: 'running',
              cancellable: true,
              tracking: 'live',
              source: 'engine',
              startedAt: 9000,
              updatedAt: 9100,
            },
          ],
        },
      }),
    ]);
    expect(await readDigests()).toMatchObject([
      { id: 's1', bgActive: true, xagentActive: false, xagentAt: 9100 },
    ]);

    // 3) 同消息 stamp 下全部终态 → xagentActive=false、bgActive 省略、xagentAt 保留用于排序冒泡
    svc.ingestEngineEvents([
      env({
        type: 'background.tasks',
        snapshot: {
          sessionId: 's1',
          revision: 2,
          structuralRevision: 2,
          generation: 1,
          activeCount: 0,
          updatedAt: 9200,
          tasks: [
            {
              id: 'bg-1',
              owner: 'engine',
              kind: 'shell',
              engine: 'omp',
              title: 'watch',
              status: 'completed',
              cancellable: false,
              tracking: 'live',
              source: 'engine',
              startedAt: 9000,
              updatedAt: 9200,
              endedAt: 9200,
            },
          ],
        },
      }),
    ]);
    const settled = await readDigests();
    expect(settled[0]!.bgActive).toBeUndefined();
    expect(settled[0]!.xagentActive).toBe(false);
    expect(settled[0]!.xagentAt).toBe(9100);
  });
});
