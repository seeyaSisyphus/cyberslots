/**
 * @vitest-environment jsdom
 *
 * SessionPage 自适应页大小端到端回归（真实分页管线 + 服务端替身）：
 *  - 首屏 80 条恒定、且不参与自适应（求快，见 FIRST_PAINT_TAIL 的注释）；
 *  - **冷启动（账本为空）首拉不吃满页**：刷新尾窗第一次自适应拉取按
 *    COLD_START_PAGE_LIMIT 起步，再由实测体量长回 —— 旧实现首拉恒 REFRESH_TAIL=140，
 *    本用例必红（真机最坏尾部 140 条窗口 ≈4.7MiB、500 条 ≈25.4MiB 正发生在冷启动这条路）；
 *  - 刷新尾窗拉过一页超大体量后，下一次刷新的 limit 被按比例缩小；
 *  - 历史前插（「加载更早消息」/ 滚到顶的 loadOlder）吃同一份账本 ——
 *    旧实现恒 OLDER_CHUNK=500，本用例必红；
 *  - 页变小只让往返变多，窗口起点 / hasOlderMessages / 尾部合并语义都不动。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import {
  COLD_START_PAGE_LIMIT,
  PAGE_LIMIT_ABS_MIN,
  learnPageBytes,
  useRemoteStore,
  client,
} from '../store/remoteStore';
import type { RemoteMessage } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

const callMock = vi.spyOn(client, 'call');
const now = 1_700_000_000_000;

/** 单条 40000 字符 ≈ 80 KB 估算字节；80 条一页 ≈ 6.4 MiB（> 4 MiB 目标）。 */
const HEAVY = 40000;
function heavyThinking(i: number): RemoteMessage {
  return { kind: 'thinking', id: `m-${i}`, turnId: 1, text: 'x'.repeat(HEAVY), streaming: false, createdAt: i } as RemoteMessage;
}
/** 轻量思考条目（几十字节）：用于验证「实测轻页 → 页大小翻倍长回」。 */
function lightThinking(i: number): RemoteMessage {
  return { kind: 'thinking', id: `m-${i}`, turnId: 1, text: `t-${i}`, streaming: false, createdAt: i } as RemoteMessage;
}

type PageParams = { sessionId: string; offset?: number; limit?: number };
const requestsOf = (method: string): PageParams[] =>
  callMock.mock.calls.filter((c) => c[0] === method).map((c) => c[1] as PageParams);

/** 服务端替身：messages 即真源，按 offset/limit 切片（与服务端同口径）。 */
function seedServer(sessionId: string, messages: RemoteMessage[]): void {
  useRemoteStore.setState({
    connState: 'ready',
    deviceToken: 'token',
    sessionsLoaded: true,
    sessions: [
      { id: sessionId, title: '重会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', updatedAt: now, createdAt: now } as never,
    ],
    digests: {},
    approvals: [],
    notifications: [],
    races: [],
    settings: undefined,
    toast: null,
    queues: {},
    messagesInvalidated: {},
    streamBySession: {},
    dispatching: {},
    runtimeBySession: {},
    archivedLoaded: true,
    archivedSessions: [],
  });
  callMock.mockClear();
  callMock.mockImplementation((method: string, params?: unknown) => {
    const p = (params ?? {}) as PageParams;
    if (method === 'session.getMessagesTail') {
      const limit = Math.max(0, p.limit ?? 0);
      return Promise.resolve({ total: messages.length, items: messages.slice(Math.max(0, messages.length - limit)) });
    }
    if (method === 'session.getMessages') {
      const offset = Math.max(0, p.offset ?? 0);
      const limit = Math.max(0, p.limit ?? 0);
      return Promise.resolve({ total: messages.length, items: messages.slice(offset, offset + limit) });
    }
    if (method === 'session.getMeta') {
      return Promise.resolve({ id: sessionId, title: '重会话', engine: 'codex', status: 'idle', cwd: 'D:/proj', modelId: 'gpt-5', createdAt: now, updatedAt: now });
    }
    return Promise.resolve({});
  });
}

async function mountAndPaint(sessionId: string): Promise<{ root: ReturnType<typeof createRoot>; host: HTMLDivElement }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<SessionPage sessionId={sessionId} />);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
  return { root, host };
}

describe('SessionPage 自适应页大小', () => {
  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
  });

  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('刷新尾窗 · 重尾：首屏 80 恒定，冷启动首拉保守，且不放大到满页', async () => {
    const SID = 's-adaptive-tail';
    // 全量即一屏（total = 首屏条数）：窗口无更早内容 → 不触发后台自动续载，时序确定。
    // 每条 ≈80KB 估算：50 条保守页 ≈4MB（≈目标），140 条满页 ≈11MB（> 目标）。
    seedServer(SID, Array.from({ length: 80 }, (_, i) => heavyThinking(i)));
    const { root, host } = await mountAndPaint(SID);
    try {
      expect(requestsOf('session.getMessagesTail').map((p) => p.limit)).toEqual([80]);

      await act(async () => { useRemoteStore.getState().invalidateMessages(SID); });
      await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
      const first = requestsOf('session.getMessagesTail').map((p) => p.limit);
      // 冷启动（账本为空）：首拉按保守页起步，不吃满页 —— 旧实现恒 140 → 本断言必红
      expect(first[1]).toBe(COLD_START_PAGE_LIMIT);
      expect(first[1]).toBeLessThan(140);

      await act(async () => { useRemoteStore.getState().invalidateMessages(SID); });
      await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
      const limits = requestsOf('session.getMessagesTail').map((p) => p.limit);
      // 50 条重页已≈目标体量 → 学习值维持 50，不再放大到 140（那是 ≈11MB 的一页）
      expect(limits[2]).toBe(COLD_START_PAGE_LIMIT);
      expect(Math.max(...limits.slice(1).map((l) => l ?? 0))).toBeLessThan(140);
      // 页变小只让往返变多：消息窗照旧由服务端 total 收口（条目仍在屏上）
      expect(host.querySelectorAll('[data-msg-id]').length).toBeGreaterThan(0);
      expect(host.textContent).toContain('Thought');
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });

  it('刷新尾窗 · 轻尾：冷启动保守页只吃一次，实测轻页后翻倍长回（不是永久降级）', async () => {
    const SID = 's-adaptive-tail-light';
    seedServer(SID, Array.from({ length: 80 }, (_, i) => lightThinking(i)));
    const { root, host } = await mountAndPaint(SID);
    try {
      await act(async () => { useRemoteStore.getState().invalidateMessages(SID); });
      await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
      await act(async () => { useRemoteStore.getState().invalidateMessages(SID); });
      await act(async () => { await new Promise((r) => setTimeout(r, 400)); });
      const limits = requestsOf('session.getMessagesTail').map((p) => p.limit);
      expect(limits[1]).toBe(COLD_START_PAGE_LIMIT); // 冷启动首拉保守
      expect(limits[2]).toBe(COLD_START_PAGE_LIMIT * 2); // 轻页实测后翻倍长回
      expect(host.querySelector('[data-msg-id]')).not.toBeNull();
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });

  it('历史前插冷启动（账本为空）：首拉同样按保守页起步，不吃 500 条满页', async () => {
    const SID = 's-adaptive-older-cold';
    // 1000 条、尾部一条 user（首屏不必向前补页）；每条轻量 → 内存开销小
    seedServer(
      SID,
      Array.from({ length: 1000 }, (_, i) =>
        i === 999
          ? ({ kind: 'user', id: `m-${i}`, turnId: 1, text: '最后一问', createdAt: i } as RemoteMessage)
          : ({ kind: 'thinking', id: `m-${i}`, turnId: 1, text: `t-${i}`, streaming: false, createdAt: i } as RemoteMessage),
      ),
    );
    const { root, host } = await mountAndPaint(SID);
    try {
      const older = Array.from(document.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('加载更早消息'),
      );
      await act(async () => { (older as HTMLButtonElement).click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
      const limits = requestsOf('session.getMessages').map((p) => p.limit!);
      expect(limits.length).toBeGreaterThan(0);
      // 旧实现恒 OLDER_CHUNK=500（首拉满页）→ 本断言必红。
      // 走锚点校验后请求会多取一条（那条是紧随页后的已知消息，用来证明没被前插顶偏），
      // 所以「本页实际覆盖面」= limit - 1；请求本身仍不得越过服务端 limit 上限。
      expect(limits[0]! - 1).toBe(COLD_START_PAGE_LIMIT);
      expect(limits[0]).toBeLessThan(500);
      expect(host.querySelector('[data-msg-id]')).not.toBeNull(); // 前插后照常上屏
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });

  it('历史前插（加载更早消息）吃同一份账本：不再恒要 500 条', async () => {
    const SID = 's-adaptive-older';
    // 1000 条：尾部放一条 user（首屏不必向前补页），其余为轻量思考条目。
    seedServer(
      SID,
      Array.from({ length: 1000 }, (_, i) =>
        i === 999
          ? ({ kind: 'user', id: `m-${i}`, turnId: 1, text: '最后一问', createdAt: i } as RemoteMessage)
          : ({ kind: 'thinking', id: `m-${i}`, turnId: 1, text: `t-${i}`, streaming: false, createdAt: i } as RemoteMessage),
      ),
    );
    // 账本：本会话已知「一页 500 条 ≈ 9 MB 估算」→ 前插页应收敛
    //（真机上由刷新窗 / 整段加载实测学到，这里直接落账本，聚焦前插是否消费它）。
    learnPageBytes(SID, 500, [{ text: 'x'.repeat(4_500_000) }]);

    const { root, host } = await mountAndPaint(SID);
    try {
      const older = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('加载更早消息'));
      expect(older).toBeTruthy();
      await act(async () => { (older as HTMLButtonElement).click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 60)); });

      const limits = requestsOf('session.getMessages').map((p) => p.limit);
      expect(limits.length).toBeGreaterThan(0);
      // 旧实现恒 OLDER_CHUNK=500 → 本断言必红
      expect(limits[0]).toBeLessThan(500);
      expect(limits[0]).toBeGreaterThanOrEqual(PAGE_LIMIT_ABS_MIN);
      expect(host.querySelector('[data-msg-id]')).not.toBeNull(); // 前插后照常上屏
    } finally {
      await act(async () => { root.unmount(); });
      host.remove();
    }
  });
});
