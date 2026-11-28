// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BackgroundTaskSnapshot } from '@shared/backgroundTask';
import type { SessionMeta } from '@shared/types';
import type { XAgentTaskPublicView } from '@shared/xagent';
import { useChatStore } from '../store/chatStore';
import { clearXAgentAskReturn, initXAgentSubscriptions, useXAgentStore } from '../store/xagentStore';
import { useBackgroundRunningIds } from '../hooks/useBackgroundRunningIds';
import { useXAgentComposerPresence } from '../hooks/useXAgentComposerPresence';
import BackgroundRail, { useBackgroundRailData } from './BackgroundRail';

function RailHarness({ sessionId }: { sessionId: string }): React.ReactElement | null {
  const data = useBackgroundRailData(sessionId);
  return data ? <BackgroundRail sessionId={sessionId} data={data} /> : null;
}

if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

const SESSION_ID = 'sess-xagent-1';

function makeMeta(id = SESSION_ID): SessionMeta {
  return {
    id,
    title: 'XAgent Host',
    engine: 'codex',
    modelId: 'gpt-5',
    createdAt: 1000,
    updatedAt: 1000,
    status: 'idle',
  } as SessionMeta;
}

function makeTaskView(id: string, status: XAgentTaskPublicView['status'] = 'completed'): XAgentTaskPublicView {
  return {
    taskId: id,
    parentSessionId: SESSION_ID,
    engine: 'claude',
    access: 'shared',
    status,
    startedAt: 1000,
    updatedAt: 2000,
    elapsedMs: 1000,
  };
}

let roots: Array<{ root: Root; el: HTMLElement }> = [];
let prevCyberslots: unknown;

function mount(ui: React.ReactElement): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push({ root, el });
  act(() => {
    root.render(ui);
  });
  return el;
}

function seedChatUi(snapshot?: BackgroundTaskSnapshot): void {
  useChatStore.setState((s) => ({
    sessions: [makeMeta()],
    ui: {
      ...s.ui,
      [SESSION_ID]: {
        messages: [],
        backgroundTasks: snapshot,
        backgroundRailDismissed: undefined,
      } as never,
    },
  }));
}

beforeEach(() => {
  prevCyberslots = (window as { cyberslots?: unknown }).cyberslots;
  useXAgentStore.setState({ askReturn: {}, parentSignals: {} });
  seedChatUi();
});

afterEach(() => {
  for (const { root, el } of roots) {
    act(() => {
      root.unmount();
    });
    el.remove();
  }
  roots = [];
  useXAgentStore.setState({ askReturn: {}, parentSignals: {} });
  if (prevCyberslots === undefined) {
    delete (window as { cyberslots?: unknown }).cyberslots;
  } else {
    (window as { cyberslots?: unknown }).cyberslots = prevCyberslots;
  }
  vi.useRealTimers();
});

describe('BackgroundRail XAgent integration + xagentStore + useXAgentComposerPresence', () => {
  it('renders ask-return action without chevron when only pending return exists and dispatches on click', async () => {
    const dispatchSpy = vi.fn().mockResolvedValue({ dispatched: true, count: 2 });
    (window as { cyberslots?: unknown }).cyberslots = {
      xagentReturnDispatch: dispatchSpy,
    };

    act(() => {
      useXAgentStore.getState().setAskReturn(SESSION_ID, [
        makeTaskView('t-1', 'completed'),
        makeTaskView('t-2', 'failed'),
      ]);
    });

    const el = mount(<RailHarness sessionId={SESSION_ID} />);
    const btn = el.querySelector<HTMLButtonElement>('[data-xagent-return-btn]');
    expect(btn).not.toBeNull();
    expect(el.querySelector('[data-rail-chevron]')).toBeNull();

    await act(async () => {
      btn!.click();
      await Promise.resolve();
    });

    expect(dispatchSpy).toHaveBeenCalledWith(SESSION_ID);
    expect(useXAgentStore.getState().askReturn[SESSION_ID]).toBeUndefined();
    expect(el.querySelector('[data-xagent-return-btn]')).toBeNull();
  });

  it('does not render a cancel button on subagent rows and still expands error hint', () => {
    seedChatUi({
      sessionId: SESSION_ID,
      revision: 1,
      structuralRevision: 1,
      generation: 1,
      activeCount: 1,
      updatedAt: Date.now(),
      tasks: [
        {
          id: 'xagent:task-run-1',
          kind: 'subagent',
          engine: 'codex',
          owner: 'host',
          cancellable: true,
          status: 'running',
          tracking: 'live',
          source: 'derived',
          title: 'claude: inspect logs',
          startedAt: Date.now() - 1000,
          updatedAt: Date.now(),
        },
        {
          id: 'xagent:task-err-2',
          kind: 'subagent',
          engine: 'codex',
          owner: 'host',
          cancellable: false,
          status: 'failed',
          tracking: 'live',
          source: 'derived',
          title: 'kimi: analyze trace',
          error: 'child crashed with exit 1',
          startedAt: Date.now() - 2000,
          updatedAt: Date.now(),
        },
      ],
    });

    const el = mount(<RailHarness sessionId={SESSION_ID} />);
    const headerBtn = el.querySelector<HTMLButtonElement>('[data-rail-chevron]')?.closest('button');
    expect(headerBtn).not.toBeNull();

    act(() => {
      headerBtn!.click();
    });

    expect(el.querySelector('[data-xagent-cancel]')).toBeNull();

    // Clicking the failed task row reveals its inline error hint
    const rowButtons = [...el.querySelectorAll<HTMLButtonElement>('[data-rail-lead]')].map((n) => n.closest('button'));
    const errRow = rowButtons.find((b) => b?.textContent?.includes('kimi: analyze trace'));
    expect(errRow).toBeTruthy();
    act(() => {
      errRow!.click();
    });
    expect(el.textContent).toContain('child crashed with exit 1');
  });

  it('syncs askReturn via subscriptions and clears when terminal tasks are purged or prompt sent', () => {
    let askCb: ((p: { parentSessionId: string; tasks: XAgentTaskPublicView[] }) => void) | undefined;
    let tasksCb: ((p: { parentSessionId: string; tasks: XAgentTaskPublicView[] }) => void) | undefined;
    const unsubAsk = vi.fn();
    const unsubTasks = vi.fn();
    (window as { cyberslots?: unknown }).cyberslots = {
      onXAgentAskReturnReady: (cb: typeof askCb) => {
        askCb = cb;
        return unsubAsk;
      },
      onXAgentTasksChanged: (cb: typeof tasksCb) => {
        tasksCb = cb;
        return unsubTasks;
      },
    };

    const unsub = initXAgentSubscriptions();
    askCb?.({ parentSessionId: SESSION_ID, tasks: [makeTaskView('t-1', 'completed')] });
    expect(useXAgentStore.getState().askReturn[SESSION_ID]).toHaveLength(1);

    // Still has terminal task -> keep askReturn
    tasksCb?.({
      parentSessionId: SESSION_ID,
      tasks: [makeTaskView('t-1', 'completed'), makeTaskView('t-2', 'running')],
    });
    expect(useXAgentStore.getState().askReturn[SESSION_ID]).toHaveLength(1);

    // No terminal tasks remain -> clear askReturn
    tasksCb?.({
      parentSessionId: SESSION_ID,
      tasks: [makeTaskView('t-2', 'running')],
    });
    expect(useXAgentStore.getState().askReturn[SESSION_ID]).toBeUndefined();

    // Prompt sent -> clears askReturn
    askCb?.({ parentSessionId: SESSION_ID, tasks: [makeTaskView('t-3', 'completed')] });
    clearXAgentAskReturn(SESSION_ID);
    expect(useXAgentStore.getState().askReturn[SESSION_ID]).toBeUndefined();

    unsub();
    expect(unsubAsk).toHaveBeenCalledTimes(1);
    expect(unsubTasks).toHaveBeenCalledTimes(1);
  });

  it('recovers degraded askReturn banner after reload via parentSignals.askReturnPending even in always mode, and clears on empty push', async () => {
    let askCb: ((p: { parentSessionId: string; tasks: XAgentTaskPublicView[] }) => void) | undefined;
    const tasksSpy = vi.fn().mockResolvedValue([makeTaskView('t-capped', 'completed')]);
    (window as { cyberslots?: unknown }).cyberslots = {
      onXAgentAskReturnReady: (cb: typeof askCb) => {
        askCb = cb;
        return () => undefined;
      },
      onXAgentTasksChanged: () => () => undefined,
      xagentParentSignals: vi.fn().mockResolvedValue({
        [SESSION_ID]: { activeAt: 2000, active: false, askReturnPending: true },
      }),
      xagentTasks: tasksSpy,
    };

    const unsub = initXAgentSubscriptions(
      () => ({
        activeSessionId: SESSION_ID,
        settings: { xagent: { defaultReturnMode: 'always' } },
      }),
      () => () => undefined,
    );
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(tasksSpy).toHaveBeenCalledWith(SESSION_ID);
    expect(useXAgentStore.getState().askReturn[SESSION_ID]?.map((t) => t.taskId)).toEqual(['t-capped']);
    expect(useXAgentStore.getState().parentSignals[SESSION_ID]?.askReturnPending).toBe(true);

    // Main process authoritative empty push on new user turn clears both banner and askReturnPending flag
    askCb?.({ parentSessionId: SESSION_ID, tasks: [] });
    expect(useXAgentStore.getState().askReturn[SESSION_ID]).toBeUndefined();
    expect(useXAgentStore.getState().parentSignals[SESSION_ID]?.askReturnPending).toBeUndefined();

    unsub();
  });

  it('prevents stale xagentParentSignals or in-flight xagentTasks from resurrecting askReturn after empty push or clearAskReturn', async () => {
    let askCb: ((p: { parentSessionId: string; tasks: XAgentTaskPublicView[] }) => void) | undefined;
    let resolveSignals!: (val: Record<string, { activeAt: number; active: boolean; askReturnPending?: boolean }>) => void;
    let resolveTasks!: (val: XAgentTaskPublicView[]) => void;
    const tasksSpy = vi.fn(
      () =>
        new Promise<XAgentTaskPublicView[]>((resolve) => {
          resolveTasks = resolve;
        }),
    );
    (window as { cyberslots?: unknown }).cyberslots = {
      onXAgentAskReturnReady: (cb: typeof askCb) => {
        askCb = cb;
        return () => undefined;
      },
      onXAgentTasksChanged: () => () => undefined,
      xagentParentSignals: () =>
        new Promise((resolve) => {
          resolveSignals = resolve;
        }),
      xagentTasks: tasksSpy,
    };

    const unsub = initXAgentSubscriptions(
      () => ({
        activeSessionId: SESSION_ID,
        settings: { xagent: { defaultReturnMode: 'always' } },
      }),
      () => () => undefined,
    );

    // 1) Startup xagentParentSignals() 仍在途时收到权威空 askReturnReady -> 随后旧 signals 回包不得写回 askReturnPending 或触发水合
    askCb?.({ parentSessionId: SESSION_ID, tasks: [] });
    resolveSignals({
      [SESSION_ID]: { activeAt: 3000, active: false, askReturnPending: true },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(useXAgentStore.getState().parentSignals[SESSION_ID]).toEqual({ activeAt: 3000, active: false });
    expect(tasksSpy).not.toHaveBeenCalled();
    expect(useXAgentStore.getState().askReturn[SESSION_ID]).toBeUndefined();

    // 2) hydrateAskReturn(sid, true) 在途等待 xagentTasks 期间用户触发 clearAskReturn -> 旧回包必须被 hydrateSeq 丢弃
    const pendingHydrate = useXAgentStore.getState().hydrateAskReturn(SESSION_ID, true);
    clearXAgentAskReturn(SESSION_ID);
    resolveTasks([makeTaskView('t-stale', 'completed')]);
    await pendingHydrate;
    expect(useXAgentStore.getState().askReturn[SESSION_ID]).toBeUndefined();

    unsub();

    // 3) P2-1: startup xagentParentSignals() 在途期间先 askReturnReady([t1]) 再 tasksChanged([已回传])，
    //    或用户主动 clearXAgentAskReturn(sid)，旧 signals 回包均不得把 askReturnPending 覆写回 true
    let askCb2: ((p: { parentSessionId: string; tasks: XAgentTaskPublicView[] }) => void) | undefined;
    let tasksCb2: ((p: { parentSessionId: string; tasks: XAgentTaskPublicView[] }) => void) | undefined;
    let resolveSignals2!: (val: Record<string, { activeAt: number; active: boolean; askReturnPending?: boolean }>) => void;
    const tasksSpy2 = vi.fn().mockResolvedValue([makeTaskView('t-resurrect', 'completed')]);
    (window as { cyberslots?: unknown }).cyberslots = {
      onXAgentAskReturnReady: (cb: typeof askCb2) => {
        askCb2 = cb;
        return () => undefined;
      },
      onXAgentTasksChanged: (cb: typeof tasksCb2) => {
        tasksCb2 = cb;
        return () => undefined;
      },
      xagentParentSignals: () =>
        new Promise((resolve) => {
          resolveSignals2 = resolve;
        }),
      xagentTasks: tasksSpy2,
    };

    const SID_B = 'sess-cleared-local';
    const unsub2 = initXAgentSubscriptions(
      () => ({
        activeSessionId: SID_B,
        settings: { xagent: { defaultReturnMode: 'always' } },
      }),
      () => () => undefined,
    );
    // SESSION_ID: askReady([t1]) -> tasksChanged([returned])
    askCb2?.({ parentSessionId: SESSION_ID, tasks: [makeTaskView('t-1', 'completed')] });
    tasksCb2?.({
      parentSessionId: SESSION_ID,
      tasks: [{ ...makeTaskView('t-1', 'completed'), returnedToParent: true }],
    });
    // SID_B: 用户主动 clearXAgentAskReturn
    clearXAgentAskReturn(SID_B);

    resolveSignals2({
      [SESSION_ID]: { activeAt: 4000, active: false, askReturnPending: true },
      [SID_B]: { activeAt: 5000, active: false, askReturnPending: true },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(useXAgentStore.getState().parentSignals[SESSION_ID]?.askReturnPending).toBeUndefined();
    expect(useXAgentStore.getState().parentSignals[SID_B]).toEqual({ activeAt: 5000, active: false });
    expect(tasksSpy2).not.toHaveBeenCalled();

    unsub2();
  });

  it('P1-3 & P2-2：ask 消隐后切会话/重载不复活横幅、切回 ask 补拉恢复，且启动 signals 在途遇并行子任务推送不丢 askReturnPending', async () => {
    let askCb: ((p: { parentSessionId: string; tasks: XAgentTaskPublicView[] }) => void) | undefined;
    let tasksCb: ((p: { parentSessionId: string; tasks: XAgentTaskPublicView[] }) => void) | undefined;
    let storeListener: ((s: { activeSessionId: string | null; settings: { xagent?: { defaultReturnMode?: string } | null } | null }) => void) | undefined;
    let currentState = {
      activeSessionId: SESSION_ID as string | null,
      settings: { xagent: { defaultReturnMode: 'ask' } },
    };
    let resolveSignals!: (val: Record<string, { activeAt: number; active: boolean; askReturnPending?: boolean }>) => void;
    const signalsSpy = vi.fn(
      () =>
        new Promise<Record<string, { activeAt: number; active: boolean; askReturnPending?: boolean }>>((resolve) => {
          resolveSignals = resolve;
        }),
    );
    const tasksSpy = vi.fn().mockResolvedValue([makeTaskView('t-dismissed', 'completed')]);
    (window as { cyberslots?: unknown }).cyberslots = {
      onXAgentAskReturnReady: (cb: typeof askCb) => {
        askCb = cb;
        return () => undefined;
      },
      onXAgentTasksChanged: (cb: typeof tasksCb) => {
        tasksCb = cb;
        return () => undefined;
      },
      xagentParentSignals: signalsSpy,
      xagentTasks: tasksSpy,
    };

    const unsub = initXAgentSubscriptions(
      () => currentState,
      (listener) => {
        storeListener = listener;
        return () => undefined;
      },
    );

    // 1) P1-3：重载启动时主进程已因新回合消隐（askReturnPending=undefined），即使 mode='ask' 也不得水合复活横幅
    resolveSignals({ [SESSION_ID]: { activeAt: 2000, active: false } });
    await Promise.resolve();
    await Promise.resolve();
    expect(tasksSpy).not.toHaveBeenCalled();
    expect(useXAgentStore.getState().askReturn[SESSION_ID]).toBeUndefined();

    // 切到会话 B 再切回 A：仍不得因 mode='ask' 复活已消隐横幅
    currentState = { activeSessionId: 'sess-other', settings: { xagent: { defaultReturnMode: 'ask' } } };
    storeListener?.(currentState);
    currentState = { activeSessionId: SESSION_ID, settings: { xagent: { defaultReturnMode: 'ask' } } };
    storeListener?.(currentState);
    await Promise.resolve();
    expect(tasksSpy).not.toHaveBeenCalled();
    expect(useXAgentStore.getState().askReturn[SESSION_ID]).toBeUndefined();

    // 切到 off 再切回 ask：触发一次 xagentParentSignals 对账，若服务端返回 askReturnPending=true 则恢复横幅
    currentState = { activeSessionId: SESSION_ID, settings: { xagent: { defaultReturnMode: 'off' } } };
    storeListener?.(currentState);
    currentState = { activeSessionId: SESSION_ID, settings: { xagent: { defaultReturnMode: 'ask' } } };
    storeListener?.(currentState);
    resolveSignals({ [SESSION_ID]: { activeAt: 2500, active: false, askReturnPending: true } });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(tasksSpy).toHaveBeenCalledWith(SESSION_ID);
    expect(useXAgentStore.getState().askReturn[SESSION_ID]?.map((t) => t.taskId)).toEqual(['t-dismissed']);

    // 收到空 askReturnReady 再次消隐后，切会话不复活
    tasksSpy.mockClear();
    askCb?.({ parentSessionId: SESSION_ID, tasks: [] });
    expect(useXAgentStore.getState().askReturn[SESSION_ID]).toBeUndefined();
    currentState = { activeSessionId: 'sess-other', settings: { xagent: { defaultReturnMode: 'ask' } } };
    storeListener?.(currentState);
    currentState = { activeSessionId: SESSION_ID, settings: { xagent: { defaultReturnMode: 'ask' } } };
    storeListener?.(currentState);
    expect(tasksSpy).not.toHaveBeenCalled();

    unsub();

    // 2) P2-2：always 降级态重载，xagentParentSignals() 在途期间同会话并行子任务 t-run 推送 onXAgentTasksChanged，
    //    不得抹掉权威快照里的 askReturnPending=true
    useXAgentStore.setState({ askReturn: {}, parentSignals: {} });
    tasksSpy.mockClear();
    currentState = { activeSessionId: SESSION_ID, settings: { xagent: { defaultReturnMode: 'always' } } };
    const unsub2 = initXAgentSubscriptions(
      () => currentState,
      () => () => undefined,
    );
    tasksCb?.({
      parentSessionId: SESSION_ID,
      tasks: [makeTaskView('t-dismissed', 'completed'), makeTaskView('t-run', 'running')],
    });
    resolveSignals({ [SESSION_ID]: { activeAt: 3000, active: true, askReturnPending: true } });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(useXAgentStore.getState().parentSignals[SESSION_ID]?.askReturnPending).toBe(true);
    expect(tasksSpy).toHaveBeenCalledWith(SESSION_ID);
    expect(useXAgentStore.getState().askReturn[SESSION_ID]?.map((t) => t.taskId)).toEqual(['t-dismissed']);

    unsub2();
  });

  it('throttles active composer presence heartbeats and sends false on clear/unmount', () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const presenceSpy = vi.fn();
    (window as { cyberslots?: unknown }).cyberslots = {
      xagentComposerPresence: presenceSpy,
    };

    function Probe({
      sid,
      text,
      hasDraft,
      archived,
    }: {
      sid: string;
      text: string;
      hasDraft: boolean;
      archived: boolean;
    }): null {
      useXAgentComposerPresence(sid, text, hasDraft, archived);
      return null;
    }

    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    roots.push({ root, el });

    act(() => {
      root.render(<Probe sid={SESSION_ID} text="h" hasDraft archived={false} />);
    });
    expect(presenceSpy).toHaveBeenCalledWith(SESSION_ID, true);

    // Within 4s throttle -> no extra IPC
    vi.advanceTimersByTime(1000);
    act(() => {
      root.render(<Probe sid={SESSION_ID} text="he" hasDraft archived={false} />);
    });
    expect(presenceSpy).toHaveBeenCalledTimes(1);

    // After 4s throttle -> heartbeat refreshes
    vi.advanceTimersByTime(4000);
    act(() => {
      root.render(<Probe sid={SESSION_ID} text="hel" hasDraft archived={false} />);
    });
    expect(presenceSpy).toHaveBeenCalledTimes(2);
    expect(presenceSpy).toHaveBeenLastCalledWith(SESSION_ID, true);

    // Draft cleared -> false once
    act(() => {
      root.render(<Probe sid={SESSION_ID} text="" hasDraft={false} archived={false} />);
    });
    expect(presenceSpy).toHaveBeenCalledTimes(3);
    expect(presenceSpy).toHaveBeenLastCalledWith(SESSION_ID, false);

    // Active again then unmount -> false on unmount
    vi.advanceTimersByTime(5000);
    act(() => {
      root.render(<Probe sid={SESSION_ID} text="x" hasDraft archived={false} />);
    });
    expect(presenceSpy).toHaveBeenCalledTimes(4);
    act(() => {
      root.unmount();
    });
    roots = [];
    el.remove();
    expect(presenceSpy).toHaveBeenLastCalledWith(SESSION_ID, false);
  });

  it('hydrates and updates parentSignals cleanly and combines XAgent + backgroundTasks in useBackgroundRunningIds', async () => {
    let tasksCb: ((p: { parentSessionId: string; tasks: XAgentTaskPublicView[] }) => void) | undefined;
    (window as { cyberslots?: unknown }).cyberslots = {
      onXAgentAskReturnReady: () => () => {},
      onXAgentTasksChanged: (cb: typeof tasksCb) => {
        tasksCb = cb;
        return () => {};
      },
      xagentParentSignals: async () => ({
        [SESSION_ID]: { activeAt: 3200, active: false },
      }),
    };

    let latestRunning: ReadonlySet<string> = new Set();
    function RunningProbe(): null {
      latestRunning = useBackgroundRunningIds();
      return null;
    }

    const unsub = initXAgentSubscriptions();
    mount(<RunningProbe />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(useXAgentStore.getState().parentSignals[SESSION_ID]).toEqual({ activeAt: 3200, active: false });
    expect(latestRunning.has(SESSION_ID)).toBe(false);

    // always/off 模式下（askReturn 为空），onXAgentTasksChanged 仍更新 parentSignals 与 bgRunning
    act(() => {
      tasksCb?.({
        parentSessionId: SESSION_ID,
        tasks: [{ ...makeTaskView('t-live', 'running'), startedAt: 4000, updatedAt: 4500 }],
      });
    });
    expect(useXAgentStore.getState().parentSignals[SESSION_ID]).toEqual({ activeAt: 4500, active: true });
    expect(latestRunning.has(SESSION_ID)).toBe(true);

    // XAgent 结束且保留最新时间戳；切换到仅 chat ui.backgroundTasks 仍识别后台运行中
    act(() => {
      tasksCb?.({
        parentSessionId: SESSION_ID,
        tasks: [{ ...makeTaskView('t-live', 'completed'), startedAt: 4000, updatedAt: 5000, endedAt: 5200 }],
      });
    });
    expect(useXAgentStore.getState().parentSignals[SESSION_ID]).toEqual({ activeAt: 5200, active: false });
    expect(latestRunning.has(SESSION_ID)).toBe(false);

    act(() => {
      seedChatUi({
        sessionId: SESSION_ID,
        revision: 1,
        structuralRevision: 1,
        generation: 1,
        activeCount: 1,
        updatedAt: 1000,
        tasks: [
          {
            id: 'bg-engine-1',
            owner: 'engine',
            kind: 'subagent',
            engine: 'omp',
            title: 'build',
            status: 'running',
            cancellable: false,
            tracking: 'live',
            source: 'engine',
            startedAt: 1000,
            updatedAt: 1000,
          },
        ],
      });
    });
    expect(latestRunning.has(SESSION_ID)).toBe(true);
    unsub();
  });
});
