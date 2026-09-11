/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteRaceGroup } from '../rpc/protocol';
import HomePage from './HomePage';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown };
globalTarget.ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;

function makeRace(overrides: Partial<RemoteRaceGroup> = {}): RemoteRaceGroup {
  return {
    id: 'race-strip-1',
    prompt: '通读代码并设计架构',
    stage: 'planning',
    repairRound: 0,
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
    roleViews: {
      racerA: { active: true, finished: false, status: 'running', activity: '正在规划' },
      racerB: { active: true, finished: false, status: 'running', activity: '正在规划' },
    },
    artifacts: {},
    finalPlanVersion: 0,
    hasFinalPlan: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    maxRepairRounds: 3,
    interrupted: false,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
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
      races: [race],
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
      races: [race],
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
      races: [race],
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
});
