// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RaceGroup } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';
import { useChatStore } from '../../store/chatStore';
import RaceStatsCard from './RaceStatsCard';

function makeRace(overrides: Partial<RaceGroup> = {}): RaceViewModel {
  return makeTestRaceViewModel({
    id: 'r-desk-stats-1',
    prompt: '桌面首回合统计占位测试',
    cwd: '/repo',
    parentSessionId: 'p1',
    stage: 'building',
    stageAt: Date.now() - 95_000,
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'kimi', modelId: 'k3' },
      auditor: { engine: 'omp', modelId: 'deepseek' },
    },
    sessions: {},
    artifacts: {},
    annotations: [],
    finalPlanVersion: 1,
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  });
}

describe('desktop RaceStatsCard · 首回合未落账实时占位', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useChatStore.setState({ settings: { language: 'zh', displayCurrency: 'usd', cnyRate: 7.2 } as never });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('首回合 stats 为空但 stageAt 已起表时立刻渲染当期实时耗时（token/费用显示 —）', async () => {
    await act(async () => {
      root.render(<RaceStatsCard race={makeRace({ stage: 'planning', stats: undefined })} />);
    });
    expect(container.textContent).toContain('规划');
    expect(container.textContent).toContain('1m 35s');
    expect(container.textContent).toContain('—');
  });

  it('前序阶段已落账 + 当前执行首回合未落账：同时渲染前序数据与当期实时耗时', async () => {
    await act(async () => {
      root.render(
        <RaceStatsCard
          race={makeRace({
            stage: 'building',
            stats: {
              planning: { durationMs: 60_000, inputTokens: 1_000, outputTokens: 200, costUsd: 1.5 },
            },
          })}
        />,
      );
    });
    expect(container.textContent).toContain('执行');
    expect(container.textContent).toContain('1m 35s');
    expect(container.textContent).toContain('2m 35s');
    expect(container.textContent).toContain('—');
  });

  it('未匹配费率阶段不显示 $0.00 / ¥0（展示 —），部分计价时总计前缀 ≥', async () => {
    useChatStore.setState({ settings: { language: 'zh', displayCurrency: 'cny', cnyRate: 7.2 } as never });
    await act(async () => {
      root.render(
        <RaceStatsCard
          race={makeRace({
            stage: 'done',
            stats: {
              planning: { durationMs: 60_000, inputTokens: 1_000, outputTokens: 200, costUsd: 1 },
              building: { durationMs: 30_000, inputTokens: 50_000, outputTokens: 5_000, costUsd: 0 },
            },
          })}
        />,
      );
    });
    expect(container.textContent).toContain('—');
    expect(container.textContent).toContain('≥¥7.20');
    expect(container.textContent).not.toContain('¥0');
  });
});
