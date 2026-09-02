/**
 * @vitest-environment jsdom
 *
 * remoteStore 赛马发令数据流：
 * - refreshRaceDefaults 拉取并写入桌面默认配置；
 * - fireRace 调用 race.create，成功后把返回投影就地插入 races，
 *   让 RaceStatusPill 立即出现（不等 5s 轮询）；
 * - race.list 非数组载荷安全降级为空数组。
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
import type { RemoteRaceCreateResult, RemoteRaceDefaults, RemoteRaceGroup } from '../rpc/protocol';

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
  createdAt: 1,
  updatedAt: 2,
};

describe('remoteStore 赛马发令数据流', () => {
  beforeEach(() => {
    useRemoteStore.setState({ races: [], raceDefaults: null });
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

  it('race.list 返回非数组时 refreshRaces 安全降级为空', async () => {
    callMock.mockResolvedValueOnce({} as never);
    await useRemoteStore.getState().refreshRaces('host');
    expect(useRemoteStore.getState().races).toEqual([]);
  });
});
