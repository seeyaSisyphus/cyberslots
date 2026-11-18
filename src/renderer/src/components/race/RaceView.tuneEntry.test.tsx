// @vitest-environment jsdom
/**
 * 赛马「调整角色」入口的全环节覆盖回归 —— 2026-10-27 用户报障：
 * 「各个环节都应该有调整角色的入口吧？现在执行就没有」。
 *
 * 本文件逐个环节锁住「页面内确实存在一个可点的调整角色入口」：
 *  planning/rebuttal（选手泳道）、judging（决策/初审/出方案等待）、
 *  building（执行者泳道）、auditing（审计卡）、repairing（执行者+审计）。
 * 入口既可能是带文案的按钮，也可能是角色卡/泳道头的 ⚙（aria-label）。
 * done 无可调角色 → 不得出现；打断态由页面横幅独占 → 恰一个。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceGroup } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';

import RaceView from './RaceView';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';

const roots: Root[] = [];

function race(over: Partial<RaceGroup> = {}): RaceViewModel {
  return makeTestRaceViewModel({
    id: 'r-tune-entry',
    prompt: '看 dsh 源码，快速迭代功能',
    cwd: 'D:/repo',
    stage: 'planning',
    roles: {
      racerA: { engine: 'codex', modelId: 'm' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      judge: { engine: 'codex', modelId: 'm' },
      builder: { engine: 'codex', modelId: 'm' },
      auditor: { engine: 'kimi', modelId: 'k3-256k' },
    },
    sessions: {},
    artifacts: {},
    annotations: [],
    finalPlanVersion: 0,
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  });
}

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
      'omp': { installed: false },
      dsh: { installed: false },
      pi: { installed: false, models: [] },
    }),
    opencodeCatalogGet: vi.fn().mockResolvedValue({ models: [], defaults: {} }),
    ompCatalogGet: vi.fn().mockResolvedValue({ models: [] }),
    dshCatalogGet: vi.fn().mockResolvedValue({ models: [], presets: [] }),
  };
  useChatStore.setState({ sessions: [], activeSessionId: null, ui: {} });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

async function mount(
  g: RaceViewModel,
  opts: { preJudging?: boolean; errors?: Record<string, string> } = {},
): Promise<HTMLDivElement> {
  const errMsg = opts.errors?.[g.id];
  const vm: RaceViewModel = {
    ...g,
    ...(errMsg ? { error: errMsg, banner: { ...g.banner, kind: 'error', message: errMsg } } : {}),
    ...(opts.preJudging ? { preJudgeReviewing: true } : {}),
  };
  useRaceStore.setState({
    races: { [g.id]: vm },
    activeRaceId: g.id,
    tuneOpen: false,
    tuneOverall: false,
    errorDismissed: {},
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<RaceView raceId={g.id} />);
  });
  return container;
}

/** 任意形态的调整角色入口：带文案的按钮，或角色卡/泳道头的 ⚙（aria-label）。 */
function tuneEntries(c: HTMLElement): HTMLButtonElement[] {
  return Array.from(c.querySelectorAll('button')).filter((b) => {
    const label = b.getAttribute('aria-label') ?? '';
    return (b.textContent ?? '').includes('调整角色') || label.includes('调整角色');
  }) as HTMLButtonElement[];
}

describe('RaceView · 调整角色入口全环节覆盖', () => {
  it('planning / rebuttal：选手泳道各有一个入口', async () => {
    for (const stage of ['planning', 'rebuttal'] as const) {
      const c = await mount(race({ stage }));
      expect(tuneEntries(c).length, stage).toBeGreaterThanOrEqual(2);
    }
  });

  it('judging 决策关口：AdoptStep 有入口', async () => {
    const c = await mount(race({ stage: 'judging', preJudgeMode: 'off' }));
    expect(tuneEntries(c).length).toBeGreaterThanOrEqual(1);
  });

  it('judging AI 初审评审中：等待卡上仍有入口', async () => {
    const c = await mount(race({ stage: 'judging', preJudgeMode: 'suggest' }), { preJudging: true });
    expect(c.textContent).toContain('AI 初审评审中');
    expect(tuneEntries(c).length).toBeGreaterThanOrEqual(1);
  });

  it('judging 已采纳待出方案（Working）：仍有入口', async () => {
    const c = await mount(
      race({ stage: 'judging', preJudgeMode: 'off', adopt: { strategy: 'adoptA' } }),
    );
    expect(tuneEntries(c).length).toBeGreaterThanOrEqual(1);
  });

  it('building：执行者泳道有入口', async () => {
    const c = await mount(race({ stage: 'building', sessions: { builder: 'sess-builder' } }));
    expect(tuneEntries(c).length).toBeGreaterThanOrEqual(1);
  });

  it('auditing：审计卡有入口', async () => {
    const c = await mount(race({ stage: 'auditing', sessions: { auditor: 'sess-auditor' } }));
    expect(tuneEntries(c).length).toBeGreaterThanOrEqual(1);
  });

  it('repairing：执行者与审计各有一个入口', async () => {
    const c = await mount(
      race({
        stage: 'repairing',
        sessions: { builder: 'sess-builder', auditor: 'sess-auditor' },
        // 真实修复回环由一份 FAIL 审计触发；审计卡据此渲染（否则该环节只剩执行者泳道）。
        audit: { passed: false, issues: ['x'], body: '' },
        repairHistory: [{ round: 1, trigger: { passed: false, issues: ['x'], body: '' }, startedAt: 1 }],
      }),
    );
    expect(tuneEntries(c).length).toBeGreaterThanOrEqual(2);
  });

  it('done：无可调角色 → 不出现入口', async () => {
    const c = await mount(race({ stage: 'done', finalPlan: '# 方案', delivered: true }));
    expect(tuneEntries(c)).toHaveLength(0);
  });
});

/**
 * 顶栏整场总控（2026-10-28 用户裁决）：全角色一次可调、可提前配置后续环节；
 * 与手机端顶栏同位置（中止左侧）。分区标题栏的重复入口已删除 —— 入口只剩
 * 「顶栏总控」+「角色卡/泳道头聚焦 ⚙」两类。
 */
describe('RaceView · 顶栏整场总控', () => {
  const globalEntry = (c: HTMLElement): HTMLButtonElement | null =>
    c.querySelector('button[aria-label="调整整场角色"]') as HTMLButtonElement | null;

  it('planning：顶栏总控常驻，点击以总控档打开弹窗', async () => {
    const c = await mount(race({ stage: 'planning' }));
    const btn = globalEntry(c);
    expect(btn, '顶栏应有整场总控入口').not.toBeNull();
    await act(async () => {
      btn!.click();
    });
    expect(useRaceStore.getState().tuneOpen).toBe(true);
    expect(useRaceStore.getState().tuneOverall).toBe(true);
  });

  it('分区标题栏不再重复挂「调整角色」（只留角色卡聚焦入口）', async () => {
    const c = await mount(race({ stage: 'planning' }));
    // 泳道级入口仍在（每选手一个，aria-label 为「调整角色」）
    const laneEntries = Array.from(c.querySelectorAll('button')).filter((b) =>
      (b.getAttribute('aria-label') ?? '').includes('调整角色'),
    );
    expect(laneEntries.length).toBeGreaterThanOrEqual(2);
    // 曾经的泳道组头上方那枚带文案入口已删（文案「调整角色」不再出现在页面里）
    expect(Array.from(c.querySelectorAll('button')).filter((b) => (b.textContent ?? '').includes('调整角色'))).toHaveLength(0);
  });

  it('done：已终结 → 顶栏总控隐藏（updateRole 门是 NOT_DONE）', async () => {
    const c = await mount(race({ stage: 'done', finalPlan: '# 方案', delivered: true }));
    expect(globalEntry(c)).toBeNull();
  });
});

describe('RaceView · 调整角色按钮图标统一为 SlidersHorizontal', () => {
  const assertAllSlidersNoGear = (c: HTMLElement, scenario: string): void => {
    const globalBtn = c.querySelector('button[aria-label="调整整场角色"]') as HTMLButtonElement | null;
    const entries = [...tuneEntries(c), ...(globalBtn ? [globalBtn] : [])];
    expect(entries.length, `${scenario} 至少应有一个调整角色按钮`).toBeGreaterThanOrEqual(1);
    for (const btn of entries) {
      expect(btn.querySelector('svg.lucide-sliders-horizontal'), `${scenario} 按钮应使用 SlidersHorizontal 图标`).not.toBeNull();
      expect(btn.textContent ?? '', `${scenario} 按钮文案不应含 Unicode ⚙`).not.toContain('⚙');
      expect(btn.getAttribute('aria-label') ?? '', `${scenario} aria-label 不应含 Unicode ⚙`).not.toContain('⚙');
    }
  };

  it('全环节 + 裁判全关口 + 打断/报错横幅均统一使用 SlidersHorizontal 且无 Unicode ⚙', async () => {
    assertAllSlidersNoGear(await mount(race({ stage: 'planning' })), 'planning');
    assertAllSlidersNoGear(await mount(race({ stage: 'rebuttal' })), 'rebuttal');
    assertAllSlidersNoGear(await mount(race({ stage: 'judging', preJudgeMode: 'off' })), 'judging-adopt');
    assertAllSlidersNoGear(
      await mount(race({ stage: 'judging', preJudgeMode: 'suggest' }), { preJudging: true }),
      'judging-preJudging',
    );
    assertAllSlidersNoGear(
      await mount(race({ stage: 'judging', preJudgeMode: 'off', adopt: { strategy: 'adoptA' } })),
      'judging-working',
    );
    assertAllSlidersNoGear(
      await mount(race({ stage: 'judging', preJudgeMode: 'off', adopt: { strategy: 'adoptA' }, finalPlan: '# Plan' })),
      'judging-review',
    );
    assertAllSlidersNoGear(await mount(race({ stage: 'building', sessions: { builder: 'sess-builder' } })), 'building');
    assertAllSlidersNoGear(await mount(race({ stage: 'auditing', sessions: { auditor: 'sess-auditor' } })), 'auditing');
    assertAllSlidersNoGear(
      await mount(
        race({
          stage: 'repairing',
          sessions: { builder: 'sess-builder', auditor: 'sess-auditor' },
          audit: { passed: false, issues: ['x'], body: '' },
          repairHistory: [{ round: 1, trigger: { passed: false, issues: ['x'], body: '' }, startedAt: 1 }],
        }),
      ),
      'repairing',
    );
    assertAllSlidersNoGear(await mount(race({ stage: 'auditing', interrupted: true })), 'interrupted-banner');
    assertAllSlidersNoGear(
      await mount(race({ stage: 'auditing', interrupted: true }), { errors: { 'r-tune-entry': '审计失败' } }),
      'error-banner',
    );
  });

  it('BuilderSection 内的 TuneEntryButton 保持基线对齐（按钮 items-baseline + 图标 self-center）', async () => {
    const c = await mount(race({ stage: 'building', sessions: { builder: 'sess-builder' } }));
    const tune = tuneEntries(c).find((b) => (b.textContent ?? '').includes('调整角色'));
    expect(tune).toBeDefined();
    expect(tune!.className).toContain('items-baseline');
    const icon = tune!.querySelector('svg.lucide-sliders-horizontal');
    expect(icon).not.toBeNull();
    expect(icon!.getAttribute('class') ?? '').toContain('self-center');
  });
});

describe('BuilderSection · 「调整角色」与「打开执行会话」水平对齐', () => {
  /** 「↗ 打开执行会话」链接按钮（按文案定位，避开角色卡同名入口）。 */
  const openBuilderLink = (c: HTMLElement): HTMLButtonElement | undefined =>
    Array.from(c.querySelectorAll('button')).find((b) => (b.textContent ?? '').includes('打开执行会话')) as
      | HTMLButtonElement
      | undefined;

  it('building / repairing：与「调整角色」同行，容器走 items-baseline，链接不得挂 self-start', async () => {
    for (const stage of ['building', 'repairing'] as const) {
      const c = await mount(race({ stage, sessions: { builder: 'sess-builder' } }));
      const tune = tuneEntries(c).find((b) => (b.textContent ?? '').includes('调整角色'));
      const open = openBuilderLink(c);
      expect(tune, stage).toBeDefined();
      expect(open, stage).toBeDefined();
      expect(open!.parentElement, `${stage}：两者必须同处一个行容器`).toBe(tune!.parentElement);
      expect(open!.parentElement!.className, `${stage}：同行文字必须按基线对齐`).toContain('items-baseline');
      expect(open!.className, `${stage}：self-start 会把链接顶格上飘 ~4px`).not.toContain('self-start');
    }
  });

  it('done：独立成行挂在 flex-col 下，保留 self-start 防按钮铺满整宽', async () => {
    const c = await mount(race({ stage: 'done', sessions: { builder: 'sess-builder' }, delivered: true }));
    const open = openBuilderLink(c);
    expect(open).toBeDefined();
    expect(open!.className).toContain('self-start');
  });
});
