// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { CronTask, SessionMeta } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import MissionControl from './MissionControl';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

const mockMeta = (id: string, overrides?: Partial<SessionMeta>): SessionMeta => ({
  id,
  engine: 'codex',
  title: `对话 ${id}`,
  createdAt: 1000,
  updatedAt: 2000,
  status: 'idle',
  cwd: '/mock/path',
  chatMode: 'work',
  modelId: 'gpt-4o',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  ...overrides,
});

const mockCron = (id: string, overrides?: Partial<CronTask>): CronTask => ({
  id,
  name: `自动任务 ${id}`,
  cron: '0 * * * *',
  prompt: 'echo hello',
  engine: 'codex',
  cwd: '/mock/path',
  enabled: true,
  createdAt: 1000,
  onceAt: Date.now() + 3600_000, // 1小时后触发，确保落在 CRON_STRIP_WINDOW_MS 内
  ...overrides,
});

describe('MissionControl 定时任务栏所属会话展示与导航', () => {
  let selectSessionSpy: Mock;
  let requestSidebarRevealSpy: Mock;

  beforeEach(() => {
    window.cyberslots = new Proxy(
      {
        sessionShadowRefusal: vi.fn().mockResolvedValue(null),
        sessionMessagesGet: vi.fn().mockResolvedValue([]),
        cronList: vi.fn().mockImplementation(async () => useChatStore.getState().cronTasks),
        cronRunsList: vi.fn().mockImplementation(async () => useChatStore.getState().cronRuns),
      } as unknown as typeof window.cyberslots,
      {
        get(target, prop) {
          const obj = target as unknown as Record<string, unknown>;
          if (prop in obj) return obj[prop as string];
          return vi.fn().mockResolvedValue(undefined);
        },
      },
    );

    selectSessionSpy = vi.fn();
    requestSidebarRevealSpy = vi.fn();

    useChatStore.setState({
      sessions: [mockMeta('sess-1', { title: '主项目开发' }), mockMeta('sess-2', { title: '移动端适配' })],
      sending: {},
      dispatching: {},
      cronRuns: [],
      cronTasks: [],
      selectSession: selectSessionSpy,
      requestSidebarReveal: requestSidebarRevealSpy,
    });
    useRaceStore.setState({
      races: {},
    });
  });

  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      await act(async () => {
        root?.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('单会话绑定任务：紧随任务名渲染所属会话胶囊，点击直接导航进入会话', async () => {
    const task = mockCron('t1', {
      name: '每日巡检',
      sessionId: 'sess-1',
    });
    useChatStore.setState({ cronTasks: [task] });

    const { container } = await mount(<MissionControl />);

    // 任务名渲染
    expect(container.textContent).toContain('每日巡检');
    // 所属会话标题胶囊
    expect(container.textContent).toContain('主项目开发');

    // 找到会话胶囊按钮并点击
    const pillBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('主项目开发'),
    );
    expect(pillBtn).toBeDefined();

    await act(async () => {
      pillBtn?.click();
    });

    expect(selectSessionSpy).toHaveBeenCalledWith('sess-1');
    expect(requestSidebarRevealSpy).toHaveBeenCalledWith('sess-1');
  });

  it('单会话绑定任务：悬停操作区导航按钮使用 MessageSquare 图标（非 Search），tip 显示“进入绑定对话”', async () => {
    const task = mockCron('t-bound-nav', {
      name: '自动化构建',
      sessionId: 'sess-1',
    });
    useChatStore.setState({ cronTasks: [task] });

    const { container } = await mount(<MissionControl />);

    // 悬停操作区应包含导航按钮（带 MessageSquare 图标，绝无 lucide-search）
    expect(container.querySelector('.lucide-search')).toBeNull();

    // 找到操作区内的导航按钮（即除立即运行 Play、暂停 OctagonX 外的第一个按钮）
    const actionGroup = container.querySelector('.group-hover\\:opacity-100');
    expect(actionGroup).toBeDefined();

    const actionButtons = Array.from(actionGroup?.querySelectorAll('button') ?? []);
    const navBtn = actionButtons[0];
    expect(navBtn).toBeDefined();
    expect(navBtn?.querySelector('.lucide-message-square')).not.toBeNull();

    // 触发悬停提示
    await act(async () => {
      navBtn?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, clientX: 10, clientY: 10 }));
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 450);
      await promise;
    });

    const tooltip = document.body.querySelector('[role="tooltip"]');
    expect(tooltip).not.toBeNull();
    expect(tooltip?.textContent).toBe('进入绑定对话');
    expect(tooltip?.textContent).not.toBe('绑定对话');

    // 点击该按钮能成功导航到对应会话
    await act(async () => {
      navBtn?.click();
    });
    expect(selectSessionSpy).toHaveBeenCalledWith('sess-1');
    expect(requestSidebarRevealSpy).toHaveBeenCalledWith('sess-1');
  });

  it('多会话批量任务：渲染多会话角标，点击打开运行详情弹窗', async () => {
    const task = mockCron('t2', {
      name: '批量同步文档',
      sessionIds: ['sess-1', 'sess-2'],
    });
    useChatStore.setState({ cronTasks: [task] });

    const { container } = await mount(<MissionControl />);

    expect(container.textContent).toContain('批量同步文档');
    // 多会话徽标（例如 "2 对话" 或 "2 chats"）
    const badgeBtn = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.match(/2\s*(?:对话|chats)/i),
    );
    expect(badgeBtn).toBeDefined();

    // 点击打开 RunDetailModal 弹窗
    await act(async () => {
      badgeBtn?.click();
    });

    // 弹窗挂载
    const modal = document.querySelector('[role="dialog"]') || document.querySelector('.fixed');
    expect(modal).toBeDefined();
  });

  it('独立无头任务且有上次会话：渲染上次会话胶囊，点击可查看上次产出会话', async () => {
    const task = mockCron('t3', {
      name: '夜间构建',
      lastSessionId: 'sess-2',
    });
    useChatStore.setState({ cronTasks: [task] });

    const { container } = await mount(<MissionControl />);

    expect(container.textContent).toContain('夜间构建');
    expect(container.textContent).toContain('移动端适配');

    const lastSessionPill = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('移动端适配'),
    );
    expect(lastSessionPill).toBeDefined();

    await act(async () => {
      lastSessionPill?.click();
    });

    expect(selectSessionSpy).toHaveBeenCalledWith('sess-2');
    expect(requestSidebarRevealSpy).toHaveBeenCalledWith('sess-2');
  });

  it('独立无头任务未运行过（无 lastSessionId）：不渲染多余会话胶囊，任务名自适应铺展', async () => {
    const task = mockCron('t4', {
      name: '纯独立自动化',
    });
    useChatStore.setState({ cronTasks: [task] });

    const { container } = await mount(<MissionControl />);

    expect(container.textContent).toContain('纯独立自动化');
    // 不应有任何包含 MessageSquare 的胶囊按钮
    const pills = Array.from(container.querySelectorAll('.group\\/pill'));
    expect(pills.length).toBe(0);
  });

  it('归档会话过滤：绑定会话已全归档的任务不进入临近条带，部分活跃仍保留', async () => {
    const archivedSession = mockMeta('sess-archived', { title: '已归档会话', archived: true });
    const activeSession = mockMeta('sess-active', { title: '活跃会话', archived: false });
    useChatStore.setState({ sessions: [archivedSession, activeSession] });

    const allArchivedTask = mockCron('t-archived', {
      name: '全归档任务',
      sessionIds: ['sess-archived'],
    });
    const partialTask = mockCron('t-partial', {
      name: '混合任务',
      sessionIds: ['sess-archived', 'sess-active'],
    });

    useChatStore.setState({ cronTasks: [allArchivedTask, partialTask] });

    const { container } = await mount(<MissionControl />);

    // 全归档任务被过滤
    expect(container.textContent).not.toContain('全归档任务');
    // 部分活跃的任务依然展示
    expect(container.textContent).toContain('混合任务');
  });

  it('双列自适应网格排布与任务数角标展示', async () => {
    const tasks = [
      mockCron('g1', { name: '任务 1' }),
      mockCron('g2', { name: '任务 2' }),
      mockCron('g3', { name: '任务 3' }),
      mockCron('g4', { name: '任务 4' }),
    ];
    useChatStore.setState({ cronTasks: tasks });

    const { container } = await mount(<MissionControl />);

    // 双列网格容器
    const grid = container.querySelector('.grid.grid-cols-1.md\\:grid-cols-2');
    expect(grid).toBeDefined();
    expect(grid?.children.length).toBe(4);

    // 顶栏角标展示数量 4
    expect(container.textContent).toContain('4');
  });

  it('多于 4 项时触发折叠保护，默认仅呈现前 4 项（2 行），点击展开全部', async () => {
    const tasks = [
      mockCron('t-1', { name: '超限任务 1' }),
      mockCron('t-2', { name: '超限任务 2' }),
      mockCron('t-3', { name: '超限任务 3' }),
      mockCron('t-4', { name: '超限任务 4' }),
      mockCron('t-5', { name: '超限任务 5' }),
      mockCron('t-6', { name: '超限任务 6' }),
    ];
    useChatStore.setState({ cronTasks: tasks });

    const { container } = await mount(<MissionControl />);

    // 默认折叠：仅展示前 4 项（高度锁死在 2 行内）
    const grid = container.querySelector('.grid.grid-cols-1.md\\:grid-cols-2');
    expect(grid?.children.length).toBe(4);
    expect(container.textContent).toContain('超限任务 1');
    expect(container.textContent).toContain('超限任务 4');
    expect(container.textContent).not.toContain('超限任务 5');
    expect(container.textContent).not.toContain('超限任务 6');

    // 找到展开按钮并点击（限定在条带容器内，避免匹配顶栏 "2:1" 比例切换按钮）
    const strips = container.querySelector('[data-mc-strips]');
    expect(strips).not.toBeNull();
    const toggleBtn = Array.from(strips!.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('展开') || btn.textContent?.includes('Show') || btn.textContent?.includes('2'),
    );
    expect(toggleBtn).toBeDefined();

    await act(async () => {
      toggleBtn?.click();
    });

    // 展开后全部 6 项均呈现
    expect(grid?.children.length).toBe(6);
    expect(container.textContent).toContain('超限任务 5');
    expect(container.textContent).toContain('超限任务 6');

    // 再次点击收起
    await act(async () => {
      toggleBtn?.click();
    });
    expect(grid?.children.length).toBe(4);
    expect(container.textContent).not.toContain('超限任务 5');
  });
});
