/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import HomePage from './HomePage';
import type { SessionSummary } from '../rpc/protocol';
import type { RaceViewModel } from '@shared/raceViewModel';
import { makeTestRaceViewModel, type TestRaceGroupOverrides } from '@test/raceViewModelFixture';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { __resetInterruptedTasksStateForTest } from '../store/interruptedTasks';

const globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown };

function makeRace(id: string, overrides: TestRaceGroupOverrides = {}): RaceViewModel<string> {
  return makeTestRaceViewModel(
    {
      id,
      prompt: `赛马任务-${id}`,
      stage: 'planning',
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
        racerB: { engine: 'kimi', modelId: 'k3', effort: 'high' },
      },
      sessions: { racerA: `sa-${id}`, racerB: `sb-${id}` },
      interrupted: true,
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

describe('HomePage · 赛马直连恢复与中断会话可见性', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    __resetInterruptedTasksStateForTest();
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
      cronRuns: [],
      races: [],
      raceViewModels: {},
      raceNoticeDismissed: {},
      digests: {},
      dispatching: {},
      sessionsLoaded: true,
      racesLoaded: true,
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshRaces: vi.fn().mockResolvedValue(undefined),
      refreshAll: vi.fn().mockResolvedValue(true),
      refreshDigests: vi.fn().mockResolvedValue(undefined),
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    __resetInterruptedTasksStateForTest();
    location.hash = '';
    vi.restoreAllMocks();
  });

  it('活跃筛选（isSessionActive）保留 interrupted 会话，不被默认限额隐藏', () => {
    const oldTs = 100;
    const filler = Array.from({ length: 8 }, (_, idx) => ({
      id: `idle-${idx}`,
      title: `普通会话-${idx}`,
      engine: 'codex',
      status: 'idle',
      cwd: '/repo',
      updatedAt: oldTs + 1000 + idx,
      createdAt: oldTs,
      chatMode: 'work',
      modelId: 'm',
      permissionMode: 'auto',
      planMode: false,
      pinned: false,
    })) as SessionSummary[];
    const interruptedOlder = {
      id: 'old-int',
      title: '老的被重启打断会话',
      engine: 'kimi',
      status: 'idle',
      interrupted: { at: oldTs },
      cwd: '/repo',
      updatedAt: oldTs,
      createdAt: oldTs,
      chatMode: 'work',
      modelId: 'm',
      permissionMode: 'auto',
      planMode: false,
      pinned: false,
    } as SessionSummary;

    useRemoteStore.setState({ sessions: [...filler, interruptedOlder] });
    act(() => root.render(<HomePage />));

    expect(host.textContent).toContain('老的被重启打断会话');
  });

  const fillers = (): SessionSummary[] =>
    Array.from({ length: 8 }, (_, idx) => ({
      id: `filler-${idx}`,
      title: `普通会话-${idx}`,
      engine: 'codex',
      status: 'idle',
      cwd: '/repo',
      updatedAt: 10_000 + idx,
      createdAt: 1,
      chatMode: 'work',
      modelId: 'm',
      permissionMode: 'auto',
      planMode: false,
      pinned: false,
    })) as SessionSummary[];

  it('starting 安静态不豁免默认限额（不误判活跃）', () => {
    const old: SessionSummary = { ...fillers()[0]!, id: 'old-starting', title: '老的启动中会话', status: 'starting', updatedAt: 100 };
    useRemoteStore.setState({ sessions: [...fillers(), old] });
    act(() => root.render(<HomePage />));
    expect(host.textContent).not.toContain('老的启动中会话');
  });

  it('error 不豁免（即使叠了 running 赛马，本体 error 仍非活跃）', () => {
    // 默认 sortKey='status' 下 error 排在 idle 前（SESSION_STATUS_RANK）；用同梯队更新的 error 会话占位以验证限额截断。
    const errorFillers = fillers().map((s) => ({ ...s, status: 'error' as const }));
    const old: SessionSummary = { ...fillers()[0]!, id: 'old-error', title: '老的报错会话', status: 'error', updatedAt: 100 };
    const race = makeRace('r-err', { parentSessionId: 'old-error', interrupted: false });
    useRemoteStore.setState({
      sessions: [...errorFillers, old],
      raceViewModels: { [race.id]: race },
    });
    act(() => root.render(<HomePage />));
    expect(host.textContent).not.toContain('老的报错会话');
  });

  it('starting + 真实后台工作豁免默认限额（共享裁决 isRunning）', () => {
    const old: SessionSummary = { ...fillers()[0]!, id: 'old-starting-bg', title: '老的启动后台会话', status: 'starting', updatedAt: 100 };
    useRemoteStore.setState({
      sessions: [...fillers(), old],
      digests: { 'old-starting-bg': { id: 'old-starting-bg', bg: { alive: 1, pending: 0 } } },
    });
    act(() => root.render(<HomePage />));
    expect(host.textContent).toContain('老的启动后台会话');
  });

  it('单场可直连恢复赛马：首页赛马条直接露出 [▷ 继续]，点击原地调 resumeRace 且不跳转', async () => {
    const resumeRace = vi.fn().mockResolvedValue(undefined);
    const r1 = makeRace('r1');
    useRemoteStore.setState({
      raceViewModels: { [r1.id]: r1 },
      resumeRace: resumeRace as never,
    });
    act(() => root.render(<HomePage />));

    const resumeBtn = Array.from(host.querySelectorAll('button')).find((b) => b.textContent?.trim() === '继续');
    expect(resumeBtn).toBeDefined();
    await act(async () => {
      resumeBtn?.click();
      await Promise.resolve();
    });
    expect(resumeRace).toHaveBeenCalledWith('r1');
    expect(location.hash).not.toBe('#race/r1');
  });

  it('多场赛马存在可直连恢复项：头部露出 [全部恢复 (N)] 并支持并行原地恢复', async () => {
    const resumeRace = vi.fn().mockResolvedValue(undefined);
    const r1 = makeRace('r1');
    const r2 = makeRace('r2');
    useRemoteStore.setState({
      raceViewModels: { [r1.id]: r1, [r2.id]: r2 },
      resumeRace: resumeRace as never,
    });
    act(() => root.render(<HomePage />));

    const batchBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('全部恢复 (2)'),
    );
    expect(batchBtn).toBeDefined();
    await act(async () => {
      batchBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resumeRace).toHaveBeenCalledWith('r1');
    expect(resumeRace).toHaveBeenCalledWith('r2');
    expect(location.hash).toBe('');
  });
});
