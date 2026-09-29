/**
 * RemoteService goal 投影回归：引擎 goal.update 事件喂 runtime 缓存，
 * session.runtime 推送 / buildRuntimeView 快照携带 goal（complete/null → null），
 * 供手机端 GoalStatusPill 消费。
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

import type { EngineEventEnvelope, GoalInfo, SessionMeta } from '@shared/types';
import type { SessionRuntimeView } from '@shared/remote';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

const META = {
  id: 's1',
  engine: 'codex',
  modelId: 'gpt-5',
  permissionMode: 'default',
  planMode: false,
  archived: false,
  sidechat: false,
  capabilities: { goal: true, steer: true, fork: true, compact: true },
} as unknown as SessionMeta;

function makeService(): RemoteService {
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [META],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      // buildRuntimeView 同处读取判拒投影（ShadowGitPill 数据源）；本用例不涉判拒。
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

function captureRuntimePushes(svc: RemoteService): Array<{ sessionId: string; runtime: SessionRuntimeView }> {
  const pushes: Array<{ sessionId: string; runtime: SessionRuntimeView }> = [];
  (svc as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    if (method === 'session.runtime') pushes.push(params as { sessionId: string; runtime: SessionRuntimeView });
  };
  return pushes;
}

const env = (event: EngineEventEnvelope['event']): EngineEventEnvelope => ({ sessionId: 's1', ts: Date.now(), event });
const goal = (status: GoalInfo['status']): GoalInfo => ({ objective: '收敛回归', status, tokensUsed: 12, timeUsedSeconds: 34 });

describe('RemoteService goal 投影（手机端 GoalStatusPill 数据源）', () => {
  it('无事件时 buildRuntimeView 回 null', () => {
    const svc = makeService();
    expect(svc.buildRuntimeView(META).goal).toBeNull();
  });

  it('goal.update active → session.runtime 携带 goal 快照', () => {
    const svc = makeService();
    const pushes = captureRuntimePushes(svc);
    svc.ingestEngineEvents([env({ type: 'goal.update', goal: goal('active') })]);
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.runtime.goal).toMatchObject({ objective: '收敛回归', status: 'active', timeUsedSeconds: 34 });
  });

  it('goal.update complete → 投影清为 null（桌面状态条同语义）', () => {
    const svc = makeService();
    const pushes = captureRuntimePushes(svc);
    svc.ingestEngineEvents([env({ type: 'goal.update', goal: goal('active') })]);
    svc.ingestEngineEvents([env({ type: 'goal.update', goal: goal('complete') })]);
    expect(pushes).toHaveLength(2);
    expect(pushes[1]!.runtime.goal).toBeNull();
  });

  it('goal.update null（clear）→ 投影清为 null', () => {
    const svc = makeService();
    const pushes = captureRuntimePushes(svc);
    svc.ingestEngineEvents([env({ type: 'goal.update', goal: goal('paused') })]);
    svc.ingestEngineEvents([env({ type: 'goal.update', goal: null })]);
    expect(pushes).toHaveLength(2);
    expect(pushes[1]!.runtime.goal).toBeNull();
  });
});
