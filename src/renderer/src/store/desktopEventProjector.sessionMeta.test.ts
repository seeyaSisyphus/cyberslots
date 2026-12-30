/**
 * F5 回归：桌面事件归约 `desktopEventProjector` 必须让 `session.meta` 同步刷新 UI runtime
 * （`modelId` 原位更新、`engine` 切换按 `undefined` 清零 models/modes/thinking，以及 `commands` 清空），
 * 防止工具栏继续展示前引擎的残留模型列表/计划模式开关。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  rlog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('./webAcceptStore', () => ({
  useWebAcceptStore: { getState: () => ({ clearSession: vi.fn() }) },
}));
vi.mock('./pendingMessages', () => ({
  applySessionDispatchAborted: vi.fn(),
  coalesceEngineEventEnvelopes: vi.fn((envelopes: unknown[]) => envelopes),
  scheduleMissingAnchorHydration: vi.fn(),
  triggerFoldResyncIfNeeded: vi.fn(),
}));
vi.mock('./modelContextWindow', () => ({
  clearOverflowDismissIfResolved: vi.fn(),
  syncUsageContextWindow: vi.fn(),
}));

import type { EngineEventEnvelope, SessionMeta } from '@shared/types';
import {
  applyDesktopEnvelope,
  resetDesktopEnvelopeCursorsForTest,
  type DesktopProjectorHost,
} from './desktopEventProjector';
import type { ChatState } from './chatStoreTypes';

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'claude',
    title: 'Test',
    cwd: '/tmp/ws',
    chatMode: 'chat',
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

function createHarness() {
  const meta = makeMeta();
  let state: ChatState = {
    sessions: [meta],
    ui: {
      s1: {
        messages: [],
        models: { current: 'sonnet-4', available: ['sonnet-4', 'opus-4'] },
        modes: { current: 'default', available: ['default', 'yolo'], planMode: true },
        thinking: { current: 'high', available: ['low', 'high'] },
        commands: [{ name: '/compact', description: 'compact' }],
        unread: false,
        unreadCount: 0,
        lastActivityAt: 0,
      },
    },
    queues: {},
    efforts: {},
  } as unknown as ChatState;

  const set = (updater: Partial<ChatState> | ((s: ChatState) => Partial<ChatState>)) => {
    const patch = typeof updater === 'function' ? updater(state) : updater;
    state = { ...state, ...patch };
  };
  const get = () => state;

  const host: DesktopProjectorHost = {
    mutateUi: (sFn, sid, fn) => {
      sFn((s) => ({
        ui: {
          ...s.ui,
          [sid]: fn(s.ui[sid]!),
        },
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
  };

  return {
    getState: get,
    send: (env: Partial<EngineEventEnvelope> & { event: EngineEventEnvelope['event'] }) =>
      applyDesktopEnvelope(set as never, get, host, {
        sessionId: 's1',
        ts: Date.now(),
        producerEpoch: 1,
        ...env,
      }),
  };
}

describe('desktopEventProjector F5 · session.meta 同步与 undefined 清零', () => {
  beforeEach(() => {
    resetDesktopEnvelopeCursorsForTest();
  });

  it('session.meta 携带 modelId 变更时同步更新 ui.models.current 且保留 available', () => {
    const h = createHarness();
    h.send({ seq: 1, event: { type: 'session.meta', patch: { modelId: 'opus-4' } } });

    expect(h.getState().ui.s1?.models).toEqual({
      current: 'opus-4',
      available: ['sonnet-4', 'opus-4'],
      catalog: undefined,
    });
    expect(h.getState().sessions[0]?.modelId).toBe('opus-4');
  });

  it('session.meta 切引擎时将 models / modes / thinking 清零（不被 truthy 判据跳过）', () => {
    const h = createHarness();
    h.send({
      seq: 1,
      event: { type: 'session.meta', patch: { engine: 'pi', permissionMode: 'yolo' } },
    });

    expect(h.getState().ui.s1?.models).toEqual({ current: '', available: [] });
    expect(h.getState().ui.s1?.thinking).toBeUndefined();
    expect(h.getState().ui.s1?.modes).toEqual({ current: 'yolo', available: [], planMode: false });
  });

  it('runtimePatch 显式含 commands: undefined 时清空命令列表', () => {
    const h = createHarness();
    h.send({
      seq: 1,
      event: { type: 'commands.update', commands: [] },
      runtimePatch: { commands: undefined },
    });

    expect(h.getState().ui.s1?.commands).toEqual([]);
  });

  it('session.meta 携带 antigravityAccountSlot 时清空过期 models 与 thinking，防止切号后沿用旧账号模型列表', () => {
    const h = createHarness();
    h.send({
      seq: 1,
      event: {
        type: 'session.meta',
        patch: { antigravityAccountSlot: 3, engineSessionId: '', engineSessionCwd: '' },
      },
    });

    expect(h.getState().sessions[0]?.antigravityAccountSlot).toBe(3);
    expect(h.getState().ui.s1?.models.available).toEqual([]);
    expect(h.getState().ui.s1?.thinking).toBeUndefined();
  });

  it('仅在非 running 跳变为 running 时调用 bumpSessionUpdatedAt，回合内重复 running 不得反复推进排序', () => {
    const bumpCalls: string[] = [];
    const customHost = createHarness();
    let seq = 1;
    // 用自定义 bumpSessionUpdatedAt 观测真实调用次数与 updatedAt 推进语义
    let state: ChatState = {
      ...customHost.getState(),
      sessions: [makeMeta({ status: 'idle', updatedAt: 1000 })],
    } as ChatState;
    const set = (updater: Partial<ChatState> | ((s: ChatState) => Partial<ChatState>)) => {
      const patch = typeof updater === 'function' ? updater(state) : updater;
      state = { ...state, ...patch };
    };
    const get = () => state;
    const host: DesktopProjectorHost = {
      mutateUi: () => {},
      removePendingMessage: vi.fn(),
      clearCancelling: vi.fn(),
      isBusyStatus: (st) => st === 'running' || st === 'awaiting' || st === 'starting',
      sessionTurnBusy: (g, sid) => g().sessions.find((m) => m.id === sid)?.status === 'running',
      stampTurnStart: vi.fn(),
      bumpSessionUpdatedAt: (sessions, sid) => {
        bumpCalls.push(sid);
        return sessions.map((m) => (m.id === sid ? { ...m, updatedAt: m.updatedAt + 100 } : m));
      },
      clearActivity: vi.fn(),
      noteActivity: vi.fn(),
      touchHistory: vi.fn(),
      persistDismissMap: vi.fn(),
      towerDismissKey: 'dismiss-key',
      activityTerminalSessions: new Set(),
      activityLatestTurn: new Map(),
      turnErrorRetryInFlight: () => false,
    };
    const sendStatus = (status: SessionMeta['status']) =>
      applyDesktopEnvelope(set as never, get, host, {
        sessionId: 's1',
        seq: seq++,
        ts: Date.now(),
        producerEpoch: 1,
        event: { type: 'session.status', status },
      });

    sendStatus('running');
    expect(bumpCalls).toEqual(['s1']);
    expect(get().sessions[0]?.updatedAt).toBe(1100);

    // 重复 running 不得再次调用 bumpSessionUpdatedAt
    sendStatus('running');
    expect(bumpCalls).toEqual(['s1']);
    expect(get().sessions[0]?.updatedAt).toBe(1100);

    // awaiting -> running 正常刷新一次
    sendStatus('awaiting');
    sendStatus('running');
    expect(bumpCalls).toEqual(['s1', 's1']);
    expect(get().sessions[0]?.updatedAt).toBe(1200);
  });

  it('models.update 的 labels 经本地归约与 runtimePatch 均写入 ui.models.labels，后续缺省/空对象保留，切引擎清空', () => {
    const h = createHarness();
    const initialLabels = {
      'minimax/MiniMax-M4': 'M4',
      'custom_provider:ixx/ixx-common-agent': 'ixx-common-agent',
    };

    // 1) 本地 fold 路径（无 runtimePatch）写入 labels
    h.send({
      seq: 1,
      event: {
        type: 'models.update',
        current: 'minimax/MiniMax-M4',
        available: ['minimax/MiniMax-M4', 'custom_provider:ixx/ixx-common-agent'],
        labels: initialLabels,
      },
    });
    expect(h.getState().ui.s1?.models.labels).toEqual(initialLabels);

    // 2) 后续缺省 labels 或空 labels: {} 的 models.update 保留既有 labels
    h.send({
      seq: 2,
      event: {
        type: 'models.update',
        current: 'custom_provider:ixx/ixx-common-agent',
        available: [],
        labels: {},
      },
    });
    expect(h.getState().ui.s1?.models.labels).toEqual(initialLabels);

    // 3) session.meta 仅切 modelId 时保留既有 labels
    h.send({
      seq: 3,
      event: { type: 'session.meta', patch: { modelId: 'minimax/MiniMax-M4' } },
    });
    expect(h.getState().ui.s1?.models.labels).toEqual(initialLabels);

    // 4) 主进程下发 runtimePatch（携带更新后的 labels）时正确刷新
    const updatedLabels = {
      ...initialLabels,
      'minimax/DeepSeek-Flash': 'DeepSeek-Flash-1214',
    };
    h.send({
      seq: 4,
      event: {
        type: 'models.update',
        current: 'minimax/DeepSeek-Flash',
        available: ['minimax/MiniMax-M4', 'minimax/DeepSeek-Flash', 'custom_provider:ixx/ixx-common-agent'],
        labels: updatedLabels,
      },
      runtimePatch: {
        models: {
          current: 'minimax/DeepSeek-Flash',
          available: ['minimax/MiniMax-M4', 'minimax/DeepSeek-Flash', 'custom_provider:ixx/ixx-common-agent'],
          labels: updatedLabels,
        },
      },
    });
    expect(h.getState().ui.s1?.models.labels).toEqual(updatedLabels);

    // 5) 切引擎清空 models 时不残留 labels
    h.send({
      seq: 5,
      event: { type: 'session.meta', patch: { engine: 'pi' } },
    });
    expect(h.getState().ui.s1?.models).toEqual({ current: '', available: [] });
    expect(h.getState().ui.s1?.models.labels).toBeUndefined();
  });
});
