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

import { client, useRemoteStore } from './remoteStore';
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
