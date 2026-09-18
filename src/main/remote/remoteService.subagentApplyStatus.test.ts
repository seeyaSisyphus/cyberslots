/**
 * subagent.applyStatus — 子代理配置「生效进度」的实时推送。
 *
 * SessionManager.onSubagentApplyStatus 本来是「主进程 → 桌面渲染层」的专用出口
 * （index.ts 里只发 webContents）；手机端设置页也要显示同一行状态，于是同一份
 * 状态在同一个回调里旁路给远程。本测试锁：方法名与载荷原样出去、脏载荷不出去
 * （手机端会照着渲染，不能推不确定的内容）、无连接/未启用时零动作。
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

import { SUBAGENT_APPLY_EVENT } from '@shared/subagentApply';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

function makeService(opts: { enabled?: boolean; connected?: boolean } = {}) {
  const deps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({}),
    } as unknown as SettingsStore,
    sessions: { list: () => [] } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  const priv = svc as unknown as { enabled: () => boolean; anyConnected: () => boolean };
  priv.enabled = () => opts.enabled !== false;
  priv.anyConnected = () => opts.connected !== false;
  const push = vi.spyOn(svc, 'push').mockImplementation(() => undefined);
  return { svc, push };
}

describe('RemoteService.ingestSubagentApplyStatus', () => {
  it('合法状态按协议方法名推送（载荷已规范化：degraded 缺省不补 false）', () => {
    const h = makeService();
    h.svc.ingestSubagentApplyStatus({ engine: 'codex', pending: 3, degraded: false });
    expect(h.push).toHaveBeenCalledTimes(1);
    expect(h.push.mock.calls[0]![0]).toBe(SUBAGENT_APPLY_EVENT);
    expect(h.push.mock.calls[0]![1]).toEqual({ engine: 'codex', pending: 3 });

    h.svc.ingestSubagentApplyStatus({ engine: 'opencode', pending: 0 });
    expect(h.push.mock.calls[1]![1]).toEqual({ engine: 'opencode', pending: 0 });
  });

  it('脏载荷一律不推：手机端会照着渲染，不能送不确定的内容', () => {
    const h = makeService();
    for (const bad of [null, undefined, 'codex', [], {}, { engine: '', pending: 1 }, { engine: 'kimi' }, { engine: 'kimi', pending: -1 }, { engine: 'kimi', pending: Number.NaN }, { engine: 'kimi', pending: '0' }]) {
      h.svc.ingestSubagentApplyStatus(bad);
    }
    expect(h.push).not.toHaveBeenCalled();
  });

  it('未启用 / 无在线连接时不推（不攒批、不排队：断线期的状态由快照 RPC 补齐）', () => {
    const off = makeService({ enabled: false });
    off.svc.ingestSubagentApplyStatus({ engine: 'codex', pending: 1 });
    expect(off.push).not.toHaveBeenCalled();

    const alone = makeService({ connected: false });
    alone.svc.ingestSubagentApplyStatus({ engine: 'codex', pending: 1 });
    expect(alone.push).not.toHaveBeenCalled();
  });
});
