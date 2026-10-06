/**
 * RemoteService 塔（Tower）投影回归（手机端 TowerPill 数据源）。
 *
 * 与 remoteService.background.test.ts / remoteService.shadowRefusal.test.ts 同形：
 * 塔的开关/看板/在跑数都是「不落消息流的会话级易失状态」，投影口径必须一致：
 *  - `tower.update` → runtime.tower（开关，手机端可见性判据）；
 *  - `tower.snapshot` → runtime.towerSnapshot + session.runtime 推送；
 *  - `tower.members` → runtime.towerRunning（语言无关的计数真源）；
 *  - 后两者必须 markUpdated（不写消息、不动消息签名，少了这一下手机首页会话行
 *    会一直显示旧态直到下一次无关刷新）；
 *  - buildRuntimeView 从 SessionManager 进程内镜像取快照与在跑数（手机在塔开起来
 *    之后才连上也能补到 —— 这是「事件喂值 + 冷启动回落」两条路径里的回落那条）。
 *
 * 可失败性自检（契约 203）：把 buildRuntimeView 里的 `towerSnapshot`/`towerRunning`
 * 回落删掉 → 「冷态补拉」两例必红；把 `tower.update` 的关塔清快照删掉 → 「关塔清
 * 看板」必红；把 tower.members 的 markUpdated 删掉 → 对应 markUpdated 例必红。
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

import type { EngineEventEnvelope, SessionMeta, TowerSnapshot } from '@shared/types';
import type { SessionRuntimeView } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

const META = {
  id: 's1',
  engine: 'kimi',
  modelId: 'm',
  permissionMode: 'default',
  planMode: false,
  archived: false,
  sidechat: false,
} as unknown as SessionMeta;

function snap(over: Partial<TowerSnapshot> = {}): TowerSnapshot {
  return {
    status: 'ok',
    base: 'main',
    mode: 'branch',
    missions: [],
    roster: [],
    reviewGate: [],
    inboxCount: 0,
    findingsCount: 0,
    readAt: 1_700_000_000_000,
    ...over,
  };
}

/** SessionManager 进程内镜像的替身（towerSnapshotFor / towerRunningFor）。 */
let snapshotMemory: TowerSnapshot | null = null;
let runningMemory: number | undefined;

function makeService(): RemoteService {
  snapshotMemory = null;
  runningMemory = undefined;
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [META],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
      towerSnapshotFor: () => snapshotMemory,
      towerRunningFor: () => runningMemory,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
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

const env = (event: EngineEventEnvelope['event']): EngineEventEnvelope => ({
  sessionId: 's1',
  ts: Date.now(),
  event,
});

describe('RemoteService 塔（Tower）投影', () => {
  it('tower.update → runtime.tower（手机端行条可见性判据）', () => {
    const svc = makeService();
    const c = capture(svc);
    svc.ingestEngineEvents([env({ type: 'tower.update', active: true })]);
    expect(c.runtime.at(-1)!.tower).toBe(true);
  });

  it('★ 关塔必须清快照与在跑数（否则下次开塔闪一帧陈旧看板）', () => {
    const svc = makeService();
    const c = capture(svc);
    svc.ingestEngineEvents([env({ type: 'tower.update', active: true })]);
    svc.ingestEngineEvents([env({ type: 'tower.snapshot', snapshot: snap({ inboxCount: 3 }) })]);
    svc.ingestEngineEvents([env({ type: 'tower.members', running: 2, total: 2 })]);
    expect(c.runtime.at(-1)!.towerSnapshot?.inboxCount).toBe(3);
    expect(c.runtime.at(-1)!.towerRunning).toBe(2);

    svc.ingestEngineEvents([env({ type: 'tower.update', active: false })]);
    expect(c.runtime.at(-1)!.tower).toBe(false);
    expect(c.runtime.at(-1)!.towerSnapshot).toBeUndefined();
    expect(c.runtime.at(-1)!.towerRunning).toBe(0);
  });

  it('tower.snapshot → runtime.towerSnapshot（看板正文逐项保真）', () => {
    const svc = makeService();
    const c = capture(svc);
    const s = snap({
      missions: [
        {
          id: 'M1',
          title: '迁移',
          kind: 'build',
          status: 'active',
          branch: 'cs/wt-1',
          worktree: 'wt-1',
          deps: [],
          tasksDone: 1,
          tasksTotal: 3,
          tasksDropped: 0,
          blockerCount: 0,
        },
      ],
      inboxCount: 5,
    });
    svc.ingestEngineEvents([env({ type: 'tower.snapshot', snapshot: s })]);
    expect(c.runtime.at(-1)!.towerSnapshot).toEqual(s);
  });

  it('tower.members → runtime.towerRunning（语言无关的计数真源）', () => {
    const svc = makeService();
    const c = capture(svc);
    svc.ingestEngineEvents([env({ type: 'tower.members', running: 3, total: 4 })]);
    expect(c.runtime.at(-1)!.towerRunning).toBe(3);
  });

  it('必须 markUpdated（快照不写消息、不动签名 —— 否则手机首页会话行持续旧态）', () => {
    const svc = makeService();
    capture(svc);
    svc.ingestEngineEvents([env({ type: 'tower.snapshot', snapshot: snap() })]);
    expect((svc as unknown as { updatedPending: Set<string> }).updatedPending.has('s1')).toBe(true);
  });

  it('必须 markUpdated（在跑数同理：计数变化不写消息）', () => {
    const svc = makeService();
    capture(svc);
    svc.ingestEngineEvents([env({ type: 'tower.members', running: 1, total: 1 })]);
    expect((svc as unknown as { updatedPending: Set<string> }).updatedPending.has('s1')).toBe(true);
  });

  it('无事件的冷态：buildRuntimeView 从 SessionManager 进程内镜像取快照（后连接可见）', () => {
    const svc = makeService();
    snapshotMemory = snap({ inboxCount: 7 });
    expect(svc.buildRuntimeView(META).towerSnapshot?.inboxCount).toBe(7);
  });

  it('无事件的冷态：在跑数同样从镜像补拉（塔成员整段运行期不变也不显示假 0）', () => {
    const svc = makeService();
    runningMemory = 2;
    expect(svc.buildRuntimeView(META).towerRunning).toBe(2);
  });

  it('未开塔（无事件、镜像为空）→ 开关缺省、在跑数 0、快照缺省', () => {
    const svc = makeService();
    const view = svc.buildRuntimeView(META);
    expect(view.tower).toBeUndefined();
    expect(view.towerRunning).toBe(0);
    expect(view.towerSnapshot).toBeUndefined();
  });

  it('无塔面的引擎（stub deps 未实现 tower* 补拉）→ 字段缺省，不抛错', () => {
    const svc = makeService();
    (svc as unknown as { deps: RemoteServiceDeps }).deps.sessions = {
      list: () => [META],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'];
    const view = svc.buildRuntimeView(META);
    expect(view.towerSnapshot).toBeUndefined();
    expect(view.towerRunning).toBe(0);
  });

  // ★ 事件喂值优先于镜像：塔刚推来新快照、SessionManager 镜像还没落定时，
  // 投影不得被旧镜像拽回去（与 bg / shadowRefusal 的 `c.x ?? fallback` 同序）。
  it('★ 事件喂值优先于进程内镜像（不被旧镜像拽回）', () => {
    const svc = makeService();
    const c = capture(svc);
    snapshotMemory = snap({ inboxCount: 1 });
    runningMemory = 0;
    svc.ingestEngineEvents([env({ type: 'tower.snapshot', snapshot: snap({ inboxCount: 9 }) })]);
    svc.ingestEngineEvents([env({ type: 'tower.members', running: 3, total: 3 })]);
    expect(c.runtime.at(-1)!.towerSnapshot?.inboxCount).toBe(9);
    expect(c.runtime.at(-1)!.towerRunning).toBe(3);
    // 事件缓存落定后，buildRuntimeView 也读缓存值而非镜像旧值。
    const view = svc.buildRuntimeView(META);
    expect(view.towerSnapshot?.inboxCount).toBe(9);
    expect(view.towerRunning).toBe(3);
  });
});
