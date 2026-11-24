// @vitest-environment jsdom
/**
 * ScheduledView.boundTree — 桌面端定时任务「绑定对话」目标树回归：
 * 1. 按命名工作区（WorkspaceInfo）/ cwd 项目（正反斜杠归一）/ 聊天分组，支持组折叠与数量徽标；
 * 2. 复用 Sidebar 树形导轨与行架（24px 步进、外置导轨、祖先穿透 pass、卡内 connector、⇄ 切引擎，无 ↳）；
 * 3. 支持中间层未绑定（仅传 parentId 链穿过）自动重挂最近已绑定祖先，孤儿平滑兜底 root；
 * 4. 分支折叠/展开、单条 ✕ 移除与缺省 id 兜底展示；
 * 5. [ 选择对话 ] 仍正常唤起 W root SessionPickerModal。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CronTask, SessionMeta, WorkspaceInfo } from '@shared/types';
import LayerRoot from '../layers/LayerRoot';
import { reset } from '../layers/layerStore';
import { useAirspaceStore } from '../store/airspaceStore';
import { useChatStore, type SessionUiState } from '../store/chatStore';
import { useOverlayHostStore } from '../store/overlayHostStore';
import { useRaceStore } from '../store/raceStore';
import { useXAgentStore } from '../store/xagentStore';
import ScheduledView from './ScheduledView';
import { activityRace } from '../../../../test/sessionActivityHookFixture';

let container: HTMLDivElement;
let root: Root | null = null;

function session(id: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    title: `title-${id}`,
    engine: 'codex',
    cwd: 'D:\\repo\\alpha',
    chatMode: 'work',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    ...patch,
  };
}

/** 引擎后台任务快照（活跃计数 1）——后台活跃位走 ui.bgPending，与生产同口径。 */
function uiWithBackground(ids: readonly string[]): Record<string, SessionUiState> {
  const ui: Record<string, SessionUiState> = {};
  for (const id of ids) {
    ui[id] = {
      messages: [],
      models: { current: '', available: [] },
      modes: { current: 'default', available: ['default'], planMode: false },
      commands: [],
      bgPending: { alive: 1, pending: 0 },
    };
  }
  return ui;
}

function stubBridge(cronSave?: (t: CronTask) => Promise<CronTask | CronTask[]>): void {
  const bridge: Record<string, unknown> = {
    cronList: async () => useChatStore.getState().cronTasks,
    cronRunsList: async () => useChatStore.getState().cronRuns,
    cronSave: cronSave ?? (async (t: CronTask) => t),
    onCronChanged: () => () => undefined,
    onCronRunsChanged: () => () => undefined,
    engineConfigsGet: async () => ({
      codex: { catalogModels: [], model: '', multiAgentV2: false, multiAgent: false, agentsEnabled: false, exists: false },
      kimi: { providers: [], exists: false },
      claude: { modelLabels: {}, installed: false },
      opencode: { installed: false },
      omp: { installed: false },
      dsh: { installed: false },
    }),
    opencodeCatalogGet: async () => ({ models: [], defaults: {} }),
    ompCatalogGet: async () => ({ models: [] }),
    dshCatalogGet: async () => ({ models: [], presets: [] }),
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(bridge, {
    get: (target, key) => (key in target ? target[key as string] : async () => []),
  });
}

async function mountEditTask(task: CronTask): Promise<void> {
  useChatStore.setState({ cronTasks: [task] });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(
      <>
        <LayerRoot scope="window" />
        <LayerRoot scope="column" />
        <ScheduledView />
      </>,
    );
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const pencil = document.body.querySelector('svg.lucide-pencil') as SVGElement | null;
  expect(pencil, '应存在编辑按钮').toBeTruthy();
  await act(async () => {
    (pencil!.closest('button') as HTMLButtonElement).click();
  });
  await act(async () => {});
}

beforeEach(() => {
  reset();
  useAirspaceStore.getState().clear();
  useOverlayHostStore.setState({ el: null, activeCount: 0 });
  stubBridge();
  useChatStore.setState({
    cronOpen: true,
    cronTasks: [],
    cronRuns: [],
    cronListSessionId: null,
    cronAttachSessionId: null,
    cronEditTask: null,
    settings: {
      ...useChatStore.getState().settings!,
      language: 'zh',
      workspaces: [],
    },
    sessions: [],
    dispatching: {},
    sending: {},
    ui: {},
  });
  useRaceStore.setState({ races: {} });
  useXAgentStore.setState({ parentSignals: {} });
});

afterEach(async () => {
  if (root) {
    const r = root;
    root = null;
    await act(async () => r.unmount());
  }
  document.body.innerHTML = '';
});

describe('ScheduledView.boundTree · 桌面绑定目标树形分组与同构导轨', () => {
  it('按工作区/项目/聊天分组，并渲染父子层级缩进、祖先穿透 pass 与 ⇄ 切引擎徽标', async () => {
    const workspaces: WorkspaceInfo[] = [
      { id: 'ws-core', name: '核心工作区', folders: ['D:\\ws\\a', 'D:\\ws\\b'], createdAt: 10 },
    ];
    const sWs1 = session('w1', { title: '工作区目标', workspaceId: 'ws-core', cwd: 'D:\\ws\\b', updatedAt: 5000 });
    const sRoot = session('r1', { title: '主干任务', cwd: 'D:/repo/solo', updatedAt: 4000 });
    const sChild1 = session('c1', { parentId: 'r1', title: '子分支一', cwd: 'D:\\repo\\solo\\', engine: 'kimi', updatedAt: 3500 });
    const sGrand = session('g1', { parentId: 'c1', title: '孙分支', cwd: 'D:/repo/solo', engine: 'kimi', updatedAt: 3000 });
    const sChild2 = session('c2', { parentId: 'r1', title: '子分支二', cwd: 'D:/repo/solo', engine: 'codex', updatedAt: 2000 });
    const sChat = session('chat1', { title: '纯聊目标', chatMode: 'chat', cwd: '', updatedAt: 1000 });

    const task: CronTask = {
      id: 't1',
      name: '绑定树任务',
      cron: '0 9 * * *',
      prompt: 'test',
      engine: 'codex',
      cwd: 'D:\\repo\\solo',
      enabled: true,
      createdAt: 1,
      // Intentionally scrambled target order: children before parents
      sessionIds: ['g1', 'chat1', 'c2', 'c1', 'w1', 'r1'],
    };

    useChatStore.setState({
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces,
      },
      sessions: [sWs1, sRoot, sChild1, sGrand, sChild2, sChat],
    });

    await mountEditTask(task);

    const text = document.body.textContent ?? '';
    expect(text).toContain('核心工作区');
    expect(text).toContain('solo');
    expect(text).toContain('聊天');
    expect(text).not.toContain('↳');
    expect(text).toContain('⇄');

    // 父节点必定排在子节点之前
    const idxR1 = text.indexOf('主干任务');
    const idxC1 = text.indexOf('子分支一');
    const idxG1 = text.indexOf('孙分支');
    const idxC2 = text.indexOf('子分支二');
    expect(idxR1).toBeGreaterThanOrEqual(0);
    expect(idxR1).toBeLessThan(idxC1);
    expect(idxC1).toBeLessThan(idxG1);
    expect(idxG1).toBeLessThan(idxC2);

    // 缩进几何与导轨线（r1:0px, c1:24px, g1:48px, g1 带 level=1 pass 穿透线，父卡含 connector）
    const r1Outer = document.body.querySelector('[data-session-id="r1"]') as HTMLElement;
    const c1Outer = document.body.querySelector('[data-session-id="c1"]') as HTMLElement;
    const g1Outer = document.body.querySelector('[data-session-id="g1"]') as HTMLElement;
    expect(r1Outer.querySelector('[data-rail-connector]')).toBeTruthy();
    expect((r1Outer.lastElementChild as HTMLElement).style.marginLeft).toBe('');
    expect((c1Outer.lastElementChild as HTMLElement).style.marginLeft).toBe('24px');
    expect((g1Outer.lastElementChild as HTMLElement).style.marginLeft).toBe('48px');
    const g1Spans = [...g1Outer.querySelectorAll('div[aria-hidden="true"] span')] as HTMLElement[];
    expect(g1Spans.some((s) => s.className.includes('inset-y-0') && s.style.left === '15px')).toBe(true);
  });

  it('中间层未绑定时穿过其 parentId 挂靠最近已绑定祖先，孤儿兜底 root 并处理缺省 ID', async () => {
    const ancestor = session('anc', { title: '顶层祖先', cwd: 'D:/proj', updatedAt: 3000 });
    const unboundMid = session('mid', { parentId: 'anc', title: '未绑定中间层', cwd: 'D:/proj', archived: true, updatedAt: 2000 });
    const leaf = session('leaf', { parentId: 'mid', title: '穿层孙对话', cwd: 'D:/proj', updatedAt: 2500 });
    const orphan = session('orp', { parentId: 'missing-parent', title: '孤儿对话', cwd: 'D:/proj', updatedAt: 1000 });

    const task: CronTask = {
      id: 't2',
      name: '穿层任务',
      cron: '0 9 * * *',
      prompt: 'test',
      engine: 'codex',
      cwd: 'D:/proj',
      enabled: true,
      createdAt: 1,
      sessionIds: ['leaf', 'orp', 'anc', 'stale-id-999'],
    };

    useChatStore.setState({ sessions: [ancestor, unboundMid, leaf, orphan] });
    await mountEditTask(task);

    expect(document.body.textContent).not.toContain('未绑定中间层');
    expect(document.body.textContent).toContain('stale-id-999');

    const ancOuter = document.body.querySelector('[data-session-id="anc"]') as HTMLElement;
    const leafOuter = document.body.querySelector('[data-session-id="leaf"]') as HTMLElement;
    const orpOuter = document.body.querySelector('[data-session-id="orp"]') as HTMLElement;
    expect((ancOuter.lastElementChild as HTMLElement).style.marginLeft).toBe('');
    expect((leafOuter.lastElementChild as HTMLElement).style.marginLeft).toBe('24px');
    expect((orpOuter.lastElementChild as HTMLElement).style.marginLeft).toBe('');
  });

  it('绑定表单统一切换引擎时载入并保存设置中的默认模型与思考深度', async () => {
    const cronSave = vi.fn(async (t: CronTask) => [t]);
    stubBridge(cronSave);
    useChatStore.setState({
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces: [],
        engineOrder: ['codex', 'dsh'],
        engineDefaults: { dsh: { modelId: 'deepseek-default', effort: 'high' } },
      },
      sessions: [session('s1')],
    });
    await mountEditTask({
      id: 't-defaults',
      name: '默认配置任务',
      cron: '0 9 * * *',
      prompt: 'test',
      engine: 'codex',
      cwd: '',
      enabled: true,
      createdAt: 1,
      sessionIds: ['s1'],
    });
    await act(async () => {
      useChatStore.setState({ engineAvailability: { codex: true, dsh: true } as never });
    });
    const click = async (text: string): Promise<HTMLButtonElement> => {
      const btn = [...document.body.querySelectorAll('button')].find((b) => {
        const label = b.textContent?.trim();
        return label === text || label === `${text}${text}`;
      });
      expect(btn, `找不到按钮：${text}`).toBeTruthy();
      await act(async () => {
        btn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      return btn as HTMLButtonElement;
    };

    await click('统一切换到');
    const dshBtn = await click('DeepSeek Harness');
    expect(dshBtn.getAttribute('aria-disabled')).toBe('false');
    expect(dshBtn.getAttribute('data-active')).toBe('true');
    expect(document.body.textContent).toContain('deepseek-default');
    await click('保存任务');

    const saved = cronSave.mock.calls.at(-1)?.[0];
    expect(saved?.switchEngine).toBe('dsh');
    expect(saved?.modelId).toBe('deepseek-default');
    expect(saved?.effort).toBe('high');
  });

  it('已绑定目标中运行、投递、后台、本地 sending 与宿主赛马活跃态挂载星芒；等待人工/被打断不挂载', async () => {
    const running = session('running', { title: '运行目标', status: 'running', updatedAt: 9000 });
    const idle = session('idle', { title: '空闲目标', updatedAt: 0 });
    const dispatching = session('dispatching', { title: '投递目标', updatedAt: 8000 });
    const background = session('background', { title: '后台目标', updatedAt: 7000 });
    const sending = session('sending', { title: '发送目标', updatedAt: 6000 });
    const racePlanning = session('race-planning', { title: '赛马规划', updatedAt: 5000 });
    const raceBuilding = session('race-building', { title: '赛马构建', updatedAt: 4000 });
    const raceJudgingPreview = session('race-judging-preview', { title: '赛马初审', updatedAt: 3000 });
    const raceAwaiting = session('race-awaiting', { title: '赛马待定', updatedAt: 2000 });
    const raceInterrupted = session('race-interrupted', { title: '赛马被打断', updatedAt: 1500 });
    const raceMixed = session('race-mixed', { title: '赛马混合', updatedAt: 1000 });
    useChatStore.setState({
      sessions: [
        running,
        idle,
        dispatching,
        background,
        sending,
        racePlanning,
        raceBuilding,
        raceJudgingPreview,
        raceAwaiting,
        raceInterrupted,
        raceMixed,
      ],
      dispatching: { dispatching: true },
      sending: { sending: true },
      ui: uiWithBackground(['background']),
    });
    // 赛马在挂载前就已存在：绑定树首帧即点亮，不依赖挂载后的状态跳变。
    useRaceStore.setState({
      races: {
        rp: activityRace({ id: 'rp', host: 'race-planning', stage: 'planning', updatedAt: 100 }),
        rb: activityRace({ id: 'rb', host: 'race-building', stage: 'building', updatedAt: 200 }),
        rj: activityRace({
          id: 'rj',
          host: 'race-judging-preview',
          stage: 'judging',
          preJudgeMode: 'auto',
          updatedAt: 300,
        }),
        ra: activityRace({
          id: 'ra',
          host: 'race-awaiting',
          stage: 'judging',
          awaitingDecision: true,
          updatedAt: 400,
        }),
        ri: activityRace({
          id: 'ri',
          host: 'race-interrupted',
          stage: 'building',
          interrupted: true,
          updatedAt: 500,
        }),
        rm1: activityRace({
          id: 'rm1',
          host: 'race-mixed',
          stage: 'judging',
          awaitingDecision: true,
          updatedAt: 600,
        }),
        rm2: activityRace({ id: 'rm2', host: 'race-mixed', stage: 'building', updatedAt: 700 }),
      },
    });
    await mountEditTask({
      id: 't-running',
      name: '运行星轨',
      cron: '0 9 * * *',
      prompt: 'test',
      engine: 'codex',
      cwd: '',
      enabled: true,
      createdAt: 1,
      sessionIds: [
        'running',
        'idle',
        'dispatching',
        'background',
        'sending',
        'race-planning',
        'race-building',
        'race-judging-preview',
        'race-awaiting',
        'race-interrupted',
        'race-mixed',
      ],
    });

    for (const id of [
      'running',
      'dispatching',
      'background',
      'sending',
      'race-planning',
      'race-building',
      'race-judging-preview',
      'race-mixed',
    ]) {
      expect(
        document.body.querySelector(`[data-session-id="${id}"] .engine-orbit-ring`),
        `${id} 必须显示星轨`,
      ).not.toBeNull();
      expect(document.body.querySelectorAll(`[data-session-id="${id}"] .brand-sparkle`)).toHaveLength(3);
    }
    for (const id of ['race-awaiting', 'race-interrupted', 'idle']) {
      expect(
        document.body.querySelector(`[data-session-id="${id}"] .engine-orbit-ring`),
        `${id} 不得显示星轨`,
      ).toBeNull();
    }
  });

  it('支持分支折叠、位置组折叠及单条 ✕ 移除，且底部 [ 选择对话 ] 仍能打开选择器', async () => {
    const cronSave = vi.fn(async (t: CronTask) => t);
    stubBridge(cronSave);

    const p = session('p', { title: '父对话', updatedAt: 3000 });
    const c = session('c', { parentId: 'p', title: '子对话', updatedAt: 2000 });
    const task: CronTask = {
      id: 't3',
      name: '交互验证任务',
      cron: '0 9 * * *',
      prompt: 'test',
      engine: 'codex',
      cwd: 'D:\\repo\\alpha',
      enabled: true,
      createdAt: 1,
      sessionIds: ['p', 'c'],
    };

    useChatStore.setState({ sessions: [p, c] });
    await mountEditTask(task);

    // 1. 折叠分支后隐藏子对话，再展开恢复
    const collapseBranchBtn = document.body.querySelector('[data-session-id="p"] button[aria-label="折叠分支"]') as HTMLButtonElement;
    expect(collapseBranchBtn).toBeTruthy();
    await act(async () => {
      collapseBranchBtn.click();
    });
    expect(document.body.textContent).toContain('父对话');
    expect(document.body.textContent).not.toContain('子对话');

    const expandBranchBtn = document.body.querySelector('[data-session-id="p"] button[aria-label="展开分支"]') as HTMLButtonElement;
    await act(async () => {
      expandBranchBtn.click();
    });
    expect(document.body.textContent).toContain('子对话');

    // 2. 折叠位置组头
    const groupBtn = [...document.body.querySelectorAll('button[aria-expanded]')].find((b) => b.textContent?.includes('alpha')) as HTMLButtonElement;
    expect(groupBtn).toBeTruthy();
    expect(groupBtn.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      groupBtn.click();
    });
    expect(groupBtn.getAttribute('aria-expanded')).toBe('false');
    await act(async () => {
      groupBtn.click();
    });
    expect(groupBtn.getAttribute('aria-expanded')).toBe('true');

    // 3. 点击子对话行尾移除按钮只删该条，保留父对话
    const removeChildBtn = document.body.querySelector('[data-session-id="c"] button[aria-label="移除"]') as HTMLButtonElement;
    expect(removeChildBtn).toBeTruthy();
    await act(async () => {
      removeChildBtn.click();
    });
    expect(document.body.textContent).not.toContain('子对话');
    expect(document.body.textContent).toContain('父对话');

    // 4. 点击「选择对话」正常拉起 cron.sessionPicker W root 弹窗
    const addBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('选择对话')) as HTMLButtonElement;
    expect(addBtn).toBeTruthy();
    await act(async () => {
      addBtn.click();
    });
    expect(document.body.querySelector('[data-layer-source="cron.sessionPicker"]')).toBeTruthy();
  });
});
