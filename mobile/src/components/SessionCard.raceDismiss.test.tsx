// @vitest-environment jsdom
/**
 * 手机端赛马 rail 隐藏联动首页对话卡赛马图标测试：
 *  1. 宿主会话存在赛马时，首页 `SessionCard` 标题旁展示 `🏇`；
 *  2. 用户通过 `MobileRaceStatusPill`（`SwipeRail` 隐藏按钮）隐藏 rail 并落盘后，对应会话卡中的 `🏇` 同步隐藏，
 *     同时进行态转轮（BrandSpinner）与其它会话卡的 `🏇` 不受影响；
 *  3. 撤销隐藏（`persistRaceRailDismissed(id, '')`）、赛马推进阶段改变签名、或同宿主开新赛马时，`🏇` 同步恢复；
 *  4. 完赛带最终方案（`done` + `hasFinalPlan`）在 rail 隐藏后，首页对话卡的 `🏇` 同样隐藏。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceStage } from '@shared/race';
import { buildRaceRoleViewModelFields, computeRaceViewStaticMeta, type RaceViewModel } from '@shared/raceViewModel';
import type { SessionSummary } from '../rpc/protocol';
import MobileRaceStatusPill from './RaceStatusPill';
import { SessionCard } from './SessionCard';
import { persistRaceRailDismissed, resetRaceRailDismissed } from '../store/raceRailDismiss';
import { useRemoteStore } from '../store/remoteStore';

function makeSession(id: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    title: `对话 ${id}`,
    engine: 'claude',
    status: 'idle',
    cwd: '/workspace/cyberslots',
    updatedAt: 1000,
    chatMode: 'work',
    modelId: 'claude-sonnet-4',
    permissionMode: 'auto',
    planMode: false,
    pinned: false,
    ...over,
  };
}

function makeRaceVm(opts: {
  id: string;
  parentSessionId: string;
  stage?: RaceStage;
  running?: boolean;
  delivered?: boolean;
  finalPlan?: string;
  finalPlanVersion?: number;
  updatedAt?: number;
  noticeSignature?: string;
  prompt?: string;
}): RaceViewModel<string> {
  const stage = opts.stage ?? 'building';
  const sessions = { racerA: `${opts.id}-ra`, racerB: `${opts.id}-rb`, builder: `${opts.id}-bld` };
  const baseGroup = {
    id: opts.id,
    prompt: opts.prompt ?? `赛马任务 ${opts.id}`,
    cwd: '/workspace/cyberslots',
    parentSessionId: opts.parentSessionId,
    stage,
    roles: {
      racerA: { engine: 'claude' as const, modelId: 'm1' },
      racerB: { engine: 'codex' as const, modelId: 'm2' },
      judge: { engine: 'claude' as const, modelId: 'm1' },
      builder: { engine: 'claude' as const, modelId: 'm1' },
      auditor: { engine: 'codex' as const, modelId: 'm2' },
    },
    sessions,
    repairRound: 0,
    maxRepairRounds: 3,
    delivered: opts.delivered ?? stage === 'done',
    finalPlan: opts.finalPlan,
    finalPlanVersion: opts.finalPlanVersion ?? 0,
    annotations: [],
    createdAt: 1000,
    updatedAt: opts.updatedAt ?? 1000,
  };
  const meta = computeRaceViewStaticMeta(baseGroup);
  const running = opts.running ?? (stage !== 'config' && stage !== 'done');
  return {
    head: { producerEpoch: 1, seq: 1, revision: 1 },
    id: opts.id,
    parentSessionId: opts.parentSessionId,
    prompt: baseGroup.prompt,
    stage,
    circuitRank: meta.circuitRank,
    fillRank: meta.fillRank,
    stageClock: { running, elapsedMs: 1200, clockId: `${opts.id}:${stage}` },
    running,
    needsAttention: meta.needsAttention,
    canResumeDirectly: meta.canResumeDirectly,
    awaitingDecision: meta.awaitingDecision,
    awaitingFinalize: meta.awaitingFinalize,
    preJudgeReviewing: meta.preJudgeReviewing,
    annotationsCount: 0,
    artifacts: meta.artifacts,
    finalPlanVersion: opts.finalPlanVersion ?? 0,
    hasFinalPlan: Boolean(opts.finalPlan),
    repairRound: 0,
    maxRepairRounds: 3,
    roles: baseGroup.roles,
    sessions,
    eliminated: [],
    availableRoles: meta.availableRoles,
    pitRoles: meta.pitRoles,
    roleViews: {
      racerA: buildRaceRoleViewModelFields({
        group: baseGroup,
        role: 'racerA',
        sessionId: sessions.racerA,
        status: running ? 'running' : 'idle',
        backgroundPending: false,
        activity: undefined,
        finished: stage !== 'planning',
        active: running && stage === 'planning',
      }),
      racerB: buildRaceRoleViewModelFields({
        group: baseGroup,
        role: 'racerB',
        sessionId: sessions.racerB,
        status: 'idle',
        backgroundPending: false,
        activity: undefined,
        finished: stage !== 'planning',
        active: false,
      }),
      builder: buildRaceRoleViewModelFields({
        group: baseGroup,
        role: 'builder',
        sessionId: sessions.builder,
        status: running && stage === 'building' ? 'running' : 'idle',
        backgroundPending: false,
        activity: undefined,
        finished: stage === 'done',
        active: running && stage === 'building',
      }),
    },
    availableCommands: meta.availableCommands,
    banner: meta.banner,
    pill: {
      kind: stage === 'done' ? 'done' : 'running',
      action: 'open',
      roleError: false,
    },
    noticeSignature: opts.noticeSignature ?? meta.noticeSignature,
    createdAt: 1000,
    updatedAt: opts.updatedAt ?? 1000,
  };
}

describe('SessionCard · 手机赛马 rail 隐藏同步隐藏首页对话卡赛马图标', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    resetRaceRailDismissed();
    host = document.createElement('div');
    document.body.appendChild(host);
    useRemoteStore.setState({
      activeSwipeId: null,
      sessions: [],
      races: [],
      raceViewModels: {},
      raceCursors: {},
      raceArtifacts: {},
      raceMessages: {},
      toast: null,
      dispatching: {},
      locallyRead: {},
    });
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      root = null;
      await act(async () => r.unmount());
    }
    vi.useRealTimers();
    host.remove();
    document.body.innerHTML = '';
    localStorage.clear();
    resetRaceRailDismissed();
  });

  function cardWrap(id: string): HTMLElement {
    const el = host.querySelector(`[data-testid="card-${id}"]`) as HTMLElement | null;
    expect(el).toBeTruthy();
    return el!;
  }

  it('在 MobileRaceStatusPill 触发隐藏并落盘后，对应 SessionCard 的 🏇 隐藏且保留运行态转轮，其它卡片不受影响；撤销与阶段推进恢复', async () => {
    const s1 = makeSession('s1', { updatedAt: 2000 });
    const s2 = makeSession('s2', { updatedAt: 1000 });
    const r1 = makeRaceVm({
      id: 'race-1',
      parentSessionId: 's1',
      stage: 'building',
      noticeSignature: 'race-1:building',
    });
    const r2 = makeRaceVm({
      id: 'race-2',
      parentSessionId: 's2',
      stage: 'planning',
      noticeSignature: 'race-2:planning',
    });

    useRemoteStore.setState({
      sessions: [s1, s2],
      raceViewModels: { [r1.id]: r1, [r2.id]: r2 },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <div>
          <div data-testid="mobile-pill">
            <MobileRaceStatusPill sessionId="s1" />
          </div>
          <div data-testid="card-s1">
            <SessionCard session={s1} onOpen={vi.fn()} />
          </div>
          <div data-testid="card-s2">
            <SessionCard session={s2} onOpen={vi.fn()} />
          </div>
        </div>,
      );
    });

    // 初始：rail 可见，两张对话卡均有 🏇
    expect(host.querySelector('[data-testid="mobile-pill"] .swipe-hint button')).toBeTruthy();
    expect(cardWrap('s1').textContent).toContain('🏇');
    expect(cardWrap('s2').textContent).toContain('🏇');

    // 点击 MobileRaceStatusPill 内 SwipeRail 的隐藏按钮并推进退场计时器完成落盘
    const hideBtn = host.querySelector('[data-testid="mobile-pill"] .swipe-hint button') as HTMLButtonElement;
    await act(async () => {
      hideBtn.click();
      await vi.advanceTimersByTimeAsync(260);
    });

    // rail 退场消失，s1 卡片里的 🏇 同步隐藏，s2 保持显示；s1 自身运行态转轮保留
    expect(host.querySelector('[data-testid="mobile-pill"]')?.textContent).toBe('');
    expect(cardWrap('s1').textContent).not.toContain('🏇');
    expect(cardWrap('s1').querySelector('.brand-sparkle')).not.toBeNull();
    expect(cardWrap('s2').textContent).toContain('🏇');

    // 撤销隐藏 → s1 的 🏇 恢复
    await act(async () => {
      persistRaceRailDismissed('s1', '');
    });
    expect(cardWrap('s1').textContent).toContain('🏇');

    // 再次隐藏后推进赛马阶段改变 noticeSignature → 自动恢复显示
    await act(async () => {
      (host.querySelector('[data-testid="mobile-pill"] .swipe-hint button') as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(cardWrap('s1').textContent).not.toContain('🏇');

    const r1Auditing = makeRaceVm({
      id: 'race-1',
      parentSessionId: 's1',
      stage: 'auditing',
      updatedAt: 2200,
      noticeSignature: 'race-1:auditing',
    });
    await act(async () => {
      useRemoteStore.setState({
        raceViewModels: { [r1.id]: r1Auditing, [r2.id]: r2 },
      });
    });
    expect(host.querySelector('[data-testid="mobile-pill"] .swipe-hint button')).toBeTruthy();
    expect(cardWrap('s1').textContent).toContain('🏇');
  });

  it('完赛带最终方案的赛马在隐藏 rail 后，SessionCard 中的 🏇 同步收起，重开赛马后恢复', async () => {
    const s1 = makeSession('s1', { updatedAt: 2000 });
    const donePlan = makeRaceVm({
      id: 'race-done',
      parentSessionId: 's1',
      stage: 'done',
      running: false,
      delivered: true,
      finalPlan: '# Done Plan',
      finalPlanVersion: 1,
      noticeSignature: 'race-done:plan:1',
    });
    useRemoteStore.setState({
      sessions: [s1],
      raceViewModels: { [donePlan.id]: donePlan },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <div>
          <div data-testid="mobile-pill">
            <MobileRaceStatusPill sessionId="s1" />
          </div>
          <div data-testid="card-s1">
            <SessionCard session={s1} onOpen={vi.fn()} />
          </div>
        </div>,
      );
    });

    expect(cardWrap('s1').textContent).toContain('🏇');
    await act(async () => {
      (host.querySelector('[data-testid="mobile-pill"] .swipe-hint button') as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(260);
    });
    expect(host.querySelector('[data-testid="mobile-pill"]')?.textContent).toBe('');
    expect(cardWrap('s1').textContent).not.toContain('🏇');

    // 同宿主开启新赛马 → 🏇 立即恢复
    const newRace = makeRaceVm({
      id: 'race-next',
      parentSessionId: 's1',
      stage: 'planning',
      updatedAt: 3000,
      noticeSignature: 'race-next:planning',
    });
    await act(async () => {
      useRemoteStore.setState({
        raceViewModels: { [donePlan.id]: donePlan, [newRace.id]: newRace },
      });
    });
    expect(cardWrap('s1').textContent).toContain('🏇');
  });
});
