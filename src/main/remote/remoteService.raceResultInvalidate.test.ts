import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineEventEnvelope, UnifiedMessage } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

/**
 * 赛马结果卡翻案（人工放行）后，手机端必须能拿到新卡 —— 链路是
 * `announceSystem` → `session.noteAppended` → 推 `session.invalidate` →
 * 手机端三段式 refetch（refetch 读的是**已 patch 的内存权威库**）。
 *
 * 为什么锚这条：主进程 patch 只保证磁盘/内存对，手机端靠这条 invalidate 才
 * 知道自己手里的卡过期了；若这里不推，手机端会一直显示「未交付」直到别的事件
 * 顺带触发 refetch（正是「双端不一致」的经典成因）。
 */
function makeService(): RemoteService {
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
      set: () => ({ remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 } }),
    } as unknown as SettingsStore,
    sessions: { list: () => [{ id: 's1', archived: false, sidechat: false }] } as unknown as RemoteServiceDeps['sessions'],
    notifications: {} as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  return svc;
}

describe('RemoteService 赛马结果卡翻案的手机端失效推送', () => {
  it('★ session.noteAppended（放行公告）⇒ 推 session.invalidate 让手机端重拉卡片', () => {
    const svc = makeService();
    const pushed: { method: string; params: unknown }[] = [];
    (svc as unknown as { push: (m: string, p: unknown) => void }).push = (method, params) => {
      pushed.push({ method, params });
    };
    const note: UnifiedMessage = {
      kind: 'system',
      id: 'note-override',
      turnId: -1,
      text: '赛马成果已人工放行交付（最终方案 v1）。',
      createdAt: 1,
    };
    const env: EngineEventEnvelope = { sessionId: 's1', ts: Date.now(), event: { type: 'session.noteAppended', message: note } };
    svc.ingestEngineEvents([env]);
    const invalidate = pushed.find((p) => p.method === 'session.invalidate');
    expect(invalidate).toBeTruthy();
    expect(invalidate?.params).toMatchObject({ sessionId: 's1' });
  });
});
