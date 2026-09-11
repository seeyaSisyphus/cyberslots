// @vitest-environment jsdom
/**
 * RacePage 手机端赛马详情测试：
 * - 进度栏不再展示顶栏阶段名与 "1/6" 步数指示；
 * - 正在进行的环节圆球节点挂载行星环绕天体公转 loading 效果；
 * - 比赛打断（interrupted）或完成（done）时不渲染活跃公转行星轨道。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteRaceGroup } from '../rpc/protocol';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown };
globalTarget.ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
  class RpcClientMock {
    call = vi.fn(async (method: string) => {
      if (method === 'race.list') {
        return useRemoteStore.getState().races ?? [];
      }
      if (method === 'race.get') {
        return useRemoteStore.getState().races?.[0] ?? null;
      }
      if (method === 'session.list') {
        return [];
      }
      return null;
    });
    forceReconnect = vi.fn();
    pingOnce = vi.fn(() => Promise.resolve());
    probeAlive = vi.fn(() => Promise.resolve(true));
    waitReady = vi.fn(() => Promise.resolve(true));
    ensureForegroundConnection = vi.fn();
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import RacePage from './RacePage';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';

function makeRace(overrides: Partial<RemoteRaceGroup> = {}): RemoteRaceGroup {
  return {
    id: 'race-test-1',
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

describe('RacePage · 进度栏与行星环绕 Loading 测试', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('进度栏不渲染旧顶栏阶段名与 "1/6"，直接由 6 节点轨道呈现赛程', async () => {
    const race = makeRace({ stage: 'planning', interrupted: false });
    useRemoteStore.setState({
      races: [race],
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 进度卡片内不应该存在 "1/6" 文本
    expect(container.textContent).not.toContain('1/6');

    // 6 个短阶段名依然在时间轴节点下方完整呈现
    expect(container.textContent).toContain('双规划');
    expect(container.textContent).toContain('反驳');
    expect(container.textContent).toContain('融合');
    expect(container.textContent).toContain('执行');
    expect(container.textContent).toContain('审计');
    expect(container.textContent).toContain('完成');
  });

  it('正在进行的环节（planning）：当前圆球节点渲染行星环绕天体动效', async () => {
    const race = makeRace({ stage: 'planning', interrupted: false });
    useRemoteStore.setState({
      races: [race],
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 应该包含引力星轨圆环（r="14"）
    const orbitCircle = container.querySelector('circle[r="14"]');
    expect(orbitCircle).not.toBeNull();
    expect(orbitCircle?.getAttribute('stroke')).toBe('var(--accent)');

    // 应该包含公转的 engine-orbit-ring 组
    const orbitGroup = container.querySelector('.engine-orbit-ring');
    expect(orbitGroup).not.toBeNull();

    // 应该包含主行星天体与伴星芒
    const sparkleStar = container.querySelector('.brand-sparkle');
    expect(sparkleStar).not.toBeNull();

    // 节点文案应带有 mt-2.5 预留垂直间距，防星芒重叠
    const labelSpan = Array.from(container.querySelectorAll('span')).find(
      (el) => el.textContent?.trim() === '双规划',
    );
    expect(labelSpan?.className).toContain('mt-2.5');
  });

  it('比赛打断（interrupted=true）：当前时间轴节点不渲染公转中的行星环绕动画', async () => {
    const race = makeRace({
      stage: 'planning',
      interrupted: true,
      roleViews: {
        racerA: { active: true, finished: false, status: 'idle' },
        racerB: { active: true, finished: false, status: 'idle' },
      },
    });
    useRemoteStore.setState({
      races: [race],
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 暂停/打断状态下不渲染活跃公转动画
    const orbitGroup = container.querySelector('.engine-orbit-ring');
    expect(orbitGroup).toBeNull();
  });

  it('比赛完成（stage=done）：全部节点已完成，不渲染公转中的行星环绕动画', async () => {
    const race = makeRace({
      stage: 'done',
      interrupted: false,
      roleViews: {
        racerA: { active: false, finished: true, status: 'idle' },
        racerB: { active: false, finished: true, status: 'idle' },
      },
    });
    useRemoteStore.setState({
      races: [race],
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    const orbitGroup = container.querySelector('.engine-orbit-ring');
    expect(orbitGroup).toBeNull();
  });

  it('选手对决区：进行中选手引擎图标挂载行星loading效果且无独立小点，已完成选手显示“已冲线 🏁”', async () => {
    const race = makeRace({
      stage: 'planning',
      interrupted: false,
      roleViews: {
        racerA: { active: false, finished: true, status: 'idle' },
        racerB: { active: true, finished: false, status: 'running' },
      },
    });
    useRemoteStore.setState({
      races: [race],
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 1. 进行中的选手 B：引擎图标圆片上挂载行星引力星轨（r="14"）
    const racerOrbit = container.querySelector('circle[r="14"]');
    expect(racerOrbit).not.toBeNull();

    // 2. 选手卡片头部不再有独立的小圆点（原 dotStyle 的 7x7 圆点）
    const statusDots = Array.from(container.querySelectorAll('span')).filter(
      (el) => el.style.width === '7px' && el.style.height === '7px',
    );
    expect(statusDots.length).toBe(0);

    // 3. 已完成的选手 A：显示桌面同款终点旗帜“已冲线 🏁”
    expect(container.textContent).toContain('已冲线 🏁');
  });

  it('顶栏方案一整改：纯图标返回、纯图标中止、单行大标题，所属对话移出顶栏', async () => {
    const parent = { id: 'sess-parent', title: '主对话' };
    const race = makeRace({
      parentSessionId: 'sess-parent',
      prompt: '通读代码并设计架构',
    });
    useRemoteStore.setState({
      races: [race],
      racesLoaded: true,
      raceMessages: {},
      sessions: [parent as never],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    // 1. 顶栏 h1 包含主标题
    const h1 = container.querySelector('h1');
    expect(h1).not.toBeNull();
    expect(h1?.textContent).toContain('通读代码并设计架构');

    // 2. 顶栏返回按钮为纯图标，不含汉字
    const backBtn = container.querySelector('button[aria-label="返回对话"]');
    expect(backBtn).not.toBeNull();
    expect(backBtn?.textContent?.trim()).toBe('');
    // 3. 顶栏中止按钮为纯图标，不含汉字
    const stopBtn = container.querySelector('button[aria-label="中止"]');
    expect(stopBtn).not.toBeNull();
    expect(stopBtn?.textContent?.trim()).toBe('');

    // 4. 所属对话移至内容区面包屑胶囊中
    expect(container.textContent).toContain('所属对话 · 主对话');
  });

  it('产物列表：产物芯片上展示对应引擎图标与模型名称', async () => {
    const race = makeRace({
      stage: 'judging',
      artifacts: { planA: true, planB: true },
    });
    useRemoteStore.setState({
      races: [race],
      racesLoaded: true,
      raceMessages: {},
      sessions: [],
      sessionsLoaded: true,
    });

    await act(async () => {
      root.render(<RacePage raceId="race-test-1" />);
    });

    expect(container.textContent).toContain('方案 A');
    expect(container.textContent).toContain('deepseek-flash');
    expect(container.textContent).toContain('方案 B');
    expect(container.textContent).toContain('k3-256k');
  });
});
