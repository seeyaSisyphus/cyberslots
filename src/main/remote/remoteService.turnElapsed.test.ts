/**
 * RemoteService 本轮执行时长投影回归（手机端顶栏「执行中」胶囊的时长基准）。
 *
 * 契约 44：跨端**严禁裸减对方时钟**。手机端只拿「已流逝毫秒」这一个对表基准，
 * 本端按收帧时刻本地外推，故这里钉住主进程侧的三条：
 *  ① buildRuntimeView 现算（每次读都是新值，不是发帧那一刻的化石）；
 *  ② 开表/收表点（session.status / session.dispatching / turn.ended）都要重推
 *     runtime —— 否则手机端要等下一次无关推送才看到时长开始走或停下；
 *  ③ 无活跃回合 = undefined（不是 0）：消费侧据此回落「执行中」文字。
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

/** 主进程计时台账的替身（SessionManager.turnElapsedFor）。 */
let elapsed: number | undefined;
let clockId: string | undefined;

function makeService(): RemoteService {
  elapsed = undefined;
  clockId = undefined;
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
      turnElapsedFor: () => (elapsed === undefined ? undefined : { id: clockId ?? 'turn-1', ms: elapsed }),
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  return svc;
}

function capture(svc: RemoteService): { runtime: Array<SessionRuntimeView> } {
  const out = { runtime: [] as SessionRuntimeView[] };
  (svc as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    if (method === 'session.runtime') out.runtime.push((params as { runtime: SessionRuntimeView }).runtime);
  };
  return out;
}

const env = (event: EngineEventEnvelope['event']): EngineEventEnvelope => ({ sessionId: 's1', ts: Date.now(), event });

describe('RemoteService 本轮执行时长投影', () => {
  it('buildRuntimeView 现算：台账推进即读到新值（不是发帧时的化石）', () => {
    const svc = makeService();
    elapsed = 1_000;
    expect(svc.buildRuntimeView(META).turnElapsedMs).toBe(1_000);
    elapsed = 12_500;
    expect(svc.buildRuntimeView(META).turnElapsedMs).toBe(12_500);
  });

  it('无活跃回合 = undefined（消费侧回落「执行中」文字，不编造 0）', () => {
    const svc = makeService();
    expect(svc.buildRuntimeView(META).turnElapsedMs).toBeUndefined();
    expect(svc.buildRuntimeView(META).turnClockId).toBeUndefined();
  });

  it('★ 时长与回合身份成对下发（一次采样内配对，消费侧靠 id 判「同回合只前进」）', () => {
    const svc = makeService();
    elapsed = 1_000;
    clockId = 'turn-abc';
    const view = svc.buildRuntimeView(META);
    expect(view.turnElapsedMs).toBe(1_000);
    expect(view.turnClockId).toBe('turn-abc');
  });

  it('★ session.status running 重推 runtime（手机端立即看到时长开始走）', () => {
    const svc = makeService();
    const c = capture(svc);
    elapsed = 0;
    svc.ingestEngineEvents([env({ type: 'session.status', status: 'running' })]);
    expect(c.runtime.at(-1)?.turnElapsedMs).toBe(0);
  });

  it('★ session.dispatching 开表/收表都重推 runtime（投递在途窗口同样计时）', () => {
    const svc = makeService();
    const c = capture(svc);
    elapsed = 0;
    svc.ingestEngineEvents([env({ type: 'session.dispatching', active: true })]);
    expect(c.runtime.at(-1)?.turnElapsedMs).toBe(0);
    elapsed = undefined;
    svc.ingestEngineEvents([env({ type: 'session.dispatching', active: false })]);
    // undefined 也要推（它就是「收表」信号）；pushRuntime 的 JSON 去重会拦住
    // 与上一帧完全相同的视图，故这里断言最后一帧已无该字段。
    expect(c.runtime.at(-1)?.turnElapsedMs).toBeUndefined();
  });

  it('★ turn.ended 重推 runtime：胶囊即刻消失，不留「已收表但界面还在走表」', () => {
    const svc = makeService();
    const c = capture(svc);
    elapsed = 30_000;
    svc.ingestEngineEvents([env({ type: 'session.status', status: 'running' })]);
    expect(c.runtime.at(-1)?.turnElapsedMs).toBe(30_000);
    elapsed = undefined;
    svc.ingestEngineEvents([env({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' })]);
    expect(c.runtime.at(-1)?.turnElapsedMs).toBeUndefined();
  });

  it('旧桌面/无该能力（stub deps 未实现 turnElapsedFor）→ 字段缺省，不抛错', () => {
    const svc = makeService();
    (svc as unknown as { deps: RemoteServiceDeps }).deps.sessions = {
      list: () => [META],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'];
    expect(svc.buildRuntimeView(META).turnElapsedMs).toBeUndefined();
  });
});
