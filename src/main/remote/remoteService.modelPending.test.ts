/**
 * RemoteService models.pending 投影回归：手机端模型选择器在**引擎启动期**显示
 * loading 的判据来源。
 *
 * 背景：手机端不持引擎目录，`buildRuntimeView` 在无事件缓存/快照时只能用
 * `{ current: meta.modelId, available: [meta.modelId] }` 兜底 —— 手机端原样渲染
 * 就是「该引擎只有一个模型」的假象（用户报障截图）。桌面靠渲染层持有的
 * `ompCatalog` 判 loading，手机端没有那份目录，故必须由主进程投影一个
 * 「这份列表是暂定的」标记。
 *
 * 判据刻意**仅门控 starting**：omp 运行时面可能确无 model 项（空值域），照桌面
 * 「非 closed/error」口径会让空闲会话永久转圈。本文件把这条边界钉死。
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

function metaOf(status: SessionMeta['status'], over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'omp',
    modelId: 'workbuddy/global:deepseek-v4.1-flash',
    permissionMode: 'default',
    planMode: false,
    archived: false,
    sidechat: false,
    status,
    ...over,
  } as unknown as SessionMeta;
}

function makeService(meta: SessionMeta, snap?: { models: { current: string; available: string[] } }): RemoteService {
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [meta],
      remoteRuntimeSnapshot: () => snap,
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

const env = (event: EngineEventEnvelope['event']): EngineEventEnvelope => ({ sessionId: 's1', ts: Date.now(), event });

describe('RemoteService models.pending 投影（启动期暂定列表标记）', () => {
  it('starting + 无缓存/快照（用了 meta 兜底）→ pending = true', () => {
    const svc = makeService(metaOf('starting'));
    const view = svc.buildRuntimeView(metaOf('starting'));
    // 回归本体：这正是用户截图那条「唯一模型」——必须被标记为暂定。
    expect(view.models.pending).toBe(true);
    expect(view.models.available).toEqual(['workbuddy/global:deepseek-v4.1-flash']);
  });

  it('idle + 无缓存/快照 → pending 缺省（非启动期不闪）', () => {
    const svc = makeService(metaOf('idle'));
    expect(svc.buildRuntimeView(metaOf('idle')).models.pending).toBeUndefined();
  });

  it('error / closed → pending 缺省（终态不该显示加载中）', () => {
    for (const status of ['error', 'closed'] as const) {
      const svc = makeService(metaOf(status));
      expect(svc.buildRuntimeView(metaOf(status)).models.pending, status).toBeUndefined();
    }
  });

  it('starting + 已喂过非空 models.update → pending 缺省（列表已知不该闪）', () => {
    // 工作区热重启（rehomeRuntime）/ 审批档 respawn：status 翻 starting 但列表
    // 早已在缓存里 —— 纯 status 判定会在这里误闪，故判据必须带「列表是否兜底」。
    const svc = makeService(metaOf('starting'));
    svc.ingestEngineEvents([env({ type: 'models.update', current: 'p/a', available: ['p/a', 'p/b'] })]);
    expect(svc.buildRuntimeView(metaOf('starting')).models.pending).toBeUndefined();
  });

  it('starting + 缓存里的 available 为空 → pending = true', () => {
    const svc = makeService(metaOf('starting'));
    svc.ingestEngineEvents([env({ type: 'models.update', current: 'p/a', available: [] })]);
    // 空值域按无更新处理（保留上一次已知列表，这里本就为空）→ 渲染面仍是单条兜底。
    expect(svc.buildRuntimeView(metaOf('starting')).models.pending).toBe(true);
  });

  it('idle + 空值域（omp 运行时面无 model 项）→ pending 缺省（防永久转圈锚点）', () => {
    // 这条是本判据「仅门控 starting」的理由：若照桌面「非 closed/error」口径，
    // 这个空闲会话会永远显示加载中。
    const svc = makeService(metaOf('idle'));
    svc.ingestEngineEvents([env({ type: 'models.update', current: 'p/a', available: [] })]);
    expect(svc.buildRuntimeView(metaOf('idle')).models.pending).toBeUndefined();
  });

  it('starting + 快照已有非空列表（未用兜底）→ pending 缺省', () => {
    // provisional 第一条的 `!snap?.models` 半支：快照带真实目录时不标记暂定。
    // 删掉该半支会让本用例转红（回归锚点）。
    const svc = makeService(metaOf('starting'), { models: { current: 'p/a', available: ['p/a', 'p/b'] } });
    expect(svc.buildRuntimeView(metaOf('starting')).models.pending).toBeUndefined();
  });

  it('running / awaiting → pending 缺省（门控仅 starting，不放宽到在途态）', () => {
    // 门控若被扩成 `starting | running | awaiting`，本用例转红 —— 那正是 omp
    // 空值域空闲会话永久转圈的入口。
    for (const status of ['running', 'awaiting'] as const) {
      const svc = makeService(metaOf(status));
      expect(svc.buildRuntimeView(metaOf(status)).models.pending, status).toBeUndefined();
    }
  });

  it('未置位时字段被省略（而非 false），常态 wire 逐字节不变', () => {
    const svc = makeService(metaOf('idle'));
    expect('pending' in svc.buildRuntimeView(metaOf('idle')).models).toBe(false);
  });

  it('★ 目录兜底表：无缓存/快照时 available 含全目录且不再标 pending（fork 后 warmUp 前可换模型）', () => {
    const svc = makeService(metaOf('starting'));
    svc.setModelFallback('omp', ['p/a', 'p/b', 'p/c']);
    const view = svc.buildRuntimeView(metaOf('starting'));
    expect(view.models.available).toEqual(expect.arrayContaining(['p/a', 'p/b', 'p/c']));
    // 当前模型必须始终在列表内（旧目录/已下架时也不能丢当前选择）。
    expect(view.models.available).toContain('workbuddy/global:deepseek-v4.1-flash');
    // 有真实目录兜底就不是「暂定单条」→ 不闪 loading。
    expect(view.models.pending).toBeUndefined();
  });

  it('★ 事件缓存的 available 为空 → 目录兜底表补全（不被空值域覆盖）', () => {
    const svc = makeService(metaOf('starting'));
    svc.setModelFallback('omp', ['p/a', 'p/b']);
    svc.ingestEngineEvents([env({ type: 'models.update', current: 'p/a', available: [] })]);
    const view = svc.buildRuntimeView(metaOf('starting'));
    expect(view.models.available).toEqual(expect.arrayContaining(['p/a', 'p/b']));
    expect(view.models.available).toContain('workbuddy/global:deepseek-v4.1-flash');
  });

  it('★ 事件缓存 available 非空但缺当前模型 → 当前模型补回（旧目录/刚切到新模型）', () => {
    const svc = makeService(metaOf('idle'));
    svc.ingestEngineEvents([env({ type: 'models.update', current: 'p/a', available: ['p/a', 'p/b'] })]);
    const view = svc.buildRuntimeView(metaOf('idle'));
    expect(view.models.available).toContain('workbuddy/global:deepseek-v4.1-flash');
  });
});
