// @vitest-environment jsdom
/**
 * JudgePanel · 回看态初审意见可见性回归（2026-09-30 用户报障「回看看不到初审意见」）。
 *
 * 病根：初审意见横幅此前只内联在「采纳决策」分支（AdoptStep）里 —— 一旦采纳
 * （suggest 点采纳 / auto 自动采纳 / designate 预决策），评审关口与回看关口都
 * 没有任何入口，初审意见作为产出物整块消失。
 *
 * 两条口径：
 * 1. readOnly（回看）无最终方案时，初审意见仍必须可达（它是独立产出物）；
 * 2. readOnly 有最终方案时，初审横幅必须与最终方案同屏渲染。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RaceGroup } from '@shared/race';
import { useChatStore } from '../../store/chatStore';
import JudgePanel from './JudgePanel';

function makeRace(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'r1',
    prompt: '设计一个缓存层',
    cwd: 'C:/work',
    parentSessionId: 'parent-1',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'omp', modelId: 'deepseek' },
    },
    stage: 'judging',
    sessions: { racerA: 'sess-a', racerB: 'sess-b' },
    artifacts: { planA: '# Plan A', planB: '# Plan B' },
    finalPlanVersion: 1,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  };
}

const REC = {
  strategy: 'adoptA' as const,
  summary: 'A 的边界处理更稳',
  detail: '初审全文：A 胜出，因为……',
};

describe('JudgePanel · 回看态初审意见可见性', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useChatStore.setState({ settings: { language: 'zh' } as never });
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

  it('回看态无最终方案：初审意见横幅与全文入口仍可达', async () => {
    const race = makeRace({ finalPlan: undefined, preJudgeRecommendation: REC, adopt: { strategy: 'adoptA' } });
    await act(async () => {
      root.render(<JudgePanel race={race} readOnly />);
    });
    expect(container.textContent).toContain('A 的边界处理更稳');
    const detail = [...container.querySelectorAll('button')].find((b) => b.textContent === '展开');
    expect(detail).toBeTruthy();
    // 详情按钮必须真开弹窗（渲染层出口，不是死按钮）
    await act(async () => {
      detail!.click();
    });
    // 详情弹窗走 OverlaySurface mode="window"（portal 到 document.body），
    // 不能只查 container —— 否则弹窗已正常打开也会被判成「死按钮」。
    expect(document.body.textContent).toContain('初审全文：A 胜出，因为……');
  });

  it('回看态有最终方案：初审横幅与最终方案同屏共存', async () => {
    const race = makeRace({ finalPlan: '# 最终方案', preJudgeRecommendation: REC, adopt: { strategy: 'adoptA' } });
    await act(async () => {
      root.render(<JudgePanel race={race} readOnly />);
    });
    expect(container.textContent).toContain('最终方案');
    expect(container.textContent).toContain('A 的边界处理更稳');
  });

  it('无初审推荐时横幅不渲染（不伪造产出物）', async () => {
    const race = makeRace({ finalPlan: '# 最终方案', adopt: { strategy: 'adoptA' } });
    await act(async () => {
      root.render(<JudgePanel race={race} readOnly />);
    });
    expect(container.textContent).not.toContain('推荐：');
  });

  // 出方案等待窗口（已采纳、最终方案未出）：初审意见同样必须可达 ——
  // 此前它只活在 AdoptStep，采纳那一刻起就整块消失。
  it('出方案等待窗口：初审意见横幅仍可达', async () => {
    const race = makeRace({
      finalPlan: undefined,
      preJudgeRecommendation: REC,
      adopt: { strategy: 'adoptA' },
    });
    await act(async () => {
      root.render(<JudgePanel race={race} />);
    });
    expect(container.textContent).toContain('A 的边界处理更稳');
    expect(container.textContent).toContain('裁判正在按');
  });
});
