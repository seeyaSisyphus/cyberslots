/**
 * @vitest-environment jsdom
 *
 * 导航期挂载刷新的**数据新鲜度判据**（2026-10-09 真机归因）。
 *
 * 事故：`home-mount` / `session-mount` 是 refreshAll 的第一大来源（某次 73 次里占
 * 64 次 = 88%）。真机实测一条 17 分钟连接上有 **67 次 refreshAll，其中 37 次间隔
 * <3 秒**（p50 仅 2.6 秒），扇出同步激增并在 18:08 打出一个 **71 次被限流的窗口**。
 * 根因是 `App.tsx` 路由容器带 `key={route.page}` —— **任何**路由跳转（含
 * `session.create` / `forkToEngine` / `setArchived` 这类程序化跳转）都会重挂载子树，
 * 于是 mount effect 每次导航都无条件打一轮 7 个请求。
 *
 * 本文件钉住判据的三个出口：冷启动必刷、新鲜则跳过、陈旧则补刷。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetNavigateRefreshForTest,
  client,
  refreshAllOnNavigate,
  useRemoteStore,
} from './remoteStore';

/** 六个投影全部成功 —— 这样 refreshAll 会置 `lastRefreshAllOkAt`（判据的数据源）。 */
function mockAllOk(): void {
  vi.spyOn(client, 'call').mockImplementation(((method: string) => {
    if (method === 'session.list') return Promise.resolve([{ id: 's1' }]);
    if (method === 'settings.getPublic') return Promise.resolve({ engineOrder: [] });
    return Promise.resolve([]);
  }) as unknown as typeof client.call);
}

/** 用 `session.list` 的调用次数代表「真的打了一轮 refreshAll」。 */
function listCalls(): number {
  const mock = client.call as unknown as { mock: { calls: unknown[][] } };
  return mock.mock.calls.filter((c) => c[0] === 'session.list').length;
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  __resetNavigateRefreshForTest();
  useRemoteStore.setState({ sessionsLoaded: false, sessions: [], showToast: vi.fn() });
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('导航期挂载刷新的新鲜度判据', () => {
  it('★ 冷启动 / F5（sessionsLoaded=false）→ 必须刷（这条不能省，否则首屏永远空）', async () => {
    mockAllOk();
    refreshAllOnNavigate('home-mount');
    await settle();
    expect(listCalls(), '列表未加载时必须放行').toBe(1);
  });

  it('★ 数据新鲜（刚成功刷过）→ 跳过：页面间跳转不再打 7 个请求', async () => {
    mockAllOk();
    refreshAllOnNavigate('home-mount');
    await settle();
    const after = listCalls();
    expect(after).toBe(1);
    expect(useRemoteStore.getState().sessionsLoaded, '成功刷新后应已置真').toBe(true);

    // 紧接着的导航（用户点进会话 / 程序化跳转）不该再打。
    refreshAllOnNavigate('session-mount');
    refreshAllOnNavigate('home-mount');
    await settle();
    expect(listCalls(), '60s 内的导航刷新应被跳过').toBe(after);
  });

  it('数据陈旧（>60s）→ 补刷（长时间停留后回来仍要拿到新数据）', async () => {
    vi.useFakeTimers();
    mockAllOk();
    refreshAllOnNavigate('home-mount');
    await vi.advanceTimersByTimeAsync(0);
    const after = listCalls();
    await vi.advanceTimersByTimeAsync(61_000);
    refreshAllOnNavigate('home-mount');
    await vi.advanceTimersByTimeAsync(0);
    expect(listCalls(), '超过新鲜度窗口应放行').toBeGreaterThan(after);
  });

  it('刷新失败不刷新新鲜度 → 下次导航仍会重试（不得把失败当"刚拉过"）', async () => {
    // 六个投影里有一个失败 ⇒ ok=false ⇒ 不更新 lastRefreshAllOkAt。
    vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      if (method === 'session.list') return Promise.resolve([{ id: 's1' }]);
      if (method === 'cron.list') return Promise.reject(new Error('boom'));
      return Promise.resolve([]);
    }) as unknown as typeof client.call);
    refreshAllOnNavigate('home-mount');
    await settle();
    const after = listCalls();
    // 数据没落地（会话列表虽然拿到了，但整体判为失败）⇒ 下一次导航必须继续尝试。
    refreshAllOnNavigate('session-mount');
    await settle();
    expect(listCalls(), '失败后不得把时间戳当成"刚拉过"').toBeGreaterThan(after);
  });
});
