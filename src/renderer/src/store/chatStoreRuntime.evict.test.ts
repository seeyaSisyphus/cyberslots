// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from './chatStore';
import {
  applyEnvelope,
  cleanupSessionRuntime,
  estimateMessagesBytes,
  evictSessionHistories,
  historyTouchedAt,
  MESSAGE_UNKNOWN_FIELD_MAX_NODES,
  sampleUnknownMessageFieldBytes,
  pinnedHistories,
  resetQueueDispatchForTest,
  scheduleEvictSessionHistories,
  touchHistory,
} from './chatStoreRuntime';
import { useRaceStore } from './raceStore';

function makeMeta(id: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'kimi',
    title: id,
    cwd: '/tmp/ws',
    chatMode: 'work',
    modelId: 'm0',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 2000,
    pinned: false,
    ...over,
  };
}

function makeUi(textChars: number, hydrated = true) {
  const msg: UnifiedMessage = {
    id: `m-${Math.random().toString(36).slice(2)}`,
    kind: 'text',
    turnId: 1,
    text: 'x'.repeat(textChars),
    streaming: false,
    createdAt: 1000,
  };
  return {
    hydrated,
    messages: [msg],
    models: { current: 'm0', available: ['m0'] },
    modes: { current: 'default', available: ['default'], planMode: false },
    commands: [],
    lastActivityAt: 0,
  };
}

describe('chatStoreRuntime memory eviction (byte budget + escape hatches)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    resetQueueDispatchForTest();
    historyTouchedAt.clear();
    pinnedHistories.clear();
    useRaceStore.setState({ races: {}, activeRaceId: null });
    useChatStore.setState({
      activeSessionId: 'active-s',
      sessions: [],
      ui: {},
      sending: {},
      dispatching: {},
      cancelling: {},
      undoing: {},
      queues: {},
      sidechats: {},
    } as never);
  });

  afterEach(() => {
    resetQueueDispatchForTest();
    historyTouchedAt.clear();
    pinnedHistories.clear();
    vi.useRealTimers();
  });

  it('evicts oldest idle sessions when approximate byte budget (>24MB) is exceeded even with <=8 sessions', () => {
    // Active session 10MB (excluded from evictable budget) + 3 idle sessions x 10MB = 30MB > 24MB budget.
    const metas = ['active-s', 'old-1', 'old-2', 'recent-3'].map((id) => makeMeta(id));
    historyTouchedAt.set('old-1', 100);
    historyTouchedAt.set('old-2', 200);
    historyTouchedAt.set('recent-3', 300);
    historyTouchedAt.set('active-s', 400);
    useChatStore.setState({
      activeSessionId: 'active-s',
      sessions: metas,
      ui: {
        'active-s': makeUi(5_000_000),
        'old-1': makeUi(5_000_000),
        'old-2': makeUi(5_000_000),
        'recent-3': makeUi(5_000_000),
      },
    } as never);

    evictSessionHistories((fn) => useChatStore.setState(fn), useChatStore.getState);

    const ui = useChatStore.getState().ui;
    expect(ui['active-s']?.messages.length).toBe(1);
    expect(ui['old-1']?.messages.length).toBe(0);
    expect(ui['old-2']?.messages.length).toBe(1);
    expect(ui['recent-3']?.messages.length).toBe(1);
  });

  it('evicts finished unopened race role sessions and unhydrated background sessions, while keeping active races', () => {
    const metas = [
      makeMeta('active-s'),
      makeMeta('race-done', { raceId: 'r-done' }),
      makeMeta('race-running', { raceId: 'r-run' }),
      makeMeta('race-open', { raceId: 'r-open' }),
      makeMeta('bg-unhydrated'),
    ];
    useRaceStore.setState({
      activeRaceId: 'r-open',
      races: {
        'r-done': { id: 'r-done', stage: 'done' } as never,
        'r-run': { id: 'r-run', stage: 'racing' } as never,
        'r-open': { id: 'r-open', stage: 'done' } as never,
      },
    });
    historyTouchedAt.set('race-done', 10);
    historyTouchedAt.set('bg-unhydrated', 20);
    historyTouchedAt.set('race-running', 30);
    historyTouchedAt.set('race-open', 40);
    // Two evictable idle sessions x 14MB = 28MB > 24MB evictable budget -> oldest ('race-done') evicted;
    // add a third idle session so both 'race-done' and 'bg-unhydrated' are evicted.
    useChatStore.setState({
      activeSessionId: 'active-s',
      sessions: [...metas, makeMeta('idle-keep')],
      ui: {
        'active-s': makeUi(4_000_000),
        'race-done': makeUi(7_000_000, true),
        'bg-unhydrated': makeUi(7_000_000, false),
        'idle-keep': makeUi(7_000_000, true),
        'race-running': makeUi(4_000_000, true),
        'race-open': makeUi(4_000_000, true),
      },
    } as never);
    historyTouchedAt.set('idle-keep', 50);

    scheduleEvictSessionHistories((fn) => useChatStore.setState(fn), useChatStore.getState);
    vi.advanceTimersByTime(2500);

    const ui = useChatStore.getState().ui;
    expect(ui['race-done']?.messages.length).toBe(0);
    expect(ui['bg-unhydrated']?.messages.length).toBe(0);
    expect(ui['idle-keep']?.messages.length).toBe(1);
    expect(ui['race-running']?.messages.length).toBe(1);
    expect(ui['race-open']?.messages.length).toBe(1);
    expect(ui['active-s']?.messages.length).toBe(1);
  });

  it('protects background-active, retrying, and meta-pending sessions, and does not let a huge active session wipe small idle tabs', () => {
    const metas = [
      makeMeta('active-huge'),
      makeMeta('small-idle'),
      makeMeta('bg-active'),
      makeMeta('retrying-s'),
    ];
    historyTouchedAt.set('small-idle', 10);
    historyTouchedAt.set('bg-active', 20);
    historyTouchedAt.set('retrying-s', 30);
    useChatStore.setState({
      activeSessionId: 'active-huge',
      sessions: metas,
      turnRetry: { 'retrying-s': { phase: 'waiting', attempt: 1, maxAttempts: 3, nextRetryAt: 5000 } },
      ui: {
        // 30MB active session alone exceeds 24MB, yet small-idle (10KB) must remain resident!
        'active-huge': makeUi(15_000_000),
        'small-idle': makeUi(5_000),
        'bg-active': { ...makeUi(15_000_000), bgPending: { alive: 1, pending: 0 } },
        'retrying-s': makeUi(15_000_000),
        'meta-pending': makeUi(15_000_000),
      },
    } as never);

    evictSessionHistories((fn) => useChatStore.setState(fn), useChatStore.getState);

    const ui = useChatStore.getState().ui;
    expect(ui['small-idle']?.messages.length).toBe(1);
    expect(ui['bg-active']?.messages.length).toBe(1);
    expect(ui['retrying-s']?.messages.length).toBe(1);
    expect(ui['meta-pending']?.messages.length).toBe(1);
  });

  it('evicts idle sessions immediately when active session is awaiting (not streaming)', () => {
    const metas = [
      makeMeta('active-awaiting', { status: 'awaiting' }),
      makeMeta('idle-1'),
      makeMeta('idle-2'),
      makeMeta('idle-3'),
    ];
    historyTouchedAt.set('idle-1', 10);
    historyTouchedAt.set('idle-2', 20);
    historyTouchedAt.set('idle-3', 30);
    useChatStore.setState({
      activeSessionId: 'active-awaiting',
      sessions: metas,
      ui: {
        'active-awaiting': makeUi(1_000),
        'idle-1': makeUi(5_000_000),
        'idle-2': makeUi(5_000_000),
        'idle-3': makeUi(5_000_000),
      },
    } as never);

    scheduleEvictSessionHistories((fn) => useChatStore.setState(fn), useChatStore.getState);
    vi.advanceTimersByTime(2500);

    const ui = useChatStore.getState().ui;
    expect(ui['active-awaiting']?.messages.length).toBe(1);
    expect(ui['idle-1']?.messages.length).toBe(0);
    expect(ui['idle-2']?.messages.length).toBe(1);
    expect(ui['idle-3']?.messages.length).toBe(1);
  });

  it('defers eviction while active session is running (without infinite timer loop) and wakes up on awaiting, switch, or delete', () => {
    const setupRunning = () => {
      resetQueueDispatchForTest();
      historyTouchedAt.clear();
      historyTouchedAt.set('idle-1', 10);
      historyTouchedAt.set('idle-2', 20);
      historyTouchedAt.set('idle-3', 30);
      useChatStore.setState({
        activeSessionId: 'active-run',
        sessions: [
          makeMeta('active-run', { status: 'running' }),
          makeMeta('other-run', { status: 'running' }),
          makeMeta('idle-target'),
          makeMeta('idle-1'),
          makeMeta('idle-2'),
          makeMeta('idle-3'),
        ],
        ui: {
          'active-run': makeUi(1_000),
          'other-run': makeUi(1_000),
          'idle-target': makeUi(1_000),
          'idle-1': makeUi(5_000_000),
          'idle-2': makeUi(5_000_000),
          'idle-3': makeUi(5_000_000),
        },
      } as never);
      scheduleEvictSessionHistories((fn) => useChatStore.setState(fn), useChatStore.getState);
      // Terminates cleanly (no infinite reschedule) and leaves idle-1 resident while running.
      vi.runAllTimers();
      expect(useChatStore.getState().ui['idle-1']?.messages.length).toBe(1);
    };

    // (a) Active session transitions running -> awaiting via session.status envelope
    setupRunning();
    applyEnvelope((fn) => useChatStore.setState(fn), useChatStore.getState, {
      sessionId: 'active-run',
      ts: Date.now(),
      event: { type: 'session.status', status: 'awaiting' },
    });
    vi.advanceTimersByTime(2500);
    expect(useChatStore.getState().ui['idle-1']?.messages.length).toBe(0);

    // (b) Switch from running A -> running C (stays deferred, re-targets C) -> idle-target (wakes up)
    setupRunning();
    useChatStore.setState({ activeSessionId: 'other-run' });
    touchHistory('other-run');
    vi.runAllTimers();
    expect(useChatStore.getState().ui['idle-1']?.messages.length).toBe(1);

    useChatStore.setState({ activeSessionId: 'idle-target' });
    touchHistory('idle-target');
    vi.advanceTimersByTime(2500);
    expect(useChatStore.getState().ui['idle-1']?.messages.length).toBe(0);

    // (c) Running active session deleted -> cleanupSessionRuntime wakes up deferred eviction
    setupRunning();
    useChatStore.setState((s) => ({
      activeSessionId: null,
      sessions: s.sessions.filter((m) => m.id !== 'active-run'),
    }));
    cleanupSessionRuntime('active-run');
    vi.advanceTimersByTime(2500);
    expect(useChatStore.getState().ui['idle-1']?.messages.length).toBe(0);
  });

  it('accounts unknown nested payloads within sampling bounds and evicts over the 24MiB budget', () => {
    const ids = ['active-s', ...Array.from({ length: 7 }, (_, index) => `idle-${index}`)];
    const ui = Object.fromEntries(ids.map((id) => {
      const base = makeUi(0);
      const message = base.messages[0]!;
      let payload: Record<string, unknown> = { value: 'x'.repeat(2 * 1024 * 1024) };
      for (let depth = 0; depth < 3; depth += 1) payload = { nested: payload };
      Object.assign(message, { futurePayload: payload });
      return [id, base];
    }));
    useChatStore.setState({ activeSessionId: 'active-s', sessions: ids.map((id) => makeMeta(id)), ui } as never);
    for (const [index, id] of ids.entries()) historyTouchedAt.set(id, index);

    const sample = sampleUnknownMessageFieldBytes(ui['idle-0']!.messages[0]!);
    expect(sample.bytes).toBeGreaterThanOrEqual(4 * 1024 * 1024);
    expect(sample.nodes).toBeLessThanOrEqual(MESSAGE_UNKNOWN_FIELD_MAX_NODES);
    expect(estimateMessagesBytes(ui['idle-0']!.messages)).toBeGreaterThan(4 * 1024 * 1024);
    evictSessionHistories((fn) => useChatStore.setState(fn), useChatStore.getState);
    expect(useChatStore.getState().ui['idle-0']?.messages).toHaveLength(0);
    expect(useChatStore.getState().ui['idle-6']?.messages).toHaveLength(1);

    let malformed: Record<string, unknown> = { value: 'x' };
    for (let depth = 0; depth < 20; depth += 1) malformed = { nested: malformed };
    const weird = Object.assign(makeUi(0).messages[0]!, { futurePayload: malformed });
    const bounded = sampleUnknownMessageFieldBytes(weird);
    expect(bounded.nodes).toBeLessThanOrEqual(MESSAGE_UNKNOWN_FIELD_MAX_NODES);
    expect(bounded.truncated).toBe(true);
  });
});
