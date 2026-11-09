/**
 * session.listChanged 的推送收敛（2026-09-25 刷新风暴的桌面侧回归）。
 *
 * 事故形态：onMetasChanged 在任何 meta 变动都会触发（活跃会话几乎每几秒一次），
 * 而手机端把 listChanged 当作「整轮 refreshAll」信号 —— 无差别推送时线上实测一条
 * 33s 的连接里打了 446 次 RPC、每 2~3 秒整轮重刷，主机与手机一起被拖进「高延迟 →
 * 强制重置 → 再刷新」的自激循环。故这里锁住：只有**列表结构**（成员/归档/重命名/
 * 置顶/锁定）变化才推；纯活动时间戳变化不推（那类字段由 session.updated 单播覆盖）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getName: () => 'CyberSlots', getVersion: () => '0.1.0', getPath: () => 'C:/cyberslots-test-data' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
}));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('./secretStore', () => ({
  decryptSecret: () => 'test-secret',
  isSecretStorageAvailable: () => true,
}));
vi.mock('ws', () => {
  class FakeWS {
    static OPEN = 1;
    readyState = 0;
    on(): this {
      return this;
    }
    send(): void {}
    ping(): void {}
    close(): void {}
    terminate(): void {}
    removeAllListeners(): this {
      return this;
    }
  }
  return { default: FakeWS };
});

import type { RemoteSettings, SessionMeta } from '@shared/types';
import type { SettingsStore } from '../config/settings';
import { RemoteService, type RemoteServiceDeps } from './remoteService';

/** 只带签名关心字段的 meta（其余字段本测试不触达，按最小形状给）。 */
function meta(id: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return { id, title: id, pinned: false, ...over } as SessionMeta;
}

function harness(metas: SessionMeta[]): { svc: RemoteService; pushes: string[]; setMetas: (m: SessionMeta[]) => void } {
  let list = metas;
  const remote: RemoteSettings = {
    enabled: true,
    relayUrl: 'wss://vps.example.com/ws',
    hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032',
    hostSecretEncrypted: 'encrypted',
    devices: [],
    deviceTrustHours: 168,
  };
  const store = { get: () => ({ remote }), set: () => ({ remote }) } as unknown as SettingsStore;
  const deps: RemoteServiceDeps = {
    settings: store,
    sessions: { list: () => list } as unknown as RemoteServiceDeps['sessions'],
    notifications: { markReadForRequest: vi.fn() } as unknown as RemoteServiceDeps['notifications'],
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) } as unknown as RemoteServiceDeps['cron'],
  };
  const svc = new RemoteService(deps, () => undefined);
  const pushes: string[] = [];
  (svc as unknown as { push: (m: string, p?: unknown) => void }).push = (m) => {
    pushes.push(m);
  };
  return { svc, pushes, setMetas: (m) => (list = m) };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('RemoteService.session.listChanged 推送收敛', () => {
  it('结构未变（仅 updatedAt 活动变动）不推；成员/归档/重命名/置顶变化各推一次', () => {
    const { svc, pushes, setMetas } = harness([meta('a'), meta('b')]);

    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);
    expect(pushes).toEqual(['session.listChanged']); // 首次：让手机端有一次全量对账

    // 纯活动变动（updatedAt/status）→ 不推
    setMetas([meta('a', { updatedAt: 123 }), meta('b', { updatedAt: 456 })]);
    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);
    expect(pushes).toEqual(['session.listChanged']);

    // 重命名 → 推
    setMetas([meta('a', { title: '改名了' }), meta('b')]);
    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);
    expect(pushes).toHaveLength(2);

    // 归档进出 → 推
    setMetas([meta('a', { title: '改名了', archived: true, archivedAt: 999 }), meta('b')]);
    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);
    expect(pushes).toHaveLength(3);

    // 置顶 → 推
    setMetas([meta('a', { title: '改名了', archived: true, archivedAt: 999 }), meta('b', { pinned: true })]);
    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);
    expect(pushes).toHaveLength(4);

    // 新增成员 → 推
    setMetas([
      meta('a', { title: '改名了', archived: true, archivedAt: 999 }),
      meta('b', { pinned: true }),
      meta('c'),
    ]);
    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);
    expect(pushes).toHaveLength(5);

    // 删除成员 → 推
    setMetas([meta('a', { title: '改名了', archived: true, archivedAt: 999 }), meta('c')]);
    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);
    expect(pushes).toHaveLength(6);

    // 同样的列表再报一次 → 不推（防抖窗内重复触发也要收敛）
    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);
    expect(pushes).toHaveLength(6);

    svc.dispose();
  });

  it('session.meta 补丁必须走 session.updated（评审 M1 回归：markRead 只发 meta patch）', () => {
    const { svc, pushes } = harness([meta('a')]);
    (svc as unknown as { ingestEnvelope: (e: unknown) => void }).ingestEnvelope({
      sessionId: 'a',
      event: { type: 'session.meta', patch: { unread: false, interrupted: undefined } },
    });
    vi.advanceTimersByTime(50); // markUpdated 的 16ms 合批窗
    // 逐会话字段只能靠这条单播 —— 列表签名收敛后 listChanged 不再兜底（签名里没有 unread）
    expect(pushes).toContain('session.updated');
    expect(pushes).not.toContain('session.listChanged');
    svc.dispose();
  });

  it('改名补丁的 session.updated 携带标题与版本戳', () => {
    const { svc } = harness([meta('a', { title: '新标题', titleUpdatedAt: 20 })]);
    const payloads: unknown[] = [];
    (svc as unknown as { push: (m: string, p?: unknown) => void }).push = (_m, p) => payloads.push(p);
    (svc as unknown as { ingestEnvelope: (e: unknown) => void }).ingestEnvelope({
      sessionId: 'a',
      event: { type: 'session.meta', patch: { title: '新标题', titleUpdatedAt: 20 } },
    });
    vi.advanceTimersByTime(50);
    expect(payloads[0]).toMatchObject({ id: 'a', title: '新标题', titleUpdatedAt: 20 });
    svc.dispose();
  });

  it('连续触发合并成一次（防抖窗内不重复推）', () => {
    const { svc, pushes } = harness([meta('a')]);
    svc.scheduleListChanged();
    svc.scheduleListChanged();
    svc.scheduleListChanged();
    vi.advanceTimersByTime(600);
    expect(pushes).toEqual(['session.listChanged']);
    svc.dispose();
  });
});
