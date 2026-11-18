/**
 * @vitest-environment jsdom
 *
 * remoteStore 赛马单调版本化快照消费：
 *  - 带完整 `(producerEpoch, seq, race, viewModel)` 推送时原地单调应用，不发冗余 `race.list`；
 *  - 旧 epoch / 重复 `seq` / 乱序 `seq <= cur` 一律丢弃；
 *  - `seq` 跳号时触发定向 `race.get` 补齐权威快照；
 *  - 滞后于当前已推送 `seq` 的慢响应 `race.list` / `race.get` 不得覆盖较新推送态；
 *  - 老桌面不带序列/快照体的 `race.updated` 回落整表 `race.list`。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  handler: undefined as ((method: string, params: unknown) => void) | undefined,
}));

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(
    await importOriginal<typeof import('../rpc/client')>(),
    {
      methods: {
        onEvent: (fn: (method: string, params: unknown) => void) => {
          captured.handler = fn;
          return () => undefined;
        },
      },
    },
  ),
);

import { client, useRemoteStore } from './remoteStore';
import type { RemoteRaceGroup } from '../rpc/protocol';

const callMock = vi.mocked(client.call);

function getEventHandler(): ((method: string, params: unknown) => void) | undefined {
  return captured.handler;
}

function makeGroup(id: string, overrides: Partial<RemoteRaceGroup> = {}): RemoteRaceGroup {
  return {
    id,
    prompt: 'race prompt',
    stage: 'planning',
    repairRound: 0,
    roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' } },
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
    ...overrides,
  };
}

describe('remoteStore · 赛马单调快照同步', () => {
  beforeEach(() => {
    useRemoteStore.setState({
      races: [],
      raceViewModels: {},
      raceCursors: {},
      racesLoaded: false,
    });
    callMock.mockReset();
    // 触发一次模块级事件注册以获取 event listener；client 已 mock
  });

  it('有序推送原地应用且不打冗余 race.list；乱序/旧代际丢弃；跳号触发 race.get', async () => {
    const emit = getEventHandler();
    expect(emit).toBeTypeOf('function');

    const r1 = makeGroup('r1', { stage: 'planning', producerEpoch: 10, seq: 1, revision: 1 });
    emit?.('race.updated', {
      raceId: 'r1',
      producerEpoch: 10,
      seq: 1,
      revision: 1,
      race: r1,
    });
    expect(useRemoteStore.getState().races[0]?.stage).toBe('planning');
    expect(useRemoteStore.getState().raceViewModels['r1']?.stage).toBe('planning');
    expect(callMock).not.toHaveBeenCalled();

    const r2 = makeGroup('r1', { stage: 'rebuttal', producerEpoch: 10, seq: 2, revision: 2 });
    emit?.('race.updated', {
      raceId: 'r1',
      producerEpoch: 10,
      seq: 2,
      revision: 2,
      race: r2,
    });
    expect(useRemoteStore.getState().races[0]?.stage).toBe('rebuttal');

    // 旧代际 + 重复/乱序 seq <= 2 → 全部丢弃
    emit?.('race.updated', {
      raceId: 'r1',
      producerEpoch: 9,
      seq: 99,
      revision: 99,
      race: makeGroup('r1', { stage: 'done', producerEpoch: 9, seq: 99, revision: 99 }),
    });
    emit?.('race.updated', {
      raceId: 'r1',
      producerEpoch: 10,
      seq: 2,
      revision: 2,
      race: makeGroup('r1', { stage: 'done', producerEpoch: 10, seq: 2, revision: 2 }),
    });
    emit?.('race.updated', {
      raceId: 'r1',
      producerEpoch: 10,
      seq: 1,
      revision: 1,
      race: makeGroup('r1', { stage: 'done', producerEpoch: 10, seq: 1, revision: 1 }),
    });
    expect(useRemoteStore.getState().races[0]?.stage).toBe('rebuttal');
    expect(callMock).not.toHaveBeenCalled();

    // 跳号 seq: 2 -> 4 → 定向 race.get 补全权威快照
    const recovered = makeGroup('r1', { stage: 'judging', awaitingDecision: true, producerEpoch: 10, seq: 4, revision: 4 });
    callMock.mockResolvedValueOnce(recovered);
    emit?.('race.updated', {
      raceId: 'r1',
      producerEpoch: 10,
      seq: 4,
      revision: 4,
      race: recovered,
    });
    expect(callMock).toHaveBeenCalledWith('race.get', { raceId: 'r1' }, 15_000);
    await vi.waitFor(() => expect(useRemoteStore.getState().races[0]?.stage).toBe('judging'));
    expect(useRemoteStore.getState().raceCursors['r1']).toEqual({ producerEpoch: 10, seq: 4, revision: 4 });
  });

  it('慢速 race.list 滞后响应不得回退已推送的较新版本', async () => {
    const emit = getEventHandler();
    emit?.('race.updated', {
      raceId: 'r1',
      producerEpoch: 10,
      seq: 5,
      revision: 5,
      race: makeGroup('r1', { stage: 'building', producerEpoch: 10, seq: 5, revision: 5 }),
    });

    callMock.mockResolvedValueOnce([
      makeGroup('r1', { stage: 'planning', producerEpoch: 10, seq: 2, revision: 2 }),
    ]);
    await useRemoteStore.getState().refreshRaces();
    expect(useRemoteStore.getState().races[0]?.stage).toBe('building');
    expect(useRemoteStore.getState().raceCursors['r1']?.seq).toBe(5);
  });

  it('老版无序列与无快照体 race.updated 自动回落 race.list', async () => {
    const emit = getEventHandler();
    callMock.mockResolvedValueOnce([makeGroup('r1', { stage: 'auditing' })]);
    emit?.('race.updated', { raceId: 'r1', event: { type: 'race.stage', stage: 'auditing' } });
    expect(callMock).toHaveBeenCalledWith('race.list', undefined, 15_000);
    await vi.waitFor(() => expect(useRemoteStore.getState().races[0]?.stage).toBe('auditing'));
  });
});
