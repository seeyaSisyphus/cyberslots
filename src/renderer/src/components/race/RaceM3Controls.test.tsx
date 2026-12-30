// @vitest-environment jsdom
/**
 * RaceM3Controls + RoleTuneDialog + RaceSetup 桌面端 M3 回归测试
 * （§4.1b / §4.2 / §4.3A / §4.3B / §4.3C / §4.4）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceGroup } from '@shared/race';
import { resolveBuilderSwapRollbackState, type RaceCloneSource } from '@shared/raceM3Ui';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { useToastStore } from '../../store/toastStore';
import {
  BuilderHandoverBar,
  ComposerRaceHistoryMenu,
  HostRaceLockBanner,
  MidRacePreJudgeBar,
  ReopenActionBar,
} from './RaceM3Controls';
import RaceSetup from './RaceSetup';
import RoleTuneDialog from './RoleTuneDialog';

const ENGINE_SNAPSHOT = {
  kimi: { exists: true, providers: [] },
  codex: { exists: true, catalogModels: [], model: '', reasoningEffort: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false },
  opencode: { installed: true },
  omp: { installed: true },
  claude: { installed: true },
  dsh: { installed: true },
  pi: { installed: false, models: [] },
};

const ROLES: RaceGroup['roles'] = {
  racerA: { engine: 'codex', modelId: 'gpt-5' },
  racerB: { engine: 'kimi', modelId: 'k3' },
  judge: { engine: 'codex', modelId: 'gpt-5' },
  builder: { engine: 'codex', modelId: 'gpt-5' },
  auditor: { engine: 'claude', modelId: 'opus' },
};

const roots: Root[] = [];
const INITIAL_RACE_ACTIONS = {
  reopen: useRaceStore.getState().reopen,
  setPreJudgeMode: useRaceStore.getState().setPreJudgeMode,
  updateRole: useRaceStore.getState().updateRole,
};

function mount(node: JSX.Element): HTMLDivElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push(root);
  act(() => {
    root.render(node);
  });
  return el;
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
}

function makeVm(over: Partial<RaceGroup> = {}, vmOver: Partial<RaceViewModel> = {}): RaceViewModel {
  return makeTestRaceViewModel(
    {
      id: 'r1',
      prompt: 'Fix auth bug',
      cwd: '/repo/app',
      parentSessionId: 'host-1',
      roles: ROLES,
      sessions: {},
      stage: 'repairing',
      finalPlanVersion: 1,
      annotations: [],
      repairRound: 1,
      maxRepairRounds: 3,
      createdAt: 100,
      updatedAt: 200,
      ...over,
    },
    vmOver,
  );
}

beforeEach(() => {
  useToastStore.setState({ active: null });
  useChatStore.setState({
    sessions: [{ id: 'host-1', title: '宿主会话', engine: 'codex', cwd: '/repo/app' } as never],
    activeSessionId: 'host-1',
    ui: {},
    settings: {
      language: 'zh',
      engineOrder: ['codex', 'kimi', 'claude', 'dsh'],
      race: {
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        roles: ROLES,
      },
    } as never,
    engineAvailability: { codex: true, kimi: true, claude: true, dsh: true } as never,
  });
  useRaceStore.setState({
    races: {},
    activeRaceId: null,
    setupOpen: false,
    setupCloneSource: null,
    tuneOpen: false,
    tuneOverall: false,
    tuneFocusRole: null,
    tuneReopenRounds: null,
    hostLockUnlockedKeys: {},
    ...INITIAL_RACE_ACTIONS,
  });
  const base: Record<string, unknown> = {
    engineConfigsGet: async () => ENGINE_SNAPSHOT,
    opencodeCatalogGet: async () => ({ models: [] }),
    ompCatalogGet: async () => ({ models: [] }),
    dshCatalogGet: async () => ({ models: [] }),
    trustCheck: async () => ({ trusted: true }),
    raceGet: async () => null,
    // useChangedFiles 会 await 后直接 setState，必须回数组；Proxy 兜底会回 undefined 并在渲染期读 .length 崩掉。
    sessionChangesList: async () => [],
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(base, {
    get: (target, prop: string) => target[prop] ?? (() => Promise.resolve(undefined)),
  });
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  useRaceStore.setState({ ...INITIAL_RACE_ACTIONS });
  vi.restoreAllMocks();
});

describe('Desktop M3 controls (§4.1b - §4.4)', () => {
  it('ReopenActionBar 步进 1..10、处理 cwd 冲突重试并支持换执行者', async () => {
    const reopenSpy = vi
      .fn()
      .mockRejectedValueOnce(new Error('race_cwd_write_conflict'))
      .mockResolvedValueOnce(undefined);
    const onSwapBuilder = vi.fn();
    useRaceStore.setState({ reopen: reopenSpy });

    const el = mount(<ReopenActionBar raceId="r-undeliv" onSwapBuilder={onSwapBuilder} />);
    expect(el.querySelector('[data-testid="race-reopen-rounds-value"]')?.textContent).toBe('2');

    const minusBtn = Array.from(el.querySelectorAll('button')).find((b) => b.getAttribute('aria-label')?.endsWith('-'))!;
    const plusBtn = Array.from(el.querySelectorAll('button')).find((b) => b.getAttribute('aria-label')?.endsWith('+'))!;
    act(() => minusBtn.click());
    expect(el.querySelector('[data-testid="race-reopen-rounds-value"]')?.textContent).toBe('1');
    act(() => minusBtn.click());
    expect(el.querySelector('[data-testid="race-reopen-rounds-value"]')?.textContent).toBe('1');
    for (let i = 0; i < 11; i++) {
      act(() => plusBtn.click());
    }
    expect(el.querySelector('[data-testid="race-reopen-rounds-value"]')?.textContent).toBe('10');

    // 回拨到 3 轮触发续修 -> 首调碰 cwd 写盘锁 -> 轻量确认条 -> 强制继续
    for (let i = 0; i < 7; i++) {
      act(() => minusBtn.click());
    }
    expect(el.querySelector('[data-testid="race-reopen-rounds-value"]')?.textContent).toBe('3');

    const resumeBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes('追加 3 轮续修'))!;
    await act(async () => {
      resumeBtn.click();
    });
    expect(reopenSpy).toHaveBeenCalledWith('r-undeliv', { addRounds: 3 });

    const strip = el.querySelector('[data-testid="race-cwd-conflict-strip"]');
    expect(strip).not.toBeNull();
    const proceedBtn = Array.from(strip!.querySelectorAll('button')).find((b) => b.textContent?.includes('仍然同时执行'))!;
    await act(async () => {
      proceedBtn.click();
    });
    expect(reopenSpy).toHaveBeenLastCalledWith('r-undeliv', { addRounds: 3, forceConcurrentWrite: true });
    expect(el.querySelector('[data-testid="race-cwd-conflict-strip"]')).toBeNull();

    const swapBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes('换执行者续修'))!;
    act(() => swapBtn.click());
    expect(onSwapBuilder).toHaveBeenCalledWith(3);
  });

  it('BuilderHandoverBar 展示涉及文件（<=5+余量）与不可回退原因', () => {
    const vm = makeVm();
    vm.roleViews.builder = {
      role: 'builder',
      memberStatus: 'waiting',
      finished: false,
      active: true,
      hasSession: true,
      presetLocked: false,
      canStop: false,
      canRetry: false,
      canTune: true,
      canEliminate: false,
      builderChangeSummary: {
        fileCount: 12,
        canRollback: false,
        unavailableReason: '存在手动未交集改动',
        files: ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts'],
      },
    };
    const state = resolveBuilderSwapRollbackState(
      { stage: vm.stage, roles: vm.roles, roleViews: vm.roleViews, surfaceCanReopen: false },
      ['builder'],
      { engine: 'kimi', modelId: 'k3' },
    );
    const onModeChange = vi.fn();
    const el = mount(<BuilderHandoverBar state={state} mode="keep" onModeChange={onModeChange} />);
    expect(el.querySelector('[data-testid="race-builder-handover-bar"]')).not.toBeNull();
    expect(el.textContent).toContain('12 个文件');
    expect(el.textContent).toContain('存在手动未交集改动');
    expect(el.textContent).toContain('e.ts');
    expect(el.textContent).not.toContain('f.ts');
    expect(el.textContent).toContain('等共 7 个文件');

    const revertBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes('清空前任改动重做'))!;
    expect(revertBtn.hasAttribute('disabled')).toBe(true);
    const keepBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.includes('保留改动并交接续跑'))!;
    act(() => keepBtn.click());
    expect(onModeChange).toHaveBeenCalledWith('keep');
  });

  it('MidRacePreJudgeBar 与 HostRaceLockBanner 与 ComposerRaceHistoryMenu 交互正常', () => {
    const onModeChange = vi.fn();
    const onStrategyChange = vi.fn();
    const onCommentChange = vi.fn();
    const pj = mount(
      <MidRacePreJudgeBar
        mode="designate"
        designateStrategy="adoptA"
        designateComment=""
        hasRacerC={false}
        onModeChange={onModeChange}
        onStrategyChange={onStrategyChange}
        onCommentChange={onCommentChange}
      />,
    );
    expect(pj.querySelector('[data-testid="race-mid-prejudge-bar"]')).not.toBeNull();
    expect(pj.textContent).not.toContain('采纳 C');
    const autoBtn = Array.from(pj.querySelectorAll('button')).find((b) => b.textContent?.includes('全自动'))!;
    act(() => autoBtn.click());
    expect(onModeChange).toHaveBeenCalledWith('auto');

    const unlockSpy = vi.fn();
    const banner = mount(<HostRaceLockBanner onUnlockOnce={unlockSpy} />);
    expect(banner.querySelector('[data-testid="host-race-lock-banner"]')).not.toBeNull();
    expect(banner.textContent).toContain('宿主发送已暂停');
    expect(banner.textContent).not.toContain('补充指令');
    const unlockBtn = Array.from(banner.querySelectorAll('button')).find((b) => b.textContent?.includes('本阶段放行'))!;
    act(() => {
      unlockBtn.click();
    });
    expect(unlockSpy).toHaveBeenCalledTimes(1);

    // ComposerRaceHistoryMenu：存在未完成赛马时禁止复制复用、隐藏新建入口；全已完成时开放复制并传出克隆源
    const onOpenRace = vi.fn();
    const onOpenSetup = vi.fn();
    const onClose = vi.fn();
    const activeVm = makeVm({ id: 'r-active', stage: 'building', prompt: 'Running task' });
    const doneVm = makeVm({ id: 'r-done', stage: 'done', prompt: 'Done task', maxRepairRounds: 5, preJudgeMode: 'auto' });

    const menuBlocked = mount(
      <ComposerRaceHistoryMenu
        unfinished={[activeVm]}
        doneOnes={[doneVm]}
        onOpenRace={onOpenRace}
        onOpenSetup={onOpenSetup}
        onClose={onClose}
      />,
    );
    expect(menuBlocked.querySelector('.max-h-60')).not.toBeNull();
    const blockedCopy = menuBlocked.querySelector('button[aria-label="复用此配置发起新赛马"]') as HTMLButtonElement;
    expect(blockedCopy.disabled).toBe(true);
    expect(menuBlocked.textContent).not.toContain('发起赛马（多模型）');

    const menuOpen = mount(
      <ComposerRaceHistoryMenu
        unfinished={[]}
        doneOnes={[doneVm]}
        onOpenRace={onOpenRace}
        onOpenSetup={onOpenSetup}
        onClose={onClose}
      />,
    );
    const copyBtn = menuOpen.querySelector('button[aria-label="复用此配置发起新赛马"]') as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(false);
    act(() => copyBtn.click());
    expect(onClose).toHaveBeenCalled();
    expect(onOpenSetup).toHaveBeenCalledWith(
      expect.objectContaining({
        raceId: 'r-done',
        prompt: 'Done task',
        maxRepairRounds: 5,
        preJudgeMode: 'auto',
      }),
    );
  });

  it('RoleTuneDialog：未交付续修保存透传 addRounds 与 cwd 冲突重试', async () => {
    const reopenIpc = vi
      .fn()
      .mockRejectedValueOnce(new Error('race_cwd_write_conflict'))
      .mockResolvedValueOnce(makeVm({ id: 'r-undeliv', stage: 'repairing' }));
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      ...((window as unknown as { cyberslots: Record<string, unknown> }).cyberslots ?? {}),
      engineConfigsGet: async () => ENGINE_SNAPSHOT,
      opencodeCatalogGet: async () => ({ models: [] }),
      ompCatalogGet: async () => ({ models: [] }),
      dshCatalogGet: async () => ({ models: [] }),
      raceReopen: reopenIpc,
      raceGet: async () => null,
    };

    const undeliv = makeVm({
      id: 'r-undeliv',
      stage: 'done',
      outcome: 'undelivered',
      repairRound: 3,
      maxRepairRounds: 3,
      delivered: false,
      audit: { passed: false, issues: ['lint'] },
    });
    useRaceStore.setState({
      tuneOpen: true,
      tuneOverall: false,
      tuneFocusRole: 'builder',
      tuneReopenRounds: 4,
      activeRaceId: 'r-undeliv',
      races: { 'r-undeliv': undeliv },
    });

    mount(<RoleTuneDialog />);
    await flush();
    // DialogFrame/OverlaySurface 走 portalLayer 挂到 body 顶层：查 document 而不是 mount 容器。
    expect(document.querySelector('[data-tune-role="builder"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="race-reopen-rounds-value"]')?.textContent).toBe('4');

    const saveBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('追加 4 轮续修'))!;
    await act(async () => {
      saveBtn.click();
    });
    expect(reopenIpc).toHaveBeenCalledWith('r-undeliv', { addRounds: 4 });

    const strip = document.querySelector('[data-testid="race-cwd-conflict-strip"]');
    expect(strip).not.toBeNull();
    const proceedBtn = Array.from(strip!.querySelectorAll('button')).find((b) => b.textContent?.includes('仍然同时执行'))!;
    await act(async () => {
      proceedBtn.click();
    });
    expect(reopenIpc).toHaveBeenLastCalledWith('r-undeliv', { addRounds: 4, forceConcurrentWrite: true });
  });

  it('RoleTuneDialog：换执行者显露 HandoverBar 与总控赛中切初审模式', async () => {
    const updateIpc = vi.fn(async () => makeVm());
    const setPreJudgeIpc = vi.fn(async () => makeVm({ stage: 'planning', preJudgeMode: 'auto' }));
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      engineConfigsGet: async () => ENGINE_SNAPSHOT,
      opencodeCatalogGet: async () => ({ models: [] }),
      ompCatalogGet: async () => ({ models: [] }),
      dshCatalogGet: async () => ({ models: [] }),
      raceUpdateRole: updateIpc,
      raceSetPreJudgeMode: setPreJudgeIpc,
      raceGet: async () => null,
    };

    const repairVm = makeVm({ stage: 'repairing', sessions: { builder: 's-b1' } });
    repairVm.roleViews.builder = {
      ...repairVm.roleViews.builder!,
      builderChangeSummary: { fileCount: 2, canRollback: true, files: ['src/x.ts', 'src/y.ts'] },
    };
    useRaceStore.setState({
      tuneOpen: true,
      tuneOverall: false,
      tuneFocusRole: 'builder',
      tuneReopenRounds: null,
      activeRaceId: 'r1',
      races: { r1: repairVm },
    });

    mount(<RoleTuneDialog />);
    await flush();

    // 切换执行者引擎 codex -> kimi 满足 4 条件 -> HandoverBar 显露并选「清空前任改动重做」
    const builderRow = document.querySelector('[data-tune-role="builder"]')!;
    const engineCombo = builderRow.querySelector('button[role="combobox"]') as HTMLButtonElement;
    act(() => engineCombo.click());
    const kimiOpt = Array.from(document.querySelectorAll('[role="option"], button')).find((n) =>
      n.textContent?.trim() === 'Kimi' || n.textContent?.includes('Kimi'),
    );
    expect(kimiOpt).toBeDefined();
    act(() => (kimiOpt as HTMLElement).click());

    const handover = document.querySelector('[data-testid="race-builder-handover-bar"]');
    expect(handover).not.toBeNull();
    const revertBtn = Array.from(handover!.querySelectorAll('button')).find((b) => b.textContent?.includes('清空前任改动重做'))!;
    act(() => revertBtn.click());

    const saveBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('保存配置'))!;
    await act(async () => {
      saveBtn.click();
    });
    expect(updateIpc).toHaveBeenCalledWith(
      'r1',
      'builder',
      expect.objectContaining({ engine: 'kimi' }),
      { revertBuilderChanges: true },
    );

    // 规划中总控：显示 MidRacePreJudgeBar 并可保存
    const planVm = makeVm({ id: 'r-plan', stage: 'planning', preJudgeMode: 'off' });
    useRaceStore.setState({
      tuneOpen: true,
      tuneOverall: true,
      tuneFocusRole: null,
      tuneReopenRounds: null,
      activeRaceId: 'r-plan',
      races: { 'r-plan': planVm },
    });
    await flush();
    const midBar = document.querySelector('[data-testid="race-mid-prejudge-bar"]');
    expect(midBar).not.toBeNull();
    const autoBtn = Array.from(midBar!.querySelectorAll('button')).find((b) => b.textContent?.includes('全自动'))!;
    act(() => autoBtn.click());
    const savePlanBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('保存配置'))!;
    await act(async () => {
      savePlanBtn.click();
    });
    expect(setPreJudgeIpc).toHaveBeenCalledWith('r-plan', {
      mode: 'auto',
      preJudgeConfig: { engine: 'codex', modelId: 'gpt-5' },
    });
  });

  it('RaceSetup：克隆复用保持文案留空并支持一键填入，且同 cwd 未完成赛马出提示', async () => {
    const clone: RaceCloneSource = {
      raceId: 'r-old',
      prompt: 'Previous complex prompt',
      cwd: '/repo/app',
      parentSessionId: 'host-other',
      roles: ROLES,
      includeC: false,
      preJudgeMode: 'auto',
      maxRepairRounds: 5,
    };
    const sameCwdOther = makeVm({ id: 'r-sibling', parentSessionId: 'host-other', cwd: '/repo/app', stage: 'planning' });
    useRaceStore.setState({
      setupOpen: true,
      setupCloneSource: clone,
      races: { 'r-sibling': sameCwdOther },
    });

    mount(<RaceSetup />);
    await flush();

    const ta = document.querySelector('textarea') as HTMLTextAreaElement;
    expect(ta.value).toBe('');
    expect(document.body.textContent).toContain('同工作区另有 1 场未完成赛马');
    expect(document.body.textContent).toContain('已沿用上次角色与策略设置');

    const fillBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('填入上次任务文案'))!;
    act(() => fillBtn.click());
    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('Previous complex prompt');
  });

  it('MidRacePreJudgeBar 剔除已淘汰选手；ComposerRaceHistoryMenu 按终局类型展示四态结果', () => {
    const preEl = mount(
      <MidRacePreJudgeBar
        mode="designate"
        designateStrategy="adoptB"
        designateComment=""
        hasRacerC
        eliminated={['racerA']}
        onModeChange={vi.fn()}
        onStrategyChange={vi.fn()}
        onCommentChange={vi.fn()}
      />,
    );
    const strategyTrigger = preEl.querySelector('button[aria-label="预置采纳策略"]') as HTMLButtonElement;
    expect(strategyTrigger).not.toBeNull();
    act(() => strategyTrigger.click());
    const optTexts = Array.from(document.body.querySelectorAll('[role="option"]')).map((el) => el.textContent?.trim() ?? '');
    expect(optTexts).not.toContain('采纳 A');
    expect(optTexts).toContain('采纳 B');
    expect(optTexts).toContain('采纳 C');

    const delivered = makeVm({ id: 'r-deliv', stage: 'done', outcome: 'delivered', delivered: true, prompt: 'Delivered race' });
    const overridden = makeVm({ id: 'r-over', stage: 'done', outcome: 'overridden', delivered: true, auditOverridden: true, prompt: 'Overridden race' });
    const undelivered = makeVm({ id: 'r-undeliv', stage: 'done', outcome: 'undelivered', delivered: false, prompt: 'Undelivered race' });
    const aborted = makeVm({ id: 'r-abort', stage: 'done', outcome: 'aborted', delivered: false, prompt: 'Aborted race' });

    const menuEl = mount(
      <ComposerRaceHistoryMenu
        unfinished={[]}
        doneOnes={[delivered, overridden, undelivered, aborted]}
        onOpenRace={vi.fn()}
        onOpenSetup={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(menuEl.textContent).toContain('已交付');
    expect(menuEl.textContent).toContain('已交付（人工放行）');
    expect(menuEl.textContent).toContain('未交付');
    expect(menuEl.textContent).toContain('已中止');
  });

  it('RoleTuneDialog 总控从 off 切入 auto 时动态显露 preJudge 行，保存单次原子调用 setPreJudgeMode 并携带 preJudgeConfig，不再预调 updateRole', async () => {
    const updateIpc = vi.fn(async () => makeVm());
    const setPreJudgeIpc = vi.fn(async () => makeVm({ stage: 'planning', preJudgeMode: 'auto' }));
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots = {
      engineConfigsGet: async () => ENGINE_SNAPSHOT,
      opencodeCatalogGet: async () => ({ models: [] }),
      ompCatalogGet: async () => ({ models: [] }),
      dshCatalogGet: async () => ({ models: [] }),
      raceUpdateRole: updateIpc,
      raceSetPreJudgeMode: setPreJudgeIpc,
      raceGet: async () => null,
    };

    const planOffVm = makeVm({ id: 'r-dyn-pre', stage: 'planning', preJudgeMode: 'off' });
    useRaceStore.setState({
      tuneOpen: true,
      tuneOverall: true,
      tuneFocusRole: null,
      tuneReopenRounds: null,
      activeRaceId: 'r-dyn-pre',
      races: { 'r-dyn-pre': planOffVm },
    });

    mount(<RoleTuneDialog />);
    await flush();
    expect(document.querySelector('[data-tune-role="preJudge"]')).toBeNull();

    const midBar = document.querySelector('[data-testid="race-mid-prejudge-bar"]')!;
    const autoBtn = Array.from(midBar.querySelectorAll('button')).find((b) => b.textContent?.includes('全自动'))!;
    act(() => autoBtn.click());

    const preRow = document.querySelector('[data-tune-role="preJudge"]');
    expect(preRow).not.toBeNull();
    const engineCombo = preRow!.querySelector('button[role="combobox"]') as HTMLButtonElement;
    await act(async () => {
      engineCombo.click();
    });
    const kimiOpt = document.querySelector('[role="option"][data-value="kimi"]') as HTMLElement | null;
    expect(kimiOpt).not.toBeNull();
    await act(async () => {
      kimiOpt!.click();
    });

    const saveBtn = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes('保存配置'))!;
    await act(async () => {
      saveBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(updateIpc).not.toHaveBeenCalled();
    expect(setPreJudgeIpc).toHaveBeenCalledTimes(1);
    expect(setPreJudgeIpc).toHaveBeenCalledWith('r-dyn-pre', {
      mode: 'auto',
      preJudgeConfig: expect.objectContaining({ engine: 'kimi' }),
    });
  });
});
