/**
 * @vitest-environment jsdom
 *
 * 回归（2026-09-29 用户报障）：赛马宿主会话未按「进行中优先/最近更新」排到前面，
 * 中间还隔着若干已完成对话。
 *
 * 根因：赛马回合发生在角色会话里，而角色会话不进手机端 session.list
 * （`isRemoteVisible` 一律滤掉）—— 家族时间戳冒泡缺「角色 -> 宿主」这条边，
 * 宿主只能按自身旧 updatedAt 排序。
 *
 * 验收口径（用户视角）：宿主自身时间旧、名下赛马在跑 → 必须排在更新的普通
 * 已完成会话之前（默认「最近更新」与「进行中优先」两种排序键下都成立）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as RpcClientModule from '../rpc/client';

Object.assign(globalThis, {
  ResizeObserver: class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  },
});

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal(), {
    call: async (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') return [];
      if (method === 'project.list') return [];
      if (method === 'workspace.list') return [];
      if (method === 'worktree.pendingSummary') return {};
      return {};
    },
  }),
);

import HomePage from './HomePage';
import { useRemoteStore } from '../store/remoteStore';
import { resetMobileUiPreferencesForTest } from '../store/uiPreferenceStore';
import { useI18nStore } from '../i18n';
import type { SessionSummary } from '../rpc/protocol';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel, type TestRaceGroupOverrides } from '@test/raceViewModelFixture';

function mk(id: string, title: string, updatedAt: number, status: SessionSummary['status'] = 'idle'): SessionSummary {
  return {
    id,
    engine: 'kimi',
    title,
    cwd: 'D:/repo/cyberslots',
    status,
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt,
  } as SessionSummary;
}

/** 宿主自身 1000（很旧），角色会话跑到 9000（activeAt）—— 修复前宿主沉底。 */
function makeRace(overrides: TestRaceGroupOverrides = {}): RaceViewModel<string> {
  return makeTestRaceViewModel(
    {
      id: 'race-sort-1',
      prompt: '重构排序模块',
      stage: 'building',
      roles: { racerA: { engine: 'codex' }, racerB: { engine: 'kimi' }, judge: { engine: 'codex' }, builder: { engine: 'codex' } },
      sessions: { racerA: 'sA', builder: 'sB' },
      parentSessionId: 'H',
      createdAt: 900,
      updatedAt: 1000,
      ...overrides,
    },
    { activeAt: 9000 },
    { includeBodies: false },
  );
}

const HOST = mk('H', '赛马宿主对话', 1000);
const DONE = mk('F', '普通已完成对话', 5000);

describe('HomePage · 赛马宿主排序（进行中优先 / 更新时间）', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  /** 行序号：会话卡在 DOM 中的先后顺序即列表顺序。 */
  const rowIndexOf = (title: string): number => {
    const cards = Array.from(host.querySelectorAll<HTMLElement>('div.select-none.relative'));
    return cards.findIndex((el) => (el.textContent ?? '').includes(title));
  };

  const renderHome = async (): Promise<void> => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<HomePage />);
    });
  };

  beforeEach(() => {
    resetMobileUiPreferencesForTest();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'ready',
      sessions: [DONE, HOST],
      archivedSessions: [],
      approvals: [],
      notifications: [],
      crons: [],
      races: [],
      raceViewModels: { 'race-sort-1': makeRace() },
      racesLoaded: true,
      toast: null,
      sessionsLoaded: true,
      pendingMergeOnly: false,
      pendingMerge: null,
      refreshAll: vi.fn().mockResolvedValue(true),
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshArchivedSessions: vi.fn().mockResolvedValue(undefined),
      refreshRaces: vi.fn().mockResolvedValue(undefined),
    });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    resetMobileUiPreferencesForTest();
    vi.restoreAllMocks();
  });

  it('默认「进行中优先」：宿主自身 idle 但赛马在跑 → 进 running 梯队，胜过更旧的普通 running 会话', async () => {
    // 对照组：普通 running 会话（家族时间 3000）比赛马宿主（家族时间 9000）旧。
    // 默认即「进行中优先」，两者都进 running 梯队 → 宿主靠家族时间居首；
    // 若赛马信号不接管梯队，宿主落 idle 梯队会被普通 running 会话反超（本用例的判别点）。
    const plainRunning = mk('R2', '普通在跑对话', 3000, 'running');
    useRemoteStore.setState({ sessions: [DONE, HOST, plainRunning] });
    await renderHome();
    expect(rowIndexOf('赛马宿主对话')).toBeLessThan(rowIndexOf('普通在跑对话'));
    expect(rowIndexOf('赛马宿主对话')).toBeLessThan(rowIndexOf('普通已完成对话'));
  });

  it('切换「更新时间」：赛马在跑的宿主（自身旧）按合成家族时间排在更新的已完成对话之前', async () => {
    localStorage.setItem('cs.mobile.home.sort', 'updated');
    await renderHome();
    expect(rowIndexOf('赛马宿主对话')).toBeGreaterThanOrEqual(0);
    expect(rowIndexOf('普通已完成对话')).toBeGreaterThanOrEqual(0);
    expect(rowIndexOf('赛马宿主对话')).toBeLessThan(rowIndexOf('普通已完成对话'));
  });

  it('对照：无赛马信号的同场景，宿主按自身旧时间排在已完成对话之后（修复只补家族边）', async () => {
    await act(async () => {
      useRemoteStore.setState({ races: [], raceViewModels: {} });
    });
    await renderHome();
    expect(rowIndexOf('普通已完成对话')).toBeLessThan(rowIndexOf('赛马宿主对话'));
  });
});
