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
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import JudgePanel from './JudgePanel';

function makeRace(overrides: Partial<RaceGroup> = {}): RaceViewModel {
  return makeTestRaceViewModel({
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
  });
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
    useRaceStore.setState({ races: {} });
    useChatStore.setState({ ui: {} } as never);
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

describe('JudgePanel · 初审评审中卡片高度稳定', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useChatStore.setState({ settings: { language: 'zh' } as never, ui: {} as never });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    useRaceStore.setState({ races: {} });
    useChatStore.setState({ ui: {} } as never);
  });

  it('预览槽位恒定 48px：正文从空到多行、再变短都不改变卡片高度', async () => {
    const race = makeRace({
      preJudgeMode: 'suggest',
      sessions: { racerA: 'sess-a', racerB: 'sess-b', preJudge: 'sess-pre' },
    });
    await act(async () => {
      root.render(<JudgePanel race={race} />);
    });
    expect(container.textContent).toContain('AI 初审评审中');
    const slot = container.querySelector('[data-testid="race-prejudge-preview"]');
    expect(slot).toBeTruthy();
    // 高度由固定槽位承担，而不是由流式正文撑开（maxHeight 会随内容 0→48 跳变）。
    expect(slot!.className).toContain('h-12');
    expect(slot!.className).not.toContain('max-h');
    const fixedClass = slot!.className;

    const seed = async (text: string): Promise<Element | null> => {
      await act(async () => {
        // 预览取正文要先过 fork 继承切片（`sliceInheritedHistory` 需要会话 meta 的
        // forkSeedCount）；此前只 seed ui 时预览恒为空，槽位高度测试因此假红。
        useChatStore.setState({
          sessions: [{ id: 'sess-pre', forkSeedCount: 0, status: 'running' } as never],
          ui: { 'sess-pre': { messages: [{ kind: 'text', id: 't1', turnId: 1, text, createdAt: 1 }] } },
        } as never);
      });
      return container.querySelector('[data-testid="race-prejudge-preview"]');
    };

    // 多行正文：槽位类名（含 h-12）不变。
    const long = await seed('第一行\n第二行\n第三行\n第四行\n第五行');
    expect(long).toBeTruthy();
    expect(long!.className).toBe(fixedClass);
    expect(long!.textContent).toContain('第五行');

    // 正文变短：仍不变。
    const short = await seed('一行');
    expect(short).toBeTruthy();
    expect(short!.className).toBe(fixedClass);
  });
  it('AI 初审等待态显示实时已耗时（取 turnStartedAt / race.stageAt）', async () => {
    const now = Date.now();
    useChatStore.setState({
      sessions: [{ id: 'sess-pre', forkSeedCount: 0, status: 'running' } as never],
      ui: { 'sess-pre': { messages: [], turnStartedAt: now - 25_000 } },
    } as never);
    const race = makeRace({
      preJudgeMode: 'suggest',
      sessions: { racerA: 'sess-a', racerB: 'sess-b', preJudge: 'sess-pre' },
    });
    await act(async () => {
      root.render(<JudgePanel race={race} />);
    });
    expect(container.textContent).toContain('25s');
  });
});
