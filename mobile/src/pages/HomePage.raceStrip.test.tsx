/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import HomePage from './HomePage';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel, type TestRaceGroupOverrides } from '@test/raceViewModelFixture';

const globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown };

function makeRace(overrides: TestRaceGroupOverrides = {}): RaceViewModel<string> {
  return makeTestRaceViewModel(
    {
      id: 'race-strip-1',
      prompt: '通读代码并设计架构',
      stage: 'planning',
      roles: {
        racerA: {
          engine: 'codex',
          modelId: 'deepseek-flash',
          effort: 'high',
        },
        racerB: {
          engine: 'kimi',
          modelId: 'k3-256k',
          effort: 'high',
        },
      },
      sessions: { racerA: 'sess-a', racerB: 'sess-b' },
      createdAt: 1000,
      updatedAt: 2000,
      ...overrides,
    },
    {},
    {
      includeBodies: false,
      sessionStatuses: { racerA: 'running', racerB: 'running' },
      activities: { racerA: '正在规划', racerB: '正在规划' },
    },
  );
}

describe('HomePage · 赛马条与行星环绕 Loading 测试', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'ready',
      sessions: [],
      approvals: [],
      notifications: [],
      crons: [],
      sessionsLoaded: true,
      raceViewModels: {},
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshRaces: vi.fn().mockResolvedValue(undefined),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('首页赛马条去文字噪声：不显示“赛马进行中”和“进入赛场”，优先显示标题并在右侧展示环节名', async () => {
    const race = makeRace({ stage: 'planning', prompt: '通读代码并设计架构' });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
    });

    await act(async () => {
      root.render(<HomePage />);
    });

    const text = container.textContent ?? '';

    // 严禁显示“赛马进行中”和“进入赛场”
    expect(text).not.toContain('赛马进行中');
    expect(text).not.toContain('进入赛场');

    // 优先显示任务标题
    expect(text).toContain('通读代码并设计架构');

    // 右侧展示当前环节名
    expect(text).toContain('双规划');
  });

  it('正在进行的赛马：赛马图标圆片上挂载行星公转 loading 动效', async () => {
    const race = makeRace({ stage: 'planning', interrupted: false });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
    });

    await act(async () => {
      root.render(<HomePage />);
    });

    // 应该包含引力星轨圆环（r="15.5"）
    const orbitCircle = container.querySelector('circle[r="15.5"]');
    expect(orbitCircle).not.toBeNull();
    expect(orbitCircle?.getAttribute('stroke')).toBe('var(--accent)');

    // 应该包含公转的 engine-orbit-ring 组与错峰脉冲星芒
    const orbitGroup = container.querySelector('.engine-orbit-ring');
    expect(orbitGroup).not.toBeNull();
    const sparkleStar = container.querySelector('.brand-sparkle');
    expect(sparkleStar).not.toBeNull();
  });

  it('赛马被打断时：不渲染活跃公转动画，右侧显示“已停止”', async () => {
    const race = makeRace({ stage: 'planning', interrupted: true });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
    });

    await act(async () => {
      root.render(<HomePage />);
    });

    const text = container.textContent ?? '';
    expect(text).toContain('已停止');

    // 暂停打断态不渲染公转星轨
    const orbitCircle = container.querySelector('circle[r="15.5"]');
    expect(orbitCircle).toBeNull();
    const orbitGroup = container.querySelector('.engine-orbit-ring');
    expect(orbitGroup).toBeNull();
  });

  it('多场赛马存在时：手风琴聚合卡片默认收起，展示数量与待决策提示，点击展开显示全部赛马', async () => {
    const race1 = makeRace({ id: 'r-1', prompt: '优化内置浏览器网络采集', stage: 'planning', updatedAt: 1000 });
    const race2 = makeRace({ id: 'r-2', prompt: '重构鉴权模块数据流方案', stage: 'judging', updatedAt: 2000 });
    const race3 = makeRace({ id: 'r-3', prompt: '修复移动端滚动穿透问题', stage: 'building', updatedAt: 3000 });

    useRemoteStore.setState({
      raceViewModels: { [race1.id]: race1, [race2.id]: race2, [race3.id]: race3 },
      racesLoaded: true,
    });

    await act(async () => {
      root.render(<HomePage />);
    });

    // 1. 收起态头部：展示「3 场赛马进行中」以及高亮的「1 场待决策」
    expect(container.textContent).toContain('3 场赛马进行中');
    expect(container.textContent).toContain('1 场待决策');
    expect(container.textContent).toContain('展开');

    // 2. 找到手风琴切换按钮并点击展开
    const toggleBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('3 场赛马进行中'),
    );
    expect(toggleBtn).toBeDefined();

    await act(async () => {
      toggleBtn!.click();
    });

    // 3. 展开后指示变为「收起」，并且列表呈现全部三场赛马
    expect(container.textContent).toContain('收起');
    expect(container.textContent).toContain('重构鉴权模块数据流方案');
    expect(container.textContent).toContain('优化内置浏览器网络采集');
    expect(container.textContent).toContain('修复移动端滚动穿透问题');

    // 待决策的赛马状态标签应呈现「裁判融合」
    expect(container.textContent).toContain('裁判融合');
    // 4. 优先级检查：待决策的 race2 排在列表最前
    const itemButtons = Array.from(container.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('优化内置浏览器网络采集') ||
      b.textContent?.includes('重构鉴权模块数据流方案') ||
      b.textContent?.includes('修复移动端滚动穿透问题')
    );
    expect(itemButtons.length).toBe(3);
    expect(itemButtons[0].textContent).toContain('重构鉴权模块数据流方案');

    // 5. 同轴与圆角契约：行首状态槽 28px（w-7）与头部赛马圆片同宽对齐，状态微标使用 rounded-md
    const statusSlots = itemButtons.map((b) => b.querySelector('span.w-7'));
    expect(statusSlots.every(Boolean)).toBe(true);
    const decisionBadge = Array.from(container.querySelectorAll('span')).find((s) =>
      s.textContent?.includes('1 场待决策'),
    );
    expect(decisionBadge?.className).toContain('rounded-md');
    expect(decisionBadge?.className).not.toContain('rounded-full');
  });

  it('视觉去重黄底：正常进行态使用中性底板/中性圆片/中性阶段字色，杜绝大面积黄底抢视觉重心', async () => {
    const race = makeRace({ stage: 'planning', prompt: '极简克制赛马卡片' });
    useRemoteStore.setState({
      raceViewModels: { [race.id]: race },
      racesLoaded: true,
    });

    await act(async () => {
      root.render(<HomePage />);
    });

    const rail = container.querySelector('.rail-row-in') as HTMLElement | null;
    expect(rail).not.toBeNull();
    // 卡片背景与边框均为中性体系，不得掺入 --accent 黄底/黄框
    expect(rail?.style.background).toContain('var(--bg-panel)');
    expect(rail?.style.background).not.toContain('var(--accent)');
    expect(rail?.style.border).toContain('var(--line)');
    expect(rail?.style.border).not.toContain('var(--accent)');

    // 赛马圆片背景为中性 var(--bg-hover)，不叠黄底
    const horseDisc = Array.from(rail?.querySelectorAll('span') ?? []).find(
      (s) => s.textContent?.includes('🏇') && s.className.includes('rounded-full'),
    ) as HTMLElement | undefined;
    expect(horseDisc).toBeDefined();
    expect(horseDisc?.style.background).toBe('var(--bg-hover)');

    // 运行态环节名采用中性 text-ink-soft，不再使用 text-accent 抢重心
    const stageSpan = Array.from(rail?.querySelectorAll('span') ?? []).find((s) =>
      s.textContent?.includes('双规划'),
    );
    expect(stageSpan?.className).toContain('text-ink-soft');
    expect(stageSpan?.className).not.toContain('text-accent');
  });

  it('待决策与异常态：保留中性底板，仅通过语义细边框与状态文字提示', async () => {
    const decisionRace = makeRace({ id: 'r-decision', stage: 'judging', prompt: '待决策场次' });
    useRemoteStore.setState({
      raceViewModels: { [decisionRace.id]: decisionRace },
      racesLoaded: true,
    });

    await act(async () => {
      root.render(<HomePage />);
    });

    const rail = container.querySelector('.rail-row-in') as HTMLElement | null;
    expect(rail?.style.background).toContain('var(--bg-panel)');
    expect(rail?.style.background).not.toContain('var(--accent)');
    expect(rail?.style.border).toContain('var(--warn)');
    const stageWrap = Array.from(rail?.querySelectorAll('span') ?? []).find(
      (s) => s.textContent?.includes('裁判融合') && s.className.includes('text-warn'),
    );
    expect(stageWrap).toBeDefined();
  });

  it('多赛马聚合卡片支持左滑一键隐藏全部赛马', async () => {
    const race1 = makeRace({ id: 'r-1', prompt: '赛马一', stage: 'planning', updatedAt: 1000 });
    const race2 = makeRace({ id: 'r-2', prompt: '赛马二', stage: 'building', updatedAt: 2000 });

    useRemoteStore.setState({
      raceViewModels: { [race1.id]: race1, [race2.id]: race2 },
      racesLoaded: true,
    });

    await act(async () => {
      root.render(<HomePage />);
    });

    expect(container.textContent).toContain('2 场赛马进行中');

    // 模拟贯穿长滑（dx <= -110）
    const track = container.querySelector('.swipe-track') as HTMLElement | null;
    expect(track).not.toBeNull();

    await act(async () => {
      track!.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: 260, clientY: 10 }] as never }));
      track!.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: 80, clientY: 10 }] as never }));
      track!.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [{ clientX: 80, clientY: 10 }] as never }));
    });
    // 等待 210ms 离场动画结束
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 250);
      await promise;
    });
    // 两场赛马均被记录到 raceNoticeDismissed
    const dismissed = useRemoteStore.getState().raceNoticeDismissed;
    expect(dismissed['r-1']).toBeDefined();
    expect(dismissed['r-2']).toBeDefined();

    // 页面不再呈现赛马卡片
    expect(container.textContent).not.toContain('2 场赛马进行中');

    // 点 Toast「撤销」→ 两场赛马全部还原（撤销走闭包快照，不读已为空的可见集）
    const toast = useRemoteStore.getState().toast;
    expect(toast?.actionLabel).toBe('撤销');
    await act(async () => {
      toast?.onAction?.();
    });
    expect(container.textContent).toContain('2 场赛马进行中');
    // store 的「未关闭」哨兵是空串（dismissRaceNotice(id, '')），不是删除键
    expect(useRemoteStore.getState().raceNoticeDismissed['r-1']).toBe('');
    expect(useRemoteStore.getState().raceNoticeDismissed['r-2']).toBe('');
  });
});
