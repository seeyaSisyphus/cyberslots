// @vitest-environment jsdom
/**
 * PlanOnlyDoneSection 渲染与交互回归：
 *  - Exit ①「交回主对话实施」：宿主忙时展开内联确认条（绝不静默强杀），二次确认带 confirmTakeover=true 成功后切回宿主；
 *  - Exit ②「带回主对话讨论」：注入 race_artifact(finalPlan) 魔法贴并切回宿主；
 *  - Exit ③「转执行并审修」：预填 mode=build_audit + sourcePlan + continuation + continuationRequestId；宿主已有活跃赛马时禁用。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceGroup } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';
import { setI18nLang } from '../../i18nLang';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import PlanOnlyDoneSection from './PlanOnlyDoneSection';

const roots: Root[] = [];

function makePlanOnlyVm(over: Partial<RaceGroup> = {}): RaceViewModel {
  return makeTestRaceViewModel({
    id: 'r-plan-done',
    mode: 'plan_only',
    prompt: '设计全新方案',
    cwd: '/repo',
    parentSessionId: 'host-1',
    stage: 'done',
    outcome: 'delivered',
    delivered: true,
    finalPlan: '## 最终方案\n1. 模块拆分',
    finalPlanVersion: 2,
    adopt: { strategy: 'adoptA' },
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'codex', modelId: 'gpt-5' },
    },
    sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj' },
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 2,
    ...over,
  });
}

describe('PlanOnlyDoneSection · 桌面 plan_only 完赛三出口', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    setI18nLang('zh');
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    container.remove();
    vi.restoreAllMocks();
  });

  function mount(
    vm: RaceViewModel,
    opts: { activeHostRace?: RaceViewModel; onOpenBattleReport?: () => void } = {},
  ) {
    const handoffToHost = vi.fn();
    const openSetup = vi.fn();
    const selectSession = vi.fn();
    const addSelection = vi.fn();
    const fetchRaceArtifact = vi.fn(async () => vm.bodies?.finalPlan ?? '');

    useChatStore.setState({
      sessions: [
        {
          id: 'host-1',
          engine: 'codex',
          title: '宿主',
          cwd: '/repo',
          chatMode: 'work',
          modelId: 'gpt-5',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
      ],
      selectSession,
      addSelection,
    } as never);
    useRaceStore.setState({
      races: {
        [vm.id]: vm,
        ...(opts.activeHostRace ? { [opts.activeHostRace.id]: opts.activeHostRace } : {}),
      },
      handoffToHost,
      openSetup,
      fetchRaceArtifact,
    } as never);

    const root = createRoot(container);
    roots.push(root);
    act(() => {
      root.render(<PlanOnlyDoneSection race={vm} onOpenBattleReport={opts.onOpenBattleReport} />);
    });
    return { handoffToHost, openSetup, selectSession, addSelection };
  }

  it('Exit ① 宿主忙时展开内联确认条，确认后带 confirmTakeover=true 派发并切回宿主', async () => {
    const vm = makePlanOnlyVm();
    const { handoffToHost, selectSession } = mount(vm);
    handoffToHost
      .mockResolvedValueOnce({
        ok: false,
        reason: 'host_busy_confirm_required',
        hostSessionId: 'host-1',
        hostStatus: 'running',
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 'delivered',
        hostSessionId: 'host-1',
        userMessageId: 'u-impl-1',
      });

    const exit1Btn = container.querySelector('[data-testid="race-exit-handoff-host"]') as HTMLButtonElement;
    expect(exit1Btn).not.toBeNull();
    await act(async () => {
      exit1Btn.click();
    });

    const confirmBox = container.querySelector('[data-testid="race-exit-takeover-confirm"]');
    expect(confirmBox).not.toBeNull();
    expect(handoffToHost).toHaveBeenNthCalledWith(1, { raceId: 'r-plan-done' });

    const confirmBtn = Array.from(confirmBox!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('中止当前回合'),
    ) as HTMLButtonElement;
    expect(confirmBtn).toBeTruthy();
    await act(async () => {
      confirmBtn.click();
    });

    expect(handoffToHost).toHaveBeenNthCalledWith(2, { raceId: 'r-plan-done', confirmTakeover: true });
    expect(selectSession).toHaveBeenCalledWith('host-1', { restoreRace: false });
    expect(container.querySelector('[data-testid="race-exit-takeover-confirm"]')).toBeNull();
  });

  it('Exit ② 引用最终方案回主对话，Exit ③ 预填 build_audit 接续参数并在宿主忙碌赛马存在时禁用', async () => {
    const vm = makePlanOnlyVm();
    const { openSetup, selectSession, addSelection } = mount(vm);

    const exit2Btn = container.querySelector('[data-testid="race-exit-quote-discuss"]') as HTMLButtonElement;
    await act(async () => {
      exit2Btn.click();
    });
    expect(addSelection).toHaveBeenCalledWith(
      'host-1',
      expect.objectContaining({
        kind: 'race_artifact',
        raceId: 'r-plan-done',
        artifactKind: 'finalPlan',
        text: '## 最终方案\n1. 模块拆分',
      }),
    );
    expect(selectSession).toHaveBeenCalledWith('host-1', { restoreRace: false });

    const exit3Btn = container.querySelector('[data-testid="race-exit-continue-build"]') as HTMLButtonElement;
    expect(exit3Btn.disabled).toBe(false);
    await act(async () => {
      exit3Btn.click();
    });
    expect(openSetup).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        mode: 'build_audit',
        sourcePlan: '## 最终方案\n1. 模块拆分',
        continuation: { fromRaceId: 'r-plan-done', fromPlanVersion: 2 },
        continuationRequestId: expect.any(String),
      }),
    );

    // 若宿主已有另一场活跃赛马，Exit ③ 必须禁用
    const activeOther = makePlanOnlyVm({ id: 'r-other-active', stage: 'planning', outcome: undefined, delivered: false });
    await act(async () => {
      useRaceStore.setState({ races: { [vm.id]: vm, [activeOther.id]: activeOther } } as never);
    });
    expect((container.querySelector('[data-testid="race-exit-continue-build"]') as HTMLButtonElement).disabled).toBe(true);
  });

  it('Exit ② 从切引擎子对话进入时引用并返回该子对话', async () => {
    const vm = makePlanOnlyVm();
    const { selectSession, addSelection } = mount(vm);
    const host = useChatStore.getState().sessions[0]!;
    act(() => {
      useChatStore.setState({
        activeSessionId: 'child-1',
        sessions: [
          host,
          { ...host, id: 'child-1', parentId: 'host-1', engine: 'kimi', title: '切引擎子对话' },
        ],
      } as never);
    });

    const exit2Btn = container.querySelector('[data-testid="race-exit-quote-discuss"]') as HTMLButtonElement;
    await act(async () => {
      exit2Btn.click();
    });

    expect(addSelection).toHaveBeenCalledWith(
      'child-1',
      expect.objectContaining({ kind: 'race_artifact', raceId: 'r-plan-done', artifactKind: 'finalPlan' }),
    );
    expect(selectSession).toHaveBeenCalledWith('child-1', { restoreRace: false });
    expect(selectSession).not.toHaveBeenCalledWith('host-1', { restoreRace: false });
  });

  it('完赛页仅在定稿卡内嵌迷你海报入口，赛后统计卡不再重复渲染导出战报按钮', () => {
    const onOpenBattleReport = vi.fn();
    const vm = makePlanOnlyVm({
      stats: {
        planning: { durationMs: 60_000, inputTokens: 1000, outputTokens: 200, costUsd: 0.1 },
      },
    });
    mount(vm, { onOpenBattleReport });

    const thumb = container.querySelector<HTMLButtonElement>('[data-testid="battle-report-thumbnail"]');
    expect(thumb).not.toBeNull();
    expect(container.querySelector('[data-testid="race-stats-battle-report-btn"]')).toBeNull();

    act(() => thumb!.click());
    expect(onOpenBattleReport).toHaveBeenCalledTimes(1);
  });
});
