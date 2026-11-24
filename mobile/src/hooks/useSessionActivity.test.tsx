/**
 * @vitest-environment jsdom
 *
 * 移动端 `useSessionActivity` Hook：
 * 1. 与桌面共用 `test/sessionActivityHookFixture` 同一套场景，逐项比对输出
 *    （唯一平台差异：手机端没有桌面本地 sending，该场景按空闲断言）；
 * 2. 行级签名不得引入赛马 activity/elapsedMs/updatedAt/activeAt/seq —— 这些字段变化
 *    不重渲染，latestId 变化必须更新；
 * 3. 活跃表覆盖只有赛马宿主记录、没有会话摘要的 id；`useMobileHostRaceActiveAt`
 *    只给顶层排序器，按 host 取最近活动时刻。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SessionActivitySnapshot } from '@shared/sessionActivity';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { XAgentParentSignal } from '@shared/xagent';
import type { SessionDigest } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { useMobileXAgentStore } from '../store/xagentRemoteActions';
import {
  ACTIVITY_HOOK_SCENARIO,
  ACTIVITY_SCENARIO_IDS,
  RACE_ONLY_HOST_ID,
  activityRace,
  expectedActivityFor,
  fixtureSession,
  projectActivity,
} from '@test/sessionActivityHookFixture';
import {
  useHostRaceSummaries,
  useHostRaceSummary,
  useMobileHostRaceActiveAt,
  useSessionActivity,
  useSessionActivityMap,
} from './useSessionActivity';

function digestsWithBackground(ids: readonly string[]): Record<string, SessionDigest> {
  const digests: Record<string, SessionDigest> = {};
  for (const id of ids) digests[id] = { id, bg: { alive: 1, pending: 0 } };
  return digests;
}

function xagentSignals(ids: readonly string[]): Record<string, XAgentParentSignal> {
  const signals: Record<string, XAgentParentSignal> = {};
  for (const id of ids) signals[id] = { activeAt: 1, active: true };
  return signals;
}

function applyFixtureScenario(): void {
  const scenario = ACTIVITY_HOOK_SCENARIO;
  useRemoteStore.setState({
    sessions: scenario.sessions,
    dispatching: scenario.dispatching,
    digests: digestsWithBackground(scenario.backgroundIds),
    raceViewModels: scenario.races,
  });
  useMobileXAgentStore.setState({ parentSignals: xagentSignals(scenario.xagentActiveIds) });
}

describe('useSessionActivity（移动端）', () => {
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
    useRemoteStore.setState({
      sessions: [],
      dispatching: {},
      digests: {},
      raceViewModels: {},
    });
    useMobileXAgentStore.setState({ parentSignals: {} });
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

  it('同夹具逐项比对：运行/等待/打断/后台/投递/starting 与宿主赛马正交裁决', async () => {
    applyFixtureScenario();
    await renderProbes(ACTIVITY_SCENARIO_IDS);

    for (const id of ACTIVITY_SCENARIO_IDS) {
      const expected = expectedActivityFor('mobile', id);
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
  });

  it('useMobileHostRaceActiveAt 按宿主取最近活动时刻（仅顶层排序器消费）', async () => {
    const races: Record<string, RaceViewModel<string>> = {
      r1: activityRace({ id: 'r1', host: 'H', stage: 'building', updatedAt: 100, activeAt: 500 }),
      r2: activityRace({ id: 'r2', host: 'H', stage: 'planning', updatedAt: 200, activeAt: 700 }),
      r3: activityRace({ id: 'r3', host: 'G', stage: 'building', updatedAt: 300 }),
    };
    useRemoteStore.setState({ raceViewModels: races });

    let activeAt: ReadonlyMap<string, number> = new Map();
    function ActiveAtProbe(): null {
      activeAt = useMobileHostRaceActiveAt();
      return null;
    }

    await act(async () => {
      root = createRoot(host);
      root.render(<ActiveAtProbe />);
    });
    expect(activeAt.get('H')).toBe(700);
    expect(activeAt.get('G')).toBe(300);
    expect(activeAt.has('missing')).toBe(false);
  });

  it('跨宿主隔离：改 B 的状态/后台/赛马不重渲染 A', async () => {
    useRemoteStore.setState({
      sessions: [fixtureSession('A'), fixtureSession('B')],
      dispatching: {},
      digests: {},
      raceViewModels: { ra: activityRace({ id: 'ra', host: 'A', stage: 'building', updatedAt: 100 }) },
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
      useRemoteStore.setState({
        sessions: [fixtureSession('A'), fixtureSession('B', { status: 'running' })],
        digests: { B: { id: 'B', bg: { alive: 1, pending: 0 } } },
      });
    });
    expect(rendersA, 'A 不得因 B 的状态/后台变化重渲染').toBe(baseA);
    expect(rendersB).toBeGreaterThan(baseB);

    const beforeRace = rendersA;
    await act(async () => {
      useRemoteStore.setState({
        raceViewModels: {
          ra: useRemoteStore.getState().raceViewModels.ra!,
          rb: activityRace({ id: 'rb', host: 'B', stage: 'building', updatedAt: 200 }),
        },
      });
    });
    expect(rendersA, 'A 不得因 B 的赛马变化重渲染').toBe(beforeRace);
  });

  it('行级签名不含赛马高频字段：activity/elapsedMs/updatedAt/activeAt/seq 不重渲染，latestId 改变才更新', async () => {
    useRemoteStore.setState({
      sessions: [fixtureSession('H')],
      raceViewModels: {
        r1: activityRace({ id: 'r1', host: 'H', stage: 'building', updatedAt: 1000 }),
      },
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

    const first = useRemoteStore.getState().raceViewModels.r1;
    expect(first).toBeDefined();
    const racerA = first!.roleViews.racerA;
    const noisy: RaceViewModel<string> = {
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
      useRemoteStore.setState({ raceViewModels: { r1: noisy } });
    });
    expect(renders, '仅高频字段变化不得重渲染').toBe(1);
    expect(latestId).toBe('r1');
    expect(isRunning).toBe(true);

    await act(async () => {
      useRemoteStore.setState({
        raceViewModels: {
          r1: useRemoteStore.getState().raceViewModels.r1!,
          r2: activityRace({ id: 'r2', host: 'H', stage: 'done', updatedAt: 9999 }),
        },
      });
    });
    expect(renders, 'latestId 变化必须重渲染').toBeGreaterThan(1);
    expect(latestId).toBe('r2');
    expect(isRunning, '旧场仍在跑时不禁用运行位').toBe(true);
  });
});
