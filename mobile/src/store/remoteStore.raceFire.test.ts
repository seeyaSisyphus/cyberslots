/**
 * @vitest-environment jsdom
 *
 * remoteStore 赛马发令数据流：
 * - refreshRaceDefaults 拉取并写入桌面默认配置；
 * - fireRace 调用 race.create，成功后把返回投影就地插入 races，
 *   让 RaceStatusPill 立即出现（不等 5s 轮询）；
 * - race.list 非数组载荷安全降级为空数组。
 *
 * 裁判决策闭环（race.adopt/revise/finalize/artifact）：
 * - 成功时用返回的最新投影就地覆盖 races，返回 true；失败返回 false；
 * - loadRaceArtifact 把正文缓存进 raceArtifacts（key = raceId:kind）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hasOlderMessages } from '../pages/messageWindow';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { client, useRemoteStore } from './remoteStore';
import { partializePersistedState, type PersistedState } from './remotePersist';
import type { RemoteRaceCreateResult, RemoteRaceDefaults, RemoteRaceGroup, RemoteMessage } from '../rpc/protocol';

const callMock = vi.mocked(client.call);

const defaults: RemoteRaceDefaults = {
  enableRacerC: false,
  defaultPreJudgeMode: 'off',
  roles: {
    racerA: { engine: 'codex', modelId: '', effort: '' },
    racerB: { engine: 'kimi', modelId: '', effort: '' },
  },
};

const group: RemoteRaceGroup = {
  id: 'r-new',
  prompt: 'new task',
  stage: 'planning',
  repairRound: 0,
  roles: {},
  sessions: {},
  roleViews: {},
  finalPlanVersion: 0,
  hasFinalPlan: false,
  awaitingDecision: false,
  awaitingFinalize: false,
  preJudgeReviewing: false,
  maxRepairRounds: 3,
  createdAt: 1,
  updatedAt: 2,
};

describe('remoteStore 赛马发令数据流', () => {
  beforeEach(() => {
    useRemoteStore.setState({ races: [], racesLoaded: false, raceDefaults: null });
    callMock.mockReset();
  });

  it('refreshRaceDefaults 写入 race.defaults 响应', async () => {
    callMock.mockResolvedValueOnce(defaults);
    await useRemoteStore.getState().refreshRaceDefaults();
    expect(callMock).toHaveBeenCalledWith('race.defaults', undefined, 15_000);
    expect(useRemoteStore.getState().raceDefaults).toEqual(defaults);
  });

  it('fireRace 成功后把返回投影插入 races 首位并去重', async () => {
    const result: RemoteRaceCreateResult = { raceId: group.id, race: group };
    callMock.mockResolvedValueOnce(result);
    const old: RemoteRaceGroup = { ...group, id: 'r-old', updatedAt: 1 };
    useRemoteStore.setState({ races: [old, { ...group }] });

    const out = await useRemoteStore.getState().fireRace({
      parentSessionId: 'host',
      prompt: 'new task',
      roles: {},
    });
    expect(out?.raceId).toBe('r-new');
    expect(useRemoteStore.getState().races.map((r) => r.id)).toEqual(['r-new', 'r-old']);
  });
  it('fireRace 正确透传 racerC 标志给 race.create', async () => {
    const result: RemoteRaceCreateResult = { raceId: group.id, race: group };
    callMock.mockResolvedValueOnce(result);

    await useRemoteStore.getState().fireRace({
      parentSessionId: 'host',
      prompt: 'task with racer C',
      roles: {},
      racerC: true,
      maxRepairRounds: 8,
    });
    expect(callMock).toHaveBeenCalledWith(
      'race.create',
      expect.objectContaining({
        parentSessionId: 'host',
        prompt: 'task with racer C',
        racerC: true,
        maxRepairRounds: 8,
      }),
      expect.any(Number),
    );
  });

  it('fireRace 把文档附件合并进 race.create 的 attachments（旧 images 字段保留）', async () => {
    const result: RemoteRaceCreateResult = { raceId: group.id, race: group };
    callMock.mockResolvedValueOnce(result);
    // 夹具必须**跨超时档**，否则本组断言无判别力（契约 203）：sendTimeoutMs 的附件项
    // 是 `ceil(bytes / 1e6) * 8s` 的整档取整，几张小文档与 1 字符图片落在同一档
    // （都是 1 档 = 8s），「只按图片缩放」的退化实现照样算出 38s，`>30s` 恒真。
    // 这里把主文档放大到 1,000,000 字符：图片 1 + 文档 1,000,004 = 1,000,005 字节
    // → ceil = 2 档（16s），故带文档 = 30s + 16s = 46s；仅图片 = 1 字节 → 1 档 = 38s。
    // 两个值不同，退化实现必红（对照组见下一条用例）。
    const bigDocBase64 = 'A'.repeat(1_000_000);
    const documents = [
      { name: '任务.pdf', mime: 'application/pdf', dataBase64: bigDocBase64 },
      { name: '数据.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', dataBase64: 'Qg==' },
    ];
    await useRemoteStore.getState().fireRace({
      parentSessionId: 'host',
      prompt: '带文档发令',
      roles: {},
      images: [{ mime: 'image/png', dataBase64: 'a' }],
      documents,
    });
    const payload = callMock.mock.calls[0]![1] as Record<string, unknown>;
    expect(payload.images).toEqual([{ mime: 'image/png', dataBase64: 'a' }]);
    expect(payload.attachments).toEqual(documents);
    // 超时把图片 + 文档体积一起计入（仅按图片缩放会让大文档在慢上行下确定性超时）。
    expect(callMock.mock.calls[0]![2]).toBe(46_000);
  });

  it('fireRace 超时对照：同一张图不带文档只到 38s（上条 46s 的可失败性自检）', async () => {
    const result: RemoteRaceCreateResult = { raceId: group.id, race: group };
    callMock.mockResolvedValueOnce(result);
    await useRemoteStore.getState().fireRace({
      parentSessionId: 'host',
      prompt: '带文档发令',
      roles: {},
      images: [{ mime: 'image/png', dataBase64: 'a' }],
    });
    // 图片 1 字节 → ceil(1 / 1e6) = 1 档（8s）→ 30s + 8s = 38s。
    // 与上条 46s 相差整整一档，正是那 1,000,000 字符文档贡献的：把 fireRace 的
    // 体积估算改回「只算 images」，上条立刻红成 38_000，而本条保持绿。
    expect(callMock.mock.calls[0]![2]).toBe(38_000);
  });

  it('fireRace 没有文档时不下发 attachments 键（wire 形状对旧桌面不变）', async () => {
    const result: RemoteRaceCreateResult = { raceId: group.id, race: group };
    callMock.mockResolvedValueOnce(result);
    await useRemoteStore.getState().fireRace({ parentSessionId: 'host', prompt: 'p', roles: {} });
    const payload = callMock.mock.calls[0]![1] as Record<string, unknown>;
    expect('attachments' in payload).toBe(false);
  });

  it('P0-1 & P2-4：setRacePreJudgeMode 原子透传 preJudgeConfig 与 designateComment', async () => {
    const updated: RemoteRaceGroup = {
      ...group,
      preJudgeMode: 'auto',
      roles: { ...group.roles, preJudge: { engine: 'kimi', modelId: 'k3', effort: 'high' } },
    };
    callMock.mockResolvedValueOnce(updated);
    const ok = await useRemoteStore.getState().setRacePreJudgeMode('r-new', {
      mode: 'auto',
      preJudgeConfig: { engine: 'kimi', modelId: 'k3', effort: 'high' },
    });
    expect(ok).toBe(true);
    expect(callMock).toHaveBeenCalledWith(
      'race.setPreJudgeMode',
      {
        raceId: 'r-new',
        mode: 'auto',
        preJudgeConfig: { engine: 'kimi', modelId: 'k3', effort: 'high' },
      },
      15_000,
    );

    callMock.mockResolvedValueOnce({ ...group, preJudgeMode: 'designate', designateStrategy: 'adoptB' });
    const okDesignate = await useRemoteStore.getState().setRacePreJudgeMode('r-new', {
      mode: 'designate',
      designateStrategy: 'adoptB',
      designateComment: '按 B 实施并保留测试',
    });
    expect(okDesignate).toBe(true);
    expect(callMock).toHaveBeenCalledWith(
      'race.setPreJudgeMode',
      {
        raceId: 'r-new',
        mode: 'designate',
        designateStrategy: 'adoptB',
        designateComment: '按 B 实施并保留测试',
      },
      15_000,
    );
  });

  it('race.list 返回非数组时 refreshRaces 安全降级为空', async () => {
    callMock.mockResolvedValueOnce({} as never);
    await useRemoteStore.getState().refreshRaces('host');
    expect(useRemoteStore.getState().races).toEqual([]);
    expect(useRemoteStore.getState().racesLoaded).toBe(true);
  });

  it('refreshRaces 失败保留上一次赛马列表（锁屏/断连不清空页面）', async () => {
    useRemoteStore.setState({ races: [group], racesLoaded: true });
    callMock.mockRejectedValueOnce(new Error('not connected'));
    await useRemoteStore.getState().refreshRaces();
    expect(useRemoteStore.getState().races).toEqual([group]);
    expect(useRemoteStore.getState().racesLoaded).toBe(true);
  });
});

describe('remoteStore 赛马裁判决策闭环', () => {
  beforeEach(() => {
    useRemoteStore.setState({ races: [group], raceArtifacts: {} });
    callMock.mockReset();
  });

  it('adoptRace 调 race.adopt 并用返回投影就地覆盖', async () => {
    const decided: RemoteRaceGroup = { ...group, stage: 'judging', adoptStrategy: 'preferA' };
    callMock.mockResolvedValueOnce(decided);
    const ok = await useRemoteStore.getState().adoptRace('r-new', 'preferA', '以 A 为主线');
    expect(ok).toBe(true);
    expect(callMock).toHaveBeenCalledWith('race.adopt', { raceId: 'r-new', strategy: 'preferA', comment: '以 A 为主线' }, 15_000);
    expect(useRemoteStore.getState().races[0]?.adoptStrategy).toBe('preferA');
  });

  it('reviseRace 调 race.revise 并更新 lastAnnotation 投影', async () => {
    callMock.mockResolvedValueOnce({ ...group, stage: 'judging', hasFinalPlan: true, lastAnnotation: '补充回退步骤' });
    const ok = await useRemoteStore.getState().reviseRace('r-new', '补充回退步骤');
    expect(ok).toBe(true);
    expect(callMock).toHaveBeenCalledWith('race.revise', { raceId: 'r-new', annotation: '补充回退步骤' }, 15_000);
    expect(useRemoteStore.getState().races[0]?.lastAnnotation).toBe('补充回退步骤');
  });

  it('finalizeRace 调 race.finalize；失败（状态门槛拒绝）返回 false', async () => {
    callMock.mockResolvedValueOnce({ ...group, stage: 'building' });
    const ok = await useRemoteStore.getState().finalizeRace('r-new');
    expect(ok).toBe(true);
    expect(callMock).toHaveBeenCalledWith('race.finalize', { raceId: 'r-new' }, 15_000);
    expect(useRemoteStore.getState().races[0]?.stage).toBe('building');

    callMock.mockRejectedValueOnce(new Error('race_invalid_state'));
    expect(await useRemoteStore.getState().finalizeRace('r-new')).toBe(false);
  });

  it('loadRaceArtifact 缓存正文；失败不污染缓存并返回 false', async () => {
    callMock.mockResolvedValueOnce({ kind: 'planA', text: '# 方案 A 正文' });
    const ok = await useRemoteStore.getState().loadRaceArtifact('r-new', 'planA');
    expect(ok).toBe(true);
    expect(useRemoteStore.getState().raceArtifacts['r-new:planA']).toBe('# 方案 A 正文');

    callMock.mockRejectedValueOnce(new Error('method_not_found'));
    expect(await useRemoteStore.getState().loadRaceArtifact('r-new', 'planB')).toBe(false);
    expect(useRemoteStore.getState().raceArtifacts['r-new:planB']).toBeUndefined();
  });

  it('eliminateRacer / retryRacer 透传 role 参数并用返回投影覆盖', async () => {
    callMock.mockResolvedValueOnce({ ...group, eliminated: ['racerB'] });
    expect(await useRemoteStore.getState().eliminateRacer('r-new', 'racerB')).toBe(true);
    expect(callMock).toHaveBeenCalledWith('race.eliminateRacer', { raceId: 'r-new', role: 'racerB' }, 15_000);
    expect(useRemoteStore.getState().races[0]?.eliminated).toEqual(['racerB']);

    callMock.mockResolvedValueOnce(group);
    expect(await useRemoteStore.getState().retryRacer('r-new', 'racerA')).toBe(true);
    expect(callMock).toHaveBeenCalledWith('race.retryRacer', { raceId: 'r-new', role: 'racerA' }, 15_000);
  });

  it('overrideRaceAudit / acceptPreJudge / dismissPreJudge 调用对应 RPC；失败返回 false', async () => {
    callMock.mockResolvedValueOnce({ ...group, stage: 'done', delivered: true, auditOverridden: true });
    expect(await useRemoteStore.getState().overrideRaceAudit('r-new')).toBe(true);
    expect(callMock).toHaveBeenCalledWith('race.overrideAudit', { raceId: 'r-new' }, 15_000);
    expect(useRemoteStore.getState().races[0]?.auditOverridden).toBe(true);

    callMock.mockResolvedValueOnce({ ...group, stage: 'judging', adoptStrategy: 'adoptA' });
    expect(await useRemoteStore.getState().acceptPreJudge('r-new')).toBe(true);
    expect(callMock).toHaveBeenCalledWith('race.acceptPreJudge', { raceId: 'r-new' }, 15_000);

    callMock.mockResolvedValueOnce(group);
    expect(await useRemoteStore.getState().dismissPreJudge('r-new')).toBe(true);
    expect(callMock).toHaveBeenCalledWith('race.dismissPreJudge', { raceId: 'r-new' }, 15_000);

    callMock.mockRejectedValueOnce(new Error('race_invalid_state'));
    expect(await useRemoteStore.getState().acceptPreJudge('r-new')).toBe(false);
  });

  it('loadRaceMessages 以 tail 窗口拉取；失败保留旧缓存并返回 false', async () => {
    callMock.mockResolvedValueOnce({ total: 300, items: [] });
    expect(await useRemoteStore.getState().loadRaceMessages('r-new', 'racerA')).toBe(true);
    expect(callMock).toHaveBeenCalledWith('race.messages', { raceId: 'r-new', role: 'racerA', limit: 120, tail: true }, 30_000);

    const cached = [{ kind: 'text' as const, id: 'm1', turnId: 1, text: '旧输出', streaming: false, createdAt: 1 }];
    useRemoteStore.setState({ raceMessages: { 'r-new:racerA': cached } });
    callMock.mockRejectedValueOnce(new Error('timeout'));
    expect(await useRemoteStore.getState().loadRaceMessages('r-new', 'racerA')).toBe(false);
    expect(useRemoteStore.getState().raceMessages['r-new:racerA']).toEqual(cached);
  });
});

/**
 * 队列持久化投影（契约 35/308）：`documentDatas` 是纯内存 base64 载荷，持久化时
 * 必须剥离（否则撑爆 localStorage）；`documentCount` 必须保留（重启后队列行仍能
 * 提示「带 N 个文件」，编辑回填靠内存载荷、不靠持久化）。
 */
describe('remoteStore 持久化投影：文档载荷剥离与计数保留', () => {
  const base: PersistedState = {
    relayUrl: 'ws://relay',
    relayCandidates: [],
    hostId: 'h1',
    deviceToken: 't1',
    deviceId: 'd1',
    deviceName: 'phone',
    queues: {},
    drafts: {},
    draftFiles: {},
    locallyRead: {},
  };

  it('★ 剥离 documentDatas、保留 documentCount（按长度派生），且草稿文档不进持久化', () => {
    const persisted = partializePersistedState({
      ...base,
      queues: {
        s1: [
          {
            id: 'q1',
            text: '带文件',
            createdAt: 1,
            documentDatas: [
              { name: 'a.pdf', mime: 'application/pdf', dataBase64: 'QQ==' },
              { name: 'b.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', dataBase64: 'Qg==' },
            ],
            // 旧字段（内存值）不应盖过真实载荷长度。
            documentCount: 9,
          },
        ],
      },
      // 纯内存草稿：即便调用方把整个 store 传进来，投影也只取白名单键。
      ...({ draftDocs: { s1: [{ key: 'k1', name: 'a.pdf', mime: 'application/pdf', size: 1, dataBase64: 'QQ==' }] } } as object),
    } as PersistedState);

    const item = persisted.queues.s1![0]! as unknown as Record<string, unknown>;
    expect(item.documentCount).toBe(2);
    expect('documentDatas' in item).toBe(false);
    // 整份投影里绝不能出现 base64 本体或草稿文档。
    expect(JSON.stringify(persisted)).not.toContain('QQ==');
    expect('draftDocs' in persisted).toBe(false);
  });

  it('documentDatas 已剥离（水合后的旧队列）时沿用 documentCount', () => {
    const persisted = partializePersistedState({
      ...base,
      queues: { s1: [{ id: 'q1', text: 't', createdAt: 1, documentCount: 3 }] },
    });
    expect((persisted.queues.s1![0]! as unknown as Record<string, unknown>).documentCount).toBe(3);
  });
});

function makeRaceTextMsgs(start: number, endExclusive: number): RemoteMessage[] {
  const out: RemoteMessage[] = [];
  for (let i = start; i < endExclusive; i++) {
    out.push({
      kind: 'text',
      id: `m-${i}`,
      turnId: i,
      text: `step ${i}`,
      streaming: false,
      createdAt: i * 10,
    });
  }
  return out;
}

describe('loadRaceMessages + loadOlderRaceMessages · 泳道窗口分页与保顶', () => {
  beforeEach(() => {
    useRemoteStore.getState().unpair();
    callMock.mockReset();
    useRemoteStore.setState({
      races: [{ ...group, id: 'r-win', sessions: { racerA: 'sess-1' } }],
    });
  });

  it('tail 初始化窗口后可按 offset + 锚点分页拉回更早消息，且 2s 尾部轮询不丢弃已展开前缀', async () => {
    const all = makeRaceTextMsgs(0, 160);
    callMock.mockImplementation(async (method, params) => {
      if (method !== 'race.messages') return {};
      const p = params as { tail?: boolean; offset?: number; limit?: number };
      const limit = p.limit ?? 120;
      const items = p.tail ? all.slice(-limit) : all.slice(p.offset ?? 0, (p.offset ?? 0) + limit);
      return { total: all.length, items };
    });

    // 1. 首轮拉取 tail 120 条（[30..149]）
    const ok = await useRemoteStore.getState().loadRaceMessages('r-win', 'racerA');
    expect(ok).toBe(true);
    let win = useRemoteStore.getState().raceMessageWindows['r-win:racerA']!;
    expect(win.start).toBe(40);
    expect(win.total).toBe(160);
    expect(hasOlderMessages(win)).toBe(true);
    expect(useRemoteStore.getState().raceMessages['r-win:racerA']![0]!.id).toBe('m-40');

    // 2. 向上翻页：请求 { offset: 0, limit: 41 }（含 1 条锚点 m-40）并执行 beforeApply
    const beforeApply = vi.fn();
    const res = await useRemoteStore.getState().loadOlderRaceMessages('r-win', 'racerA', { beforeApply });
    expect(res).toBe('applied');
    expect(beforeApply).toHaveBeenCalledWith(false);
    expect(callMock).toHaveBeenLastCalledWith('race.messages', {
      raceId: 'r-win',
      role: 'racerA',
      offset: 0,
      limit: 41,
    }, 30_000);

    win = useRemoteStore.getState().raceMessageWindows['r-win:racerA']!;
    expect(win.start).toBe(0);
    expect(hasOlderMessages(win)).toBe(false);
    expect(useRemoteStore.getState().raceMessages['r-win:racerA']).toHaveLength(160);
    expect(useRemoteStore.getState().raceMessages['r-win:racerA']![0]!.id).toBe('m-0');

    // 3. 2s 尾部轮询：服务端新增 10 条（total=170），tail 120 返回 [50..169]；前缀 [0..49] 必须保留！
    all.push(...makeRaceTextMsgs(160, 170));
    await useRemoteStore.getState().loadRaceMessages('r-win', 'racerA');
    const finalMsgs = useRemoteStore.getState().raceMessages['r-win:racerA']!;
    expect(finalMsgs).toHaveLength(170);
    expect(finalMsgs[0]!.id).toBe('m-0');
    expect(finalMsgs[169]!.id).toBe('m-169');
  });

  it('锚点校验失败（紧邻其后消息 id 不符）拒绝前插并返回 failed', async () => {
    const all = makeRaceTextMsgs(0, 150);
    callMock.mockResolvedValueOnce({ total: 150, items: all.slice(30, 150) });
    await useRemoteStore.getState().loadRaceMessages('r-win', 'racerA');

    // 第 count 条（下标 30）返回错位 id
    const shifted = makeRaceTextMsgs(0, 31);
    shifted[30] = { ...shifted[30]!, id: 'wrong-anchor' };
    callMock.mockResolvedValueOnce({ total: 155, items: shifted });

    const beforeApply = vi.fn();
    const res = await useRemoteStore.getState().loadOlderRaceMessages('r-win', 'racerA', { beforeApply });
    expect(res).toBe('failed');
    expect(beforeApply).not.toHaveBeenCalled();
    expect(useRemoteStore.getState().raceMessages['r-win:racerA']).toHaveLength(120);
  });

  it('尾部突发跳过中间一段时保留缺口并由 loadOlderRaceMessages 先补齐 gap', async () => {
    const all = makeRaceTextMsgs(0, 120);
    callMock.mockResolvedValueOnce({ total: 120, items: all });
    await useRemoteStore.getState().loadRaceMessages('r-win', 'racerA');

    // 一次突发推高 140 条：total=260，tail 120 只覆盖 [140..259]，留下 gap [120..140)
    const burst = makeRaceTextMsgs(0, 260);
    callMock.mockResolvedValueOnce({ total: 260, items: burst.slice(140, 260) });
    await useRemoteStore.getState().loadRaceMessages('r-win', 'racerA');

    let win = useRemoteStore.getState().raceMessageWindows['r-win:racerA']!;
    expect(win.gap).toEqual({ start: 120, end: 140 });
    expect(hasOlderMessages(win)).toBe(true);

    // 补缺口请求 { offset: 120, limit: 21 }（含锚点 m-140）
    callMock.mockResolvedValueOnce({ total: 260, items: burst.slice(120, 141) });
    const beforeApply = vi.fn();
    const res = await useRemoteStore.getState().loadOlderRaceMessages('r-win', 'racerA', { beforeApply });
    expect(res).toBe('applied');
    expect(beforeApply).toHaveBeenCalledWith(true);

    win = useRemoteStore.getState().raceMessageWindows['r-win:racerA']!;
    expect(win.gap).toBeUndefined();
    expect(useRemoteStore.getState().raceMessages['r-win:racerA']).toHaveLength(260);
  });

  it('角色会话更换（重跑/调参）时以新会话重建窗口，不与旧会话历史混拼', async () => {
    callMock.mockResolvedValueOnce({ total: 140, items: makeRaceTextMsgs(20, 140) });
    await useRemoteStore.getState().loadRaceMessages('r-win', 'racerA');
    expect(useRemoteStore.getState().raceMessageWindows['r-win:racerA']?.start).toBe(20);

    // 角色重开新 session
    useRemoteStore.setState({
      races: [{ ...group, id: 'r-win', sessions: { racerA: 'sess-2' } }],
    });
    callMock.mockResolvedValueOnce({ total: 2, items: makeRaceTextMsgs(0, 2) });
    await useRemoteStore.getState().loadRaceMessages('r-win', 'racerA');

    const win = useRemoteStore.getState().raceMessageWindows['r-win:racerA']!;
    expect(win.sessionId).toBe('r-win:racerA:sess-2');
    expect(win.start).toBe(0);
    expect(win.items).toHaveLength(2);
  });
});
