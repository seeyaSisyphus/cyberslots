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
  getSessionActivitySnapshot,
  useHostRaceSummaries,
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
});
