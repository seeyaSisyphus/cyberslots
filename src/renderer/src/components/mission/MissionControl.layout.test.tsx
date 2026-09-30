// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta } from '@shared/types';
import type { RaceGroup } from '@shared/race';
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
  engine: 'kimi',
  title: `任务 ${id}`,
  createdAt: 1000,
  updatedAt: 2000,
  status: 'running',
  cwd: '/mock/path',
  chatMode: 'work',
  modelId: 'kimi-k1.5',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  ...overrides,
});

describe('MissionControl 顶栏与全局条带布局', () => {
  beforeEach(() => {
    window.cyberslots = new Proxy(
      {
        sessionShadowRefusal: vi.fn().mockResolvedValue(null),
        sessionMessagesGet: vi.fn().mockResolvedValue([]),
        cronList: vi.fn().mockResolvedValue([]),
      } as unknown as typeof window.cyberslots,
      {
        get(target, prop) {
          const obj = target as unknown as Record<string, unknown>;
          if (prop in obj) return obj[prop as string];
          return vi.fn().mockResolvedValue(undefined);
        },
      },
    );
    useChatStore.setState({
      sessions: [mockMeta('s1')],
      sending: {},
      dispatching: {},
      cronRuns: [],
      cronTasks: [],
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

  it('无活跃赛马与无定时任务时，不渲染全局条带容器（消除幽灵 12px 占位）', async () => {
    const { container } = await mount(<MissionControl />);

    // 全局条带外壳必须为 null，彻底杜绝无内容时的幽灵 pb-3 占位
    const strips = container.querySelector('[data-mc-strips]');
    expect(strips).toBeNull();

    // 标题条 Header 下紧随三列看板 grid
    const header = container.querySelector('h1')?.closest('div.h-12');
    expect(header).not.toBeNull();

    const grid = container.querySelector('div.grid.grid-cols-3');
    expect(grid).not.toBeNull();
    expect(header?.nextElementSibling).toBe(grid);
  });

  it('有活跃赛马时，渲染带有安全下内边距的条带容器', async () => {
    useRaceStore.setState({
      races: {
        r1: {
          id: 'r1',
          sessionId: 's1',
          prompt: '测试赛马',
          stage: 'dual_planning',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          roles: { racerA: 'a', racerB: 'b', judge: 'j' },
          sessions: {},
          eliminatedRoles: [],
          scores: {},
        } as unknown as RaceGroup,
      },
    });

    const { container } = await mount(<MissionControl />);

    const strips = container.querySelector('[data-mc-strips]');
    expect(strips).not.toBeNull();
    expect(strips?.className).toContain('px-6');
    expect(strips?.className).toContain('pb-2.5');

    // 条带容器位于 Header 与看板网格之间
    const header = container.querySelector('h1')?.closest('div.h-12');
    const grid = container.querySelector('div.grid.grid-cols-3');
    expect(header?.nextElementSibling).toBe(strips);
    expect(strips?.nextElementSibling).toBe(grid);
  });

  it('赛马条目每行均拥有 w-full 与定宽 w-[88px] 右侧槽位，确保不同状态下进度条与阶段名垂直绝对对齐', async () => {
    useRaceStore.setState({
      races: {
        r1: {
          id: 'r1',
          sessionId: 's1',
          prompt: '正常进行赛马',
          stage: 'repairing',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          roles: { racerA: 'a', racerB: 'b', judge: 'j' },
          sessions: {},
          eliminatedRoles: [],
          scores: {},
        } as unknown as RaceGroup,
        r2: {
          id: 'r2',
          sessionId: 's1',
          prompt: '被打断的赛马',
          stage: 'repairing',
          interrupted: true,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          roles: { racerA: 'a', racerB: 'b', judge: 'j' },
          sessions: {},
          eliminatedRoles: [],
          scores: {},
        } as unknown as RaceGroup,
      },
    });

    const { container } = await mount(<MissionControl />);

    const strips = container.querySelector('[data-mc-strips]');
    expect(strips).not.toBeNull();

    const buttons = strips!.querySelectorAll('button');
    expect(buttons.length).toBe(2);

    // 两行按钮都必须声明 w-full
    for (const btn of buttons) {
      expect(btn.className).toContain('w-full');
      expect(btn.className).toContain('gap-3');

      // 阶段名称列必须有定宽与 truncate
      const stageSpan = btn.querySelector('span.w-16');
      expect(stageSpan).not.toBeNull();
      expect(stageSpan?.className).toContain('truncate');
      expect(stageSpan?.className).toContain('shrink-0');

      // 最右侧状态槽位必须定宽 w-[88px] 且 justify-end，保证无论是否有 badge 均同宽对齐
      const rightSlot = btn.querySelector('span.w-\\[88px\\]');
      expect(rightSlot).not.toBeNull();
      expect(rightSlot?.className).toContain('shrink-0');
      expect(rightSlot?.className).toContain('justify-end');
    }

    // 第一行右侧为「进入赛场 →」
    expect(buttons[0]!.textContent).toContain('进入赛场');
    // 第二行右侧为「被打断」
    expect(buttons[1]!.textContent).toContain('被打断');
  });
});
