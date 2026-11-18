// @vitest-environment jsdom
/**
 * RaceStatsCard 赛马统计卡测试：
 * - 用时列与各统计项均挂载 whitespace-nowrap 防折行；
 * - 超过 1 分钟的用时值（如 1m 23s）完整单行呈现；
 * - 5 列网格列宽合理分配。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RemoteRaceGroup } from '../rpc/protocol';
import RaceStatsCard from './RaceStatsCard';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';

describe('RaceStatsCard · 赛马统计不换行测试', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('用时值与表头均包含 whitespace-nowrap，长用时（1m 23s）不折行', async () => {
    const race: RemoteRaceGroup = {
      id: 'race-stats-1',
      prompt: '测试赛马统计',
      stage: 'done',
      repairRound: 0,
      roles: {
        racerA: { engine: 'codex' },
        racerB: { engine: 'kimi' },
      },
      sessions: { racerA: 'sa', racerB: 'sb' },
      roleViews: {},
      artifacts: {},
      finalPlanVersion: 0,
      hasFinalPlan: false,
      awaitingDecision: false,
      awaitingFinalize: false,
      preJudgeReviewing: false,
      maxRepairRounds: 3,
      interrupted: false,
      stats: {
        planning: {
          durationMs: 83_000, // 1m 23s
          inputTokens: 527_706,
          outputTokens: 21_172,
          costUsd: 0.12,
        },
      },
      createdAt: 1000,
      updatedAt: 2000,
    };

    await act(async () => {
      root.render(<RaceStatsCard race={race} />);
    });

    // 1. 验证时长格式化结果为 "1m 23s"
    expect(container.textContent).toContain('1m 23s');

    // 2. 找到所有呈现 "1m 23s" 的元素（明细行与总计行）
    const durationSpans = Array.from(container.querySelectorAll('span')).filter(
      (el) => el.textContent?.trim() === '1m 23s',
    );
    expect(durationSpans.length).toBeGreaterThanOrEqual(2);

    // 3. 所有用时元素必须带有 whitespace-nowrap 类，禁止折行
    for (const span of durationSpans) {
      expect(span.className).toContain('whitespace-nowrap');
    }

    // 4. 表头中的用时列也带有 whitespace-nowrap
    const headerTimeSpan = Array.from(container.querySelectorAll('span')).find(
      (el) => el.textContent?.trim() === '用时',
    );
    expect(headerTimeSpan).not.toBeUndefined();
    expect(headerTimeSpan?.className).toContain('whitespace-nowrap');
  });

  it('进行中的阶段（rebuttal）展示动态用时与 BrandSpinner，绝不显示 0s', async () => {
    const race: RemoteRaceGroup = {
      id: 'race-stats-2',
      prompt: '测试赛马统计',
      stage: 'rebuttal',
      stageAt: Date.now() - 45_000,
      repairRound: 0,
      roles: {
        racerA: { engine: 'codex' },
        racerB: { engine: 'kimi' },
      },
      sessions: { racerA: 'sa', racerB: 'sb' },
      roleViews: {},
      artifacts: {},
      finalPlanVersion: 0,
      hasFinalPlan: false,
      awaitingDecision: false,
      awaitingFinalize: false,
      preJudgeReviewing: false,
      maxRepairRounds: 3,
      interrupted: false,
      stats: {
        planning: {
          durationMs: 60_000,
          inputTokens: 10_000,
          outputTokens: 5_000,
          costUsd: 0.1,
        },
        rebuttal: {
          durationMs: 0,
          inputTokens: 20_000,
          outputTokens: 8_000,
          costUsd: 0.2,
        },
      },
      createdAt: 1000,
      updatedAt: 2000,
    };

    await act(async () => {
      root.render(<RaceStatsCard race={race} />);
    });

    // 1. 交叉反驳绝不展示 "0s"
    expect(container.textContent).not.toMatch(/交叉反驳\s*0s/);

    // 2. 包含反驳阶段的动态用时 "45s"
    expect(container.textContent).toContain('45s');

    // 3. 包含 BrandSpinner loading 动效
    const sparkles = container.querySelectorAll('.brand-sparkle');
    expect(sparkles.length).toBeGreaterThanOrEqual(1);
  });

  it('等人工/无在飞回合（stageAt 缺省）→ 显示「已暂停」且无 loading 动效', async () => {
    // 计时口径：用时只算 AI 跑的时间。等用户决策/审核、故障待处理期间
    // 主进程不置 stageAt（停表），卡片不得显示「进行中」误导为 AI 还在跑。
    const race: RemoteRaceGroup = {
      id: 'race-stats-paused',
      prompt: '测试赛马停表',
      stage: 'judging',
      // 关键：stageAt 缺省 = 没有 AI 在跑。
      repairRound: 0,
      roles: {
        racerA: { engine: 'codex' },
        racerB: { engine: 'kimi' },
      },
      sessions: { racerA: 'sa', racerB: 'sb' },
      roleViews: {},
      artifacts: {},
      finalPlanVersion: 0,
      hasFinalPlan: false,
      awaitingDecision: true,
      awaitingFinalize: false,
      preJudgeReviewing: false,
      maxRepairRounds: 3,
      interrupted: false,
      stats: {
        judging: { durationMs: 42_000, inputTokens: 1_000, outputTokens: 500, costUsd: 0.01 },
      },
      createdAt: 1000,
      updatedAt: 2000,
    };

    await act(async () => {
      root.render(<RaceStatsCard race={race} />);
    });

    // 已暂停：不谎报「进行中」，也不转 loading。
    expect(container.textContent).toContain('已暂停');
    expect(container.textContent).not.toContain('进行中');
    expect(container.querySelectorAll('.brand-sparkle').length).toBe(0);
    // 已入账的用时照常展示（停表不等于清零）。
    expect(container.textContent).toContain('42s');
  });

  it('未匹配费率的阶段与总计展示「—」而非 ¥0；混合已计价与未计价阶段总计带「≥」下限符号', async () => {
    const prevSettings = useRemoteStore.getState().settings;
    useRemoteStore.setState({ settings: { displayCurrency: 'cny', cnyRate: 7.2 } as never });
    const partialRace: RemoteRaceGroup = {
      id: 'race-stats-partial',
      prompt: '部分未计价测试',
      stage: 'done',
      repairRound: 0,
      roles: { racerA: { engine: 'codex' }, builder: { engine: 'antigravity', modelId: 'custom-unpriced' } },
      sessions: { racerA: 'sa', builder: 'sb' },
      roleViews: {},
      artifacts: {},
      finalPlanVersion: 0,
      hasFinalPlan: false,
      awaitingDecision: false,
      awaitingFinalize: false,
      preJudgeReviewing: false,
      maxRepairRounds: 3,
      interrupted: false,
      stats: {
        planning: { durationMs: 10_000, inputTokens: 10_000, outputTokens: 1_000, costUsd: 1 },
        building: { durationMs: 20_000, inputTokens: 50_000, outputTokens: 2_000, costUsd: 0 },
      },
      createdAt: 1000,
      updatedAt: 2000,
    };

    try {
      await act(async () => {
        root.render(<RaceStatsCard race={partialRace} />);
      });

      expect(container.textContent).toContain('—');
      expect(container.textContent).toContain('≥¥7.20');
      expect(container.textContent).not.toContain('¥0');
      const grids = Array.from(container.querySelectorAll('div[class*="grid-cols-"]'));
      expect(grids.length).toBe(4);
      for (const grid of grids) {
        expect(grid.className).toContain('grid-cols-[1fr_56px_52px_52px_56px]');
      }
    } finally {
      useRemoteStore.setState({ settings: prevSettings });
    }
  });
});
