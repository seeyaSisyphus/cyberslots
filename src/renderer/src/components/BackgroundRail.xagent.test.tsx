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

  it('shows host-owned cancel button on running xagent task row, strips xagent: prefix, and expands error hint', async () => {
    const cancelSpy = vi.fn().mockResolvedValue(true);
    (window as { cyberslots?: unknown }).cyberslots = {
      xagentCancel: cancelSpy,
    };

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

    const cancelBtn = el.querySelector<HTMLButtonElement>('[data-xagent-cancel="xagent:task-run-1"]');
    expect(cancelBtn).not.toBeNull();
    expect(el.querySelector('[data-xagent-cancel="xagent:task-err-2"]')).toBeNull();

    await act(async () => {
      cancelBtn!.click();
      await Promise.resolve();
    });
    expect(cancelSpy).toHaveBeenCalledWith('task-run-1', SESSION_ID);

    // Clicking the failed task row reveals its inline error hint without calling cancel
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
