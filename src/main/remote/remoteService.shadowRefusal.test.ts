/**
 * RemoteService 影子 git 判拒投影回归（手机端 ShadowGitPill 数据源）：
 *  - session.shadowRefusal 事件 → runtime 投影 shadowRefusal + session.runtime 推送；
 *  - 同一事件必须触发 session.updated（判拒不写消息、不动消息签名，少了这一下
 *    手机首页会话行会一直显示旧态）；
 *  - buildRuntimeView 从 SessionManager 进程内记忆取判拒（手机在判拒发生之后才连上
 *    也能补到 —— 这是「事件喂值 + 冷启动回落」两条路径里的回落那条）。
 *
 * 与 remoteService.background.test.ts 同形：bg 与判拒都是「不落消息流的工作区级/会话级
 * 易失状态」，投影口径必须一致。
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

import type { EngineEventEnvelope, SessionMeta, ShadowRefusal } from '@shared/types';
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

const TOO_LARGE: ShadowRefusal = { reason: 'too-large', files: 300_000, bytes: 5 * 1024 ** 3 };

/** SessionManager.shadowRefusalFor 的替身（进程内记忆）。 */
let memory: ShadowRefusal | null = null;

function makeService(): RemoteService {
  memory = null;
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [META],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => memory,
      usageSnapshotFor: () => undefined,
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

const env = (refusal: ShadowRefusal | null): EngineEventEnvelope => ({
  sessionId: 's1',
  ts: Date.now(),
  event: { type: 'session.shadowRefusal', refusal },
});

describe('RemoteService 影子 git 判拒投影', () => {
  it('判拒事件 → runtime.shadowRefusal 与 session.runtime 推送', () => {
    const svc = makeService();
    const c = capture(svc);
    svc.ingestEngineEvents([env(TOO_LARGE)]);
    expect(c.runtime).toHaveLength(1);
    expect(c.runtime[0]!.shadowRefusal).toEqual(TOO_LARGE);
  });

  it('判拒变化（规模变了）→ 投影随新事件更新', () => {
    const svc = makeService();
    const c = capture(svc);
    svc.ingestEngineEvents([env(TOO_LARGE)]);
    svc.ingestEngineEvents([env({ ...TOO_LARGE, files: 400_000 })]);
    expect(c.runtime.at(-1)!.shadowRefusal).toEqual({ ...TOO_LARGE, files: 400_000 });
  });

  it('必须 markUpdated（驱动手机端防抖刷新 digests —— 判拒不写消息、不动签名）', () => {
    const svc = makeService();
    capture(svc);
    svc.ingestEngineEvents([env(TOO_LARGE)]);
    expect((svc as unknown as { updatedPending: Set<string> }).updatedPending.has('s1')).toBe(true);
  });

  it('无事件的冷态：buildRuntimeView 从 SessionManager 进程内记忆取判拒（后连接可见）', () => {
    const svc = makeService();
    memory = TOO_LARGE;
    expect(svc.buildRuntimeView(META).shadowRefusal).toEqual(TOO_LARGE);
  });

  // ★ 2026-09-29 审核 A1/B3：scan-timeout 是**瞬时**判据，冷却重扫成功后
  // SessionManager 会发 `refusal: null`。手机端必须把投影**清成 undefined** ——
  // 若沿用 `{ ...ev.refusal }`（展开 null 得 `{}`），pill 会拿空对象渲染出
  // 一条内容全错的提示，且永不消失。
  it('★ 恢复事件（refusal=null）→ 投影清空，pill 得以撤下', () => {
    const svc = makeService();
    const c = capture(svc);
    svc.ingestEngineEvents([env({ reason: 'scan-timeout', files: 10, bytes: 20 })]);
    expect(c.runtime.at(-1)!.shadowRefusal).toEqual({ reason: 'scan-timeout', files: 10, bytes: 20 });
    svc.ingestEngineEvents([env(null)]);
    expect(c.runtime.at(-1)!.shadowRefusal).toBeUndefined();
  });

  it('★ 恢复事件也要 markUpdated（否则手机端要等下一次无关刷新才撤下 pill）', () => {
    const svc = makeService();
    capture(svc);
    svc.ingestEngineEvents([env(null)]);
    expect((svc as unknown as { updatedPending: Set<string> }).updatedPending.has('s1')).toBe(true);
  });

  it('未拒用（记忆为 null）→ 缺省 undefined，客户端据此隐藏 pill', () => {
    const svc = makeService();
    expect(svc.buildRuntimeView(META).shadowRefusal).toBeUndefined();
  });

  it('盘根判拒（无规模）投影保真，客户端不因缺 files/bytes 而误判', () => {
    const svc = makeService();
    const c = capture(svc);
    svc.ingestEngineEvents([env({ reason: 'drive-root' })]);
    expect(c.runtime[0]!.shadowRefusal).toEqual({ reason: 'drive-root' });
  });
});
