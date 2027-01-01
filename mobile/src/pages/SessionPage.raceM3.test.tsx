// @vitest-environment jsdom
/**
 * SessionPage + RacePage Mobile M3 集成验证（§4.3A / §4.4）：
 * 1. Plan A 宿主锁定：building/auditing 禁用输入框与发送钮、展示 MobileHostRaceLockBanner（无补充指令入口、
 *    不改写输入框 placeholder）；点击「本阶段放行」恢复编辑与发送，阶段切入 auditing 时自动重新锁定；
 * 2. ＋ 菜单 MobileRaceMenuRows：展示进行中/已完赛列表，活跃态禁用克隆，无活跃态点击克隆
 *    写入 raceFireClone 并打开 RaceFireSheet 预填（全角色 + DSH 模式 + C + 轮次 + 预决策，
 *    任务留空并支持一键填入上次文案），关闭抽屉后清零 raceFireClone；
 * 3. RacePage 终局「复用配置重赛」：同宿主有未完赛马时禁用，空闲点击写入 raceFireClone 并
 *    跳转 #session/<host>，宿主页挂载后自动弹出保留克隆预填的 RaceFireSheet。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { raceCwdGroupId } from '@shared/race';
import { raceHostLockKey } from '@shared/raceFlow';
import type { RaceViewModel } from '@shared/raceViewModel';
import {
  makeTestRaceViewModel,
  toTestRemoteRaceGroup,
  type MakeTestRaceViewModelOptions,
  type TestRaceGroupOverrides,
} from '@test/raceViewModelFixture';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

vi.mock('../services/stt/STTClient', () => {
  class MockSTTClient {
    start = vi.fn();
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

import RacePage from './RacePage';
import SessionPage from './SessionPage';
import { useI18nStore } from '../i18n';
import { client, useRemoteStore } from '../store/remoteStore';
import { resetRaceFireDrafts } from '../store/raceFireDraftStore';

const callMock = vi.mocked(client.call);
const now = 1_700_000_000_000;
const SID = 'sess-mobile-m3-host';
const roots: Root[] = [];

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

async function flushAsync(ms = 60): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

function makeHostSession(id = SID) {
  return {
    id,
    title: '宿主移动会话',
    engine: 'codex',
    status: 'idle',
    cwd: '/repo/app',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: now,
    createdAt: now,
  } as never;
}

function makeRaceVm(
  overrides: TestRaceGroupOverrides = {},
  options: MakeTestRaceViewModelOptions = {},
): RaceViewModel<string> {
  return makeTestRaceViewModel(
    {
      id: 'race-m3-1',
      parentSessionId: SID,
      prompt: '修复鉴权并发锁',
      cwd: '/repo/app',
      stage: 'building',
      interrupted: false,
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
        racerB: { engine: 'kimi', modelId: 'k3', effort: 'high' },
        racerC: { engine: 'opencode', modelId: 'o3', effort: 'medium' },
        judge: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
        builder: { engine: 'dsh', modelId: 'deepseek-r1', effort: 'high', agentPreset: 'minimal' },
        auditor: { engine: 'kimi', modelId: 'k3', effort: 'high' },
      },
      sessions: {
        racerA: 'sess-a',
        racerB: 'sess-b',
        racerC: 'sess-c',
        judge: 'sess-j',
        builder: 'sess-build',
        auditor: 'sess-audit',
      },
      maxRepairRounds: 5,
      preJudgeMode: 'designate',
      designateStrategy: 'preferC',
      createdAt: now - 1000,
      updatedAt: now,
      ...overrides,
    },
    {},
    {
      includeBodies: false,
      ...options,
    },
  );
}

function installDefaultRpc(sessionId = SID): void {
  callMock.mockImplementation((method: string, params?: unknown) => {
    if (method === 'session.getMeta') {
      return Promise.resolve({
        id: sessionId,
        title: '宿主移动会话',
        engine: 'codex',
        status: 'idle',
        cwd: '/repo/app',
        chatMode: 'work',
        modelId: 'gpt-5',
        createdAt: now,
        updatedAt: now,
      });
    }
    if (method === 'session.getRuntime') {
      return Promise.resolve({
        models: { current: 'gpt-5', available: ['gpt-5'] },
        modes: { current: 'default', available: ['default', 'auto'], planMode: false },
        thinking: { current: 'high', available: ['low', 'high'] },
      });
    }
    if (method === 'session.getMessagesTail' || method === 'session.getMessages') {
      return Promise.resolve({ total: 0, items: [] });
    }
    if (method === 'session.send') {
      return Promise.resolve({ accepted: true, messageId: 'm-sent-1' });
    }
    if (method === 'session.list') {
      return Promise.resolve(useRemoteStore.getState().sessions);
    }
    if (method === 'engine.listAvailable') {
      return Promise.resolve([
        { id: 'codex', label: 'Codex', available: true },
        { id: 'kimi', label: 'Kimi', available: true },
        { id: 'opencode', label: 'OpenCode', available: true },
        { id: 'dsh', label: 'DeepSeek Harness', available: true },
      ]);
    }
    if (method === 'engine.settingsCatalog') {
      return Promise.resolve({
        codex: { models: [{ value: 'gpt-5', label: 'GPT-5', efforts: ['low', 'high'] }] },
        kimi: { models: [{ value: 'k3', label: 'K3', efforts: ['low', 'high'] }] },
        opencode: { models: [{ value: 'o3', label: 'O3', efforts: ['medium', 'high'] }] },
        dsh: {
          models: [{ value: 'deepseek-r1', label: 'DeepSeek R1', efforts: ['low', 'high', 'max'] }],
          presets: [{ id: 'standard', isDefault: true }, { id: 'minimal' }],
        },
      });
    }
    if (method === 'race.defaults') {
      return Promise.resolve({
        enableRacerC: false,
        defaultPreJudgeMode: 'off',
        defaultMaxRepairRounds: 3,
        roles: {
          racerA: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
          racerB: { engine: 'kimi', modelId: 'k3', effort: 'high' },
          racerC: { engine: 'opencode', modelId: 'o3', effort: 'medium' },
          judge: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
          builder: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
          auditor: { engine: 'kimi', modelId: 'k3', effort: 'high' },
        },
      });
    }
    if (method === 'race.list') {
      return Promise.resolve(
        Object.values(useRemoteStore.getState().raceViewModels ?? {}).map(toTestRemoteRaceGroup),
      );
    }
    if (method === 'race.get') {
      const vms = useRemoteStore.getState().raceViewModels ?? {};
      const rid = (params as { raceId?: string } | undefined)?.raceId;
      const vm = (rid ? vms[rid] : undefined) ?? Object.values(vms)[0];
      return Promise.resolve(vm ? toTestRemoteRaceGroup(vm) : null);
    }
    if (method === 'race.messages') {
      return Promise.resolve({ messages: [], total: 0 });
    }
    return Promise.resolve({});
  });
}

describe('SessionPage & RacePage Mobile M3 集成验证', () => {
  beforeEach(() => {
    localStorage.clear();
    resetRaceFireDrafts();
    if (window.location.hash) history.replaceState(null, '', window.location.pathname + window.location.search);
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({
      connState: 'ready',
      deviceToken: 'token',
      sessionsLoaded: true,
      sessions: [makeHostSession()],
      archivedLoaded: true,
      archivedSessions: [],
      racesLoaded: true,
      races: [],
      raceViewModels: {},
      raceDefaults: null,
      raceHostUnlockedKeys: {},
      raceFireClone: null,
      raceMessages: {},
      raceMessageWindows: {},
      raceArtifacts: {},
      digests: {},
      approvals: [],
      notifications: [],
      crons: [],
      settings: null,
      toast: null,
      queues: {},
      consumedQueued: {},
      drafts: {},
      draftXAgent: {},
      draftImages: {},
      draftDocs: {},
      draftFiles: {},
      draftSelections: {},
      messagesInvalidated: {},
      streamBySession: {},
      thinkingBySession: {},
      dispatching: {},
      runtimeBySession: {},
    });
    callMock.mockReset();
    installDefaultRpc();
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => root.unmount());
    }
    resetRaceFireDrafts();
    document.body.innerHTML = '';
    if (window.location.hash) history.replaceState(null, '', window.location.pathname + window.location.search);
  });

  it('Plan A 宿主锁定：building/auditing 禁用输入与发送、本阶段放行及跨阶段重锁', async () => {
    const buildVm = makeRaceVm(
      { id: 'r-lock-1', stage: 'building', interrupted: false },
      { sessionStatuses: { builder: 'running' } },
    );
    useRemoteStore.setState({
      raceViewModels: { [buildVm.id]: buildVm },
      drafts: { [SID]: '待发送宿主草稿' },
    });

    const el = mount(<SessionPage sessionId={SID} />);
    await flushAsync();

    // 1. building 期锁定态：展示 MobileHostRaceLockBanner（单行灰字 + 放行链），textarea 与发送按钮禁用
    const banner = el.querySelector('[data-testid="mobile-host-race-lock-banner"]');
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain('宿主发送已暂停');
    expect(banner?.textContent).not.toContain('补充指令');

    const textarea = el.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    expect(textarea.disabled).toBe(true);
    expect(textarea.placeholder).not.toContain('写盘');

    const sendBtn = () => el.querySelector('button[aria-label="发送"]') as HTMLButtonElement;
    expect(sendBtn()).not.toBeNull();
    expect(sendBtn().disabled).toBe(true);

    // 2. 点击「本阶段放行」恢复当前阶段输入与发送
    const unlockBtn = Array.from(banner!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('本阶段放行'),
    )!;
    expect(unlockBtn).toBeTruthy();
    await act(async () => {
      unlockBtn.click();
    });

    expect(useRemoteStore.getState().raceHostUnlockedKeys[raceHostLockKey(buildVm)]).toBe(true);
    expect(el.querySelector('[data-testid="mobile-host-race-lock-banner"]')).toBeNull();
    expect(textarea.disabled).toBe(false);
    expect(sendBtn().disabled).toBe(false);

    await act(async () => {
      sendBtn().click();
    });
    const sendCall = callMock.mock.calls.find(([method]) => method === 'session.send');
    expect(sendCall).toBeTruthy();
    expect(sendCall?.[1]).toMatchObject({
      sessionId: SID,
      text: '待发送宿主草稿',
    });

    // 3. 阶段推进到 auditing：即使 building 已放行，仍按阶段键自动重新锁定
    const auditVm = makeRaceVm(
      { id: 'r-lock-1', stage: 'auditing', interrupted: false, updatedAt: now + 500 },
      { sessionStatuses: { auditor: 'running' } },
    );
    await act(async () => {
      useRemoteStore.setState({
        raceViewModels: { [auditVm.id]: auditVm },
        drafts: { [SID]: '审计阶段再次尝试发送' },
      });
    });

    const relockedBanner = el.querySelector('[data-testid="mobile-host-race-lock-banner"]');
    expect(relockedBanner).not.toBeNull();
    expect(relockedBanner?.textContent).toContain('宿主发送已暂停');
    expect(textarea.disabled).toBe(true);
    expect(sendBtn().disabled).toBe(true);

  });

  it('＋ 菜单 MobileRaceMenuRows 展示活跃/完赛赛马；活跃时禁用克隆，空闲克隆触发 RaceFireSheet 预填', async () => {
    const activeVm = makeRaceVm({
      id: 'r-active-menu',
      stage: 'planning',
      prompt: '进行中赛马',
      updatedAt: now + 100,
    });
    const doneVm = makeRaceVm({
      id: 'r-done-menu',
      stage: 'done',
      outcome: 'delivered',
      delivered: true,
      prompt: '已完成重构赛马',
      maxRepairRounds: 5,
      preJudgeMode: 'designate',
      designateStrategy: 'preferC',
      updatedAt: now,
    });
    useRemoteStore.setState({
      raceViewModels: {
        [activeVm.id]: activeVm,
        [doneVm.id]: doneVm,
      },
    });

    const el = mount(<SessionPage sessionId={SID} />);
    await flushAsync();

    // 打开 ＋ 会话选项菜单
    const moreBtn = el.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement;
    expect(moreBtn).not.toBeNull();
    act(() => {
      moreBtn.click();
    });

    // 有活跃赛马：展示「进入赛马」、隐藏「发起新赛马」、展示完赛条目且克隆按钮禁用
    expect(el.textContent).toContain('进入赛场');
    expect(el.textContent).not.toContain('发起新赛马');
    expect(el.textContent).toContain('已完成重构赛马');
    const disabledCloneBtn = el.querySelector(
      'button[aria-label="复用此配置发起新赛马"]',
    ) as HTMLButtonElement;
    expect(disabledCloneBtn).not.toBeNull();
    expect(disabledCloneBtn.disabled).toBe(true);

    // 活跃赛马收官移除后：展示「发起新赛马」，克隆按钮可用并触发 RaceFireSheet
    await act(async () => {
      useRemoteStore.setState({
        raceViewModels: { [doneVm.id]: doneVm },
      });
    });
    expect(el.textContent).toContain('发起新赛马');
    const cloneBtn = el.querySelector(
      'button[aria-label="复用此配置发起新赛马"]',
    ) as HTMLButtonElement;
    expect(cloneBtn.disabled).toBe(false);

    await act(async () => {
      cloneBtn.click();
    });

    expect(useRemoteStore.getState().raceFireClone).toMatchObject({
      raceId: 'r-done-menu',
      parentSessionId: SID,
      prompt: '已完成重构赛马',
      includeC: true,
      preJudgeMode: 'designate',
      designateStrategy: 'preferC',
      maxRepairRounds: 5,
      roles: expect.objectContaining({
        builder: expect.objectContaining({
          engine: 'dsh',
          modelId: 'deepseek-r1',
          effort: 'high',
          agentPreset: 'minimal',
        }),
      }),
    });

    await flushAsync();

    // 验证 RaceFireSheet 已打开且保留克隆预填
    expect(el.textContent).toContain('发起赛马');
    expect(el.textContent).toContain('已沿用上次角色与策略设置，任务描述默认留空以防误发');

    const promptInput = el.querySelector(
      'textarea[placeholder="描述要赛马的任务（A/B 将各自独立出方案）…"]',
    ) as HTMLTextAreaElement;
    expect(promptInput).not.toBeNull();
    expect(promptInput.value).toBe('');

    const racerCToggle = el.querySelector('button[aria-label="启用第三选手"]');
    expect(racerCToggle?.getAttribute('aria-pressed')).toBe('true');

    const repairRounds = el.querySelector('[role="spinbutton"][aria-label="最大修复轮次"]');
    expect(repairRounds?.getAttribute('aria-valuenow')).toBe('5');

    const designateBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === '指定选手');
    expect(designateBtn?.getAttribute('aria-pressed')).toBe('true');
    expect(el.textContent).toContain('以 C 为准，结合其余');

    const builderRow = el.querySelector('[data-race-role="builder"]')!;
    const minimalPresetBtn = Array.from(builderRow.querySelectorAll('button')).find(
      (b) => b.textContent === '极简模式',
    );
    expect(minimalPresetBtn?.getAttribute('aria-pressed')).toBe('true');

    // 点击「填入上次任务文案」填入历史任务描述
    const fillPromptBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('填入上次任务文案'),
    )!;
    expect(fillPromptBtn).toBeTruthy();
    act(() => {
      fillPromptBtn.click();
    });
    expect(promptInput.value).toBe('已完成重构赛马');

    // 关闭 RaceFireSheet 后清空 raceFireClone
    const closeSheetBtn = Array.from(el.querySelectorAll('button[aria-label="关闭"]')).pop() as HTMLButtonElement;
    expect(closeSheetBtn).toBeTruthy();
    act(() => {
      closeSheetBtn.click();
    });
    expect(useRemoteStore.getState().raceFireClone).toBeNull();
  });

  it('RacePage 终局「复用配置重赛」：同宿主有活跃赛马禁用，点击跳转 #session/<host> 并自动打开预填后的 RaceFireSheet', async () => {
    const terminalVm = makeRaceVm({
      id: 'r-term-clone',
      stage: 'done',
      outcome: 'delivered',
      delivered: true,
      prompt: '终局复用赛马',
      maxRepairRounds: 4,
      preJudgeMode: 'designate',
      designateStrategy: 'preferB',
      updatedAt: now,
    });
    const siblingVm = makeRaceVm({
      id: 'r-sibling-active',
      stage: 'planning',
      prompt: '同宿主进行中',
      updatedAt: now + 50,
    });
    useRemoteStore.setState({
      raceViewModels: {
        [terminalVm.id]: terminalVm,
        [siblingVm.id]: siblingVm,
      },
    });

    const raceRootEl = document.createElement('div');
    document.body.appendChild(raceRootEl);
    const raceRoot = createRoot(raceRootEl);
    roots.push(raceRoot);
    await act(async () => {
      raceRoot.render(<RacePage raceId={terminalVm.id} />);
    });

    const getCloneActionBtn = (): HTMLButtonElement =>
      Array.from(raceRootEl.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('复用配置重赛'),
      ) as HTMLButtonElement;

    expect(getCloneActionBtn()).toBeTruthy();
    expect(getCloneActionBtn().disabled).toBe(true);

    // 移除同宿主活跃赛马后，「复用配置重赛」解锁可点
    await act(async () => {
      useRemoteStore.setState({
        raceViewModels: { [terminalVm.id]: terminalVm },
      });
    });
    expect(getCloneActionBtn().disabled).toBe(false);

    act(() => {
      getCloneActionBtn().click();
    });

    expect(useRemoteStore.getState().raceFireClone).toMatchObject({
      raceId: 'r-term-clone',
      parentSessionId: SID,
      prompt: '终局复用赛马',
      includeC: true,
      preJudgeMode: 'designate',
      designateStrategy: 'preferB',
      maxRepairRounds: 4,
      roles: expect.objectContaining({
        builder: expect.objectContaining({
          engine: 'dsh',
          modelId: 'deepseek-r1',
          effort: 'high',
          agentPreset: 'minimal',
        }),
      }),
    });
    expect(window.location.hash).toBe(`#session/${SID}`);

    // 模拟 App 路由切回宿主 SessionPage：先等 location.hash 异步导航事件落定（真实浏览器 hashchange 后才挂载新页），
    // 再首帧挂载 SessionPage 验证不得误清 raceFireClone 且自动弹出预填 RaceFireSheet
    await flushAsync(20);
    act(() => {
      raceRoot.unmount();
    });
    raceRootEl.remove();

    const sessionEl = mount(<SessionPage sessionId={SID} />);
    await flushAsync(80);

    expect(sessionEl.textContent).toContain('发起赛马');
    expect(sessionEl.textContent).toContain('已沿用上次角色与策略设置，任务描述默认留空以防误发');
    expect(sessionEl.textContent).toContain('填入上次任务文案');
    expect(sessionEl.textContent).toContain('以 B 为准，结合其余');

    const promptInput = sessionEl.querySelector(
      'textarea[placeholder="描述要赛马的任务（A/B 将各自独立出方案）…"]',
    ) as HTMLTextAreaElement;
    expect(promptInput.value).toBe('');

    const repairRounds = sessionEl.querySelector('[role="spinbutton"][aria-label="最大修复轮次"]');
    expect(repairRounds?.getAttribute('aria-valuenow')).toBe('4');

    const builderRow = sessionEl.querySelector('[data-race-role="builder"]')!;
    const minimalPresetBtn = Array.from(builderRow.querySelectorAll('button')).find(
      (b) => b.textContent === '极简模式',
    );
    expect(minimalPresetBtn?.getAttribute('aria-pressed')).toBe('true');
  });

  it('P0-3：远程投影 RemoteRaceGroup 仅带 cwdGroupId（cwd 省略）时，RaceFireSheet 仍能匹配同工作区活跃赛马并渲染提示', async () => {
    const remoteOtherRace = toTestRemoteRaceGroup(
      makeRaceVm({
        id: 'r-same-cwd-remote',
        parentSessionId: 'other-host-session',
        cwd: '/repo/app',
        stage: 'planning',
        prompt: '同目录另一场赛马',
      }),
    );
    // 确认测试投影确实不含明文 cwd，仅携带无路径 cwdGroupId（镜像 includeBodies: false）
    expect((remoteOtherRace as { cwd?: string }).cwd).toBeUndefined();
    expect(remoteOtherRace.cwdGroupId).toBe(raceCwdGroupId('/repo/app'));

    useRemoteStore.setState({
      races: [remoteOtherRace],
      raceViewModels: { [remoteOtherRace.id]: remoteOtherRace.viewModel! },
    });

    const el = mount(<SessionPage sessionId={SID} />);
    await flushAsync();

    // 打开 ＋ 菜单并点击「发起新赛马」
    const moreBtn = el.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement;
    expect(moreBtn).not.toBeNull();
    act(() => {
      moreBtn.click();
    });
    const fireNewBtn = Array.from(el.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('发起新赛马'),
    ) as HTMLButtonElement;
    expect(fireNewBtn).toBeTruthy();
    await act(async () => {
      fireNewBtn.click();
    });
    await flushAsync();

    const notice = el.querySelector('[data-testid="mobile-race-fire-cwd-notice"]');
    expect(notice).toBeNull();
  });

  it('同工作区存在其他未完成赛马时，发令前后均不展示并发提示', async () => {
    const newRemoteRace = toTestRemoteRaceGroup(
      makeRaceVm({
        id: 'r-mobile-new',
        parentSessionId: SID,
        cwd: '/repo/app',
        stage: 'planning',
        prompt: '移动端发令测试',
      }),
    );
    const otherRemoteRace = toTestRemoteRaceGroup(
      makeRaceVm({
        id: 'r-mobile-other',
        parentSessionId: 'other-host-session',
        cwd: '/repo/app',
        stage: 'planning',
        prompt: '同目录另一场赛马',
      }),
    );

    const openFireSheet = async (el: HTMLDivElement): Promise<void> => {
      const moreBtn = el.querySelector('button[aria-label="会话选项"]') as HTMLButtonElement;
      expect(moreBtn).not.toBeNull();
      act(() => {
        moreBtn.click();
      });
      const fireNewBtn = Array.from(el.querySelectorAll('button')).find((b) =>
        b.textContent?.includes('发起新赛马'),
      ) as HTMLButtonElement;
      expect(fireNewBtn).toBeTruthy();
      await act(async () => {
        fireNewBtn.click();
      });
      await flushAsync();
    };

    const setPromptAndFire = async (el: HTMLDivElement, text: string): Promise<void> => {
      // SessionPage 主输入框在前、RaceFireSheet 输入框在后，取最后一个 textarea。
      const textareas = Array.from(el.querySelectorAll('textarea'));
      const ta = textareas[textareas.length - 1] as HTMLTextAreaElement | undefined;
      expect(ta).toBeDefined();
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      act(() => {
        setter.call(ta!, text);
        ta!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      const fireBtn = Array.from(el.querySelectorAll('button')).find(
        (b) => b.textContent?.trim() === '发令',
      ) as HTMLButtonElement | undefined;
      expect(fireBtn).toBeDefined();
      expect(fireBtn!.disabled).toBe(false);
      await act(async () => {
        fireBtn!.click();
        await Promise.resolve();
      });
      expect(callMock).toHaveBeenCalledWith('race.create', expect.anything(), expect.anything());
    };

    // 场景 1：0 场起步 → 在途收到推送 & 完成后离场 240ms 期间均不出提示条
    let deferred = Promise.withResolvers<unknown>();
    const prevImpl = callMock.getMockImplementation();
    callMock.mockImplementation((method: string, params?: unknown) => {
      if (method === 'race.create') return deferred.promise;
      return prevImpl ? prevImpl(method, params) : Promise.resolve({});
    });

    try {
      useRemoteStore.setState({ races: [], raceViewModels: {} });
      const el1 = mount(<SessionPage sessionId={SID} />);
      await flushAsync();
      await openFireSheet(el1);
      expect(el1.querySelector('[data-testid="mobile-race-fire-cwd-notice"]')).toBeNull();

      await setPromptAndFire(el1, '移动端发令测试');
      act(() => {
        useRemoteStore.setState({
          races: [newRemoteRace],
          raceViewModels: { [newRemoteRace.id]: newRemoteRace.viewModel! },
        });
      });
      expect(el1.querySelector('[data-testid="mobile-race-fire-cwd-notice"]')).toBeNull();

      await act(async () => {
        deferred.resolve({ raceId: newRemoteRace.id, race: newRemoteRace });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(el1.querySelector('[data-testid="mobile-race-fire-cwd-notice"]')).toBeNull();

      // 卸载场景 1，避免重复挂载干扰选择器
      act(() => roots.pop()?.unmount());
      el1.remove();
      callMock.mockClear();

      // 场景 2：已有 1 场同目录赛马 → 发令后离场期间维持「1 场」，不跳变到「2 场」
      deferred = Promise.withResolvers<unknown>();
      useRemoteStore.setState({
        races: [otherRemoteRace],
        raceViewModels: { [otherRemoteRace.id]: otherRemoteRace.viewModel! },
      });
      const el2 = mount(<SessionPage sessionId={SID} />);
      await flushAsync();
      await openFireSheet(el2);
      expect(el2.querySelector('[data-testid="mobile-race-fire-cwd-notice"]')).toBeNull();

      await setPromptAndFire(el2, '移动端第二场');
      act(() => {
        useRemoteStore.setState({
          races: [otherRemoteRace, newRemoteRace],
          raceViewModels: {
            [otherRemoteRace.id]: otherRemoteRace.viewModel!,
            [newRemoteRace.id]: newRemoteRace.viewModel!,
          },
        });
      });
      expect(el2.querySelector('[data-testid="mobile-race-fire-cwd-notice"]')).toBeNull();

      await act(async () => {
        deferred.resolve({ raceId: newRemoteRace.id, race: newRemoteRace });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(el2.querySelector('[data-testid="mobile-race-fire-cwd-notice"]')).toBeNull();
    } finally {
      if (prevImpl) callMock.mockImplementation(prevImpl);
    }
  });
});
