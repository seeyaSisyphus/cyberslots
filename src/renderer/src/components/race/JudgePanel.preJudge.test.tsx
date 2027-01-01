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
import type { UnifiedMessage } from '@shared/types';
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

describe('JudgePanel · 初审评审中实时过程与高度稳定', () => {
  let container: HTMLDivElement;
  let root: Root;
  let sessionMessagesGetMock: ReturnType<typeof vi.fn<(sessionId: string) => Promise<UnifiedMessage[]>>>;

  beforeEach(() => {
    sessionMessagesGetMock = vi.fn<(sessionId: string) => Promise<UnifiedMessage[]>>().mockResolvedValue([]);
    window.cyberslots = {
      ...window.cyberslots,
      sessionShadowRefusal: vi.fn().mockResolvedValue(null),
      sessionMessagesGet: sessionMessagesGetMock,
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
    };
    useChatStore.setState({ settings: { language: 'zh' } as never, sessions: [], ui: {} as never });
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
    useRaceStore.setState({ races: {} });
    useChatStore.setState({ sessions: [], ui: {} } as never);
  });

  it('有会话时复用固定高度 RaceLane 水合直播（含工具/思考/正文），并支持 LaneZoom 放大', async () => {
    const race = makeRace({
      preJudgeMode: 'suggest',
      sessions: { racerA: 'sess-a', racerB: 'sess-b', preJudge: 'sess-pre' },
    });
    await act(async () => {
      root.render(<JudgePanel race={race} />);
    });
    expect(sessionMessagesGetMock).toHaveBeenCalledWith('sess-pre');
    expect(container.textContent).toContain('AI 初审评审中');
    expect(container.textContent).toContain('Codex · gpt-5');
    const laneWrap = container.querySelector('[data-testid="race-prejudge-lane"]');
    expect(laneWrap).toBeTruthy();
    expect(laneWrap!.className).toContain('h-[clamp(240px,34vh,340px)]');
    expect(laneWrap!.className).toContain('max-h-full');
    const fixedClass = laneWrap!.className;

    const seed = async (messages: unknown[]): Promise<void> => {
      await act(async () => {
        useChatStore.setState({
          sessions: [{ id: 'sess-pre', engine: 'codex', forkSeedCount: 0, status: 'running' } as never],
          ui: { 'sess-pre': { hydrated: true, messages } },
        } as never);
      });
    };

    // 工具调用过程可见（旧 3 行预览会完全空白）
    await seed([
      {
        kind: 'tool_call',
        id: 'tc1',
        turnId: 1,
        callId: 'c1',
        name: 'read_file',
        title: 'Read src/main/race/racePrompts.ts',
        status: 'in_progress',
        createdAt: 1,
      },
    ]);
    expect(laneWrap!.className).toBe(fixedClass);
    expect(container.textContent).toContain('racePrompts.ts');

    // 多行正文与思考流到达：外框高度类恒定不变，且内容完整呈现
    await seed([
      {
        kind: 'thinking',
        id: 'th1',
        turnId: 1,
        text: '对比方案 A 与方案 B 的边界条件',
        streaming: true,
        createdAt: 1,
      },
      {
        kind: 'text',
        id: 't1',
        turnId: 1,
        text: '第一行\n第二行\n第三行\n第四行\n第五行',
        streaming: true,
        createdAt: 2,
      },
    ]);
    expect(laneWrap!.className).toBe(fixedClass);
    expect(container.textContent).toContain('第五行');

    // 调整角色为纯图标（契约 664），放大钮可打开 LaneZoom（契约 666）
    const tuneBtn = container.querySelector('button[aria-label="调整角色"]');
    expect(tuneBtn).toBeTruthy();
    expect(tuneBtn!.querySelector('svg.lucide-sliders-horizontal')).not.toBeNull();
    const zoomBtn = container.querySelector('button[aria-label="放大查看"]') as HTMLButtonElement | null;
    expect(zoomBtn).toBeTruthy();
    await act(async () => {
      zoomBtn!.click();
    });
    const overlay = document.querySelector('[data-layer-source="race.laneZoom"]');
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).toContain('AI 初审评审中');
    expect(overlay!.textContent).toContain('第五行');
    expect(overlay!.querySelector('button[aria-label="关闭（Esc）"]')).not.toBeNull();
  });

  it('无会话（spawn 窗口）时退回静态等待态，不挂 RaceLane 也不谎报已停止', async () => {
    const now = Date.now();
    const race = makeRace({
      preJudgeMode: 'suggest',
      stageAt: now - 25_000,
      sessions: { racerA: 'sess-a', racerB: 'sess-b' },
    });
    await act(async () => {
      root.render(<JudgePanel race={race} />);
    });
    expect(container.querySelector('[data-testid="race-prejudge-lane"]')).toBeNull();
    expect(container.textContent).toContain('AI 初审评审中');
    expect(container.textContent).toContain('25s');
    expect(container.textContent).not.toContain('已停止');
    const tuneBtn = [...container.querySelectorAll('button')].find((b) =>
      (b.textContent ?? '').includes('调整角色'),
    );
    expect(tuneBtn).toBeTruthy();
    expect(tuneBtn!.querySelector('svg.lucide-sliders-horizontal')).not.toBeNull();
  });

  it('AI 初审等待态显示实时已耗时（取 turnStartedAt / race.stageAt）', async () => {
    const now = Date.now();
    useChatStore.setState({
      sessions: [{ id: 'sess-pre', engine: 'codex', forkSeedCount: 0, status: 'running' } as never],
      ui: { 'sess-pre': { hydrated: true, messages: [], turnStartedAt: now - 25_000 } },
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
    const overlay = document.querySelector('[data-layer-source="race.laneZoom"]');
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).not.toContain('直播');
    expect(overlay!.textContent).not.toContain('轨迹');
    expect(overlay!.querySelector('button[aria-label="关闭（Esc）"]')).not.toBeNull();
    expect(overlay!.textContent).toContain('裁判思考输出中');
  });

  it('前序方案与初审参考条：不再渲染内联窄栏折叠对比，快捷芯片打开宽幅多标签弹窗并支持并排切反驳', async () => {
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

    // 无内联窄栏折叠对比抽屉与重复「对比」按钮，单行参考条零挤压裁判泳道
    expect(container.querySelector('.group-collapse')).toBeNull();
    expect(
      Array.from(container.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('对比')),
    ).toBeUndefined();

    // 点击 [A 方案] 快捷芯片直接弹出宽幅多标签弹窗，默认展示方案 A 及元信息
    const chipA = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'A 方案');
    expect(chipA).toBeTruthy();
    await act(async () => {
      chipA!.click();
    });
    const zoom = document.querySelector('[data-layer-source="race.artifactZoom"]')!;
    expect(zoom.textContent).toContain('方案 A 全文');
    expect(zoom.textContent).toContain('Codex · gpt-5');

    // 点击「并排对比」→ 同时呈现 A / B 两份方案全文
    const sideToggle = zoom.querySelector('[data-testid="artifact-zoom-compare-toggle"]') as HTMLButtonElement;
    expect(sideToggle).not.toBeNull();
    await act(async () => {
      sideToggle.click();
    });
    expect(zoom.textContent).toContain('方案 A 全文');
    expect(zoom.textContent).toContain('方案 B 全文');

    // 切到反驳标签 → 并排呈现 A / B 反驳内容
    const rebTab = zoom.querySelector('[data-artifact-tab="rebuttalA"]') as HTMLButtonElement;
    expect(rebTab).not.toBeNull();
    await act(async () => {
      rebTab.click();
    });
    expect(zoom.textContent).toContain('反驳 A 内容');
    expect(zoom.textContent).toContain('反驳 B 内容');

    const closeZoom = zoom.querySelector('button[aria-label="关闭（Esc）"]') as HTMLButtonElement | null;
    expect(closeZoom).not.toBeNull();
    await act(async () => {
      closeZoom!.click();
    });
    expect(document.querySelector('[data-layer-source="race.artifactZoom"]')).toBeNull();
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

  it('无初审参考条：移除内联窄栏对比按钮，保留 h-6 单行芯片；弹窗支持切 tab 与宽幅并排对比', async () => {
    const race = makeRace({
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
        racerB: { engine: 'kimi', modelId: 'k3', effort: 'max' },
        judge: { engine: 'dsh', modelId: 'minimax-cn/MiniMax-M4', effort: 'max' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'omp', modelId: 'deepseek' },
      },
      artifacts: {
        planA: '# 方案 A',
        planB: '# 方案 B',
        rebuttalA: '## 反驳 A',
        rebuttalB: '## 反驳 B',
      },
      adopt: { strategy: 'preferB' },
      sessions: { racerA: 'sess-a', racerB: 'sess-b', judge: 'sess-judge' },
    });
    await act(async () => {
      root.render(<JudgePanel race={race} />);
    });

    const refLabel = Array.from(container.querySelectorAll('span')).find((el) => el.textContent === '选手方案');
    const chipA = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'A 方案');
    const chipB = Array.from(container.querySelectorAll('button')).find((b) => b.textContent === 'B 方案');
    const inlineCompareBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('对比'),
    );

    expect(refLabel?.className).toContain('h-6');
    expect(refLabel?.className).toContain('items-center');
    expect(refLabel?.className).toContain('leading-none');
    expect(inlineCompareBtn).toBeUndefined();
    for (const btn of [chipA, chipB]) {
      expect(btn?.className).toContain('h-6');
      expect(btn?.className).toContain('items-center');
      expect(btn?.className).toContain('leading-none');
    }

    // 点 A 方案打开宽幅多标签弹窗，默认单栏阅读并展示 A 元信息
    await act(async () => {
      chipA!.click();
    });
    let zoom = document.querySelector('[data-layer-source="race.artifactZoom"]')!;
    expect(zoom.querySelector('[data-artifact-zoom-layout="single"]')).not.toBeNull();
    expect(zoom.textContent).toContain('Codex · gpt-5 · high');
    expect(zoom.textContent).not.toContain('Kimi Code · k3 · max');

    // 弹窗内直接切到 B 方案，元信息同步切换
    const tabB = zoom.querySelector('[data-artifact-tab="planB"]') as HTMLButtonElement;
    expect(tabB).not.toBeNull();
    await act(async () => {
      tabB.click();
    });
    expect(zoom.textContent).toContain('Kimi Code · k3 · max');
    expect(zoom.textContent).not.toContain('Codex · gpt-5 · high');

    // 切换「并排对比」→ 展开宽屏多列并按当前分组（plan）并排显示 A/B
    const toggle = zoom.querySelector('[data-testid="artifact-zoom-compare-toggle"]') as HTMLButtonElement;
    expect(toggle).not.toBeNull();
    await act(async () => {
      toggle.click();
    });
    expect(zoom.querySelector('[data-artifact-zoom-layout="side-by-side"]')).not.toBeNull();
    expect(zoom.querySelector('[data-artifact-column="planA"]')).not.toBeNull();
    expect(zoom.querySelector('[data-artifact-column="planB"]')).not.toBeNull();
    expect(zoom.querySelector('[data-artifact-column="rebuttalA"]')).toBeNull();

    // 在并排态点击「A 反驳」→ 自动切到 rebuttal 分组并排对比 A/B 反驳
    const tabRebA = zoom.querySelector('[data-artifact-tab="rebuttalA"]') as HTMLButtonElement;
    await act(async () => {
      tabRebA.click();
    });
    expect(zoom.querySelector('[data-artifact-column="rebuttalA"]')).not.toBeNull();
    expect(zoom.querySelector('[data-artifact-column="rebuttalB"]')).not.toBeNull();
    expect(zoom.querySelector('[data-artifact-column="planA"]')).toBeNull();

    await act(async () => {
      (zoom.querySelector('button[aria-label="关闭（Esc）"]') as HTMLButtonElement | null)?.click();
    });
    expect(document.querySelector('[data-layer-source="race.artifactZoom"]')).toBeNull();

    // 点 B 方案直接定位到 B tab
    await act(async () => {
      chipB!.click();
    });
    zoom = document.querySelector('[data-layer-source="race.artifactZoom"]')!;
    expect(zoom.textContent).toContain('Kimi Code · k3 · max');
    expect(zoom.textContent).not.toContain('Codex · gpt-5 · high');
  });
});
