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
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceGroup } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import JudgePanel from './JudgePanel';
import RaceView from './RaceView';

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
    expect(container.textContent).toContain('策略：采纳 A');
    expect(container.textContent).toContain('裁判会话创建中');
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

describe('JudgePanel · 方案一结构收敛（单主轴聚焦 + 参考条）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    window.cyberslots = {
      ...window.cyberslots,
      raceGet: vi.fn().mockResolvedValue(null),
      sessionShadowRefusal: vi.fn().mockResolvedValue(null),
      sessionMessagesGet: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
      engineConfigsGet: vi.fn().mockResolvedValue({
        codex: { catalogModels: [], reasoningEffort: '', model: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
        kimi: { providers: [], exists: false },
        claude: { modelLabels: null, installed: false },
        opencode: { installed: false },
        omp: { installed: false },
        dsh: { installed: false },
        pi: { installed: false, models: [] },
      }),
      opencodeCatalogGet: vi.fn().mockResolvedValue({ models: [], defaults: {} }),
      ompCatalogGet: vi.fn().mockResolvedValue({ models: [] }),
      dshCatalogGet: vi.fn().mockResolvedValue({ models: [], presets: [] }),
    };
    useChatStore.setState({
      settings: { language: 'zh' } as never,
      sessions: [
        {
          id: 'sess-judge',
          engine: 'antigravity',
          title: '裁判',
          cwd: 'C:/work',
          chatMode: 'work',
          modelId: 'gemini-4-carbon',
          permissionMode: 'default',
          planMode: true,
          status: 'running',
          forkSeedCount: 0,
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        } as never,
      ],
      ui: {
        'sess-judge': {
          hydrated: true,
          turnStartedAt: Date.now() - 10_000,
          messages: [
            { kind: 'user', id: 'u1', turnId: 1, text: '裁判任务', createdAt: 10 },
            { kind: 'text', id: 't1', turnId: 1, text: '裁判思考输出中', streaming: true, createdAt: 20 },
          ],
          models: { current: 'gemini-4-carbon', available: ['gemini-4-carbon'] },
          modes: { current: 'default', available: ['default'], planMode: true },
          commands: [],
        } as never,
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    document.body.innerHTML = '';
    useRaceStore.setState({ races: {}, activeRaceId: null });
    useChatStore.setState({ sessions: [], activeSessionId: null, ui: {} } as never);
  });

  it('已采纳且裁判会话运行中：单条 RaceLane 头部承载策略胶囊，无独立白卡且可放大 LaneZoom', async () => {
    const race = makeRace({
      preJudgeMode: 'auto',
      preJudgeRecommendation: REC,
      adopt: { strategy: 'preferA' },
      sessions: { racerA: 'sess-a', racerB: 'sess-b', judge: 'sess-judge' },
    });
    await act(async () => {
      root.render(<JudgePanel race={race} />);
    });

    // 策略胶囊合入裁判泳道头，旧独立状态条消失
    expect(container.textContent).toContain('AI 自动采纳：以 A 为准，结合其余');
    expect(container.textContent).not.toContain('AI 已自动采纳');
    expect(container.textContent).not.toContain('正在生成方案');
    expect(container.textContent).toContain('裁判思考输出中');

    // 页面内仅存在唯一一个 BrandSpinner（消除双重 loading）
    const spinners = Array.from(container.querySelectorAll('svg')).filter((svg) =>
      Boolean(svg.querySelector('.brand-sparkle')),
    );
    expect(spinners).toHaveLength(1);

    // 泳道头 ⤢ 放大可打开 LaneZoom（直接复用泳道头，无重复 header 与直播/轨迹页签）
    const zoomBtn = Array.from(container.querySelectorAll('button[aria-label="放大查看"]')).find(
      (b) => !b.closest('.group-collapse'),
    ) as HTMLButtonElement | undefined;
    expect(zoomBtn).toBeTruthy();
    await act(async () => {
      zoomBtn!.click();
    });
    const overlay = container.querySelector('[data-airspace-safe="race-view-overlay"]');
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).not.toContain('直播');
    expect(overlay!.textContent).not.toContain('轨迹');
    expect(overlay!.querySelector('button[aria-label="关闭（Esc）"]')).not.toBeNull();
    expect(overlay!.textContent).toContain('裁判思考输出中');
  });

  it('前序方案与初审参考条：快捷芯片打开 A 方案弹窗，对比按钮展开内联双栏并可切反驳页签', async () => {
    const race = makeRace({
      artifacts: {
        planA: '# 方案 A 全文',
        rebuttalA: '# 反驳 A 内容',
        planB: '# 方案 B 全文',
        rebuttalB: '# 反驳 B 内容',
      },
      preJudgeRecommendation: REC,
      adopt: { strategy: 'adoptA' },
      sessions: { racerA: 'sess-a', racerB: 'sess-b', judge: 'sess-judge' },
    });
    await act(async () => {
      root.render(<JudgePanel race={race} />);
    });

    // 1. 点击 [A 方案] 快捷芯片直接弹出方案 A 全文
    const chipA = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'A 方案');
    expect(chipA).toBeTruthy();
    await act(async () => {
      chipA!.click();
    });
    expect(document.body.textContent).toContain('方案 A 全文');
    const closeZoom = document.body.querySelector('button[aria-label="关闭（Esc）"]') as HTMLButtonElement | null;
    expect(closeZoom).not.toBeNull();
    await act(async () => {
      closeZoom!.click();
    });

    // 2. 默认对比抽屉收起，点击 [对比] 后展开并支持切换 [⚔ 反驳·辩护]
    const collapseBox = container.querySelector('.group-collapse');
    expect(collapseBox).not.toBeNull();
    expect(collapseBox!.className).not.toContain('expanded');

    const compareBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('对比'),
    );
    expect(compareBtn).toBeTruthy();
    expect(compareBtn!.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      compareBtn!.click();
    });
    expect(collapseBox!.className).toContain('expanded');
    expect(compareBtn!.getAttribute('aria-expanded')).toBe('true');
    expect(collapseBox!.textContent).toContain('方案 A 全文');
    expect(collapseBox!.textContent).toContain('方案 B 全文');

    const rebuttalTab = Array.from(collapseBox!.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('反驳·辩护'),
    );
    expect(rebuttalTab).toBeTruthy();
    await act(async () => {
      rebuttalTab!.click();
    });
    expect(collapseBox!.textContent).toContain('反驳 A 内容');
  });

  it('RaceView 阶段焦点自动收拢：未采纳展示顶层双栏对比，采纳后自动收起为单主轴', async () => {
    const base = makeRace({
      stage: 'judging',
      adopt: undefined,
      preJudgeRecommendation: REC,
      artifacts: { planA: '# 方案 A 标题', planB: '# 方案 B 标题' },
      sessions: { racerA: 'sess-a', racerB: 'sess-b', judge: 'sess-judge' },
    });
    useRaceStore.setState({ races: { r1: base }, activeRaceId: 'r1' });

    await act(async () => {
      root.render(<RaceView raceId="r1" />);
    });
    // 未采纳：顶层 max-w-[1320px] 双栏对比在场，且不出现参考条对比钮
    expect(container.querySelector('.max-w-\\[1320px\\]')).not.toBeNull();
    expect(container.textContent).toContain('提交决策，让裁判出方案');

    // 采纳后：顶层双栏收起，全页收敛为单主轴（参考条 + 裁判泳道）
    await act(async () => {
      useRaceStore.setState({
        races: {
          r1: makeRace({
            stage: 'judging',
            adopt: { strategy: 'preferA' },
            preJudgeMode: 'auto',
            preJudgeRecommendation: REC,
            artifacts: { planA: '# 方案 A 标题', planB: '# 方案 B 标题' },
            sessions: { racerA: 'sess-a', racerB: 'sess-b', judge: 'sess-judge' },
          }),
        },
      });
    });
    expect(container.querySelector('.max-w-\\[1320px\\]')).toBeNull();
    expect(container.textContent).toContain('A 方案');
    expect(container.textContent).toContain('B 方案');
    expect(container.textContent).toContain('AI 自动采纳：以 A 为准，结合其余');
    expect(container.textContent).toContain('裁判思考输出中');
  });

  it('裁判工作中停止按钮支持二段原地确认（首次武装、3秒内二次点击才调用 stopRole）', async () => {
    const race = makeRace({
      preJudgeMode: 'auto',
      preJudgeRecommendation: REC,
      adopt: { strategy: 'preferA' },
      sessions: { racerA: 'sess-a', racerB: 'sess-b', judge: 'sess-judge' },
    });
    const origStopRole = useRaceStore.getState().stopRole;
    const stopSpy = vi.fn().mockResolvedValue(true);
    useRaceStore.setState({ stopRole: stopSpy });
    try {
      await act(async () => {
        root.render(<JudgePanel race={race} />);
      });
      const stopBtn = container.querySelector('svg.lucide-square')?.closest('button') as HTMLButtonElement | null;
      expect(stopBtn).not.toBeNull();
      await act(async () => {
        stopBtn?.click();
      });
      expect(stopSpy).not.toHaveBeenCalled();
      expect(stopBtn?.textContent).toContain('确认停止？');

      await act(async () => {
        stopBtn?.click();
      });
      expect(stopSpy).toHaveBeenCalledTimes(1);
      expect(stopSpy).toHaveBeenCalledWith('judge');
    } finally {
      useRaceStore.setState({ stopRole: origStopRole });
    }
  });
});
