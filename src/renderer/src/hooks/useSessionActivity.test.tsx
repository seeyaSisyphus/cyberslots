// @vitest-environment jsdom
/**
 * 桌面 `useSessionActivity` Hook：
 * 1. 与移动端共用 `test/sessionActivityHookFixture` 同一套场景，逐项比对输出
 *    （唯一平台差异：桌面本地 sending，移动端没有这条轴）；
 * 2. 行级签名不得引入赛马 activity/elapsedMs/updatedAt/activeAt/seq —— 这些字段变化
 *    不重渲染，latestId 变化必须更新；
 * 3. 活跃表覆盖只有赛马宿主记录、没有会话元数据的 id；未知 id 返回稳定 idle 快照。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SessionActivitySnapshot } from '@shared/sessionActivity';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { XAgentParentSignal } from '@shared/xagent';
import type { SessionUiState } from '../store/chatStore';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { useXAgentStore } from '../store/xagentStore';
import {
  ACTIVITY_HOOK_SCENARIO,
  ACTIVITY_SCENARIO_IDS,
  RACE_ONLY_HOST_ID,
  activityRace,
  expectedActivityFor,
  fixtureSession,
  projectActivity,
} from '../../../../test/sessionActivityHookFixture';
import {
  getSessionActivityMap,
  getSessionActivitySnapshot,
  useHostRaceSummaries,
  useHostRaceSummary,
  useHostSidechatSummaries,
  useHostSidechatSummary,
  useSessionActivity,
  useSessionActivityMap,
} from './useSessionActivity';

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

function xagentSignals(ids: readonly string[]): Record<string, XAgentParentSignal> {
  const signals: Record<string, XAgentParentSignal> = {};
  for (const id of ids) signals[id] = { activeAt: 1, active: true };
  return signals;
}

function applyFixtureScenario(): void {
  const scenario = ACTIVITY_HOOK_SCENARIO;
  useChatStore.setState({
    sessions: scenario.sessions,
    ui: uiWithBackground(scenario.backgroundIds),
    dispatching: scenario.dispatching,
    sending: scenario.sending,
    undoing: {},
  });
  useXAgentStore.setState({ parentSignals: xagentSignals(scenario.xagentActiveIds) });
  useRaceStore.setState({ races: scenario.races });
}

describe('useSessionActivity（桌面）', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;
  let table: ReadonlyMap<string, SessionActivitySnapshot> = new Map();
  let hookSnapshots = new Map<string, SessionActivitySnapshot>();

  function SingleProbe({ id }: { id: string }): null {
    const snapshot = useSessionActivity(id);
    hookSnapshots.set(id, snapshot);
    return null;
  }

  function TableProbe(): null {
    table = useSessionActivityMap();
    return null;
  }

  async function renderProbes(ids: readonly string[]): Promise<void> {
    await act(async () => {
      root = createRoot(host);
      root.render(
        <>
          {ids.map((id) => (
            <SingleProbe key={id} id={id} />
          ))}
          <TableProbe />
        </>,
      );
    });
  }

  beforeEach(() => {
    useChatStore.setState({
      sessions: [],
      ui: {},
      sidechats: {},
      dispatching: {},
      sending: {},
      undoing: {},
    });
    useXAgentStore.setState({ parentSignals: {} });
    useRaceStore.setState({ races: {} });
    hookSnapshots = new Map();
    table = new Map();
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      root = null;
      await act(async () => r.unmount());
    }
    host.remove();
  });

  it('同夹具逐项比对：运行/等待/打断/后台/投递/sending/starting 与宿主赛马正交裁决', async () => {
    applyFixtureScenario();
    await renderProbes([...ACTIVITY_SCENARIO_IDS, 'unknown-session']);

    for (const id of ACTIVITY_SCENARIO_IDS) {
      const expected = expectedActivityFor('desktop', id);
      expect(expected, `夹具缺少 ${id} 的期望`).toBeDefined();
      const viaHook = hookSnapshots.get(id);
      const viaMap = table.get(id);
      if (id === RACE_ONLY_HOST_ID) {
        expect(
          ACTIVITY_HOOK_SCENARIO.sessions.some((s) => s.id === id),
          '该 id 必须只存在于赛马宿主记录中',
        ).toBe(false);
      }
      expect(viaHook, `${id} 单会话 Hook 未产出快照`).toBeDefined();
      expect(viaMap, `${id} 活跃表缺失（含仅有赛马记录的宿主）`).toBeDefined();
      expect(projectActivity(viaMap!), id).toEqual(expected);
      if (viaHook) expect(projectActivity(viaHook), id).toEqual(expected);
    }

    // 未知 id：Hook 与同步快照返回同一个稳定 idle 常量。
    const idle = getSessionActivitySnapshot('unknown-session');
    expect(hookSnapshots.get('unknown-session')).toBe(idle);
    expect(getSessionActivitySnapshot('unknown-session')).toBe(idle);
    expect(projectActivity(idle).displayPhase).toBe('idle');
    expect(projectActivity(idle).isRunning).toBe(false);
  });

  it('getSessionActivityMap 与 Hook 整表逐项一致（一次索引 + 每会话裁决）', () => {
    applyFixtureScenario();
    const map = getSessionActivityMap();
    for (const id of ACTIVITY_SCENARIO_IDS) {
      expect(map.get(id), `同步整表缺少 ${id}`).toBeDefined();
      expect(projectActivity(map.get(id)!), id).toEqual(expectedActivityFor('desktop', id));
    }
  });

  it('跨宿主隔离：改 B 的状态/后台/赛马不重渲染 A', async () => {
    useChatStore.setState({
      sessions: [fixtureSession('A'), fixtureSession('B')],
      ui: {},
      dispatching: {},
      sending: {},
      undoing: {},
    });
    useRaceStore.setState({
      races: { ra: activityRace({ id: 'ra', host: 'A', stage: 'building', updatedAt: 100 }) },
    });
    let rendersA = 0;
    let rendersB = 0;
    function AProbe(): null {
      useSessionActivity('A');
      useHostRaceSummary('A');
      rendersA += 1;
      return null;
    }
    function BProbe(): null {
      useSessionActivity('B');
      rendersB += 1;
      return null;
    }
    await act(async () => {
      root = createRoot(host);
      root.render(
        <>
          <AProbe />
          <BProbe />
        </>,
      );
    });
    const baseA = rendersA;
    const baseB = rendersB;
    await act(async () => {
      useChatStore.setState({
        sessions: [fixtureSession('A'), fixtureSession('B', { status: 'running' })],
        ui: uiWithBackground(['B']),
      });
    });
    expect(rendersA, 'A 不得因 B 的状态/后台变化重渲染').toBe(baseA);
    expect(rendersB).toBeGreaterThan(baseB);

    const beforeRace = rendersA;
    await act(async () => {
      useRaceStore.setState({
        races: {
          ra: useRaceStore.getState().races.ra!,
          rb: activityRace({ id: 'rb', host: 'B', stage: 'building', updatedAt: 200 }),
        },
      });
    });
    expect(rendersA, 'A 不得因 B 的赛马变化重渲染').toBe(beforeRace);
  });

  it('宿主赛马聚合表覆盖仅赛马宿主，且与活跃表相位一致', () => {
    useRaceStore.setState({
      races: {
        r1: activityRace({ id: 'r1', host: RACE_ONLY_HOST_ID, stage: 'judging', awaitingDecision: true }),
      },
    });
    const snapshot = getSessionActivitySnapshot(RACE_ONLY_HOST_ID);
    expect(snapshot.isAwaiting).toBe(true);
    expect(snapshot.isRunning).toBe(false);
    expect(snapshot.raceActive).toBe(true);
  });

  it('行级签名不含赛马高频字段：activity/elapsedMs/updatedAt/activeAt/seq 不重渲染，latestId 改变才更新', async () => {
    useChatStore.setState({ sessions: [fixtureSession('H')] });
    useRaceStore.setState({
      races: { r1: activityRace({ id: 'r1', host: 'H', stage: 'building', updatedAt: 1000 }) },
    });

    let renders = 0;
    let latestId: string | null = null;
    let isRunning = false;

    function SignatureProbe(): null {
      const activity = useSessionActivity('H');
      const hostSummaries = useHostRaceSummaries();
      renders += 1;
      isRunning = activity.isRunning;
      latestId = hostSummaries.get('H')?.latestId ?? null;
      return null;
    }

    await act(async () => {
      root = createRoot(host);
      root.render(<SignatureProbe />);
    });
    expect(renders).toBe(1);
    expect(latestId).toBe('r1');
    expect(isRunning).toBe(true);

    const first = useRaceStore.getState().races.r1;
    expect(first).toBeDefined();
    const racerA = first!.roleViews.racerA;
    const noisy: RaceViewModel = {
      ...first!,
      head: { ...first!.head, seq: first!.head.seq + 1 },
      stageClock: { ...first!.stageClock, elapsedMs: first!.stageClock.elapsedMs + 500 },
      stageElapsedMs: (first!.stageElapsedMs ?? 0) + 500,
      updatedAt: first!.updatedAt + 1,
      activeAt: (first!.activeAt ?? 0) + 1,
      roleViews: racerA
        ? { ...first!.roleViews, racerA: { ...racerA, activity: '赛马流式活动行已变化' } }
        : first!.roleViews,
    };

    await act(async () => {
      useRaceStore.setState({ races: { r1: noisy } });
    });
    expect(renders, '仅高频字段变化不得重渲染').toBe(1);
    expect(latestId).toBe('r1');
    expect(isRunning).toBe(true);

    // 新增一场更新的终局赛马：latestId 变更必须触发更新。
    await act(async () => {
      useRaceStore.setState({
        races: {
          r1: useRaceStore.getState().races.r1!,
          r2: activityRace({ id: 'r2', host: 'H', stage: 'done', updatedAt: 9999 }),
        },
      });
    });
    expect(renders, 'latestId 变化必须重渲染').toBeGreaterThan(1);
    expect(latestId).toBe('r2');
    expect(isRunning, '旧场仍在跑时不禁用运行位').toBe(true);
  });

  it('聚合挂载中的 sidechat 分支状态并隔离未挂载僵尸分支与高频消息流', async () => {
    useChatStore.setState({
      sessions: [
        fixtureSession('H'),
        fixtureSession('B1', { parentId: 'H', sidechat: true, status: 'running', updatedAt: 100 }),
        fixtureSession('Z1', { parentId: 'H', sidechat: true, status: 'idle', unread: true, updatedAt: 99 }),
      ],
      sidechats: { H: ['B1'] },
      ui: {},
    });

    let renders = 0;
    let phase = '';
    let hasUnread = false;
    let hasRunning = false;

    function SidechatProbe(): null {
      const act = useSessionActivity('H');
      const side = useHostSidechatSummary('H');
      const allSide = useHostSidechatSummaries();
      useSessionActivityMap();
      renders += 1;
      phase = act.displayPhase;
      hasUnread = side.hasUnread;
      hasRunning = Boolean(allSide.get('H')?.hasRunning);
      return null;
    }

    await act(async () => {
      root = createRoot(host);
      root.render(<SidechatProbe />);
    });
    expect(phase).toBe('running');
    expect(hasRunning).toBe(true);
    expect(hasUnread).toBe(false);
    expect(renders).toBe(1);

    // 仅 B1 的 updatedAt / messages 变化不得重渲染行。
    await act(async () => {
      useChatStore.setState({
        sessions: [
          fixtureSession('H'),
          fixtureSession('B1', { parentId: 'H', sidechat: true, status: 'running', updatedAt: 5000 }),
          fixtureSession('Z1', { parentId: 'H', sidechat: true, status: 'idle', unread: true, updatedAt: 99 }),
        ],
      });
    });
    expect(renders).toBe(1);

    // B1 完结未读后：行状态变为 idle + sidechatUnread=true。
    await act(async () => {
      useChatStore.setState({
        sessions: [
          fixtureSession('H'),
          fixtureSession('B1', { parentId: 'H', sidechat: true, status: 'idle', unread: true, updatedAt: 6000 }),
          fixtureSession('Z1', { parentId: 'H', sidechat: true, status: 'idle', unread: true, updatedAt: 99 }),
        ],
      });
    });
    expect(phase).toBe('idle');
    expect(hasUnread).toBe(true);
    expect(hasRunning).toBe(false);
    expect(getSessionActivitySnapshot('H').sidechatUnread).toBe(true);
    expect(getSessionActivityMap().get('H')?.sidechatUnread).toBe(true);
  });
});
