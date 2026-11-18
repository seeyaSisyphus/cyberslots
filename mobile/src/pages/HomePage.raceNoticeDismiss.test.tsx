/**
 * @vitest-environment jsdom
 *
 * 首页赛马提示条（HomePage 顶部「赛马需要处理」金卡）的**左滑隐藏契约**单测：
 *  1. 失败/未交付赛马存在时渲染提示条，右滑不隐藏；
 *  2. 左滑贯穿（dx <= -110）松手：播离场动画后提示条消失，并把「关闭那一刻的
 *     提示签名」落进 raceNoticeDismissed；
 *  3. 关闭后同一状态（签名不变）刷新保持隐藏 —— 这正是用户要的「失败通知别永远挂着」；
 *  4. 有新进展（updatedAt 推进，含重试后再次失败）→ 提示条自动重新浮现；
 *  5. 撤销（Toast 上的「撤销」）→ 立刻恢复显示。
 *
 * 判定唯一真源在 @shared/raceNotice（另有纯函数单测）；本文件只钉 UI 侧接线：
 * 提示条是否在 DOM、关闭记忆是否写对、重现是否发生。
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
      id: 'race-notice-1',
      prompt: '手机端有时我刚进入对话就点击上一条消息',
      stage: 'done',
      roles: {
        racerA: { engine: 'codex', modelId: 'deepseek-flash', effort: 'high' },
        racerB: { engine: 'kimi', modelId: 'k3-256k', effort: 'high' },
      },
      sessions: { racerA: 'sess-a', racerB: 'sess-b' },
      finalPlan: 'plan',
      finalPlanVersion: 1,
      delivered: false,
      error: '审计未通过',
      createdAt: 1000,
      updatedAt: 2000,
      ...overrides,
    },
    {},
    {
      includeBodies: false,
      sessionStatuses: { racerA: 'idle', racerB: 'idle' },
    },
  );
}

/** 左滑贯穿（dx <= -110）松手直接触发隐藏，走 SwipeRail 的真实手势链路。 */
function swipeDismiss(): void {
  const track = document.querySelector('.swipe-track') as HTMLElement | null;
  if (!track) throw new Error('swipe-track not found');
  act(() => {
    track.dispatchEvent(new TouchEvent('touchstart', { bubbles: true, touches: [{ clientX: 260, clientY: 10 }] as never }));
    track.dispatchEvent(new TouchEvent('touchmove', { bubbles: true, touches: [{ clientX: 80, clientY: 10 }] as never }));
    track.dispatchEvent(new TouchEvent('touchend', { bubbles: true, changedTouches: [{ clientX: 80, clientY: 10 }] as never }));
  });
}

describe('HomePage · 赛马提示条左滑隐藏', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    globalTarget.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'ready',
      sessions: [],
      approvals: [],
      notifications: [],
      crons: [],
      sessionsLoaded: true,
      racesLoaded: true,
      races: [],
      raceViewModels: {},
      raceNoticeDismissed: {},
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshRaces: vi.fn().mockResolvedValue(undefined),
      refreshAll: vi.fn().mockResolvedValue(true),
      refreshDigests: vi.fn().mockResolvedValue(undefined),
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
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function renderHome(): Promise<void> {
    await act(async () => {
      root.render(<HomePage />);
    });
  }

  it('未交付赛马存在时浮现提示条，且带「需要处理」文案', async () => {
    const race = makeRace();
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });
    await renderHome();
    expect(container.textContent).toContain('赛马需要处理');
    expect(container.textContent).toContain('手机端有时我刚进入对话就点击上一条消息');
  });

  it('包裹层保留圆角金卡外观（圆角/背景/描边在 SwipeRail 外框，内层按钮不再裁切）', async () => {
    const race = makeRace();
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });
    await renderHome();

    const rail = container.querySelector('.rail-row-in') as HTMLElement;
    expect(rail).not.toBeNull();
    expect(rail.className).toContain('rounded-[18px]');
    expect(rail.className).toContain('overflow-hidden');
    // 金卡背景与描边由调用方接管（inline style 覆盖 SwipeRail 的默认 bg-bg-panel）
    expect(rail.style.background).toContain('color-mix');
    expect(rail.style.border).toContain('color-mix');

    const card = rail.querySelector('button') as HTMLElement;
    expect(card.className).not.toContain('overflow-hidden');
    expect(card.className).not.toContain('rounded-[18px]');
  });

  it('左滑贯穿隐藏：提示条离场后卸载，并记录关闭签名（失败通知不再永远挂着）', async () => {
    const race = makeRace();
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });
    await renderHome();
    expect(container.textContent).toContain('赛马需要处理');

    swipeDismiss();
    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(container.textContent).not.toContain('赛马需要处理');
    expect(useRemoteStore.getState().raceNoticeDismissed[race.id]).toBe(race.noticeSignature);
  });

  it('关闭后同状态刷新保持隐藏（签名一致不重复打扰）', async () => {
    const race = makeRace();
    useRemoteStore.setState({ raceViewModels: { [race.id]: race }, raceNoticeDismissed: { [race.id]: race.noticeSignature } });
    await renderHome();
    expect(container.textContent).not.toContain('赛马需要处理');
  });

  it('关闭后有新进展（updatedAt 推进，含重试后再次失败）→ 自动重新浮现', async () => {
    const race = makeRace();
    useRemoteStore.setState({ raceViewModels: { [race.id]: race }, raceNoticeDismissed: { [race.id]: race.noticeSignature } });
    await renderHome();
    expect(container.textContent).not.toContain('赛马需要处理');

    // 用户点「重试当前阶段」后再次失败：stage/错误文案可能一模一样，但 updatedAt 必推进
    const advanced = makeRace({ updatedAt: 5000 });
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [advanced.id]: advanced } });
    });
    expect(container.textContent).toContain('赛马需要处理');
  });

  it('关闭后换了一场赛马 → 自动重新浮现', async () => {
    const race = makeRace();
    useRemoteStore.setState({ raceViewModels: { [race.id]: race }, raceNoticeDismissed: { [race.id]: race.noticeSignature } });
    await renderHome();
    expect(container.textContent).not.toContain('赛马需要处理');

    const second = makeRace({ id: 'race-notice-2', updatedAt: 6000 });
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [second.id]: second } });
    });
    expect(container.textContent).toContain('赛马需要处理');
  });

  it('隐藏后点 Toast「撤销」→ 立刻恢复显示', async () => {
    const race = makeRace();
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });
    await renderHome();

    swipeDismiss();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(useRemoteStore.getState().raceNoticeDismissed[race.id]).toBe(race.noticeSignature);
    expect(container.textContent).not.toContain('赛马需要处理');

    const toast = useRemoteStore.getState().toast;
    expect(toast?.actionLabel).toBe('撤销');
    await act(async () => {
      toast?.onAction?.();
    });
    expect(container.textContent).toContain('赛马需要处理');
  });

  it('运行中的赛马同样可左滑隐藏，有新进展时再出现', async () => {
    const running = makeRace({
      id: 'race-running-1',
      stage: 'planning',
      finalPlan: undefined,
      finalPlanVersion: 0,
      delivered: undefined,
      error: undefined,
      updatedAt: 3000,
    });
    useRemoteStore.setState({ raceViewModels: { [running.id]: running } });
    await renderHome();
    expect(container.textContent).toContain('双规划');

    swipeDismiss();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(useRemoteStore.getState().raceNoticeDismissed[running.id]).toBe(running.noticeSignature);
    expect(container.textContent).not.toContain('双规划');

    const runningNext = makeRace({
      id: 'race-running-1',
      stage: 'planning',
      finalPlan: undefined,
      finalPlanVersion: 0,
      delivered: undefined,
      error: undefined,
      updatedAt: 4000,
    });
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [runningNext.id]: runningNext } });
    });
    expect(container.textContent).toContain('双规划');
  });

  it('离场动画窗口内赛马已推进 → 放弃落库，新通知原地留存（不被旧关闭记忆吞掉）', async () => {
    const race = makeRace();
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });
    await renderHome();
    expect(container.textContent).toContain('赛马需要处理');

    // 滑动触发关闭，但**在动画走完之前**赛马就推进了（updatedAt 变 → 签名变）
    swipeDismiss();
    const advanced = makeRace({ updatedAt: 9000 });
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [advanced.id]: advanced } });
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });

    // 落库被放弃：关的是旧签名，而屏幕上已是新签名 —— 不能把它一起吞掉
    const dismissed = useRemoteStore.getState().raceNoticeDismissed[race.id];
    expect(dismissed).not.toBe(race.noticeSignature);
    expect(container.textContent).toContain('赛马需要处理');
  });

  it('放弃落库后不留陈旧离场签名：赛马回到同一签名时行条正常可见', async () => {
    const race = makeRace();
    useRemoteStore.setState({ raceViewModels: { [race.id]: race } });
    await renderHome();

    // 动画窗口内推进 → 放弃落库（离场签名必须随之清掉）
    swipeDismiss();
    const advanced = makeRace({ updatedAt: 9000 });
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [advanced.id]: advanced } });
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(useRemoteStore.getState().raceNoticeDismissed[race.id]).toBeUndefined();

    // 赛马回到**滑动时那一份签名**（如状态回滚）：若陈旧离场签名没清，行条会卡在
    // 离场态（rail-row-out）而静止不可见 —— 这正是本用例要钉住的回归。
    await act(async () => {
      useRemoteStore.setState({ raceViewModels: { [race.id]: race } });
    });
    expect(container.textContent).toContain('赛马需要处理');
    const rail = container.querySelector('.rail-row-in') as HTMLElement | null;
    expect(rail).not.toBeNull();
    expect(rail?.className).not.toContain('rail-row-out');
  });
});