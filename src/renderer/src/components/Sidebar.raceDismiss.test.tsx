// @vitest-environment jsdom
/**
 * 桌面端赛马 rail 隐藏联动左侧对话菜单赛马徽标测试：
 *  1. 宿主对话在左侧 Sidebar 显示 `<RaceHorse />` 赛马徽标；
 *  2. 用户点击 Composer 顶部 `RaceStatusPill` 的隐藏按钮后，rail 与左侧菜单该对话行的 `<RaceHorse />` 同步隐藏；
 *  3. 隐藏徽标期间，该对话行自身的进行态指示（BrandSpinner）与归档闸门（禁用归档）不受影响，其它宿主对话徽标不受影响；
 *  4. 赛马推进阶段导致 noticeSignature 变化、同宿主发起新赛马、或清空隐藏记录（撤销）时，`<RaceHorse />` 同步恢复；
 *  5. 完赛带最终方案（`done` + `hasFinalPlan`）在 rail 隐藏后，左侧菜单徽标同样随同隐藏。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PRANCE_PATH } from '@shared/raceGlyphs';
import type { RaceStage } from '@shared/race';
import { buildRaceRoleViewModelFields, computeRaceViewStaticMeta, type RaceViewModel } from '@shared/raceViewModel';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import Sidebar from './Sidebar';
import RaceStatusPill from './race/RaceStatusPill';
import { DEFAULT_FILTER, useChatStore } from '../store/chatStore';
import { persistRaceRailDismissed, resetRaceRailDismissed } from '../store/raceRailDismiss';
import { useRaceStore } from '../store/raceStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { useToastStore } from '../store/toastStore';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

function makeMeta(id: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: `会话 ${id}`,
    cwd: 'D:\\repo\\ws',
    chatMode: 'work',
    workspaceId: 'ws-1',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 100,
    updatedAt: 100,
    pinned: false,
    archived: false,
    ...over,
  };
}

const WORKSPACE: WorkspaceInfo = {
  id: 'ws-1',
  name: 'workspace',
  folders: ['D:\\repo\\ws'],
  createdAt: 100,
};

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
}): RaceViewModel {
  const stage = opts.stage ?? 'building';
  const sessions = { racerA: `${opts.id}-ra`, racerB: `${opts.id}-rb`, builder: `${opts.id}-bld` };
  const baseGroup = {
    id: opts.id,
    prompt: opts.prompt ?? `赛马任务 ${opts.id}`,
    cwd: 'D:\\repo\\ws',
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

describe('Sidebar · 赛马 rail 隐藏同步隐藏左侧菜单赛马徽标', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;
  let origCyberslots: typeof window.cyberslots;

  beforeEach(() => {
    origCyberslots = window.cyberslots;
    localStorage.clear();
    resetRaceRailDismissed();
    useToastStore.setState({ active: null });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMarkRead: vi.fn().mockResolvedValue(undefined),
      sessionSetArchived: vi.fn().mockResolvedValue(undefined),
      sessionMessagesGet: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    useSidebarLayoutStore.setState({
      pinnedCollapsed: false,
      chatsCollapsed: false,
      collapsedBranches: new Set(),
      groupVisibleLimits: {},
    });
    useChatStore.setState({
      sessions: [],
      sidechats: {},
      rightPanels: {},
      activeSessionId: 'h1',
      dashboardOpen: false,
      archivedOpen: false,
      filter: DEFAULT_FILTER,
      collapsedWorkspaces: {},
      collapsedProjects: {},
      wsCollapsed: false,
      projCollapsed: false,
      sending: {},
      dispatching: {},
      undoing: {},
      ui: {},
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces: [WORKSPACE],
      },
    });
    useRaceStore.setState({ races: {}, raceCursors: {}, activeRaceId: null, raceViews: {} });
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      root = null;
      await act(async () => r.unmount());
    }
    host.remove();
    document.body.innerHTML = '';
    localStorage.clear();
    resetRaceRailDismissed();
    useRaceStore.setState({ races: {}, raceCursors: {}, activeRaceId: null, raceViews: {} });
    (window as unknown as { cyberslots: unknown }).cyberslots = origCyberslots;
  });

  function rowOf(id: string): HTMLElement {
    const el = host.querySelector(`[data-session-id="${id}"]`) as HTMLElement | null;
    expect(el, `缺少会话行 ${id}`).toBeTruthy();
    return el!;
  }

  function hasRaceHorseBadge(row: HTMLElement): boolean {
    return Boolean(row.querySelector(`path[d="${PRANCE_PATH}"]`));
  }

  it('点击 RaceStatusPill 隐藏后，同宿主行隐藏 <RaceHorse /> 且保留进行态与归档闸门，不影响其它对话；撤销/推进阶段/开新场后恢复', async () => {
    const race1 = makeRaceVm({
      id: 'race-1',
      parentSessionId: 'h1',
      stage: 'building',
      noticeSignature: 'race-1:building',
    });
    const race2 = makeRaceVm({
      id: 'race-2',
      parentSessionId: 'h2',
      stage: 'planning',
      noticeSignature: 'race-2:planning',
    });

    useChatStore.setState({
      sessions: [makeMeta('h1', { status: 'idle', updatedAt: 200 }), makeMeta('h2', { status: 'idle', updatedAt: 100 })],
    });
    useRaceStore.setState({
      races: {
        [race1.id]: race1,
        [race2.id]: race2,
      },
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <div>
          <div data-testid="pill-wrap">
            <RaceStatusPill sessionId="h1" />
          </div>
          <Sidebar />
        </div>,
      );
    });

    // 初始：rail 可见，h1 与 h2 左侧行均展示 <RaceHorse />
    expect(host.querySelector('[data-testid="pill-wrap"] [data-rail-dismiss-slot] button')).toBeTruthy();
    expect(hasRaceHorseBadge(rowOf('h1'))).toBe(true);
    expect(hasRaceHorseBadge(rowOf('h2'))).toBe(true);

    // 点击 h1 的 rail 隐藏按钮
    const dismissBtn = host.querySelector('[data-testid="pill-wrap"] [data-rail-dismiss-slot] button') as HTMLButtonElement;
    await act(async () => {
      dismissBtn.click();
    });

    // rail 隐藏，且 h1 左侧菜单里的 <RaceHorse /> 一并隐藏；h2 仍保留
    expect(host.querySelector('[data-testid="pill-wrap"]')?.textContent).toBe('');
    expect(hasRaceHorseBadge(rowOf('h1'))).toBe(false);
    expect(hasRaceHorseBadge(rowOf('h2'))).toBe(true);

    // h1 正在后台赛马的行为语义不丢失：行尾 BrandSpinner 仍在，且归档按钮仍被禁用
    expect(rowOf('h1').querySelector('.brand-sparkle')).not.toBeNull();
    const archiveBtn = rowOf('h1').querySelector('svg.lucide-archive')?.closest('button') as HTMLButtonElement;
    expect(archiveBtn.disabled).toBe(true);

    // 赛马阶段推进（noticeSignature 变更）→ rail 与左侧行 <RaceHorse /> 同步恢复
    const race1Auditing = makeRaceVm({
      id: 'race-1',
      parentSessionId: 'h1',
      stage: 'auditing',
      updatedAt: 1100,
      noticeSignature: 'race-1:auditing',
    });
    await act(async () => {
      useRaceStore.setState({
        races: {
          [race1.id]: race1Auditing,
          [race2.id]: race2,
        },
      });
    });
    expect(host.querySelector('[data-testid="pill-wrap"] [data-rail-dismiss-slot] button')).toBeTruthy();
    expect(hasRaceHorseBadge(rowOf('h1'))).toBe(true);

    // 再次隐藏后通过撤销恢复
    await act(async () => {
      (host.querySelector('[data-testid="pill-wrap"] [data-rail-dismiss-slot] button') as HTMLButtonElement).click();
    });
    expect(hasRaceHorseBadge(rowOf('h1'))).toBe(false);
    await act(async () => {
      persistRaceRailDismissed('h1', '');
    });
    expect(hasRaceHorseBadge(rowOf('h1'))).toBe(true);
  });

  it('完赛带最终方案（done + hasFinalPlan）在 rail 点击隐藏后，左侧菜单浅灰赛马徽标同样隐藏，撤销后恢复', async () => {
    const doneWithPlan = makeRaceVm({
      id: 'race-done',
      parentSessionId: 'h1',
      stage: 'done',
      running: false,
      delivered: true,
      finalPlan: '# Final Plan',
      finalPlanVersion: 2,
      noticeSignature: 'race-done:final:2',
    });
    useChatStore.setState({
      sessions: [makeMeta('h1', { status: 'idle', updatedAt: 200 })],
    });
    useRaceStore.setState({ races: { [doneWithPlan.id]: doneWithPlan } });

    root = createRoot(host);
    await act(async () => {
      root!.render(
        <div>
          <div data-testid="pill-wrap">
            <RaceStatusPill sessionId="h1" />
          </div>
          <Sidebar />
        </div>,
      );
    });

    expect(hasRaceHorseBadge(rowOf('h1'))).toBe(true);
    await act(async () => {
      (host.querySelector('[data-testid="pill-wrap"] [data-rail-dismiss-slot] button') as HTMLButtonElement).click();
    });
    expect(host.querySelector('[data-testid="pill-wrap"]')?.textContent).toBe('');
    expect(hasRaceHorseBadge(rowOf('h1'))).toBe(false);

    await act(async () => {
      persistRaceRailDismissed('h1', '');
    });
    expect(hasRaceHorseBadge(rowOf('h1'))).toBe(true);
  });
});
