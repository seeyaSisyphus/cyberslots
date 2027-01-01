// @vitest-environment jsdom

import { act } from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionMeta } from '@shared/types';
import { makeTestRaceViewModel } from '../../../../../test/raceViewModelFixture';
import { useChatStore } from '../../store/chatStore';
import type { SessionUiState } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import { ARRIVAL_SHIMMER_MS, HOLD_GRACE_POINTER_MS } from '@shared/boardTransitions';
import MissionControl from './MissionControl';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

if (typeof window !== 'undefined' && !window.HTMLElement.prototype.scrollIntoView) {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
}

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
    localStorage.removeItem('cyberslots:mc-ratio');
    localStorage.removeItem('cyberslots:mc-view');
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    window.cyberslots = new Proxy(
      {
        sessionShadowRefusal: vi.fn().mockResolvedValue(null),
        sessionMessagesGet: vi.fn().mockResolvedValue([]),
        sessionMarkRead: vi.fn().mockResolvedValue(undefined),
        sessionMarkReadBatch: vi.fn().mockResolvedValue(undefined),
        sessionWarmUp: vi.fn().mockResolvedValue(undefined),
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
      settings: { language: 'zh', workspaces: [] } as never,
      activeSessionId: null,
      homeView: 'dashboard',
      missionZoomSessionId: null,
      sessions: [mockMeta('s1')],
      sending: {},
      dispatching: {},
      cancelling: {},
      ui: {},
      queues: {},
      goals: {},
      composerDrafts: {},
      draftXAgent: {},
      selections: {},
      lastActivity: {},
      cronRuns: [],
      cronTasks: [],
    });
    useRaceStore.setState({
      races: {},
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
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

    // 双区结构：默认 2:1 比例（flex-[2] / flex-[1]）且带有 @container 面板类 .mc-pane-container 与 overflow-hidden
    const zones = board!.children;
    expect(zones.length).toBe(2);
    expect(zones[0]!.className).toContain('mc-pane-container');
    expect(zones[0]!.className).toContain('flex-[2]');
    expect(zones[0]!.className).toContain('overflow-hidden');
    expect(zones[0]!.className).not.toContain('p-2');
    expect(zones[1]!.className).toContain('mc-pane-container');
    expect(zones[1]!.className).toContain('flex-[1]');
    expect(zones[1]!.className).toContain('overflow-hidden');
    expect(zones[1]!.className).not.toContain('p-2');

    // 头部图标左缘内边距 pl-[22px] 与卡片内 EngineIcon 22px 轴线绝对贯通，右边距 pr-3.5
    const leftHeader = zones[0]!.children[0]!;
    expect(leftHeader.className).toContain('pl-[22px]');
    expect(leftHeader.className).toContain('pr-3.5');

    // 滚动容器 pl-2.5 pr-1.5 + mc-scroll（12px 宽命中槽，静息 4px 居中 / 悬停 8px）+ stable gutter：
    // 卡片与右侧静息滑块保持 10px 呼吸间距，总右距 6+12=18px 与既有溢出态一致
    const leftScroll = zones[0]!.children[1]!;
    expect(leftScroll.className).toContain('pl-2.5');
    expect(leftScroll.className).toContain('pr-1.5');
    expect(leftScroll.className).toContain('mc-scroll');
    expect(leftScroll.className).toContain('[scrollbar-gutter:stable]');

    const rightScroll = zones[1]!.children[1]!;
    expect(rightScroll.className).toContain('pl-2.5');
    expect(rightScroll.className).toContain('pr-1.5');
    expect(rightScroll.className).toContain('mc-scroll');
    expect(rightScroll.className).toContain('[scrollbar-gutter:stable]');

    // 左区标题为「活跃工作台」，右区标题为「最近完成」
    expect(zones[0]!.textContent).toContain('活跃工作台');
    expect(zones[1]!.textContent).toContain('最近完成');
    // 左右双区网格均采用基于 @container 的 .mc-grid（不再写死 xl:grid-cols-2）
    const runningGrid = zones[0]!.querySelector('[data-mc-running-grid]');
    expect(runningGrid).not.toBeNull();
    expect(runningGrid?.className).toContain('mc-grid');
    expect(runningGrid?.className).not.toContain('xl:grid-cols-2');
    const doneGrid = zones[1]!.querySelector('[data-mc-done-grid]');
    expect(doneGrid).not.toBeNull();
    expect(doneGrid?.className).toContain('mc-grid');

    // 契约 562：.mc-grid 必须等高拉平同排卡片（align-items: stretch），禁止退回 start
    const css = fs.readFileSync(path.resolve(__dirname, '../../styles/index.css'), 'utf8');
    const mcGridBlock = css.match(/^\.mc-grid\s*\{([^}]*)\}/m)?.[1] ?? '';
    expect(mcGridBlock).toMatch(/align-items\s*:\s*stretch\b/);
    expect(mcGridBlock).not.toMatch(/align-items\s*:\s*(?:start|flex-start|end|flex-end|center)\b/);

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
    const confirmBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === '全部停止');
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

  it('契约 292：顶栏 2:1 / 1:1 / 1:2 比例与概览/实况视图切换支持实时切换与 localStorage 持久化', async () => {
    useChatStore.setState({
      sessions: [
        mockMeta('s1', { status: 'running', title: '任务 1' }),
        mockMeta('s2', { status: 'idle', completedAt: 1500, title: '完成 1' }),
      ],
    });

    const { container } = await mount(<MissionControl />);
    const board = container.querySelector('[data-mc-board]')!;
    const ratioGroup = container.querySelector('[role="group"][aria-label="工作区比例"]')!;
    const viewGroup = container.querySelector('[role="group"][aria-label="视图模式"]')!;
    expect(ratioGroup).not.toBeNull();
    expect(viewGroup).not.toBeNull();

const tabLabel = (btn: Element): string =>
  btn.querySelector('span.grid > span:not([aria-hidden])')?.textContent?.trim() ?? btn.textContent?.trim() ?? '';

    const ratioBtns = Array.from(ratioGroup.querySelectorAll('button'));
    expect(ratioBtns.map(tabLabel)).toEqual(['2:1', '1:1', '1:2']);
    expect(ratioBtns[0]!.getAttribute('data-active')).toBe('true');
    expect(board.children[0]!.className).toContain('flex-[2]');
    expect(board.children[1]!.className).toContain('flex-[1]');

    await act(async () => {
      ratioBtns[1]!.click();
    });
    expect(board.children[0]!.className).toContain('flex-1');
    expect(board.children[1]!.className).toContain('flex-1');
    expect(localStorage.getItem('cyberslots:mc-ratio')).toBe('1:1');

    await act(async () => {
      ratioBtns[2]!.click();
    });
    expect(board.children[0]!.className).toContain('flex-[1]');
    expect(board.children[1]!.className).toContain('flex-[2]');
    expect(localStorage.getItem('cyberslots:mc-ratio')).toBe('1:2');

    // 默认概览视图（无实况悬浮回复按钮）
    expect(container.querySelector('button[aria-label="回复或追问"]')).toBeNull();
    const viewBtns = Array.from(viewGroup.querySelectorAll('button'));
    expect(viewBtns.map(tabLabel)).toEqual(['概览', '实况']);
    expect(viewBtns[0]!.getAttribute('data-active')).toBe('true');

    await act(async () => {
      viewBtns[1]!.click();
    });
    expect(localStorage.getItem('cyberslots:mc-view')).toBe('live');
    expect(container.querySelectorAll('button[aria-label="回复或追问"]').length).toBe(2);
    expect(container.querySelector('[data-mc-card="s1"]')?.className).toContain('h-[400px]');
  });

  it('契约 292 / 761：成果流水线 N 未读 / 仅看未读 / 全部标为已读基于 30 条截断前的全量 done', async () => {
    const batchSpy = vi.fn().mockResolvedValue(undefined);
    (window.cyberslots as unknown as Record<string, unknown>).sessionMarkReadBatch = batchSpy;

    const doneSessions: SessionMeta[] = Array.from({ length: 35 }, (_, idx) => {
      const n = idx + 1;
      // 前 30 条里仅 d-2 未读；第 31、33、35 条（超出 30 条展示帽）也为未读 → 权威未读共 4 条
      const isUnread = n === 2 || n === 31 || n === 33 || n === 35;
      return mockMeta(`d-${n}`, {
        status: 'idle',
        completedAt: 100_000 - n * 100,
        updatedAt: 100_000 - n * 100,
        title: `完成任务 ${n}`,
        unread: isUnread,
      });
    });

    useChatStore.setState({ sessions: doneSessions });
    const { container } = await mount(<MissionControl />);

    const rightZone = container.querySelector('[data-mc-board]')!.children[1]!;
    // 默认展示截断到 30 条
    expect(rightZone.querySelectorAll('[data-mc-done-grid] [data-mc-card]').length).toBe(30);
    // 未读数按 30 条截断前的全量 done 计算 = 4 未读
    expect(rightZone.textContent).toContain('4 未读');

    const unreadOnlyBtn = Array.from(rightZone.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '仅看未读',
    )!;
    expect(unreadOnlyBtn).toBeDefined();
    expect(unreadOnlyBtn.getAttribute('aria-pressed')).toBe('false');

    await act(async () => {
      unreadOnlyBtn.click();
    });
    expect(unreadOnlyBtn.getAttribute('aria-pressed')).toBe('true');
    const filteredIds = Array.from(rightZone.querySelectorAll('[data-mc-done-grid] [data-mc-card]')).map((el) =>
      el.getAttribute('data-mc-card'),
    );
    expect(filteredIds).toEqual(['d-2', 'd-31', 'd-33', 'd-35']);

    const markAllBtn = Array.from(rightZone.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('全部标为已读'),
    )!;
    expect(markAllBtn).toBeDefined();
    await act(async () => {
      markAllBtn.click();
    });

    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(batchSpy).toHaveBeenCalledWith(['d-2', 'd-31', 'd-33', 'd-35'], { keepInterrupted: true });
    expect(rightZone.textContent).not.toContain('4 未读');
    expect(rightZone.textContent).not.toContain('全部标为已读');
    expect(rightZone.textContent).toContain('暂无未读的已完成会话');
    expect(rightZone.textContent).not.toContain('暂无最近完成的会话');
  });

  it('英文右区标题精简为 Completed / Read all 并按标题组与操作组受控双组换行（防窄栏硬裁切）', async () => {
    useChatStore.setState({
      settings: { language: 'en', workspaces: [] } as never,
      sessions: [
        mockMeta('d-en-1', {
          status: 'idle',
          completedAt: 2000,
          updatedAt: 2000,
          unread: true,
          title: 'Done EN 1',
        }),
      ],
    });

    const { container } = await mount(<MissionControl />);
    const rightHeader = container.querySelector<HTMLElement>('[data-mc-done-header]');
    expect(rightHeader).not.toBeNull();
    expect(rightHeader!.className).toContain('flex-wrap');
    expect(rightHeader!.className).toContain('justify-between');
    expect(rightHeader!.className).toContain('gap-x-2');
    expect(rightHeader!.className).toContain('gap-y-1');

    // 直接子项仅保留标题组与操作组，禁止夹带 flex-1 占位导致折行悬空
    expect(rightHeader!.children.length).toBe(2);
    const metaGroup = rightHeader!.querySelector<HTMLElement>('[data-mc-done-header-meta]');
    const actionsGroup = rightHeader!.querySelector<HTMLElement>('[data-mc-done-header-actions]');
    expect(metaGroup?.className).toContain('shrink-0');
    expect(actionsGroup?.className).toContain('shrink-0');
    expect(rightHeader!.querySelector('.flex-1')).toBeNull();

    // 精简后的英文文案，且标题、未读徽标与操作按钮均保持 shrink-0 / whitespace-nowrap
    expect(metaGroup!.textContent).toContain('Completed');
    expect(metaGroup!.textContent).not.toContain('Recently Completed');
    expect(metaGroup!.textContent).toContain('1 unread');
    expect(actionsGroup!.textContent).toContain('Unread only');
    expect(actionsGroup!.textContent).toContain('Read all');
    expect(actionsGroup!.textContent).not.toContain('Mark all read');

    const titleEl = Array.from(metaGroup!.querySelectorAll('span')).find((el) => el.textContent === 'Completed');
    expect(titleEl?.className).toContain('shrink-0');
    expect(titleEl?.className).toContain('whitespace-nowrap');

    const unreadBadge = Array.from(metaGroup!.querySelectorAll('span')).find((el) => el.textContent === '1 unread');
    expect(unreadBadge?.className).toContain('shrink-0');
    expect(unreadBadge?.className).toContain('whitespace-nowrap');

    for (const btn of Array.from(actionsGroup!.querySelectorAll('button'))) {
      expect(btn.className).toContain('shrink-0');
      expect(btn.className).toContain('whitespace-nowrap');
    }
  });

  it('开启仅看未读且无未读已完成会话时显示未读专属空态文案，不显示暂无最近完成的会话', async () => {
    useChatStore.setState({
      sessions: [
        mockMeta('s-run', { status: 'running', title: '运行中' }),
        mockMeta('s-done-read', { status: 'idle', completedAt: 5000, updatedAt: 5000, title: '已读完成', unread: false }),
      ],
    });
    const { container } = await mount(<MissionControl />);
    const rightZone = container.querySelector('[data-mc-board]')!.children[1]!;
    expect(rightZone.querySelectorAll('[data-mc-done-grid] [data-mc-card]').length).toBe(1);

    const unreadOnlyBtn = Array.from(rightZone.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '仅看未读',
    )!;
    await act(async () => {
      unreadOnlyBtn.click();
    });
    expect(rightZone.textContent).toContain('暂无未读的已完成会话');
    expect(rightZone.textContent).not.toContain('暂无最近完成的会话');

    // 关闭仅看未读后恢复展示卡片；仅当全部已完成都清空且未开启仅看未读时才显示默认空态
    await act(async () => {
      unreadOnlyBtn.click();
    });
    expect(rightZone.querySelectorAll('[data-mc-done-grid] [data-mc-card]').length).toBe(1);
    await act(async () => {
      useChatStore.setState({
        sessions: [mockMeta('s-run', { status: 'running', title: '运行中' })],
      });
    });
    expect(rightZone.textContent).toContain('暂无最近完成的会话');
  });

  it('契约 292：交互租约原地滞留，完成时不生成双卡幽灵并在宽限期后以单段微光落地右区', async () => {
    vi.useFakeTimers();
    useChatStore.setState({
      sessions: [mockMeta('s-lease', { status: 'running', title: '租约任务' })],
    });

    const { container } = await mount(<MissionControl />);
    const board = container.querySelector('[data-mc-board]')!;
    const card = board.querySelector<HTMLElement>('[data-mc-running-grid] [data-mc-card="s-lease"]')!;
    expect(card).not.toBeNull();

    // 悬停获取 pointer 租约
    await act(async () => {
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });

    // 任务在悬停期间完成：原地滞留在左区运行中网格，右区绝不出现第二个幽灵拷贝，
    // 且右区顶栏计数与「N 未读 / 全部标为已读」不得提前跳变
    await act(async () => {
      useChatStore.setState({
        sessions: [
          mockMeta('s-lease', {
            status: 'idle',
            completedAt: 5000,
            updatedAt: 5000,
            unread: true,
            title: '租约任务',
          }),
        ],
      });
    });

    const rightZone = board.children[1]!;
    expect(board.querySelectorAll('[data-mc-card="s-lease"]').length).toBe(1);
    expect(board.querySelector('[data-mc-running-grid] [data-mc-card="s-lease"]')).not.toBeNull();
    expect(board.querySelector('[data-mc-done-grid] [data-mc-card="s-lease"]')).toBeNull();
    expect(rightZone.textContent).not.toContain('1 未读');
    expect(rightZone.textContent).not.toContain('全部标为已读');
    const rightHeader = rightZone.firstElementChild!;
    expect(rightHeader.textContent).toContain('0');
    const doneTitle = Array.from(rightHeader.querySelectorAll('span')).find((el) => el.textContent === '最近完成');
    expect(doneTitle?.className).toContain('shrink-0');
    expect(doneTitle?.className).toContain('whitespace-nowrap');

    // 移出指针，宽限期（700ms）内仍滞留且右区顶栏仍保持 0
    await act(async () => {
      card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      vi.advanceTimersByTime(HOLD_GRACE_POINTER_MS - 1);
    });
    expect(board.querySelector('[data-mc-running-grid] [data-mc-card="s-lease"]')).not.toBeNull();
    expect(rightZone.textContent).not.toContain('1 未读');
    expect(rightZone.textContent).not.toContain('全部标为已读');

    // 宽限期满后迁移到右区并挂单段入场微光（mc-arrive-right），顶栏计数与未读同步更新
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    const arrivedCard = board.querySelector('[data-mc-done-grid] [data-mc-card="s-lease"]');
    expect(arrivedCard).not.toBeNull();
    expect(arrivedCard?.className).toContain('mc-arrive-right');
    expect(board.querySelectorAll('[data-mc-card="s-lease"]').length).toBe(1);
    expect(rightHeader.textContent).toContain('1');
    expect(rightZone.textContent).toContain('1 未读');
    expect(rightZone.textContent).toContain('全部标为已读');

    // 800ms 微光到期后清除到达类
    await act(async () => {
      vi.advanceTimersByTime(ARRIVAL_SHIMMER_MS);
    });
    expect(board.querySelector('[data-mc-done-grid] [data-mc-card="s-lease"]')?.className).not.toContain(
      'mc-arrive-right',
    );
  });

  it('契约 292 / 761：键盘流 r 快捷键受 isSessionUnreadVisible 门控，且 Quick Zoom 开启时抑制看板快捷键', async () => {
    const markReadSpy = vi.fn().mockResolvedValue(undefined);
    (window.cyberslots as unknown as Record<string, unknown>).sessionMarkRead = markReadSpy;

    useChatStore.setState({
      sessions: [
        mockMeta('s-int', {
          status: 'idle',
          interrupted: { at: 1000 },
          unread: true,
          updatedAt: 3000,
          title: '被打断未读',
        }),
        mockMeta('s-run', {
          status: 'running',
          unread: true,
          updatedAt: 2000,
          title: '运行中未读',
        }),
        mockMeta('s-done', {
          status: 'idle',
          completedAt: 1000,
          updatedAt: 1000,
          unread: true,
          title: '完成可见未读',
        }),
      ],
    });

    await mount(<MissionControl />);

    // 第 1 次 j 选中 s-int（被打断卡）：r 不放行
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    expect(markReadSpy).not.toHaveBeenCalled();

    // 第 2 次 j 选中 s-run（运行中卡）：r 不放行
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    expect(markReadSpy).not.toHaveBeenCalled();

    // 第 3 次 j 选中 s-done（空闲可见未读）：r 放行且传 keepInterrupted: true
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', bubbles: true }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    expect(markReadSpy).toHaveBeenCalledTimes(1);
    expect(markReadSpy).toHaveBeenCalledWith('s-done', { keepInterrupted: true });

    // Quick Zoom 打开时（missionZoomSessionId 非空），r 快捷键必须被看板拦截
    markReadSpy.mockClear();
    await act(async () => {
      useChatStore.setState((s) => ({
        missionZoomSessionId: 's-done',
        sessions: s.sessions.map((m) => (m.id === 's-done' ? { ...m, unread: true } : m)),
      }));
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    expect(markReadSpy).not.toHaveBeenCalled();
  });

  it('概览/实况切换触发方向性 mc-view-swap-* 动效，执行中转已完成时留存兄弟卡走 FLIP 补位而到达卡仅播 mc-arrive-right', async () => {
    const animateCalls: Array<{ id: string | null; frames: Keyframe[]; options: KeyframeAnimationOptions }> = [];
    const origAnimate = HTMLElement.prototype.animate;
    const origRect = HTMLElement.prototype.getBoundingClientRect;

    // 模拟不同行高/位置，让 FLIP 在 jsdom 下可测
    const mockTopById: Record<string, number> = {
      's-run-1': 0,
      's-run-2': 120,
      's-done-old': 0,
    };
    HTMLElement.prototype.getBoundingClientRect = function (): DOMRect {
      const cardId = this.getAttribute?.('data-mc-card');
      if (cardId) {
        const top = mockTopById[cardId] ?? 0;
        return { left: 0, top, width: 300, height: 100, right: 300, bottom: top + 100, x: 0, y: top, toJSON: () => ({}) };
      }
      return { left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}) };
    };
    HTMLElement.prototype.animate = function (
      frames: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions,
    ): Animation {
      animateCalls.push({
        id: this.getAttribute?.('data-mc-card') ?? null,
        frames: (Array.isArray(frames) ? frames : []) as Keyframe[],
        options: (typeof options === 'object' && options ? options : {}) as KeyframeAnimationOptions,
      });
      return { cancel: vi.fn(), onfinish: null, oncancel: null } as unknown as Animation;
    };

    try {
      useChatStore.setState({
        sessions: [
          mockMeta('s-run-1', { status: 'running', updatedAt: 4000, title: '运行卡1' }),
          mockMeta('s-run-2', { status: 'running', updatedAt: 3000, title: '运行卡2' }),
          mockMeta('s-done-old', { status: 'idle', completedAt: 2000, updatedAt: 2000, title: '旧完成卡' }),
        ],
      });

      const { container } = await mount(<MissionControl />);
      // 初次挂载不触发 view-swap 动效（由外层 view-enter 承担）
      expect(container.querySelector('.mc-view-swap-live')).toBeNull();
      expect(container.querySelector('.mc-view-swap-overview')).toBeNull();

      // 切到「实况」→ 触发 mc-view-swap-live；切回「概览」→ 触发 mc-view-swap-overview
      const viewGroup = container.querySelector('[aria-label="视图模式"]')!;
      const viewBtns = Array.from(viewGroup.querySelectorAll('button'));
      await act(async () => {
        viewBtns[1]!.click();
      });
      expect(container.querySelectorAll('.mc-view-swap-live').length).toBe(2);

      await act(async () => {
        viewBtns[0]!.click();
      });
      expect(container.querySelectorAll('.mc-view-swap-overview').length).toBe(2);

      // 模拟 s-run-1 完成并迁移到右区顶部：s-run-2 上移、s-done-old 下移、s-run-1 仅走 mc-arrive-right
      animateCalls.length = 0;
      mockTopById['s-run-2'] = 0;
      mockTopById['s-run-1'] = 0;
      mockTopById['s-done-old'] = 120;

      await act(async () => {
        useChatStore.setState({
          sessions: [
            mockMeta('s-run-1', { status: 'idle', completedAt: 5000, updatedAt: 5000, title: '运行卡1' }),
            mockMeta('s-run-2', { status: 'running', updatedAt: 3000, title: '运行卡2' }),
            mockMeta('s-done-old', { status: 'idle', completedAt: 2000, updatedAt: 2000, title: '旧完成卡' }),
          ],
        });
      });

      const flipRun2 = animateCalls.find((c) => c.id === 's-run-2');
      const flipDoneOld = animateCalls.find((c) => c.id === 's-done-old');
      const flipArrived = animateCalls.find((c) => c.id === 's-run-1');

      expect(flipRun2).toBeDefined();
      expect(flipRun2!.frames[0]?.transform).toBe('translate3d(0px, 120px, 0)');
      expect(flipDoneOld).toBeDefined();
      expect(flipDoneOld!.frames[0]?.transform).toBe('translate3d(0px, -120px, 0)');
      expect(flipArrived).toBeUndefined();
      expect(container.querySelector('[data-mc-done-grid] [data-mc-card="s-run-1"]')?.className).toContain(
        'mc-arrive-right',
      );
    } finally {
      HTMLElement.prototype.animate = origAnimate;
      HTMLElement.prototype.getBoundingClientRect = origRect;
    }
  });

  it('切引擎父子同时运行时全部保留卡片，Active Tasks 与 全部停止(3) 一致且同名卡显示区分元信息', async () => {
    const cancel = vi.fn().mockResolvedValue(undefined);
    const selectSession = vi.fn();
    const t1 = new Date(2026, 11, 23, 14, 5).getTime();
    const t2 = new Date(2026, 11, 23, 14, 18).getTime();
    useChatStore.setState({
      sessions: [
        mockMeta('parent-api', {
          engine: 'claude',
          modelId: 'claude-sonnet-4-5',
          title: 'API输入校验',
          status: 'running',
          createdAt: t1,
          updatedAt: t1 + 1000,
        }),
        mockMeta('child-api', {
          parentId: 'parent-api',
          chained: true,
          engine: 'codex',
          modelId: 'gpt-5',
          title: 'API输入校验',
          status: 'running',
          createdAt: t2,
          updatedAt: t2 + 1000,
        }),
        mockMeta('other-task', {
          engine: 'kimi',
          modelId: 'kimi-k2',
          title: '路由任务',
          status: 'running',
          createdAt: t1,
          updatedAt: t1 + 500,
        }),
      ],
      cancelSession: cancel,
      selectSession,
    });

    const { container } = await mount(<MissionControl />);
    const board = container.querySelector('[data-mc-board]')!;
    const activePane = board.children[0]!;
    const activeHeader = activePane.firstElementChild!;

    // 3 张独立运行卡（父子同名均未被折叠）
    const cards = [...activePane.querySelectorAll<HTMLElement>('[data-mc-running-grid] [data-mc-card]')];
    expect(cards.map((el) => el.getAttribute('data-mc-card')).sort()).toEqual([
      'child-api',
      'other-task',
      'parent-api',
    ]);

    // 顶部计数与 Stop all (3) 与渲染卡片一致
    const countBadge = activeHeader.querySelector('span.rounded-full.tabular-nums');
    expect(countBadge?.textContent).toBe('3');
    const stopAllBtn = [...activeHeader.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('全部停止 (3)'),
    );
    expect(stopAllBtn).toBeDefined();

    // 同名卡出现区分元信息（原会话 / 切引擎分支 + 引擎/模型），唯一标题卡保持纯净
    const parentCard = activePane.querySelector('[data-mc-card="parent-api"]')!;
    const childCard = activePane.querySelector('[data-mc-card="child-api"]')!;
    const otherCard = activePane.querySelector('[data-mc-card="other-task"]')!;
    expect(parentCard.querySelector('[data-mc-disambig]')?.textContent).toContain('原会话');
    expect(parentCard.querySelector('[data-mc-disambig]')?.textContent).toContain('claude-sonnet-4-5');
    expect(childCard.querySelector('[data-mc-disambig]')?.textContent).toContain('切引擎分支');
    expect(childCard.querySelector('[data-mc-disambig]')?.textContent).toContain('gpt-5');
    expect(otherCard.querySelector('[data-mc-disambig]')).toBeNull();

    // 每张同名卡可独立点击进入各自会话
    await act(async () => {
      parentCard.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      childCard.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(selectSession).toHaveBeenCalledWith('parent-api');
    expect(selectSession).toHaveBeenCalledWith('child-api');

    // 切换到实况视图后同名卡仍保留区分元信息
    const viewGroup = container.querySelector('[aria-label="视图模式"]')!;
    const liveBtn = Array.from(viewGroup.querySelectorAll('button'))[1]!;
    await act(async () => {
      liveBtn.click();
    });
    expect(
      container.querySelector('[data-mc-card="parent-api"] [data-mc-disambig]')?.textContent,
    ).toContain('原会话');
    expect(
      container.querySelector('[data-mc-card="child-api"] [data-mc-disambig]')?.textContent,
    ).toContain('切引擎分支');
    expect(container.querySelector('[data-mc-card="other-task"] [data-mc-disambig]')).toBeNull();

    // Stop all (3) 确认后中止全部 3 个独立会话
    await act(async () => {
      stopAllBtn!.click();
    });
    const confirmBtn = [...document.body.querySelectorAll('button')].find((b) =>
      b.textContent?.trim() === '全部停止',
    );
    expect(confirmBtn).toBeDefined();
    await act(async () => {
      confirmBtn!.click();
    });
    expect(cancel).toHaveBeenCalledTimes(3);
    expect(cancel).toHaveBeenCalledWith('parent-api');
    expect(cancel).toHaveBeenCalledWith('child-api');
    expect(cancel).toHaveBeenCalledWith('other-task');
  });

  it('父会话投递中（dispatching）且切引擎子会话运行中时双方均保留卡片与 Stop all (2)', async () => {
    useChatStore.setState({
      sessions: [
        mockMeta('parent-d', {
          engine: 'claude',
          title: 'API输入校验',
          status: 'idle',
          completedAt: 1000,
          updatedAt: 1000,
        }),
        mockMeta('child-r', {
          parentId: 'parent-d',
          chained: true,
          engine: 'codex',
          title: 'API输入校验',
          status: 'running',
          updatedAt: 2000,
        }),
      ],
      dispatching: { 'parent-d': true },
    });

    const { container } = await mount(<MissionControl />);
    const activePane = container.querySelector('[data-mc-board]')!.children[0]!;
    const cards = [...activePane.querySelectorAll<HTMLElement>('[data-mc-running-grid] [data-mc-card]')];
    expect(cards.map((el) => el.getAttribute('data-mc-card')).sort()).toEqual(['child-r', 'parent-d']);
    expect(activePane.firstElementChild?.querySelector('span.rounded-full.tabular-nums')?.textContent).toBe('2');
    expect(activePane.firstElementChild?.textContent).toContain('全部停止 (2)');
  });

  it('父会话后台运行中（bgRunning）且子会话运行中时均保留卡片；awaiting 父+running 子+他卡时计数为 3 且 Stop all (2)', async () => {
    useChatStore.setState({
      sessions: [
        mockMeta('bg-parent', { status: 'idle', completedAt: 100, updatedAt: 100, title: 'API输入校验' }),
        mockMeta('bg-child', {
          parentId: 'bg-parent',
          chained: true,
          status: 'running',
          updatedAt: 200,
          title: 'API输入校验',
        }),
      ],
      ui: { 'bg-parent': uiWithBg({ alive: 1, pending: 0 }) },
    });
    const first = await mount(<MissionControl />);
    const pane1 = first.container.querySelector('[data-mc-board]')!.children[0]!;
    expect(
      [...pane1.querySelectorAll('[data-mc-running-grid] [data-mc-card]')]
        .map((el) => el.getAttribute('data-mc-card'))
        .sort(),
    ).toEqual(['bg-child', 'bg-parent']);
    expect(pane1.firstElementChild?.querySelector('span.rounded-full.tabular-nums')?.textContent).toBe('2');
    // 后台任务挂起不进 Stop all（仅 1 个真实运行回合）
    expect(pane1.firstElementChild?.textContent).not.toContain('全部停止 (2)');

    await act(async () => {
      useChatStore.setState({
        sessions: [
          mockMeta('aw-parent', { status: 'awaiting', updatedAt: 100, title: 'API输入校验' }),
          mockMeta('run-child', {
            parentId: 'aw-parent',
            chained: true,
            status: 'running',
            updatedAt: 200,
            title: 'API输入校验',
          }),
          mockMeta('run-other', { status: 'running', updatedAt: 300, title: '路由任务' }),
        ],
        ui: {},
      });
    });
    expect(pane1.firstElementChild?.querySelector('span.rounded-full.tabular-nums')?.textContent).toBe('3');
    expect(pane1.firstElementChild?.textContent).toContain('全部停止 (2)');
    expect(pane1.querySelector('[data-mc-inbox-grid] [data-mc-card="aw-parent"]')).not.toBeNull();
  });

  it('同链父子同时运行时打开父 QuickZoom 或悬停租约，父先结束不得被立即销毁，关闭/释放后才收敛', async () => {
    vi.useFakeTimers();
    const setZoom = (id: string | null): void => {
      useChatStore.setState({ missionZoomSessionId: id });
    };
    const t1 = new Date(2026, 11, 23, 14, 5).getTime();
    const t2 = new Date(2026, 11, 23, 14, 6).getTime();
    useChatStore.setState({
      sessions: [
        mockMeta('p-zoom', {
          status: 'running',
          title: 'API输入校验',
          chatMode: 'chat',
          cwd: '',
          createdAt: t1,
          updatedAt: t1,
        }),
        mockMeta('c-run', {
          parentId: 'p-zoom',
          chained: true,
          status: 'running',
          title: 'API输入校验',
          chatMode: 'chat',
          cwd: '',
          createdAt: t2,
          updatedAt: t2,
        }),
      ],
      missionZoomSessionId: 'p-zoom',
      setMissionZoomSessionId: setZoom,
    });

    const { container } = await mount(<MissionControl />);
    const parentCard = container.querySelector<HTMLElement>('[data-mc-card="p-zoom"]')!;
    expect(parentCard).not.toBeNull();
    // 验证纯聊卡启用 clearTopCapsule（mt-2）避开右上操作胶囊，且含启动时间格式 HH:mm
    const disambig = parentCard.querySelector('[data-mc-disambig]')!;
    expect(disambig.className).toContain('mt-2');
    expect(disambig.textContent).toContain('14:05');

    // 悬停并让父会话先结束（子会话继续 running）
    await act(async () => {
      parentCard.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      useChatStore.setState({
        sessions: [
          mockMeta('p-zoom', {
            status: 'idle',
            completedAt: t2 + 1000,
            title: 'API输入校验',
            createdAt: t1,
            updatedAt: t2 + 1000,
          }),
          mockMeta('c-run', {
            parentId: 'p-zoom',
            chained: true,
            status: 'running',
            title: 'API输入校验',
            createdAt: t2,
            updatedAt: t2,
          }),
        ],
      });
    });

    // QuickZoom 与 hover 租约仍在：父会话不得从 visible 被强摘或关闭 QuickZoom
    expect(useChatStore.getState().missionZoomSessionId).toBe('p-zoom');
    expect(container.querySelector('[data-mc-card="p-zoom"]')).not.toBeNull();

    // 关闭 QuickZoom 但仍 hover：700ms 宽限内仍保留；离开满 700ms 后收敛掉父卡
    await act(async () => {
      useChatStore.setState({ missionZoomSessionId: null });
    });
    expect(container.querySelector('[data-mc-card="p-zoom"]')).not.toBeNull();

    await act(async () => {
      parentCard.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      vi.advanceTimersByTime(HOLD_GRACE_POINTER_MS - 1);
    });
    expect(container.querySelector('[data-mc-card="p-zoom"]')).not.toBeNull();

    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(container.querySelector('[data-mc-card="p-zoom"]')).toBeNull();
    expect(container.querySelector('[data-mc-card="c-run"]')).not.toBeNull();
  });
});
