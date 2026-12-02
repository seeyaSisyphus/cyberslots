// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta } from '@shared/types';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';
import { useChatStore } from '../../store/chatStore';
import type { SessionUiState } from '../../store/chatStore';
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

/** 最小合法 SessionUiState：ui 条目缺 `modes` 会让 seedMetaMode 在异步 setState
 *  里抛 TypeError（unhandled rejection 会把退出码打成 1）。 */
const uiWithBg = (bg: { alive: number; pending: number }): SessionUiState => ({
  messages: [],
  models: { current: '', available: [] },
  modes: { current: 'default', available: [], planMode: false },
  commands: [],
  bgPending: bg,
});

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
      ui: {},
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

    const board = container.querySelector('[data-mc-board]');
    expect(board).not.toBeNull();
    expect(header?.nextElementSibling).toBe(board);
  });

  it('有活跃赛马时，渲染带有安全下内边距的条带容器', async () => {
    useRaceStore.setState({
      races: {
        r1: makeTestRaceViewModel({
          id: 'r1',
          parentSessionId: 's1',
          prompt: '测试赛马',
          stage: 'planning',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
      },
    });

    const { container } = await mount(<MissionControl />);

    const strips = container.querySelector('[data-mc-strips]');
    expect(strips).not.toBeNull();
    expect(strips?.className).toContain('px-6');
    expect(strips?.className).toContain('pb-2.5');

    // 条带容器位于 Header 与看板网格之间
    const header = container.querySelector('h1')?.closest('div.h-12');
    const board = container.querySelector('[data-mc-board]');
    expect(header?.nextElementSibling).toBe(strips);
    expect(strips?.nextElementSibling).toBe(board);
  });

  it('赛马条目每行均拥有 w-full 与定宽 w-[88px] 右侧槽位，确保不同状态下进度条与阶段名垂直绝对对齐', async () => {
    // 时间戳必须确定：条带按 updatedAt 倒序，若两条都取 Date.now()，满载时两次取值
    // 可能跨毫秒 → r2 排到前面，行序断言假红（覆盖率 lane 实测）。
    useRaceStore.setState({
      races: {
        r1: makeTestRaceViewModel({
          id: 'r1',
          parentSessionId: 's1',
          prompt: '正常进行赛马',
          stage: 'repairing',
          createdAt: 1_000,
          updatedAt: 2_000,
        }),
        r2: makeTestRaceViewModel({
          id: 'r2',
          parentSessionId: 's1',
          prompt: '被打断的赛马',
          stage: 'repairing',
          interrupted: true,
          createdAt: 1_000,
          updatedAt: 1_000,
        }),
      },
    });

    const { container } = await mount(<MissionControl />);

    const strips = container.querySelector('[data-mc-strips]');
    expect(strips).not.toBeNull();

    const raceRows = strips!.querySelectorAll('div[role="button"]');
    expect(raceRows.length).toBe(2);

    // 两行条目都必须声明 w-full
    for (const row of raceRows) {
      expect(row.className).toContain('w-full');
      expect(row.className).toContain('gap-3');

      // 阶段名称列必须有定宽与 truncate
      const stageSpan = row.querySelector('span.w-16');
      expect(stageSpan).not.toBeNull();
      expect(stageSpan?.className).toContain('truncate');
      expect(stageSpan?.className).toContain('shrink-0');

      // 最右侧状态槽位必须定宽 w-[88px] 且 justify-end，保证无论是否有 badge 均同宽对齐
      const rightSlot = row.querySelector('span.w-\\[88px\\]');
      expect(rightSlot).not.toBeNull();
      expect(rightSlot?.className).toContain('shrink-0');
      expect(rightSlot?.className).toContain('justify-end');
    }

    // 第一行右侧为「进入赛场 →」
    expect(raceRows[0]!.textContent).toContain('进入赛场');
    // 第二行被打断赛马右侧为就地继续按钮「继续」
    expect(raceRows[1]!.textContent).toContain('继续');

    // 泳道条头部应包含被打断状态统计和「继续未完成赛马 (1)」批量按钮
    expect(strips!.textContent).toContain('1 场被打断');
    expect(strips!.textContent).toContain('继续未完成赛马 (1)');
  });
  it('双区看板：左区为活跃工作台（自适应双列网格），右区为成果流水线', async () => {
    useChatStore.setState({
      sessions: [
        mockMeta('s1', { status: 'running', title: '任务 1' }),
        mockMeta('s2', { status: 'running', title: '任务 2' }),
        mockMeta('s3', { status: 'idle', completedAt: 1500, title: '已完成任务' }),
      ],
    });

    const { container } = await mount(<MissionControl />);

    const board = container.querySelector('[data-mc-board]');
    expect(board).not.toBeNull();

    // 双区结构：左区 flex-[68]，右区 flex-[32]；外层面板移除横向 p-2，改用 pt-2 pb-1.5 overflow-hidden 允许滚动容器通铺右边框
    const zones = board!.children;
    expect(zones.length).toBe(2);
    expect(zones[0]!.className).toContain('flex-[68]');
    expect(zones[0]!.className).toContain('overflow-hidden');
    expect(zones[0]!.className).not.toContain('p-2');
    expect(zones[1]!.className).toContain('flex-[32]');
    expect(zones[1]!.className).toContain('overflow-hidden');
    expect(zones[1]!.className).not.toContain('p-2');

    // 头部图标左缘内边距 pl-[22px] 与卡片内 EngineIcon 22px 轴线绝对贯通，右边距 pr-3.5
    const leftHeader = zones[0]!.children[0]!;
    expect(leftHeader.className).toContain('pl-[22px]');
    expect(leftHeader.className).toContain('pr-3.5');

    // 滚动容器 pl-2.5 pr-3.5：卡片与右侧滚动条保持 10px 呼吸间距，滚动条贴齐面板右边缘
    const leftScroll = zones[0]!.children[1]!;
    expect(leftScroll.className).toContain('pl-2.5');
    expect(leftScroll.className).toContain('pr-3.5');

    const rightScroll = zones[1]!.children[1]!;
    expect(rightScroll.className).toContain('pl-2.5');
    expect(rightScroll.className).toContain('pr-3.5');

    // 左区标题为「活跃工作台」，右区标题为「最近完成」
    expect(zones[0]!.textContent).toContain('活跃工作台');
    expect(zones[1]!.textContent).toContain('最近完成');
    // 活跃任务网格包含自适应网格类名
    const grid = zones[0]!.querySelector('div.grid');
    expect(grid).not.toBeNull();
    expect(grid?.className).toContain('xl:grid-cols-2');

    // 卡片渲染正确分布
    const activeCards = zones[0]!.querySelectorAll('[data-mc-card]');
    expect(activeCards.length).toBe(2);
    const doneCards = zones[1]!.querySelectorAll('[data-mc-card]');
    expect(doneCards.length).toBe(1);
  });

  it('存在被打断任务时，活跃工作台头部展示精准的「继续执行未完成」操作按钮', async () => {
    useChatStore.setState({
      sessions: [
        mockMeta('s1', { status: 'idle', interrupted: { at: Date.now() }, title: '打断任务 1' }),
        mockMeta('s2', { status: 'idle', interrupted: { at: Date.now() }, title: '打断任务 2' }),
        mockMeta('s3', { status: 'running', title: '执行中任务' }),
      ],
    });

    const { container } = await mount(<MissionControl />);

    const board = container.querySelector('[data-mc-board]');
    const activeHeader = board!.children[0]!;

    // 头部应包含被打断状态统计和「恢复打断 (2)」按钮
    expect(activeHeader.textContent).toContain('2 项被打断');
    expect(activeHeader.textContent).toContain('继续执行未完成 (2)');
  });

  it('无在途活跃任务时，左区渲染优雅待命空态占位', async () => {
    useChatStore.setState({
      sessions: [
        mockMeta('s1', { status: 'idle', completedAt: 1500, title: '已完成任务' }),
      ],
    });

    const { container } = await mount(<MissionControl />);

    const board = container.querySelector('[data-mc-board]');
    const activeZone = board!.children[0]!;
    expect(activeZone.textContent).toContain('全员待命，暂无在途任务');
  });

  it('待审批、被打断、运行中三类任务各自独占独立网格行，绝不混排在同一行', async () => {
    useChatStore.setState({
      sessions: [
        mockMeta('s1', { status: 'awaiting', title: '待审批任务 1' }),
        mockMeta('s2', { status: 'idle', interrupted: { at: Date.now() }, title: '被打断任务 1' }),
        mockMeta('s3', { status: 'running', title: '执行中任务 1' }),
        mockMeta('s4', { status: 'running', title: '执行中任务 2' }),
      ],
    });

    const { container } = await mount(<MissionControl />);

    const board = container.querySelector('[data-mc-board]');
    const activeZone = board!.children[0]!;

    const inboxGrid = activeZone.querySelector('[data-mc-inbox-grid]');
    const interruptedGrid = activeZone.querySelector('[data-mc-interrupted-grid]');
    const runningGrid = activeZone.querySelector('[data-mc-running-grid]');

    // 三者均为独立的网格容器
    expect(inboxGrid).not.toBeNull();
    expect(interruptedGrid).not.toBeNull();
    expect(runningGrid).not.toBeNull();

    // 待审批网格仅 1 张卡片，col-1 宽度自然（不拉皮）
    const inboxCards = inboxGrid!.querySelectorAll('[data-mc-card]');
    expect(inboxCards.length).toBe(1);
    expect(inboxCards[0]!.getAttribute('data-mc-card')).toBe('s1');

    // 被打断网格在独立行，仅 1 张卡片，不与待审批或运行中同排
    const interruptedCards = interruptedGrid!.querySelectorAll('[data-mc-card]');
    expect(interruptedCards.length).toBe(1);
    expect(interruptedCards[0]!.getAttribute('data-mc-card')).toBe('s2');

    // 运行中网格另起一行，拥有 2 张卡片正常并排
    const runningCards = runningGrid!.querySelectorAll('[data-mc-card]');
    expect(runningCards.length).toBe(2);
    expect(runningCards[0]!.getAttribute('data-mc-card')).toBe('s3');
    expect(runningCards[1]!.getAttribute('data-mc-card')).toBe('s4');
  });

  it('后台任务仍在跑的会话留在活跃工作台，不因历史 completedAt 掉进「最近完成」', async () => {
    useChatStore.setState({
      sessions: [
        mockMeta('s1', { status: 'idle', completedAt: 1500, title: '后台仍在跑' }),
        mockMeta('s2', { status: 'idle', completedAt: 1500, title: '已完成任务' }),
      ],
      ui: { s1: uiWithBg({ alive: 1, pending: 0 }) },
    });

    const { container } = await mount(<MissionControl />);
    const board = container.querySelector('[data-mc-board]')!;
    const runningGrid = board.querySelector('[data-mc-running-grid]');
    expect(runningGrid).not.toBeNull();
    expect(runningGrid!.querySelector('[data-mc-card]')?.getAttribute('data-mc-card')).toBe('s1');
    // 卡面徽章如实显示「后台运行中」（不是 done 列的成果摘要）
    expect(runningGrid!.textContent).toContain('后台运行中');

    const doneCards = board.children[1]!.querySelectorAll('[data-mc-card]');
    expect(doneCards.length).toBe(1);
    expect(doneCards[0]!.getAttribute('data-mc-card')).toBe('s2');
  });

  it('「全部停止」只计真实回合：后台任务挂起不计入、也不会被一键中止', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({
      sessions: [
        mockMeta('s1', { status: 'running', title: '执行中任务' }),
        mockMeta('s2', { status: 'idle', completedAt: 1500, title: '后台任务挂起' }),
      ],
      ui: { s2: uiWithBg({ alive: 1, pending: 0 }) },
      cancelSession: cancel,
    });

    const { container } = await mount(<MissionControl />);
    const activeHeader = container.querySelector('[data-mc-board]')!.children[0]!;
    // 只有 1 个真实回合 → 文案为「停止」（而非「全部停止 (2)」）
    const stopBtn = [...activeHeader.querySelectorAll('button')].find((b) => b.textContent?.trim() === '停止');
    expect(stopBtn).toBeDefined();

    await act(async () => {
      stopBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const confirmBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '全部停止');
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('s1');
  });

  it('赛马条带被打断行内继续按钮点击直接调用 resumeRaceById 且不打开赛场弹窗，批量按钮并行唤醒', async () => {
    const resumeSpy = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({
      sessions: [mockMeta('s1'), mockMeta('s2'), mockMeta('s3')],
    });
    useRaceStore.setState({
      resumeRaceById: resumeSpy,
      activeRaceId: null,
      races: {
        r1: makeTestRaceViewModel({
          id: 'r1',
          parentSessionId: 's1',
          prompt: '打断赛马 1',
          stage: 'repairing',
          interrupted: true,
          createdAt: 3_000,
          updatedAt: 3_000,
        }),
        r2: makeTestRaceViewModel({
          id: 'r2',
          parentSessionId: 's2',
          prompt: '打断赛马 2',
          stage: 'repairing',
          interrupted: true,
          createdAt: 2_000,
          updatedAt: 2_000,
        }),
        // 等你决策的打断赛马（judging 且未采纳）：不进计数、不被批量唤醒、行内显「等你决策」
        r3: makeTestRaceViewModel({
          id: 'r3',
          parentSessionId: 's3',
          prompt: '等你决策的打断赛马',
          stage: 'judging',
          interrupted: true,
          createdAt: 1_000,
          updatedAt: 1_000,
        }),
      },
    });

    const { container } = await mount(<MissionControl />);
    const strips = container.querySelector('[data-mc-strips]');
    expect(strips).not.toBeNull();

    // 计数徽标只算 2 场（排除等你决策的 r3），批量按钮同口径
    expect(strips!.textContent).toContain('2 场被打断');
    expect(strips!.textContent).toContain('继续未完成赛马 (2)');

    // 单行内继续按钮：r1/r2 有（repairing 可恢复），r3 无（judging 等决策）
    const rowButtons = strips!.querySelectorAll('div[role="button"] button');
    expect(rowButtons.length).toBe(2);

    await act(async () => {
      rowButtons[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(resumeSpy).toHaveBeenCalledWith('r1');
    // 没有打开赛场弹窗
    expect(useRaceStore.getState().activeRaceId).toBeNull();

    // 头部批量恢复按钮：只唤醒 r1/r2，绝不触碰等你决策的 r3
    resumeSpy.mockClear();
    const batchBtn = strips!.querySelector('div.mb-1\\.5 button');
    expect(batchBtn).not.toBeNull();
    expect(batchBtn?.textContent).toContain('继续未完成赛马 (2)');

    await act(async () => {
      batchBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(resumeSpy).toHaveBeenCalledWith('r1');
    expect(resumeSpy).toHaveBeenCalledWith('r2');
    expect(resumeSpy).not.toHaveBeenCalledWith('r3');
  });

  it('赛马恢复失败在泳道条头部挂「恢复失败」错误徽标就地可见', async () => {
    useRaceStore.setState({
      activeRaceId: null,
      races: {
        rErr: makeTestRaceViewModel({
          id: 'rErr',
          parentSessionId: 's1',
          prompt: '恢复失败的打断赛马',
          stage: 'repairing',
          interrupted: true,
          error: 'race busy',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        }),
      },
    });

    const { container } = await mount(<MissionControl />);
    const strips = container.querySelector('[data-mc-strips]');
    expect(strips).not.toBeNull();
    expect(strips!.textContent).toContain('恢复失败');
  });

  it('运行中卡片不触发全量历史水合，且通过轻量 planProgress 正常展示进度条', async () => {
    const getMessagesSpy = vi.fn().mockResolvedValue([]);
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesGet = getMessagesSpy;

    useChatStore.setState({
      sessions: [mockMeta('s-run-1', { status: 'running', title: '并行运行任务' })],
      ui: {
        's-run-1': {
          messages: [],
          models: { current: '', available: [] },
          modes: { current: 'default', available: [], planMode: false },
          commands: [],
          planProgress: { done: 2, total: 5 },
        },
      },
    });

    const { container } = await mount(<MissionControl />);
    const card = container.querySelector('[data-mc-card="s-run-1"]');
    expect(card).not.toBeNull();
    expect(card?.textContent).toContain('2/5');
    expect(getMessagesSpy).not.toHaveBeenCalled();
  });

  it('已完成卡片在历史被 LRU 淘汰后仍保留轻量成果摘要且不循环重水合', async () => {
    const getMessagesSpy = vi.fn().mockResolvedValue([
      { kind: 'user', id: 'u1', turnId: 1, text: 'hi', createdAt: 1 },
      { kind: 'text', id: 't1', turnId: 1, text: '任务已经顺利交付', streaming: false, createdAt: 2 },
    ]);
    (window.cyberslots as unknown as Record<string, unknown>).sessionMessagesGet = getMessagesSpy;

    useChatStore.setState({
      sessions: [mockMeta('s-done-evict', { status: 'idle', completedAt: 2000, updatedAt: 2000, title: '大历史完成卡' })],
      ui: {},
    });

    const { container } = await mount(<MissionControl />);
    await vi.waitFor(() => {
      expect(container.querySelector('[data-mc-card="s-done-evict"]')?.textContent).toContain('任务已经顺利交付');
    });
    expect(getMessagesSpy).toHaveBeenCalledTimes(1);

    // 模拟 LRU 淘汰：清掉 messages 与 hydrated，但保留轻量 cardSummary。
    await act(async () => {
      useChatStore.setState((s) => ({
        ui: {
          ...s.ui,
          's-done-evict': {
            ...s.ui['s-done-evict']!,
            messages: [],
            hydrated: false,
          },
        },
      }));
    });
    expect(container.querySelector('[data-mc-card="s-done-evict"]')?.textContent).toContain('任务已经顺利交付');
    // 不得再次触发 sessionMessagesGet 形成 hydrate→evict→hydrate 抖动循环
    expect(getMessagesSpy).toHaveBeenCalledTimes(1);
  });
});
