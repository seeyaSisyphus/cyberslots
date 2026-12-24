// @vitest-environment jsdom
/**
 * Sidechat 已读闭环测试：
 *  1. desktopEventProjector 在 turn.ended / session.meta 中不再误认 activeSessionId === branchId，
 *     而是精确判定「正在看父对话 + 未打开 RaceView + RightDock 展开 + activeTab === side:<branchId>」；
 *  2. 正在看该 sidechat 时原地消账（sessionMarkRead + unread=false）；切去别的会话 / 收起 dock /
 *     切去 files 或别的 sidechat tab 时保留 unread=true；
 *  3. chatStore 的 setRightPanel / selectSession / openSidechatBranch 切换看到未读 sidechat 时立即消账。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import {
  applyDesktopEnvelope,
  resetDesktopEnvelopeCursorsForTest,
  type DesktopProjectorHost,
} from './desktopEventProjector';
import { useChatStore } from './chatStore';
import { useRaceStore } from './raceStore';
import type { ChatState, SessionUiState } from './chatStoreTypes';

function makeMeta(id: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'claude',
    title: id,
    cwd: '/tmp/ws',
    chatMode: 'work',
    modelId: 'sonnet-4',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    ...over,
  };
}

function emptyUi(): SessionUiState {
  return {
    messages: [],
    models: { current: '', available: [] },
    modes: { current: 'default', available: ['default'], planMode: false },
    commands: [],
  };
}

function createProjectorHarness(opts: {
  activeSessionId: string | null;
  rightPanels?: ChatState['rightPanels'];
  sidechats?: ChatState['sidechats'];
  raceOpen?: boolean;
}) {
  const parent = makeMeta('p1');
  const branch = makeMeta('b1', { parentId: 'p1', sidechat: true, status: 'running' });
  let state = {
    sessions: [parent, branch],
    activeSessionId: opts.activeSessionId,
    homeView: 'new-session',
    rightPanels: opts.rightPanels ?? {},
    sidechats: opts.sidechats ?? { p1: ['b1'] },
    ui: { p1: emptyUi(), b1: emptyUi() },
    queues: {},
    efforts: {},
    turnRetry: {},
    planPreview: {},
  } as unknown as ChatState;

  const set = (updater: Partial<ChatState> | ((s: ChatState) => Partial<ChatState>)) => {
    const patch = typeof updater === 'function' ? updater(state) : updater;
    state = { ...state, ...patch };
  };
  const get = () => state;

  const host: DesktopProjectorHost = {
    mutateUi: (sFn, sid, fn) => {
      sFn((s) => ({
        ui: { ...s.ui, [sid]: fn(s.ui[sid] ?? emptyUi()) },
      }));
    },
    removePendingMessage: vi.fn(),
    clearCancelling: vi.fn(),
    isBusyStatus: (st) => st === 'running' || st === 'awaiting' || st === 'starting',
    sessionTurnBusy: () => false,
    stampTurnStart: vi.fn(),
    bumpSessionUpdatedAt: (sessions) => sessions,
    clearActivity: vi.fn(),
    noteActivity: vi.fn(),
    touchHistory: vi.fn(),
    persistDismissMap: vi.fn(),
    towerDismissKey: 'dismiss-key',
    activityTerminalSessions: new Set(),
    activityLatestTurn: new Map(),
    turnErrorRetryInFlight: () => false,
    isRaceViewOpen: () => Boolean(opts.raceOpen),
  };

  return {
    getState: get,
    send: (seq: number, event: EngineEventEnvelope['event']) =>
      applyDesktopEnvelope(set as never, get, host, {
        sessionId: 'b1',
        seq,
        ts: Date.now(),
        producerEpoch: 1,
        event,
      }),
  };
}

describe('Sidechat 已读闭环', () => {
  let origCyberslots: typeof window.cyberslots;
  let markReadMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetDesktopEnvelopeCursorsForTest();
    origCyberslots = window.cyberslots;
    markReadMock = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMarkRead: markReadMock,
      sessionMessagesGet: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
    };
    useRaceStore.setState({ activeRaceId: null, races: {}, raceViews: {} });
  });

  afterEach(() => {
    (window as unknown as { cyberslots: unknown }).cyberslots = origCyberslots;
  });

  it('turn.ended：正在看该 sidechat tab 时原地标记已读，不亮 unread', () => {
    const h = createProjectorHarness({
      activeSessionId: 'p1',
      rightPanels: { p1: { open: true, activeTab: 'side:b1' } },
    });

    h.send(1, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    const branch = h.getState().sessions.find((m) => m.id === 'b1');
    expect(branch?.unread).toBe(false);
    expect(markReadMock).toHaveBeenCalledWith('b1');
  });

  it.each([
    ['dock 收起', { activeSessionId: 'p1', rightPanels: { p1: { open: false, activeTab: 'side:b1' } } }],
    ['停在 files tab', { activeSessionId: 'p1', rightPanels: { p1: { open: true, activeTab: 'files' } } }],
    ['停在另一 sidechat tab', { activeSessionId: 'p1', rightPanels: { p1: { open: true, activeTab: 'side:b2' } } }],
    ['停在别的父会话', { activeSessionId: 'other', rightPanels: { p1: { open: true, activeTab: 'side:b1' } } }],
    ['停在 RaceView', { activeSessionId: 'p1', rightPanels: { p1: { open: true, activeTab: 'side:b1' } }, raceOpen: true }],
  ])('turn.ended：%s 时保留 unread=true', (_label, cfg) => {
    const h = createProjectorHarness(cfg);

    h.send(1, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    const branch = h.getState().sessions.find((m) => m.id === 'b1');
    expect(branch?.unread).toBe(true);
    expect(markReadMock).not.toHaveBeenCalled();
  });

  it('session.meta(unread:true)：仅在正在看该 sidechat tab 时覆盖为 false 并消账', () => {
    const away = createProjectorHarness({
      activeSessionId: 'p1',
      rightPanels: { p1: { open: true, activeTab: 'files' } },
    });
    away.send(1, { type: 'session.meta', patch: { unread: true } });
    expect(away.getState().sessions.find((m) => m.id === 'b1')?.unread).toBe(true);
    expect(markReadMock).not.toHaveBeenCalled();

    const viewing = createProjectorHarness({
      activeSessionId: 'p1',
      rightPanels: { p1: { open: true, activeTab: 'side:b1' } },
    });
    viewing.send(2, { type: 'session.meta', patch: { unread: true } });
    expect(viewing.getState().sessions.find((m) => m.id === 'b1')?.unread).toBe(false);
    expect(markReadMock).toHaveBeenCalledWith('b1');
  });

  it('chatStore：切换 tab / 切回已打开该 tab 的父会话 / openSidechatBranch 均消掉未读', () => {
    useChatStore.setState({
      sessions: [
        makeMeta('p1'),
        makeMeta('p2'),
        makeMeta('b1', { parentId: 'p1', sidechat: true, unread: true }),
        makeMeta('b2', { parentId: 'p1', sidechat: true, unread: true }),
      ],
      sidechats: { p1: ['b1', 'b2'] },
      activeSessionId: 'p1',
      rightPanels: { p1: { open: true, activeTab: 'files' } },
      ui: { p1: { ...emptyUi(), hydrated: true }, p2: { ...emptyUi(), hydrated: true } },
    });

    // 1) 从 files 切到 side:b1 → b1 消未读，b2 仍未读。
    useChatStore.getState().setRightPanel('p1', { activeTab: 'side:b1' });
    expect(useChatStore.getState().sessions.find((m) => m.id === 'b1')?.unread).toBe(false);
    expect(useChatStore.getState().sessions.find((m) => m.id === 'b2')?.unread).toBe(true);
    expect(markReadMock).toHaveBeenCalledWith('b1');

    // 2) 切去 p2 后给 b1 重新置未读，切回 p1 时因 dock 停在展开的 side:b1 自动消账。
    useChatStore.getState().selectSession('p2');
    useChatStore.setState((s) => ({
      sessions: s.sessions.map((m) => (m.id === 'b1' ? { ...m, unread: true } : m)),
    }));
    markReadMock.mockClear();
    useChatStore.getState().selectSession('p1');
    expect(useChatStore.getState().sessions.find((m) => m.id === 'b1')?.unread).toBe(false);
    expect(markReadMock).toHaveBeenCalledWith('b1');

    // 3) 上一步停在 side:b1；切去 p2 后给 b1 与 b2 同时置未读（含 b1 interrupted），
    //    调用 openSidechatBranch(p1, b2) 必须先切 tab 再选会话，绝不能误消 b1 未读/中断。
    useChatStore.getState().selectSession('p2');
    useChatStore.setState((s) => ({
      sessions: s.sessions.map((m) =>
        m.id === 'b1' ? { ...m, unread: true, interrupted: { at: 2 } } : m,
      ),
    }));
    markReadMock.mockClear();
    useChatStore.getState().openSidechatBranch('p1', 'b2');
    expect(useChatStore.getState().activeSessionId).toBe('p1');
    expect(useChatStore.getState().rightPanels.p1).toEqual({ open: true, activeTab: 'side:b2' });
    expect(useChatStore.getState().sessions.find((m) => m.id === 'b2')?.unread).toBe(false);
    const b1After = useChatStore.getState().sessions.find((m) => m.id === 'b1');
    expect(b1After?.unread).toBe(true);
    expect(b1After?.interrupted).toEqual({ at: 2 });
    expect(markReadMock).toHaveBeenCalledWith('b2');
    expect(markReadMock).not.toHaveBeenCalledWith('b1');
  });
});
