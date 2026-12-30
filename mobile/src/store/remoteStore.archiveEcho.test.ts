/**
 * @vitest-environment jsdom
 *
 * 手机端左滑归档「回声竞态」回归（2026-10-01 实测：已弹「已归档」toast，卡片
 * 消失后又立刻回来）：
 *  - 归档前生成的 session.updated 推送在乐观移除后落地 → 墓碑拦截，不复活卡片；
 *  - 归档前发出的 session.list 旧快照回包落地 → 墓碑过滤（refreshSessions 与
 *    refreshAll / listChanged 对账路径同口径）；
 *  - 撤销 / 归档页还原成功解除墓碑 → 对账回包能把会话带回首页；
 *  - session.list 并发乱序：后发先回的新回包不被先发后回的旧回包覆盖（epoch）；
 *  - 墓碑 5s 过期自动放行（另一端真还原等真实变化不被永久压制）。
 */
import { beforeEach, describe, expect, it, vi, beforeAll } from 'vitest';
import { useI18nStore } from '../i18n';

import { client, useRemoteStore, type ToastItem } from './remoteStore';
import { resetRefreshGate } from './remoteRefreshGate';
import type { SessionSummary } from '../rpc/protocol';
import { RpcError } from '../rpc/client';

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    engine: 'codex',
    title: `会话 ${id}`,
    cwd: 'D:/lab/proj',
    status: 'idle',
    chatMode: 'chat',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function ids(): string[] {
  return useRemoteStore.getState().sessions.map((s) => s.id);
}

beforeEach(() => {
  // 刷新闸是模块级状态（单飞 + 2s 冷却跨用例存活），每个用例先归零，避免前一用例
  // 的冷却窗口把本用例的 refreshSessions 静默吞掉。
  resetRefreshGate();
  useRemoteStore.setState({
    sessions: [],
    archivedSessions: [],
    sessionsLoaded: true,
    archivedLoaded: true,
    dispatching: {},
    streamBySession: {},
    digests: {},
    toast: null,
    // 旁路噪音：真实 showToast/refreshDigests 等会挂 setTimeout / 再发 RPC，与本组
    // 断言无关，换成 no-op 保持用例密闭。
    showToast: vi.fn(),
    refreshDigests: vi.fn().mockResolvedValue(undefined),
    refreshRaces: vi.fn().mockResolvedValue(undefined),
    refreshSubagentApplyStatus: vi.fn().mockResolvedValue(undefined),
  });
});

// 组件/服务文案已接入 i18n：jsdom 的 navigator.language 是 en-US，先把词典钉在中文再断言中文文案。
beforeAll(() => {
  useI18nStore.setState({ locale: 'zh' });
});

describe('归档墓碑：回声不复活刚划走的卡片', () => {
  it('归档成功后，在途的 session.updated 推送不把卡片写回首页', async () => {
    useRemoteStore.setState({ sessions: [summary('s-push-1'), summary('s-push-2')] });
    const call = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
    await useRemoteStore.getState().archiveSession('s-push-1');
    expect(ids()).toEqual(['s-push-2']);

    // 归档前生成的旧推送此刻落地（RPC 已成功、卡片已划走）
    useRemoteStore.getState().handleEvent('session.updated', summary('s-push-1', { status: 'running' }));
    expect(ids()).toEqual(['s-push-2']);
    call.mockRestore();
  });

  it('归档后落地的旧 session.list 快照（仍含已划走会话）不整表覆盖回首页', async () => {
    const gone = summary('s-list-1');
    const kept = summary('s-list-2');
    useRemoteStore.setState({ sessions: [gone, kept] });
    let resolveList!: (v: SessionSummary[]) => void;
    const call = vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.list') return new Promise((resolve) => { resolveList = resolve; });
      return Promise.resolve(undefined);
    });
    const inflight = useRemoteStore.getState().refreshSessions(); // 归档前发出、挂起
    await useRemoteStore.getState().archiveSession('s-list-1');
    // 归档前发出的列表请求此刻回包：快照里还带着刚划走的会话
    resolveList([gone, kept]);
    await inflight; // 旧回包落地：墓碑过滤，不整表覆盖
    expect(ids()).toEqual(['s-list-2']);
    call.mockRestore();
  });

  it('refreshAll（listChanged 对账路径）同样滤掉墓碑会话', async () => {
    const gone = summary('s-all-1');
    const kept = summary('s-all-2');
    useRemoteStore.setState({ sessions: [gone, kept] });
    const call = vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.list') return Promise.resolve([gone, kept]); // 旧快照仍含 gone
      if (method === 'settings.getPublic') return Promise.resolve({ engineOrder: [] });
      return Promise.resolve([]);
    });
    await useRemoteStore.getState().archiveSession('s-all-1');
    await useRemoteStore.getState().refreshAll();
    expect(ids()).toEqual(['s-all-2']);
    call.mockRestore();
  });
});

describe('墓碑生命周期：撤销 / 还原 / 失败回滚 / 过期', () => {
  it('撤销归档解除墓碑：对账刷新把会话带回首页（不解除会被滤掉）', async () => {
    const a = summary('s-undo-1');
    useRemoteStore.setState({ sessions: [a] });
    const toasts: ToastItem[] = [];
    useRemoteStore.setState({
      showToast: (input) => { toasts.push(typeof input === 'string' ? { message: input } : input); },
    });
    const call = vi.spyOn(client, 'call').mockImplementation((method: string) =>
      method === 'session.list' ? Promise.resolve([a]) : Promise.resolve(undefined));
    await useRemoteStore.getState().archiveSession('s-undo-1');
    expect(ids()).toEqual([]);
    expect(toasts[0]?.actionLabel).toBe('撤销');
    await toasts[0]!.onAction!();
    expect(ids()).toEqual(['s-undo-1']); // 乐观还原
    await useRemoteStore.getState().refreshSessions(); // 撤销成功后的对账不滤掉刚还原的会话
    expect(ids()).toEqual(['s-undo-1']);
    call.mockRestore();
  });

  it('归档页极速还原（5s 内）解除墓碑：还原后刷新不被滤掉', async () => {
    const a = summary('s-rst-1');
    useRemoteStore.setState({ sessions: [a], archivedSessions: [] });
    const call = vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.list') return Promise.resolve([a]);
      if (method === 'session.listArchived') return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    await useRemoteStore.getState().archiveSession('s-rst-1'); // 墓碑立起
    expect(ids()).toEqual([]);
    expect(await useRemoteStore.getState().restoreArchivedSession('s-rst-1')).toBe(true);
    expect(ids()).toEqual(['s-rst-1']);
    await useRemoteStore.getState().refreshSessions();
    expect(ids()).toEqual(['s-rst-1']);
    call.mockRestore();
  });

  it('归档失败回滚：墓碑解除，refreshSessions 把卡片带回首页', async () => {
    const a = summary('s-fail-1');
    useRemoteStore.setState({ sessions: [a] });
    const call = vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.setArchived') return Promise.reject(new RpcError(4009, 'session busy'));
      if (method === 'session.list') return Promise.resolve([a]);
      if (method === 'session.listArchived') return Promise.resolve([]);
      return Promise.resolve(undefined);
    });
    await useRemoteStore.getState().archiveSession('s-fail-1');
    await vi.waitFor(() => expect(ids()).toEqual(['s-fail-1'])); // 回滚是 void 异步链
    call.mockRestore();
  });

  it('墓碑 5s 过期自动放行：另一端的真实变化不被永久压制', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const a = summary('s-exp-1');
      useRemoteStore.setState({ sessions: [a] });
      const call = vi.spyOn(client, 'call').mockResolvedValue(undefined as never);
      await useRemoteStore.getState().archiveSession('s-exp-1');
      useRemoteStore.getState().handleEvent('session.updated', a);
      expect(ids()).toEqual([]); // 窗口内：回声被拦
      vi.advanceTimersByTime(5_000);
      useRemoteStore.getState().handleEvent('session.updated', a);
      expect(ids()).toEqual(['s-exp-1']); // 过期后放行
      call.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('session.list 请求代次：并发乱序防护', () => {
  it('两次并发 refreshSessions 合流为一次 session.list（单飞），不产生可乱序的第二回包', async () => {
    const resolvers: ((v: unknown) => void)[] = [];
    const call = vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.list') return new Promise((resolve) => { resolvers.push(resolve); });
      return Promise.resolve([]);
    });
    const older = useRemoteStore.getState().refreshSessions();
    const newer = useRemoteStore.getState().refreshSessions();
    // 刷新闸单飞：第二次调用复用第一次的在途请求，宿主只收到一次 session.list。
    // RPC 由刷新闸在微任务里发出，故先等它真正在途再断言。
    await vi.waitFor(() => expect(resolvers).toHaveLength(1));
    resolvers[0]!([summary('s-epoch-new')]);
    await Promise.all([older, newer]);
    expect(ids()).toEqual(['s-epoch-new']);
    // 回包落地后不再冒第二次请求（单飞未退化成两连发）。
    expect(resolvers).toHaveLength(1);
    call.mockRestore();
  });

  it('refreshAll 在途回包不覆盖更新的 refreshSessions 结果（sessions 让位，其余域照常落地）', async () => {
    useRemoteStore.setState({ sessions: [], settings: null, approvals: [] });
    const resolvers: ((v: unknown) => void)[] = [];
    const approvalCard = {
      sessionId: 's-race-2',
      requestId: 'elicitation-1:0',
      isQuestion: true,
      title: '请确认下一步处理方式',
      options: [{ optionId: '1', name: '选项一', kind: 'allow_once' }],
      dangerous: false,
      createdAt: 1_700_000_000_000,
    };
    const call = vi.spyOn(client, 'call').mockImplementation((method: string) => {
      if (method === 'session.list') return new Promise((resolve) => { resolvers.push(resolve); });
      if (method === 'approval.list') return Promise.resolve([approvalCard]);
      if (method === 'settings.getPublic') return Promise.resolve({ engineOrder: ['antigravity'] });
      return Promise.resolve([]);
    });
    const all = useRemoteStore.getState().refreshAll(); // 先发：session.list 挂起
    const newer = useRemoteStore.getState().refreshSessions(); // 后发
    // refreshSessions 的 RPC 在刷新闸微任务里发出，等两路请求都在途再回包。
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    resolvers[1]!([summary('s-race-2')]);
    await newer;
    expect(ids()).toEqual(['s-race-2']);
    resolvers[0]!([summary('s-race-1')]); // 先发的旧快照后回
    await all;
    expect(ids()).toEqual(['s-race-2']); // sessions 让位给更新的 refreshSessions
    expect(useRemoteStore.getState().settings).toEqual({ engineOrder: ['antigravity'] });
    expect(useRemoteStore.getState().approvals.map((a) => a.requestId)).toEqual(['elicitation-1:0']);
    call.mockRestore();
  });
});
