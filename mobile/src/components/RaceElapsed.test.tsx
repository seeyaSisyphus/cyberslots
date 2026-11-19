// @vitest-environment jsdom
/**
 * 移动端赛马用时端到端回归：
 * 1. RaceStatsCard：当前阶段首回合未落账（race.stats 为空或缺当前阶段）时合成占位行，
 *    token/费用列显示 `—`，实时显示走针耗时；叠加 stageElapsedMs + stageClockId 单调外推，
 *    拒绝乱序倒退。
 * 2. RacePage：executionRoles（执行者/裁判/审计/初审）与 racerRoles 卡片都在右侧展示
 *    实时或已落账时长，且不影响原有 statusSpan 文本与无计时字段夹具。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(
    await importOriginal<typeof import('../rpc/client')>(),
    { call: async () => null },
  ),
);

import type { RaceViewModel } from '@shared/raceViewModel';
import {
  makeTestRaceViewModel,
  type MakeTestRaceViewModelOptions,
  type TestRaceGroupOverrides,
} from '@test/raceViewModelFixture';
import RaceStatsCard from './RaceStatsCard';
import RacePage from '../pages/RacePage';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';

function makeRace(
  overrides: TestRaceGroupOverrides = {},
  vmOverrides: Partial<RaceViewModel<string>> = {},
  options: MakeTestRaceViewModelOptions = {},
): RaceViewModel<string> {
  return makeTestRaceViewModel(
    {
      id: 'r-elapsed-1',
      prompt: '实现多引擎并发用时展示',
      stage: 'building',
      parentSessionId: 'parent-1',
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'claude', modelId: 'sonnet' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'kimi', modelId: 'kimi/k3.1-pro' },
        auditor: { engine: 'codex', modelId: 'gpt-5' },
      },
      sessions: {
        racerA: 'sa',
        racerB: 'sb',
        judge: 'sj',
        builder: 'sbuild',
        auditor: 'saudit',
      },
      roleAt: { builder: 200_000 - 65_000 },
      stageAt: 200_000 - 65_000,
      stats: {
        building: {
          durationMs: 6_120_000 - 65_000,
          inputTokens: 0,
          outputTokens: 0,
          roleDurations: { builder: 6_120_000 - 65_000 },
        },
      },
      artifacts: { planA: '1', planB: '1' },
      finalPlan: 'plan',
      finalPlanVersion: 1,
      adopt: { strategy: 'adoptA' },
      createdAt: 1000,
      updatedAt: 2000,
      ...overrides,
    },
    {
      stageClock: {
        running: true,
        elapsedMs: 6_120_000,
        clockId: 'r-elapsed-1:building',
      },
      ...vmOverrides,
    } as Partial<RaceViewModel>,
    {
      includeBodies: false,
      now: 200_000,
      sessionStatuses: {
        racerA: 'idle',
        racerB: 'idle',
        judge: 'idle',
        builder: 'running',
        auditor: 'idle',
      },
      activities: { builder: '⚙ Bash...' },
      ...options,
    },
  );
}

describe('移动端赛马首回合统计占位与角色耗时展示', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(200_000);
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      races: [],
      raceViewModels: {},
      refreshRaces: vi.fn().mockResolvedValue(undefined),
      settings: { displayCurrency: 'usd', cnyRate: 7.2 } as never,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('RaceStatsCard：执行阶段首回合未落账（stats 无 building）时合成实时行，token/费用列显示 —', async () => {
    const race = makeRace(
      {
        stats: {
          planning: { durationMs: 60_000, inputTokens: 1_000, outputTokens: 200, costUsd: 1.5 },
        },
      },
      {
        stageClock: {
          running: true,
          elapsedMs: 125_000,
          clockId: 'r-elapsed-1:building',
        },
      },
    );

    await act(async () => {
      root.render(<RaceStatsCard race={race} />);
    });

    expect(host.textContent).toContain('执行');
    expect(host.textContent).toContain('2m 05s');
    expect(host.textContent).toContain('—');
    expect(host.textContent).toContain('总计');
    expect(host.textContent).toContain('3m 05s');

    // 乱序较小帧不会把阶段走针拉倒退
    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    await act(async () => {
      root.render(
        <RaceStatsCard
          race={{
            ...race,
            stageClock: { running: true, elapsedMs: 12_000, clockId: 'r-elapsed-1:building' },
          }}
        />,
      );
    });
    expect(host.textContent).toContain('2m 08s');
  });

  it('RacePage：执行者卡片在「进行中」旁显示角色用时并按秒走针，规划期已冲线选手也保留本阶段用时', async () => {
    const buildingRace = makeRace();
    useRemoteStore.setState({ raceViewModels: { [buildingRace.id]: buildingRace } });

    await act(async () => {
      root.render(<RacePage raceId={buildingRace.id} />);
    });

    const elapsedBadges = [...host.querySelectorAll('[data-testid="race-role-elapsed"]')].map(
      (el) => el.textContent,
    );
    expect(elapsedBadges).toContain('1h 42m');

    // 规划期：racerA 已冲线 45s、racerB 仍在跑 1m 05s
    const planningRace = makeRace(
      {
        stage: 'planning',
        artifacts: { planA: '1' },
        roleAt: { racerB: 200_000 - 65_000 },
        stats: {
          planning: {
            durationMs: 45_000,
            inputTokens: 0,
            outputTokens: 0,
            roleDurations: { racerA: 45_000 },
          },
        },
      },
      {
        stageClock: { running: true, elapsedMs: 65_000, clockId: 'r-elapsed-1:planning' },
      },
      {
        sessionStatuses: { racerA: 'idle', racerB: 'running', builder: 'idle' },
      },
    );
    useRemoteStore.setState({ raceViewModels: { [planningRace.id]: planningRace } });
    await act(async () => {
      root.render(<RacePage raceId={planningRace.id} />);
    });

    const planBadges = [...host.querySelectorAll('[data-testid="race-role-elapsed"]')].map(
      (el) => el.textContent,
    );
    expect(planBadges).toEqual(['45s', '1m 05s']);

    // 交叉反驳期：选手 A 处于 idle + backgroundPending（前台回合已收尾等 drain），
    // 选手 B 处于 running，两张选手卡都必须显示「进行中」及各自的 16m 42s 用时
    const rebuttalRace = makeRace(
      {
        stage: 'rebuttal',
        artifacts: { planA: '1', planB: '1' },
        roleAt: { racerA: 200_000 - 1_002_000, racerB: 200_000 - 1_002_000 },
        stats: {},
      },
      {
        stageClock: { running: true, elapsedMs: 1_002_000, clockId: 'r-elapsed-1:rebuttal' },
      },
      {
        sessionStatuses: { racerA: 'idle', racerB: 'running', builder: 'idle' },
        backgroundPendingRoles: ['racerA'],
        activities: {
          racerA: '## ⚔ 反驳（只谈对手方案的内容）',
          racerB: '💭 Initial hypothesis...',
        },
      },
    );
    useRemoteStore.setState({ raceViewModels: { [rebuttalRace.id]: rebuttalRace } });
    await act(async () => {
      root.render(<RacePage raceId={rebuttalRace.id} />);
    });

    const rebuttalBadges = [...host.querySelectorAll('[data-testid="race-role-elapsed"]')].map(
      (el) => el.textContent,
    );
    expect(rebuttalBadges).toEqual(['16m 42s', '16m 42s']);
  });
});
