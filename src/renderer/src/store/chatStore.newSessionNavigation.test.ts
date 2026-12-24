// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。
//
// 「新建会话落地页」导航出口的覆盖层清理回归（2026-09-15 用户实测）：
// 设置页/用量页等是 `absolute inset-0 z-30` 的全屏覆盖层，资源管理器右键
// 「通过 CyberSlots 打开」（openExternalFolder）/ 托盘新建会话 / Ctrl+N 若只
// 重置 activeSessionId，落地页会被设置页盖住 —— 表现为「点了没反应，必须
// 手动退出设置页才能看到新建会话页」。

import { beforeEach, describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { readExternalProjectTarget, useChatStore } from './chatStore';
import { useRaceStore } from './raceStore';

const workMeta = (id: string, cwd: string): SessionMeta => ({
  id,
  engine: 'codex',
  title: 't',
  cwd,
  chatMode: 'work',
  modelId: 'm',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

beforeEach(() => {
  sessionStorage.clear();
  // selectSession 会触碰主进程（标已读/拉历史/预热），导航链路只关心 store 状态。
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionMarkRead: async () => undefined,
    sessionMessagesGet: async () => [],
    sessionWarmUp: async () => undefined,
    // selectSession → hydrateSession 的第一步（影子 git 判拒补拉）；导航链路只关心
    // store 状态，这里给个空判拒即可。
    sessionShadowRefusal: async () => null,
  };
  useChatStore.setState({
    sessions: [],
    activeSessionId: 's-active',
    homeView: 'dashboard',
    shellView: { kind: 'cron', scope: { mode: 'attach', sessionId: 's-cron' } },
    sidebarSearchOpen: true,
    worktreeMergeSessionId: 's-wt',
    engineSwitchOver: {
      sessionId: 's-active',
      engine: 'codex',
      plan: {
        tier: 'over',
        seedChars: 1000,
        estTokens: 1000,
        window: 500,
        turns: 3,
        targetModelId: 'gpt-5-codex',
        ratio: 2,
      },
    },
    externalProjectTarget: null,
  });
  useRaceStore.setState({ activeRaceId: null, raceViews: {}, setupOpen: true, tuneOpen: true });
});

/** 覆盖层清理的完整断言集（导航出口都应收敛到同一集合）。 */
const expectOverlaysCleared = (): void => {
  const s = useChatStore.getState();
  expect(s.shellView).toBeNull();
  expect(s.sidebarSearchOpen).toBe(false);
  // 会话作用域的合流面板：停在落地页/看板（activeSessionId 已 null）时导航
  // 不触发它的「切会话即收」边沿检测，必须由导航出口显式收起。
  expect(s.worktreeMergeSessionId).toBeNull();
  // 切引擎超窗决策框同样是会话作用域覆盖层，导航离开时必须清掉。
  expect(s.engineSwitchOver).toBeNull();
  expect(useRaceStore.getState().setupOpen).toBe(false);
  expect(useRaceStore.getState().tuneOpen).toBe(false);
};

describe('openExternalFolder：右键「通过 CyberSlots 打开」落回新建会话页', () => {
  it('关闭设置页等全部覆盖层并预选目标项目', () => {
    useChatStore.getState().openExternalFolder('D:\\repo\\external-app\\');

    const s = useChatStore.getState();
    expectOverlaysCleared();
    // 落地页本体：退出当前会话与看板，预选项目（尾分隔符不污染展示名）。
    expect(s.activeSessionId).toBeNull();
    expect(s.homeView).toBe('new-session');
    expect(s.externalProjectTarget).toEqual({ cwd: 'D:\\repo\\external-app\\', name: 'external-app' });
  });

  it('已投递目标在 reload 后可从 sessionStorage 恢复，显式新建/取消才清除', () => {
    useChatStore.getState().openExternalFolder('D:\\repo\\external-app\\');
    expect(readExternalProjectTarget()).toEqual({ cwd: 'D:\\repo\\external-app\\', name: 'external-app' });
    useChatStore.getState().setExternalProjectTarget(null);
    expect(readExternalProjectTarget()).toBeNull();
  });

  it('命中同项目已有工作会话时仍定位侧栏', () => {
    useChatStore.setState({ sessions: [workMeta('s-proj', 'D:\\repo\\external-app')] });
    useChatStore.getState().openExternalFolder('D:\\repo\\external-app');
    expect(useChatStore.getState().sidebarReveal?.sessionId).toBe('s-proj');
  });
});

describe('openNewSession：托盘/Ctrl+N/侧栏共用的落地页导航出口', () => {
  it('关闭全部覆盖层但不预设外部项目', () => {
    useChatStore.getState().openNewSession();

    const s = useChatStore.getState();
    expectOverlaysCleared();
    expect(s.activeSessionId).toBeNull();
    expect(s.homeView).toBe('new-session');
    expect(s.externalProjectTarget).toBeNull();
  });

  it('赛马全屏视图退出时保留会话停驻的赛马页', () => {
    useChatStore.setState({ activeSessionId: 's-active' });
    useRaceStore.setState({ activeRaceId: 'r1' });
    useChatStore.getState().openNewSession();
    expect(useRaceStore.getState().activeRaceId).toBeNull();
    expect(useRaceStore.getState().raceViews['s-active']).toBe('r1');
  });

  it('project 传 null 显式清除预选目标', () => {
    useChatStore.setState({ externalProjectTarget: { cwd: 'D:\\repo\\x', name: 'x' } });
    useChatStore.getState().openNewSession({ project: null });
    expect(useChatStore.getState().externalProjectTarget).toBeNull();
  });
});

describe('closeNavigationOverlays：导航期覆盖层清理的单一真源', () => {
  it('会话切换（Alt 导航/搜索命中/跨窗调试抽屉）清覆盖层后落到目标会话', () => {
    useChatStore.setState({ sessions: [workMeta('s-other', 'D:\\repo\\other')] });
    useChatStore.getState().closeNavigationOverlays();
    useChatStore.getState().selectSession('s-other');

    expectOverlaysCleared();
    // 只清覆盖层：会话本体由调用方的 selectSession 决定。
    expect(useChatStore.getState().activeSessionId).toBe('s-other');
  });
});

describe('openSettings：Ctrl+, 不被其它覆盖层盖住', () => {
  it('开设置前先清掉 cron/归档等 z-40 覆盖层', () => {
    useChatStore.getState().openSettings();

    const s = useChatStore.getState();
    expect(s.shellView).toEqual({ kind: 'settings', focusEngine: null, focusCategory: null });
    expect(s.sidebarSearchOpen).toBe(false);
    expect(s.worktreeMergeSessionId).toBeNull();
    // 设置是主视图之上的覆盖层，不改变底下的会话/看板选择。
    expect(s.activeSessionId).toBe('s-active');
    expect(s.homeView).toBe('dashboard');
    expect(s.engineSwitchOver).toBeNull();
  });
});

describe('engineSwitchOver：直接新建或切会话时不得跟到新对话', () => {
  it('侧栏直调 createSession 新建会话时清掉旧会话的 engineSwitchOver', async () => {
    const created = workMeta('s-new', 'D:\\repo\\new');
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.sessionCreate = async () => created;
    useChatStore.setState({ settings: { workspaceAutoTrust: true, workspaces: [] } as never });

    await useChatStore.getState().createSession({ engine: 'codex', cwd: 'D:\\repo\\new' });

    const s = useChatStore.getState();
    expect(s.activeSessionId).toBe('s-new');
    expect(s.engineSwitchOver).toBeNull();
  });

  it('直接 selectSession 切到其他会话时清掉旧会话的 engineSwitchOver，重选同一会话保留', () => {
    useChatStore.setState({ sessions: [workMeta('s-active', 'D:\\repo\\a'), workMeta('s-other', 'D:\\repo\\b')] });

    useChatStore.getState().selectSession('s-active');
    expect(useChatStore.getState().engineSwitchOver?.sessionId).toBe('s-active');

    useChatStore.getState().selectSession('s-other');
    expect(useChatStore.getState().engineSwitchOver).toBeNull();
  });
});
