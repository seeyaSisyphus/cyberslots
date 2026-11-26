// @vitest-environment jsdom
/**
 * Composer 整机 · 宿主赛马写锁（Plan A, §4.3A）与 RaceToggle 历史/克隆菜单（§4.4）集成回归：
 * 1. 宿主存在未打断 building 赛马 → HostRaceLockBanner 出现、ChipInput 只读禁输、发送钮禁用且回车不发送；
 * 2. 点击「→ 向执行者补充指令」触发 openRaceIntervention(raceId, 'builder')；
 * 3. 点击「临时解锁」放行当前 building 阶段发送；推进到 auditing 后按阶段键自动重新锁定并指向 auditor；
 * 4. 打断态 / 只读阶段不锁宿主；
 * 5. RaceToggle 在仅活跃时直达赛马页；存在已完成历史时打开 ComposerRaceHistoryMenu（含未完成行、单活跃禁用克隆并隐藏新开入口）；全完赛后开放 <CopyPlus /> 克隆调用 openSetup(clone)。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PRANCE_PATH } from '@shared/raceGlyphs';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { SessionMeta } from '@shared/types';
import {
  makeTestRaceViewModel,
  type TestRaceGroupOverrides,
} from '../../../../../test/raceViewModelFixture';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import Composer from '../Composer';

const SID = 'host-composer-lock';
const roots: Root[] = [];

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

const INITIAL_RACE_ACTIONS = {
  openRace: useRaceStore.getState().openRace,
  openSetup: useRaceStore.getState().openSetup,
  openRaceIntervention: useRaceStore.getState().openRaceIntervention,
  unlockHostLockOnce: useRaceStore.getState().unlockHostLockOnce,
};

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: SID,
    engine: 'codex',
    title: '宿主对话',
    cwd: '/repo/app',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    capabilities: { goal: true, swarm: false, tower: false },
    ...over,
  } as SessionMeta;
}

function makeVm(over: TestRaceGroupOverrides = {}, vmOver: Partial<RaceViewModel> = {}): RaceViewModel {
  return makeTestRaceViewModel(
    {
      id: 'r-build',
      prompt: 'Fix auth lock bug',
      cwd: '/repo/app',
      parentSessionId: SID,
      stage: 'building',
      finalPlanVersion: 1,
      annotations: [],
      repairRound: 0,
      maxRepairRounds: 5,
      createdAt: 100,
      updatedAt: 200,
      ...over,
    },
    vmOver,
  );
}

let sessionPromptMock: ReturnType<typeof vi.fn>;

function installStores(draft = '', races: Record<string, RaceViewModel> = {}): void {
  useChatStore.setState({
    settings: {
      language: 'zh',
      browserUse: { enabled: false },
      computerUse: false,
      sendKey: 'enter',
      engineOrder: ['codex', 'kimi', 'dsh'],
      defaultPermissionMode: 'default',
      composerLayout: { desktop: { placements: { race: 'inline' } } },
    } as never,
    sessions: [makeMeta()],
    activeSessionId: SID,
    drafts: { [SID]: draft },
    draftAttachments: {},
    draftSegments: {},
    selections: {},
    ui: {
      [SID]: {
        messages: [],
        models: { current: 'gpt-5', available: ['gpt-5'] },
        modes: { current: 'default', available: ['default', 'auto', 'yolo'], planMode: false },
        commands: [],
        usage: { used: 0, size: 0 },
      },
    },
    goals: {},
    efforts: {},
    sending: {},
    cancelling: {},
    dispatching: {},
    undoing: {},
    queues: {},
    composerDrafts: {},
    pendingComposerFiles: {},
    codexCatalog: [],
    kimiModels: [],
    claudeModelLabels: {},
    ompCatalog: null,
    dshCatalog: null,
    piModels: [],
  } as never);

  useRaceStore.setState({
    ...INITIAL_RACE_ACTIONS,
    races,
    activeRaceId: null,
    raceViews: {},
    setupOpen: false,
    setupCloneSource: null,
    hostLockUnlockedKeys: {},
    interventionFocus: null,
  });
}

async function mountComposer(sessionId = SID): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<Composer sessionId={sessionId} />);
  });
  await act(async () => {});
  return { container, root };
}

function composerInput(container: HTMLElement): HTMLDivElement {
  const el = container.querySelector<HTMLDivElement>('[data-composer-input]');
  if (!el) throw new Error('composer input not found');
  return el;
}

function sendButton(container: HTMLElement): HTMLButtonElement {
  const btn = container.querySelector<HTMLButtonElement>('button[aria-label="发送"]');
  if (!btn) throw new Error('send button not found');
  return btn;
}

function lockBanner(container: HTMLElement): HTMLDivElement | null {
  return container.querySelector<HTMLDivElement>('[data-testid="host-race-lock-banner"]');
}

function raceToggleBtn(container: HTMLElement): HTMLButtonElement {
  const btn = Array.from(
    container.querySelectorAll<HTMLButtonElement>('[data-composer-bar-item="visible"] button'),
  ).find((b) => b.querySelector(`path[d="${PRANCE_PATH}"]`));
  if (!btn) throw new Error('RaceToggle button not found');
  return btn;
}

beforeEach(() => {
  document.body.innerHTML = '';
  sessionPromptMock = vi.fn(async () => undefined);
  Reflect.set(
    window,
    'cyberslots',
    new Proxy(
      {
        sessionChangesList: vi.fn(async () => []),
        worktreeMergePrecheck: vi.fn(async () => ({
          entries: [],
          dirty: false,
          mergeable: false,
          nothingToMerge: true,
        })),
        sessionPrompt: sessionPromptMock,
        raceGet: vi.fn(async () => null),
        onAntigravityAccountsUpdated: vi.fn(() => () => undefined),
      },
      {
        get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)),
      },
    ),
  );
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

describe('Composer 整机 · Plan A 宿主写锁与 RaceToggle 历史/克隆菜单', () => {
  it('building 锁定宿主输入/发送并跳转介入，临时解锁放行当前阶段，进入 auditing 自动重锁', async () => {
    const interventionSpy = vi.fn((raceId: string, role: 'builder' | 'auditor') =>
      INITIAL_RACE_ACTIONS.openRaceIntervention(raceId, role),
    );
    const buildingVm = makeVm({ id: 'r-build', stage: 'building', updatedAt: 200 });
    installStores('请帮我补充日志', { 'r-build': buildingVm });
    useRaceStore.setState({ openRaceIntervention: interventionSpy });

    const { container } = await mountComposer();

    // 1. building 阶段：锁定横幅在位、输入框只读禁用、发送按钮禁用、回车不发送
    const banner = lockBanner(container);
    expect(banner).not.toBeNull();
    expect(banner!.textContent).toContain('执行');
    expect(banner!.textContent).toContain('已暂停宿主直接发送');

    const input = composerInput(container);
    expect(input.getAttribute('contenteditable')).toBe('false');
    expect(input.getAttribute('aria-disabled')).toBe('true');
    expect(input.dataset.placeholder).toContain('写盘中');

    const sendBtn = sendButton(container);
    expect(sendBtn.disabled).toBe(true);

    act(() => {
      sendBtn.click();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(sessionPromptMock).not.toHaveBeenCalled();

    // 2. 点击「→ 向执行者补充指令」调用 openRaceIntervention('r-build', 'builder')
    const goBuilderBtn = Array.from(banner!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('向执行者补充指令'),
    );
    expect(goBuilderBtn).toBeTruthy();
    act(() => {
      goBuilderBtn!.click();
    });
    expect(interventionSpy).toHaveBeenCalledWith('r-build', 'builder');
    expect(useRaceStore.getState().activeRaceId).toBe('r-build');
    expect(useRaceStore.getState().interventionFocus).toEqual(
      expect.objectContaining({ raceId: 'r-build', role: 'builder' }),
    );

    // 3. 点击「临时解锁」：building 阶段解锁并允许真实发送
    const unlockBtn = Array.from(banner!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('临时解锁'),
    );
    expect(unlockBtn).toBeTruthy();
    act(() => {
      unlockBtn!.click();
    });

    expect(useRaceStore.getState().hostLockUnlockedKeys['r-build:building']).toBe(true);
    expect(lockBanner(container)).toBeNull();
    expect(composerInput(container).getAttribute('contenteditable')).toBe('true');
    expect(composerInput(container).getAttribute('aria-disabled')).toBeNull();
    expect(sendButton(container).disabled).toBe(false);

    await act(async () => {
      sendButton(container).click();
    });
    expect(sessionPromptMock).toHaveBeenCalledTimes(1);
    expect(sessionPromptMock).toHaveBeenCalledWith(
      expect.objectContaining({ displayText: '请帮我补充日志' }),
    );

    // 解锁状态重新键入草稿，供后续验证「有草稿 + 运行中 + 写锁」时禁用排队按钮
    await act(async () => {
      const el = composerInput(container);
      el.textContent = '第二条草稿';
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
    });

    // 4. 阶段推进到 auditing：即使 building 曾临时解锁，新阶段自动重新锁定并指向 auditor
    await act(async () => {
      useRaceStore.setState({
        races: {
          'r-build': makeVm({ id: 'r-build', stage: 'auditing', updatedAt: 300 }),
        },
      });
    });

    const auditBanner = lockBanner(container);
    expect(auditBanner).not.toBeNull();
    expect(auditBanner!.textContent).toContain('审计');
    expect(composerInput(container).getAttribute('contenteditable')).toBe('false');
    expect(composerInput(container).getAttribute('aria-disabled')).toBe('true');
    expect(sendButton(container).disabled).toBe(true);

    const goAuditorBtn = Array.from(auditBanner!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('向审计员补充指令'),
    );
    expect(goAuditorBtn).toBeTruthy();
    act(() => {
      goAuditorBtn!.click();
    });
    expect(interventionSpy).toHaveBeenCalledWith('r-build', 'auditor');
    expect(useRaceStore.getState().interventionFocus).toEqual(
      expect.objectContaining({ raceId: 'r-build', role: 'auditor' }),
    );

    // 5. repairing 阶段同样锁定并指向 builder；打断态或 planning 只读阶段解锁
    await act(async () => {
      useRaceStore.setState({
        races: {
          'r-build': makeVm({ id: 'r-build', stage: 'repairing', repairRound: 1, updatedAt: 330 }),
        },
      });
    });
    const repairBanner = lockBanner(container);
    expect(repairBanner).not.toBeNull();
    expect(repairBanner!.textContent).toContain('向执行者补充指令');
    expect(sendButton(container).disabled).toBe(true);

    // 运行中（inFlight）且有草稿时，「加入等待队列」按钮同样因写锁禁用
    await act(async () => {
      useChatStore.setState({ sessions: [makeMeta({ status: 'running' })] });
    });
    const queueBtn = container.querySelector<HTMLButtonElement>('button[aria-label="加入等待队列"]');
    expect(queueBtn).not.toBeNull();
    expect(queueBtn!.disabled).toBe(true);

    await act(async () => {
      useChatStore.setState({ sessions: [makeMeta({ status: 'idle' })] });
      useRaceStore.setState({
        races: {
          'r-build': makeVm({ id: 'r-build', stage: 'repairing', interrupted: true, updatedAt: 350 }),
        },
      });
    });
    expect(lockBanner(container)).toBeNull();
    expect(composerInput(container).getAttribute('contenteditable')).toBe('true');

    await act(async () => {
      useRaceStore.setState({
        races: {
          'r-build': makeVm({ id: 'r-build', stage: 'planning', interrupted: false, updatedAt: 360 }),
        },
      });
    });
    expect(lockBanner(container)).toBeNull();
    expect(composerInput(container).getAttribute('contenteditable')).toBe('true');
  });

  it('RaceToggle：无赛马开配置、仅活跃直达赛马、兼有历史展开 ComposerRaceHistoryMenu 并禁克隆、完赛开放 <CopyPlus /> 克隆', async () => {
    const openRaceSpy = vi.fn((raceId: string) => INITIAL_RACE_ACTIONS.openRace(raceId));
    const openSetupSpy = vi.fn((clone?: Parameters<typeof INITIAL_RACE_ACTIONS.openSetup>[0]) =>
      INITIAL_RACE_ACTIONS.openSetup(clone),
    );

    const activeVm = makeVm({
      id: 'r-active',
      prompt: 'Active build race',
      stage: 'building',
      updatedAt: 500,
    });
    const doneVm = makeVm({
      id: 'r-done',
      prompt: 'Finished auth refactor',
      stage: 'done',
      delivered: true,
      outcome: 'delivered',
      preJudgeMode: 'designate',
      designateStrategy: 'adoptB',
      maxRepairRounds: 5,
      updatedAt: 200,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        racerC: { engine: 'dsh', modelId: 'm-c' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'dsh', modelId: 'm-b', agentPreset: 'minimal' },
        auditor: { engine: 'omp', modelId: 'deepseek' },
      },
    });

    // 0. 无赛马：点击 RaceToggle 直接打开发起配置
    installStores('', {});
    useRaceStore.setState({ openRace: openRaceSpy, openSetup: openSetupSpy });
    const { container } = await mountComposer();

    act(() => {
      raceToggleBtn(container).click();
    });
    expect(openSetupSpy).toHaveBeenCalledTimes(1);
    expect(openSetupSpy).toHaveBeenLastCalledWith();
    openSetupSpy.mockClear();

    // 1. 仅存在未完成赛马（无 done 历史）：点击 RaceToggle 直接进入当前赛马页
    await act(async () => {
      useRaceStore.setState({
        setupOpen: false,
        races: { 'r-active': activeVm },
      });
    });
    act(() => {
      raceToggleBtn(container).click();
    });
    expect(openRaceSpy).toHaveBeenCalledWith('r-active');
    expect(document.body.textContent).not.toContain('本对话的赛马');

    // 2. 同时存在未完成与已完成赛马：点击 RaceToggle 打开 ComposerRaceHistoryMenu
    //    展示未完成行与已完成行，禁用 <CopyPlus /> 克隆钮并隐藏「＋ 发起新赛马」
    await act(async () => {
      useRaceStore.setState({
        activeRaceId: null,
        races: { 'r-active': activeVm, 'r-done': doneVm },
      });
    });

    act(() => {
      raceToggleBtn(container).click();
    });
    expect(document.body.textContent).toContain('本对话的赛马');
    expect(document.body.textContent).toContain('Active build race');
    expect(document.body.textContent).toContain('Finished auth refactor');
    expect(document.body.textContent).not.toContain('＋ 发起新赛马');

    const disabledCloneBtn = document.body.querySelector<HTMLButtonElement>(
      'button[aria-label="复用此配置发起新赛马"]',
    );
    expect(disabledCloneBtn).not.toBeNull();
    expect(disabledCloneBtn!.disabled).toBe(true);
    act(() => {
      disabledCloneBtn!.click();
    });
    expect(openSetupSpy).not.toHaveBeenCalled();

    // 点击未完成赛马行可直达对应赛马页并关闭菜单
    const activeRowBtn = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
      b.textContent?.includes('Active build race'),
    );
    expect(activeRowBtn).toBeTruthy();
    act(() => {
      activeRowBtn!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 180));
    });
    expect(openRaceSpy).toHaveBeenLastCalledWith('r-active');

    // 3. 赛马完赛后（无未完成场次）：打开 ComposerRaceHistoryMenu 开放 <CopyPlus /> 克隆并显示新开入口
    await act(async () => {
      useRaceStore.setState({
        activeRaceId: null,
        races: {
          'r-active': makeVm({
            id: 'r-active',
            prompt: 'Active build race',
            stage: 'done',
            delivered: true,
            outcome: 'delivered',
            updatedAt: 600,
          }),
          'r-done': doneVm,
        },
      });
    });

    act(() => {
      raceToggleBtn(container).click();
    });
    expect(document.body.textContent).toContain('＋ 发起新赛马');

    const cloneBtns = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('button[aria-label="复用此配置发起新赛马"]'),
    );
    expect(cloneBtns).toHaveLength(2);
    expect(cloneBtns[1]!.disabled).toBe(false);

    // 列表按 updatedAt 降序（r-active 在前，r-done 在后），点击 r-done 对应的 <CopyPlus />
    act(() => {
      cloneBtns[1]!.click();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 180));
    });

    expect(openSetupSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        raceId: 'r-done',
        prompt: 'Finished auth refactor',
        cwd: '/repo/app',
        parentSessionId: SID,
        includeC: true,
        preJudgeMode: 'designate',
        designateStrategy: 'adoptB',
        maxRepairRounds: 5,
      }),
    );
    const cloneArg = openSetupSpy.mock.calls[0]?.[0];
    expect(cloneArg?.roles.builder?.agentPreset).toBe('minimal');
    expect(useRaceStore.getState().setupOpen).toBe(true);
    expect(useRaceStore.getState().setupCloneSource?.raceId).toBe('r-done');
  });

  it('角色会话内点击 🏇 RaceToggle 直达所属赛马，不再误开发起弹窗', async () => {
    const ROLE_SID = 'sess-role-a-nav';
    const roleVm = makeVm({
      id: 'r-role-nav',
      parentSessionId: 'host-other',
      stage: 'planning',
      sessions: { racerA: ROLE_SID },
    });
    const openSetupSpy = vi.fn();
    const openRaceSpy = vi.fn();
    useRaceStore.setState({
      races: { [roleVm.id]: roleVm },
      openSetup: openSetupSpy,
      openRace: openRaceSpy,
    });
    useChatStore.setState({
      activeSessionId: ROLE_SID,
      sessions: [
        {
          id: ROLE_SID,
          title: '选手 A',
          engine: 'codex',
          modelId: 'gpt-5',
          cwd: '/repo/app',
          chatMode: 'work',
          status: 'running',
          permissionMode: 'default',
          planMode: true,
          pinned: false,
          raceId: roleVm.id,
          createdAt: 100,
          updatedAt: 200,
        } as never,
      ],
    });

    const { container } = await mountComposer(ROLE_SID);
    act(() => {
      raceToggleBtn(container).click();
    });
    expect(openRaceSpy).toHaveBeenCalledWith('r-role-nav');
    expect(openSetupSpy).not.toHaveBeenCalled();
  });
});
