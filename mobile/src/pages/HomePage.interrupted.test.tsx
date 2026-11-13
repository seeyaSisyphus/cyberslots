/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import HomePage from './HomePage';
import type { RemoteRaceGroup, SessionSummary } from '../rpc/protocol';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { __resetInterruptedTasksStateForTest } from '../store/interruptedTasks';

const globalTarget = globalThis as typeof globalThis & { ResizeObserver: unknown };

function makeRace(id: string, overrides: Partial<RemoteRaceGroup> = {}): RemoteRaceGroup {
  return {
    id,
    prompt: `赛马任务-${id}`,
    stage: 'planning',
    repairRound: 0,
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5', effort: 'high' },
      racerB: { engine: 'kimi', modelId: 'k3', effort: 'high' },
    },
    sessions: { racerA: `sa-${id}`, racerB: `sb-${id}` },
    roleViews: {
      racerA: { active: false, finished: false, status: 'idle' },
      racerB: { active: false, finished: false, status: 'idle' },
    },
    artifacts: {},
    finalPlanVersion: 0,
    hasFinalPlan: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    maxRepairRounds: 3,
    interrupted: true,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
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
      raceNoticeDismissed: {},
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

  it('单场可直连恢复赛马：首页赛马条直接露出 [▷ 继续]，点击原地调 resumeRace 且不跳转', async () => {
    const resumeRace = vi.fn().mockResolvedValue(undefined);
    useRemoteStore.setState({
      races: [makeRace('r1')],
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
    useRemoteStore.setState({
      races: [makeRace('r1'), makeRace('r2')],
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
