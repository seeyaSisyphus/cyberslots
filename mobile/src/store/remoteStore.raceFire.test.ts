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

vi.mock('../rpc/client', () => {
  class RpcError extends Error {
    constructor(
      public code: number,
      message: string,
    ) {
      super(message);
    }
  }
  class RpcClient {
    call = vi.fn(() => Promise.resolve({}));
    onEvent(): () => void {
      return () => undefined;
    }
    onState(): () => void {
      return () => undefined;
    }
  }
  return { RpcClient, RpcError };
});

import { client, useRemoteStore } from './remoteStore';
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
    });
    expect(callMock).toHaveBeenCalledWith(
      'race.create',
      expect.objectContaining({
        parentSessionId: 'host',
        prompt: 'task with racer C',
        racerC: true,
      }),
      expect.any(Number),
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
