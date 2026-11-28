/**
 * RemoteService 后台任务台账投影（`background.tasks` → `SessionRuntimeView.backgroundTasks`）。
 *
 * 两条链路必须都成立，否则手机端 rail 会在不同时序下分叉：
 *  ① **事件投影**：`background.tasks` 全量快照喂进 runtime 缓存，映射后随
 *     `session.runtime` 下发（运行期唯一实时通道）；
 *  ② **冷启动回落**：手机在任务开始之后才连上 / 远程服务重启 → 事件已错过，
 *     `buildRuntimeView` 必须回落 `SessionManager.backgroundTasksSnapshot`。
 *
 * 另钉死两件事：
 *  · `link` 摊平为 toolCallId/messageId，桌面专用重字段（outputTail/detail/
 *    lastEvent/parentId/source/engine）**不得**出现在线上投影里；
 *  · **不改 bg 计数** —— 台账是任务级明细，`bg.alive/pending` 是旧式
 *    background.status 镜像，拿任务数反推会把终态保留窗内的任务算成在跑。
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

import type { BackgroundTaskSnapshot, BackgroundTaskView } from '@shared/backgroundTask';
import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, projectRemoteBackgroundTasks, type RemoteServiceDeps } from './remoteService';

const SID = 's1';

function metaOf(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: SID,
    engine: 'omp',
    modelId: 'rpc/model',
    permissionMode: 'default',
    planMode: false,
    archived: false,
    sidechat: false,
    status: 'idle',
    ...over,
  } as unknown as SessionMeta;
}

function taskOf(over: Partial<BackgroundTaskView> = {}): BackgroundTaskView {
  return {
    id: 'task-1',
    engine: 'omp',
    kind: 'shell',
    status: 'running',
    title: 'npm run build',
    updatedAt: 1_700_000_000_000,
    cancellable: true,
    tracking: 'live',
    source: 'engine',
    ...over,
  };
}

function snapshotOf(tasks: BackgroundTaskView[], over: Partial<BackgroundTaskSnapshot> = {}): BackgroundTaskSnapshot {
  return {
    sessionId: SID,
    revision: 1,
    structuralRevision: 1,
    generation: 1,
    tasks,
    activeCount: tasks.filter((t) => t.status === 'running').length,
    updatedAt: 1_700_000_000_000,
    ...over,
  };
}

interface ServiceOpts {
  alive?: number;
  pending?: number;
  bgSnapshot?: BackgroundTaskSnapshot | null;
}

function makeService(meta: SessionMeta, opts: ServiceOpts = {}): RemoteService {
  const settings = {
    remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
  };
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => settings,
      set: () => settings,
    } as unknown as SettingsStore,
    sessions: {
      list: () => [meta],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: opts.alive ?? 0, pending: opts.pending ?? 0 }),
      // 冷启动回落源：`null` = 会话无台账；缺省也给 null（本用例按需覆盖）。
      backgroundTasksSnapshot: () => opts.bgSnapshot ?? null,
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: { list: () => [] } as unknown as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  return svc;
}

const env = (event: EngineEventEnvelope['event']): EngineEventEnvelope => ({ sessionId: SID, ts: Date.now(), event });

describe('RemoteService backgroundTasks — 事件投影', () => {
  it('★ background.tasks 快照映射为 remote 投影：link 摊平、桌面重字段裁掉', () => {
    const meta = metaOf();
    const full = taskOf({
      id: 'task-full',
      kind: 'subagent',
      status: 'completed',
      title: 'Explore',
      subtitle: 'subagent',
      startedAt: 100,
      updatedAt: 200,
      elapsedMs: 100,
      progressText: '3/5',
      eventCount: 7,
      exitCode: 0,
      error: 'boom',
      timedOut: true,
      cancellable: false,
      tracking: 'detached',
      link: { toolCallId: 'tool-1', messageId: 'msg-1', toolName: 'Task' },
      // 以下均为桌面专用重字段：不得出现在线上投影。
      outputTail: ['line-1', 'line-2'],
      lastEvent: 'settled',
      parentId: 'parent-1',
      detail: { tokens: 10, toolCount: 2 },
    });
    const svc = makeService(meta);
    svc.ingestEngineEvents([env({ type: 'background.tasks', snapshot: snapshotOf([full]) })]);

    const view = svc.buildRuntimeView(meta);
    // toEqual 是精确比较：多出 outputTail/detail/... 任一键都会红。
    expect(view.backgroundTasks).toEqual([
      {
        id: 'task-full',
        kind: 'subagent',
        status: 'completed',
        title: 'Explore',
        subtitle: 'subagent',
        startedAt: 100,
        updatedAt: 200,
        elapsedMs: 100,
        progressText: '3/5',
        eventCount: 7,
        exitCode: 0,
        error: 'boom',
        timedOut: true,
        cancellable: false,
        tracking: 'detached',
        toolCallId: 'tool-1',
        messageId: 'msg-1',
        settledAgoMs: expect.any(Number),
      },
    ]);
  });

  it('★ 投影下发「投影时刻年龄」（elapsedMs / settledAgoMs），不交给消费端本地减远端时间戳', () => {
    const now = 1_700_000_100_000;
    const active = taskOf({ id: 'run', startedAt: now - 12_000 });
    const done = taskOf({
      id: 'done',
      status: 'completed',
      startedAt: now - 30_000,
      endedAt: now - 7_000,
      updatedAt: now - 7_000,
    });
    const projected = projectRemoteBackgroundTasks([active, done], now);
    expect(projected[0]).toMatchObject({ elapsedMs: 12_000 });
    expect(projected[0]!.settledAgoMs).toBeUndefined();
    expect(projected[1]).toMatchObject({ elapsedMs: 23_000, settledAgoMs: 7_000 });
  });

  it('★ 宿主任务（XAgent）超限 error 不随运行时帧下发；普通任务与短 error 原样保留', () => {
    const huge = 'E'.repeat(200_000);
    const projected = projectRemoteBackgroundTasks([
      taskOf({ id: 'xagent:a', owner: 'host', status: 'failed', error: huge }),
      taskOf({ id: 'xagent:b', owner: 'host', status: 'failed', error: 'short' }),
      taskOf({ id: 'engine', owner: 'engine', status: 'failed', error: huge }),
    ]);
    expect(projected[0]!.error).toBeUndefined();
    expect(projected[1]!.error).toBe('short');
    expect(projected[2]!.error).toBe(huge);
  });

  it('投影排除有专属 rail 的 workflow / Tower，普通子代理仍保留', () => {
    const projected = projectRemoteBackgroundTasks([
      taskOf({ id: 'workflow', kind: 'workflow' }),
      taskOf({ id: 'tower', kind: 'subagent', detail: { agentType: 'tower-worker' } }),
      taskOf({ id: 'ordinary', kind: 'subagent', detail: { agentType: 'explore' } }),
    ]);
    expect(projected.map((task) => task.id)).toEqual(['ordinary']);
  });

  it('★ 台账投影不改 bg 计数：alive/pending 原样来自 background.status 镜像', () => {
    const meta = metaOf();
    const svc = makeService(meta, { alive: 2, pending: 1 });
    svc.ingestEngineEvents([
      env({ type: 'background.tasks', snapshot: snapshotOf([taskOf({ id: 'a' }), taskOf({ id: 'b', status: 'completed' })]) }),
    ]);

    const view = svc.buildRuntimeView(meta);
    expect(view.backgroundTasks?.map((t) => t.id)).toEqual(['a', 'b']);
    // 若实现拿任务数反推计数（活跃 1 / 终态 1 → alive:1, pending:0）→ 本断言红。
    expect(view.bg).toEqual({ alive: 2, pending: 1 });
  });

  it('空快照事件投影为空数组（显式「无任务」而非缺省）', () => {
    const meta = metaOf();
    const svc = makeService(meta);
    svc.ingestEngineEvents([env({ type: 'background.tasks', snapshot: snapshotOf([]) })]);
    expect(svc.buildRuntimeView(meta).backgroundTasks).toEqual([]);
  });
});

describe('RemoteService backgroundTasks — 冷启动回落', () => {
  it('★ 无事件（手机在任务开始后才连上）→ buildRuntimeView 回落 SessionManager 快照', () => {
    const meta = metaOf();
    const svc = makeService(meta, { bgSnapshot: snapshotOf([taskOf({ id: 'cold-task' })]) });

    const view = svc.buildRuntimeView(meta);
    expect(view.backgroundTasks).toEqual([
      {
        id: 'cold-task',
        kind: 'shell',
        status: 'running',
        title: 'npm run build',
        updatedAt: 1_700_000_000_000,
        cancellable: true,
        tracking: 'live',
      },
    ]);
  });

  it('事件缓存优先于回落快照（运行期以实时帧为准，不混入旧快照）', () => {
    const meta = metaOf();
    const svc = makeService(meta, { bgSnapshot: snapshotOf([taskOf({ id: 'cold-task' })]) });
    svc.ingestEngineEvents([env({ type: 'background.tasks', snapshot: snapshotOf([taskOf({ id: 'live-task' })]) })]);

    expect(svc.buildRuntimeView(meta).backgroundTasks?.map((t) => t.id)).toEqual(['live-task']);
  });

  it('会话无台账（快照为 null）→ backgroundTasks 缺省，不伪造空数组', () => {
    const meta = metaOf();
    const svc = makeService(meta, { bgSnapshot: null });
    expect(svc.buildRuntimeView(meta).backgroundTasks).toBeUndefined();
  });

  it('★ 懒建的空台账（structuralRevision 0）→ 缺省（无权威台账），不投影成空数组', () => {
    const meta = metaOf();
    const svc = makeService(meta, {
      bgSnapshot: snapshotOf([], { structuralRevision: 0, revision: 0 }),
    });
    // 投影成 [] 会让手机把「无台账引擎」当成权威空台账，从而不再回落消息派生。
    expect(svc.buildRuntimeView(meta).backgroundTasks).toBeUndefined();
  });

  it('★ 仅宿主 XAgent 写过台账（engineStructuralRevision 0）：活跃期带 hasEngineBackgroundLedger=false，剪枝后退回 undefined', () => {
    const meta = metaOf({ engine: 'claude' });
    const hostTask = taskOf({ id: 'xagent:t1', kind: 'subagent', owner: 'host', source: 'derived' });
    const svc = makeService(meta, { alive: 1, pending: 0 });

    svc.ingestEngineEvents([
      env({
        type: 'background.tasks',
        snapshot: snapshotOf([hostTask], { structuralRevision: 1, engineStructuralRevision: 0, revision: 1 }),
      }),
    ]);
    const activeView = svc.buildRuntimeView(meta);
    expect(activeView.backgroundTasks?.map((t) => t.id)).toEqual(['xagent:t1']);
    expect(activeView.hasEngineBackgroundLedger).toBe(false);

    // XAgent 终态剪枝清空后，engineStructuralRevision 仍为 0 → 退回 undefined，不锁死手机端派生与计数兜底
    svc.ingestEngineEvents([
      env({
        type: 'background.tasks',
        snapshot: snapshotOf([], { structuralRevision: 2, engineStructuralRevision: 0, revision: 2 }),
      }),
    ]);
    const prunedView = svc.buildRuntimeView(meta);
    expect(prunedView.backgroundTasks).toBeUndefined();
    expect(prunedView.hasEngineBackgroundLedger).toBeUndefined();
  });
});
