/**
 * buildRemoteSubagents 投影回归 —— 对话内子代理入口的三态：
 *  - per-role（codex/omp/claude/opencode）→ 角色行 + 覆盖/作用域语义；
 *  - unified（kimi）→ 无逐角色语义，投影统一模型只读真值（与桌面 Composer 的
 *    kimi 卡同构）；曾整体不投影，手机端对话里 kimi 完全没有子代理入口（实测回归）；
 *  - per-role 但角色表为空（claude 未恢复预设）→ 不投影（与桌面一致：空表不显示入口）。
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

import type { SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

function metaOf(engine: string): SessionMeta {
  return {
    id: 's1',
    engine,
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    archived: false,
    sidechat: false,
  } as unknown as SessionMeta;
}

function makeService(settingsExtra: Record<string, unknown> = {}): RemoteService {
  const deps = {
    settings: {
      get: () => ({
        remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
        ...settingsExtra,
      }),
      set: () => ({}),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [],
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

describe('RemoteService.buildRemoteSubagents — 对话内子代理投影', () => {
  it('kimi（unified）：投影统一模型只读真值，不铺假角色行', () => {
    const view = makeService({ kimiSubagentModel: { model: 'kimi-alias', force: true } }).buildRuntimeView(metaOf('kimi'));
    expect(view.subagents?.rows).toEqual([]);
    expect(view.subagents?.unified).toEqual({ model: 'kimi-alias', force: true });
    expect(view.subagents?.overrides).toBeUndefined();
  });

  it('kimi 未配置时回落 inherit（手机端显示「引擎默认」），force 恒布尔', () => {
    const view = makeService().buildRuntimeView(metaOf('kimi'));
    expect(view.subagents?.unified).toEqual({ model: 'inherit', force: false });
  });

  it('kimi 不挂「需挂起才生效」语义（生效靠共享 server 换代）', () => {
    const view = makeService().buildRuntimeView(metaOf('kimi'));
    expect(view.subagents?.appliesOnSuspend).toBe(false);
  });

  it('claude 角色表为空 → 不投影（与桌面一致：空表没有可覆盖的角色，入口隐藏）', () => {
    const view = makeService({ subagentRoles: {} }).buildRuntimeView(metaOf('claude'));
    expect(view.subagents).toBeUndefined();
  });

  it('per-role 引擎照常投影角色行（codex 内置角色，inherit 折叠为缺省）', () => {
    const view = makeService({ subagentRoles: {} }).buildRuntimeView(metaOf('codex'));
    expect(view.subagents?.rows.length).toBeGreaterThan(0);
    expect(view.subagents?.overrides).toEqual({});
    expect(view.subagents?.unified).toBeUndefined();
  });
});
