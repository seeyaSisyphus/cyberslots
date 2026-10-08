/**
 * @vitest-environment jsdom
 *
 * RPC 回包**形状异常不得污染 store** 的回归锚点（2026-10-01）。
 *
 * 事故：`SessionPage.voice.test.tsx` 10 条用例全挂。真因不是语音逻辑，而是
 * 挂载期 `session.markRead → refreshSessions`（抬代次）与 `refreshAll` 并发，
 * `refreshAll` 落地时进代次 mismatch 分支，把测试替身给的 `{}` 直接写进
 * `settings`，冲掉用例 seed 的 `{ stt: { enabled: true } }` → 麦克风按钮
 * （渲染条件 `settings?.stt?.enabled`）不渲染 → 断言全挂在按钮查找。
 *
 * 同类风险面：`remoteStore` 有多处「`call<T[]>` 回包 → 直接 set 进数组/对象字段」。
 * 泛型 `call<T[]>` 只是 TS 断言，**运行时无保护**。生产端这些 RPC 恒返回正确形状
 * （`toPublicSettings` / `cronList` 等），但形状异常时（服务端故障、未来改动、
 * 测试替身默认 `{}`）会静默把状态写坏。
 *
 * 本文件是**表驱动**的：以「字段」为维度覆盖 `refreshAll` 全部投影字段 × 两个
 * 代次分支，外加各写点动作。以后新增「RPC 回包直接落库」的字段，只需在表里加一行。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetRefreshReasonsForTest, client, emitRefreshReasons, useRemoteStore } from './remoteStore';
import { mlog } from '../log/logger';
import { RpcError } from '../rpc/client';
import type { PublicSettings } from '../rpc/protocol';

/** 一个形状合法的 settings（以 engineOrder 数组为形状锚）。 */
function goodSettings(): PublicSettings {
  return { engineOrder: ['codex', 'kimi'] } as unknown as PublicSettings;
}

/** 各字段的哨兵值：断言「形状异常回包不得覆盖它们」。 */
function seedSentinels(): void {
  useRemoteStore.setState({
    sessions: [{ id: 's-seed' } as never],
    archivedSessions: [{ id: 'a-seed' } as never],
    approvals: [{ requestId: 'ap-seed' } as never],
    notifications: [{ id: 'n-seed' } as never],
    crons: [{ id: 'c-seed' } as never],
    settings: goodSettings(),
    dispatching: {},
    streamBySession: {},
    sessionsLoaded: false,
    archivedLoaded: false,
    showToast: vi.fn(),
    refreshDigests: vi.fn().mockResolvedValue(undefined),
    // 旁路噪音：refreshAll 尾部会顺带刷赛马/摘要/子代理生效进度，与形状守卫无关，
    // 换 no-op 保持用例密闭（与 remoteStore.archiveEcho.test.ts 同手法）。
    refreshRaces: vi.fn().mockResolvedValue(undefined),
    refreshSubagentApplyStatus: vi.fn().mockResolvedValue(undefined),
  });
}

/** 让所有 RPC 返回 `{}`（模拟形状异常 / 测试替身默认口径）。 */
function allCallsReturnEmptyObject(): void {
  vi.spyOn(client, 'call').mockImplementation((() =>
    Promise.resolve({})) as unknown as typeof client.call);
}
beforeEach(() => {
  useRemoteStore.setState({ sessions: [], archivedSessions: [], approvals: [], notifications: [], crons: [], settings: null });
});

describe('RPC 回包形状异常不得污染 store', () => {
  it('refreshAll（match 分支）：六字段哨兵在 `{}` 回包下全部保持不变', async () => {
    seedSentinels();
    allCallsReturnEmptyObject();
    await useRemoteStore.getState().refreshAll();
    const s = useRemoteStore.getState();
    // 逐字段断言（表驱动维度）：形状不可信 → 保持现值，不得写成 {}。
    expect(Array.isArray(s.sessions), 'sessions 必须仍是数组').toBe(true);
    expect(Array.isArray(s.archivedSessions), 'archivedSessions 必须仍是数组').toBe(true);
    expect(Array.isArray(s.approvals), 'approvals 必须仍是数组').toBe(true);
    expect(Array.isArray(s.notifications), 'notifications 必须仍是数组').toBe(true);
    expect(Array.isArray(s.crons), 'crons 必须仍是数组').toBe(true);
    expect(s.settings, 'settings 不得被 {} 冲掉').toMatchObject({ engineOrder: ['codex', 'kimi'] });
    expect((s.sessions as { id: string }[]).map((x) => x.id)).toEqual(['s-seed']);
  });

  it('refreshAll（代次 mismatch 分支）：voice 事故的真实路径——抬代次后 `{}` 回包不冲 settings', async () => {
    seedSentinels();
    // 只让**第一次** session.list（refreshAll 的）悬停；refreshSessions 的后续调用
    // 立即返回 —— 否则 refreshSessions 自己也会挂住，测试超时。
    let releaseList!: () => void;
    let listCalls = 0;
    const call = vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.list') {
        listCalls += 1;
        if (listCalls === 1) return new Promise((resolve) => { releaseList = () => resolve({}); });
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });
    const pending = useRemoteStore.getState().refreshAll();
    // 模拟挂载期 markRead→refreshSessions 抢先抬代次（事故链关键一环）。
    await useRemoteStore.getState().refreshSessions();
    releaseList();
    await pending;
    const s = useRemoteStore.getState();
    expect(s.settings, 'mismatch 分支同样不得冲掉 settings').toMatchObject({ engineOrder: ['codex', 'kimi'] });
    expect(Array.isArray(s.crons)).toBe(true);
    expect(Array.isArray(s.approvals)).toBe(true);
    expect(Array.isArray(s.notifications)).toBe(true);
  });

  it('refreshSessions：非数组 session.list 回包不覆盖 sessions、不崩', async () => {
    seedSentinels();
    allCallsReturnEmptyObject();
    await useRemoteStore.getState().refreshSessions();
    expect((useRemoteStore.getState().sessions as { id: string }[]).map((x) => x.id)).toEqual(['s-seed']);
  });

  it('updateSettings：非 settings 形状回包不覆盖 settings', async () => {
    seedSentinels();
    allCallsReturnEmptyObject();
    await useRemoteStore.getState().updateSettings({} as never);
    expect(useRemoteStore.getState().settings).toMatchObject({ engineOrder: ['codex', 'kimi'] });
  });

  it('cron 动作组（saveCron / deleteCron / actCronRail 补拉）：`{}` 回包不把 crons 写成对象', async () => {
    seedSentinels();
    allCallsReturnEmptyObject();
    // 表驱动：每个动作都走「RPC → set({crons})」写点。
    for (const act of [
      () => useRemoteStore.getState().saveCron({} as never),
      () => useRemoteStore.getState().deleteCron('c-1'),
    ]) {
      await act();
      expect(Array.isArray(useRemoteStore.getState().crons), 'crons 必须仍是数组').toBe(true);
    }
  });
});

// ───────────────────────────────────────────────────────────────────────────────
// 连接级拒绝（限流 4029 / 未连接与超时 -32000）不得放大成刷新风暴（2026-10-07）
//
// 真机事故：手机端单分钟 222 个 RPC、单窗 145 次被限流，连接被拖到 rttMax 3095ms
// 后以 1006 断开。链路是「越限流越重试、越重试越限流」：
//   ① 旧实现 `Promise.all` 六合一 —— 任一被拒即整批 reject，`sessionsLoaded`
//      永远不置真，界面钉在加载态；
//   ② 尾部仍无条件追加 race.list / digests / applyStatus —— 令牌桶见底时这三格
//      必被拒，白白把桶抽得更干。
// 本组钉死这两个口径。
describe('连接级拒绝不得放大刷新风暴', () => {
  /** 会话列表返回合法数组（让「列表落地」这一路径可达）。 */
  const FRESH_SESSIONS = [{ id: 's-fresh' }] as never;

  /** 逐个方法定制回包；未列出的方法一律返回 `{}`。 */
  function callsByMethod(overrides: Record<string, () => Promise<unknown>>): void {
    vi.spyOn(client, 'call').mockImplementation(((method: string) => {
      const fn = overrides[method];
      return fn ? fn() : Promise.resolve({});
    }) as unknown as typeof client.call);
  }

  it('4029 限流：不追加 race.list / digests / applyStatus（自激回路的燃料）', async () => {
    seedSentinels();
    const race = useRemoteStore.getState().refreshRaces;
    const digests = useRemoteStore.getState().refreshDigests;
    const applyStatus = useRemoteStore.getState().refreshSubagentApplyStatus;
    callsByMethod({ 'cron.list': () => Promise.reject(new RpcError(4029, 'rate_limited')) });
    await useRemoteStore.getState().refreshAll();
    expect(race, '被限流时不得再打 race.list').not.toHaveBeenCalled();
    expect(digests, '被限流时不得再打 session.digests').not.toHaveBeenCalled();
    expect(applyStatus, '被限流时不得再打 subagent applyStatus').not.toHaveBeenCalled();
  });

  it('-32000（未连接 / 超时）同样抑制追加', async () => {
    seedSentinels();
    const race = useRemoteStore.getState().refreshRaces;
    callsByMethod({ 'approval.list': () => Promise.reject(new RpcError(-32000, 'timeout')) });
    await useRemoteStore.getState().refreshAll();
    expect(race).not.toHaveBeenCalled();
  });

  it('单个投影被拒不影响会话列表落地：sessionsLoaded 仍置真（杀死自激的核心锚点）', async () => {
    // 旧实现下 `Promise.all` 因 cron.list 被拒而整批 reject → sessionsLoaded 恒 false
    // → SessionPage 兜底重试环永久重试。这里钉住「部分失败也要让列表落地」。
    seedSentinels();
    callsByMethod({
      'session.list': () => Promise.resolve(FRESH_SESSIONS),
      'cron.list': () => Promise.reject(new RpcError(4029, 'rate_limited')),
    });
    await useRemoteStore.getState().refreshAll();
    const s = useRemoteStore.getState();
    expect(s.sessionsLoaded, '会话列表已落地就必须标记已加载').toBe(true);
    expect((s.sessions as { id: string }[]).map((x) => x.id)).toEqual(['s-fresh']);
    expect(Array.isArray(s.crons), '被拒的投影保持现值').toBe(true);
  });

  it('listArchived 被拒时保持旧归档列表（不得清空）', async () => {
    // 旧实现是 `.catch(() => [])`：一次连接级失败就把归档页清空，与
    // `refreshArchivedSessions` 的既定意图（网络抖动不要清空页面）相悖。
    seedSentinels();
    callsByMethod({
      'session.list': () => Promise.resolve(FRESH_SESSIONS),
      'session.listArchived': () => Promise.reject(new RpcError(4029, 'rate_limited')),
    });
    await useRemoteStore.getState().refreshAll();
    const s = useRemoteStore.getState();
    expect((s.archivedSessions as { id: string }[]).map((x) => x.id)).toEqual(['a-seed']);
  });

  it('无链路级失败时仍照常追加（不得把正常路径一并砍掉）', async () => {
    seedSentinels();
    callsByMethod({ 'session.list': () => Promise.resolve(FRESH_SESSIONS) });
    await useRemoteStore.getState().refreshAll();
    expect(useRemoteStore.getState().refreshRaces).toHaveBeenCalled();
    expect(useRemoteStore.getState().refreshDigests).toHaveBeenCalled();
    expect(useRemoteStore.getState().refreshSubagentApplyStatus).toHaveBeenCalled();
  });

  it('返回值的成败口径：六投影全成 → true；任一被拒 → false（HomePage 手动刷新据此报成败）', async () => {
    // `HomePage.handleManualRefresh` 真实消费这个布尔值（`listRes.value === true`）决定
    // 成功触觉还是失败 toast。**不得**按「主列表恰好落地」放宽 —— 用户显式下拉刷新时
    // 在限流下等到的必须是如实的失败，否则就是冒认成功。
    seedSentinels();
    callsByMethod({ 'session.list': () => Promise.resolve(FRESH_SESSIONS) });
    expect(await useRemoteStore.getState().refreshAll(), '六投影全 resolve').toBe(true);
    seedSentinels();
    callsByMethod({
      'session.list': () => Promise.resolve(FRESH_SESSIONS),
      'notification.list': () => Promise.reject(new RpcError(4029, 'rate_limited')),
    });
    expect(await useRemoteStore.getState().refreshAll(), '有一个被拒就是失败').toBe(false);
  });

  it('普通 Error（连接生命周期整批 reject）同样算链路级：不追加尾部', async () => {
    // `RpcClient.rejectAllPending`（onclose / disconnect / 连接重置）用的是 `new Error(msg)`，
    // 按构造只可能来自连接生命周期，不是服务端应答 —— 门必须认它，否则重连窗口仍会追加。
    seedSentinels();
    const race = useRemoteStore.getState().refreshRaces;
    callsByMethod({ 'session.list': () => Promise.reject(new Error('connection reset')) });
    await useRemoteStore.getState().refreshAll();
    expect(race).not.toHaveBeenCalled();
  });

  it('★ 触发源归因：按 reason 计数，汇出后清零（2026-10-08 归因口径）', async () => {
    // 真机只测得到「有突发」（单窗 76 次被限流 ≈ 5.3/s），测不到是谁触发的 ——
    // 十几个调用点逐点猜无法收口，故这里钉住计数与「汇出即清零」。
    seedSentinels();
    __resetRefreshReasonsForTest();
    callsByMethod({});
    const warn = vi.spyOn(mlog, 'warn').mockImplementation(() => undefined);
    await useRemoteStore.getState().refreshAll('list-changed');
    await useRemoteStore.getState().refreshAll('list-changed');
    await useRemoteStore.getState().refreshAll('auth-ok');
    emitRefreshReasons();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![2], 'scope=perf.refreshAll').toMatchObject({
      total: 3,
      byReason: { 'list-changed': 2, 'auth-ok': 1 },
    });
    warn.mockClear();
    emitRefreshReasons();
    expect(warn, '汇出即清零：无新计数不再发').not.toHaveBeenCalled();
  });
});
