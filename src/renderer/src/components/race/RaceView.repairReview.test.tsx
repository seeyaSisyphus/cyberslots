// @vitest-environment jsdom
/**
 * RepairRoundView（回看修复回环某一轮）行为测试。
 *
 * 背景（2026-09-26 用户反馈）：修复回环此前在电路上没有归属 —— 「⟲ 修复第 1 轮」
 * 挂在审计节点下方，看着像审计的子状态；点「执行」节点又会进只读回看，泳道翻成
 * 「已冲线 🏁」而横幅说「仍在后台继续」，自相矛盾。本轮引入回环支线 + 逐轮台账后，
 * 本文件锁住回看侧的四条契约：
 *
 *  ① 轮次选择条：多轮出 pager、单轮退化为一行说明；
 *  ② 执行者表态如实显示（含「未表态」这一档，不假装它同意了）；
 *  ③ 触发该轮的审计报告随轮展示（台账优先，非最新审计）；
 *  ④ 只读：不出现人工放行按钮（放行是「对当前」的动作，只留现场）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceGroup, RaceRepairRound } from '@shared/race';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';

import { BuilderSection, RepairRoundView } from './RaceView';
import { useChatStore } from '../../store/chatStore';

const roots: Root[] = [];

beforeEach(() => {
  // RepairRoundView 内的泳道会水合角色会话：hydrateSession 先补拉影子 git
  // 判拒（工作区级只读状态），缺了会中断整条水合（与 ArchivedView.test 同因）。
  window.cyberslots = {
    ...window.cyberslots,
    sessionShadowRefusal: vi.fn().mockResolvedValue(null),
    sessionMessagesGet: vi.fn().mockResolvedValue([]),
    sessionWarmUp: vi.fn().mockResolvedValue(undefined),
  };
  useChatStore.setState({ sessions: [], activeSessionId: null });
});

async function mount(ui: React.ReactElement): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return container;
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

function race(partial: { repairRound: number; repairHistory?: RaceRepairRound[]; audit?: RaceGroup['audit'] }): RaceViewModel {
  return makeTestRaceViewModel({
    id: 'r1',
    stage: 'done',
    roles: { builder: { engine: 'codex', modelId: 'm' } },
    sessions: { builder: 'b1' },
    audit: partial.audit,
    repairRound: partial.repairRound,
    maxRepairRounds: 3,
    repairHistory: partial.repairHistory,
  });
}

const round1: RaceRepairRound = {
  round: 1,
  trigger: { passed: false, issues: ['缺少定位事务'], body: '# 报告一\n\n缺少定位事务。' },
  decision: 'accept_all',
  builderMessageId: 'u-r1',
  outcome: { passed: false, issues: ['验收用例缺失'] },
  startedAt: 1,
  endedAt: 2,
};
const round2: RaceRepairRound = {
  round: 2,
  trigger: { passed: false, issues: ['验收用例缺失'], body: '# 报告二\n\n验收用例缺失。' },
  decision: 'accept_partial',
  builderMessageId: 'u-r2',
  outcome: { passed: true, issues: [] },
  startedAt: 3,
  endedAt: 4,
};

describe('RepairRoundView · 逐轮回看', () => {
  it('多轮：渲染轮次 pager，当前轮高亮，点击回调切轮', async () => {
    const onPickRound = vi.fn();
    const c = await mount(<RepairRoundView race={race({ repairRound: 2, repairHistory: [round1, round2] })} round={2} onPickRound={onPickRound} />);
    expect(c.textContent).toContain('第 1 轮');
    expect(c.textContent).toContain('第 2 轮');
    const btns = Array.from(c.querySelectorAll('button')).filter((b) => b.textContent?.includes('轮'));
    expect(btns).toHaveLength(2);
    await act(async () => {
      btns[0]!.click();
    });
    expect(onPickRound).toHaveBeenCalledWith(1);
  });

  it('单轮：不摆无意义的 pager，只留一行说明', async () => {
    const c = await mount(<RepairRoundView race={race({ repairRound: 1, repairHistory: [round1] })} round={1} onPickRound={() => undefined} />);
    expect(Array.from(c.querySelectorAll('button')).filter((b) => b.textContent?.includes('轮'))).toHaveLength(0);
    expect(c.textContent).toContain('第 1 轮');
  });

  it('显示该轮触发报告（台账优先），不是最新审计', async () => {
    const c = await mount(
      <RepairRoundView
        race={race({ repairRound: 2, repairHistory: [round1, round2], audit: { passed: true, issues: [], body: '# 最终审计' } })}
        round={1}
        onPickRound={() => undefined}
      />,
    );
    expect(c.textContent).toContain('缺少定位事务');
    expect(c.textContent).not.toContain('最终审计');
  });

  it('执行者表态如实显示；未表态显示「未表态」而不是「全部接受」', async () => {
    const accepted = await mount(<RepairRoundView race={race({ repairRound: 1, repairHistory: [round1] })} round={1} onPickRound={() => undefined} />);
    expect(accepted.textContent).toContain('全部接受');

    const silent: RaceRepairRound = { round: 1, trigger: { passed: false, issues: ['x'] }, startedAt: 1, endedAt: 2 };
    const c = await mount(<RepairRoundView race={race({ repairRound: 1, repairHistory: [silent] })} round={1} onPickRound={() => undefined} />);
    expect(c.textContent).toContain('未表态');
  });

  it('只读：不出现人工放行按钮（放行是「对当前」的动作，只留现场）', async () => {
    const c = await mount(
      <RepairRoundView
        race={race({ repairRound: 2, repairHistory: [round1, round2], audit: { passed: false, issues: ['x'], body: '# 未通过' } })}
        round={2}
        onPickRound={() => undefined}
      />,
    );
    expect(c.textContent).not.toContain('接受当前实现并交付');
  });

  it('台账缺失（升级前的存量赛马）：如实说明，不假装有逐轮记录', async () => {
    const c = await mount(
      <RepairRoundView
        race={race({
          repairRound: 1,
          // AuditBody 优先渲染 body（issues 仅在无 body 时兜底），故正文里带上判据。
          audit: { passed: false, issues: ['缺少定位事务'], body: '# 报告\n\n缺少定位事务。' },
        })}
        round={1}
        onPickRound={() => undefined}
      />,
    );
    expect(c.textContent).toContain('无逐轮台账');
    // 兜底仍展示「最新那份」审计（它就是最后一轮修复的触发报告）。
    expect(c.textContent).toContain('缺少定位事务');
  });
});

  it('轮次条展示单轮耗时（已结束轮按 endedAt - startedAt 结算）', async () => {
    const timedRound: RaceRepairRound = {
      round: 1,
      trigger: { passed: false, issues: ['缺少定位事务'] },
      decision: 'accept_all',
      startedAt: 10_000,
      endedAt: 190_000,
    };
    const c = await mount(
      <RepairRoundView race={race({ repairRound: 1, repairHistory: [timedRound] })} round={1} onPickRound={() => undefined} />,
    );
    expect(c.textContent).toContain('3m 0s');
  });

describe('RepairRoundView & BuilderSection · 闭环展示态与 LaneZoom 透传', () => {
  it('RepairRoundView：未完赛（auditing/repairing）原位泳道与放大 LaneZoom 显「待审阅」无🏁；done 显「已冲线 🏁」', async () => {
    const liveAuditingRace = makeTestRaceViewModel({
      id: 'r1',
      stage: 'auditing',
      roles: { builder: { engine: 'codex', modelId: 'm' }, auditor: { engine: 'kimi', modelId: 'k3' } },
      sessions: { builder: 'b1' },
      repairRound: 1,
      maxRepairRounds: 3,
      repairHistory: [round1],
    });
    const cLive = await mount(<RepairRoundView race={liveAuditingRace} round={1} onPickRound={() => undefined} />);
    expect(cLive.textContent).toContain('待审阅');
    expect(cLive.textContent).not.toContain('已冲线');
    expect(cLive.textContent).not.toContain('🏁');

    const laneZoomBtn = cLive.querySelector('svg.lucide-maximize2')?.closest('button');
    expect(laneZoomBtn).not.toBeNull();
    await act(async () => {
      laneZoomBtn!.click();
    });
    const overlayLive = document.querySelector('[data-layer-source="race.laneZoom"]');
    expect(overlayLive?.textContent).toContain('待审阅');
    expect(overlayLive?.textContent).not.toContain('已冲线');
    expect(overlayLive?.textContent).not.toContain('🏁');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    const leavingLive = document.querySelector<HTMLElement>('[data-layer-source="race.laneZoom"]');
    expect(leavingLive?.className).toContain('overlay-fade-out');
    expect(leavingLive?.style.pointerEvents).toBe('none');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 260));
    });
    expect(document.querySelector('[data-layer-source="race.laneZoom"]')).toBeNull();

    const cDone = await mount(<RepairRoundView race={race({ repairRound: 1, repairHistory: [round1] })} round={1} onPickRound={() => undefined} />);
    expect(cDone.textContent).toContain('已冲线 🏁');
    const doneZoomBtn = cDone.querySelector('svg.lucide-maximize2')?.closest('button');
    await act(async () => {
      doneZoomBtn!.click();
    });
    expect(document.querySelector('[data-layer-source="race.laneZoom"]')?.textContent).toContain('已冲线 🏁');
  });

  it('BuilderSection：repairing 显「修复中」、auditing 显「待审阅」、done 显「已冲线 🏁」，且回看 building 而后台在 repairing 时泳道与 LaneZoom 显「待审阅」而非「已停止」', async () => {
    const baseRoles = { builder: { engine: 'codex' as const, modelId: 'm' }, auditor: { engine: 'kimi' as const, modelId: 'k3' } };
    useChatStore.setState({
      sessions: [
        {
          id: 'b1',
          engine: 'codex',
          title: 'B',
          cwd: 'C:/work',
          chatMode: 'work',
          modelId: 'm',
          permissionMode: 'default',
          planMode: false,
          status: 'running',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
      ],
      ui: { b1: { hydrated: true, messages: [] } },
      activeSessionId: null,
    } as never);

    // 1) live repairing → 执行者泳道显「修复中」
    const cRepairing = await mount(
      <BuilderSection
        race={makeTestRaceViewModel(
          { id: 'r1', stage: 'repairing', roles: baseRoles, sessions: { builder: 'b1' }, repairRound: 1 },
          {},
          { sessionStatuses: { builder: 'running' } },
        )}
        hideAudit
      />,
    );
    expect(cRepairing.textContent).toContain('修复中');
    expect(cRepairing.textContent).not.toContain('已冲线');

    // 2) live auditing → 执行者泳道显「待审阅」（无 🏁）
    useChatStore.setState({
      sessions: [
        {
          id: 'b1',
          engine: 'codex',
          title: 'B',
          cwd: 'C:/work',
          chatMode: 'work',
          modelId: 'm',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
      ],
    } as never);
    const cAuditing = await mount(
      <BuilderSection
        race={makeTestRaceViewModel(
          { id: 'r1', stage: 'auditing', roles: baseRoles, sessions: { builder: 'b1' }, repairRound: 1 },
          {},
          { sessionStatuses: { builder: 'idle' } },
        )}
        hideAudit
      />,
    );
    expect(cAuditing.textContent).toContain('待审阅');
    expect(cAuditing.textContent).not.toContain('已冲线');

    // 3) 只读回看 building 而后台真实处于 repairing：原位泳道与放大 LaneZoom 均显「待审阅」，绝不谎报「已停止」
    const cReview = await mount(
      <BuilderSection
        race={makeTestRaceViewModel(
          { id: 'r1', stage: 'repairing', roles: baseRoles, sessions: { builder: 'b1' }, repairRound: 1 },
          {},
          { sessionStatuses: { builder: 'idle' } },
        )}
        review
        hideAudit
      />,
    );
    expect(cReview.textContent).toContain('待审阅');
    expect(cReview.textContent).not.toContain('已停止');
    expect(cReview.textContent).not.toContain('已冲线');
    const reviewZoomBtn = cReview.querySelector('svg.lucide-maximize2')?.closest('button');
    expect(reviewZoomBtn).not.toBeNull();
    await act(async () => {
      reviewZoomBtn!.click();
    });
    const overlayReview = document.querySelector('[data-layer-source="race.laneZoom"]');
    expect(overlayReview?.textContent).toContain('待审阅');
    expect(overlayReview?.textContent).not.toContain('已停止');
    expect(overlayReview?.textContent).not.toContain('已冲线');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    // 4) stage=done → 显「已冲线 🏁」
    const cDone = await mount(
      <BuilderSection
        race={makeTestRaceViewModel({
          id: 'r1',
          stage: 'done',
          delivered: true,
          roles: baseRoles,
          sessions: { builder: 'b1' },
          repairRound: 1,
        })}
        hideAudit
      />,
    );
    expect(cDone.textContent).toContain('已冲线 🏁');
  });

  it('带触发审计报告时左右并列（lg:flex-row + full 高只读审计卡），无触发报告时保持单列', async () => {
    const cWithTrigger = await mount(
      <RepairRoundView race={race({ repairRound: 1, repairHistory: [round1] })} round={1} onPickRound={() => undefined} />,
    );
    const split = cWithTrigger.querySelector('[data-race-split="repair-round"]') as HTMLElement | null;
    expect(split).not.toBeNull();
    expect(split!.className).toContain('lg:flex-row');
    expect((cWithTrigger.firstElementChild as HTMLElement).className).toContain('max-w-[1320px]');
    const panes = Array.from(split!.children) as HTMLElement[];
    expect(panes).toHaveLength(2);
    expect(panes[0]!.textContent).toContain('执行者');
    expect(panes[1]!.textContent).toContain('独立审计');
    expect((panes[1]!.firstElementChild as HTMLElement).className).toContain('flex-1');
    expect((panes[1]!.firstElementChild as HTMLElement).className).not.toContain('max-h-[50%]');

    const cNoTrigger = await mount(
      <RepairRoundView race={race({ repairRound: 1, repairHistory: [], audit: undefined })} round={1} onPickRound={() => undefined} />,
    );
    expect(cNoTrigger.querySelector('[data-race-split="repair-round"]')).toBeNull();
    expect((cNoTrigger.firstElementChild as HTMLElement).className).toContain('max-w-3xl');
  });
});
