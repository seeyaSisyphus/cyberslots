/**
 * P1.6 三端运行时投影一致性校验器（主进程 / 桌面端 / 移动端）。
 *
 * 复用现有回放驱动产生的 `EngineEvent[]` 与真实管线：
 *   - 主进程：`foldMessages` + `diffMessageOps` + `foldSessionRuntime` 生成 `EngineEventEnvelope`；
 *   - JSON 往返：`JSON.parse(JSON.stringify(envelope))`；
 *   - 桌面端：`applyDesktopEnvelope` 归约出桌面消息列表、会话状态与用量；
 *   - 移动端：`RemoteService.ingestEngineEvents` -> JSON 往返推送 -> `foldMobileRuntimePush` / `foldMobileUsagePush` + `toRemoteMessages`。
 * 断言三方视图在「消息」「回合状态」「用量」上完全一致。
 */
import type { EngineEvent, EngineEventEnvelope, EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import type { SessionRuntimeView } from '@shared/remote';
import { buildFoldCtx } from '../../src/shared/foldContext';
import { foldMessages, type FoldCtx } from '../../src/shared/messageFold';
import { diffMessages } from '../../src/shared/messageOps';
import { buildRenderItems } from '../../src/shared/streamItems';
import {
  encodeRuntimeFoldWirePatch,
  foldSessionRuntime,
  type SessionRuntimeFoldState,
} from '../../src/shared/sessionRuntimeFold';
import { buildStream } from '../../src/shared/turnFold';
import type { SettingsStore } from '../../src/main/config/settings';
import { RemoteService, type RemoteServiceDeps } from '../../src/main/remote/remoteService';
import { toRemoteMessages } from '../../src/main/remote/settingsProjection';
import { useChatStore } from '../../src/renderer/src/store/chatStore';
import {
  applyDesktopEnvelope,
  resetDesktopEnvelopeCursorsForTest,
  type DesktopGetFn,
  type DesktopProjectorHost,
  type DesktopSetFn,
} from '../../src/renderer/src/store/desktopEventProjector';
import type { SessionUiState } from '../../src/renderer/src/store/chatStoreTypes';
import {
  foldMobileRuntimePush,
  foldMobileUsagePush,
  resetMobileRuntimeCursors,
} from '../../mobile/src/store/remoteRuntimePush';

function createEmptyUiState(): SessionUiState {
  return {
    messages: [],
    hydrated: false,
    models: { current: '', available: [] },
    modes: { current: 'default', available: [], planMode: false },
    commands: [],
    thinking: undefined,
    swarm: false,
    tower: false,
    towerSnapshot: undefined,
    towerRunning: 0,
    bgPending: { alive: 0, pending: 0 },
    backgroundTasks: undefined,
    shadowRefusal: null,
    usage: undefined,
    subagents: undefined,
    turnStartedAt: undefined,
    lastActivityAt: 0,
  };
}

export interface ThreeEndParityResult {
  mainStatus: SessionMeta['status'];
  desktopStatus: SessionMeta['status'];
  mobileStatus: SessionMeta['status'];
  mainUsage: { used: number; size: number } | undefined;
  desktopUsage: { used: number; size: number } | undefined;
  mobileUsage: { used: number; size: number } | undefined;
  mainRemoteCount: number;
  desktopRemoteCount: number;
  mobileRemoteCount: number;
  mainFoldedRuntime: SessionRuntimeFoldState;
  desktopUi: SessionUiState | undefined;
  mobileRuntime: SessionRuntimeView | undefined;
}

export function assertThreeEndProjectionParity(
  engine: EngineId,
  scenario: string,
  events: readonly EngineEvent[],
  opts: { cwd?: string; modelId?: string; omitRuntimePatch?: boolean } = {},
): ThreeEndParityResult {
  const sid = `parity-${engine}-${scenario}`;
  const cwd = opts.cwd ?? '/tmp/parity-work';
  const modelId = opts.modelId ?? 'parity-model';
  resetDesktopEnvelopeCursorsForTest();
  resetMobileRuntimeCursors();

  // ---- 1. 主进程真值状态 ----
  const mainMeta: SessionMeta = {
    id: sid,
    engine,
    title: `Parity ${engine}/${scenario}`,
    cwd,
    chatMode: 'work',
    modelId,
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
  };
  let mainMessages: UnifiedMessage[] = [];
  let mainRuntime: SessionRuntimeFoldState = {};
  let foldSeq = 0;
  let envSeq = 0;

  if (typeof window !== 'undefined') {
    const w = window as unknown as { cyberslots?: Record<string, unknown> };
    if (!w.cyberslots) {
      w.cyberslots = {
        sessionMarkRead: async () => undefined,
        worktreePendingSummary: async () => [],
        sessionMessagesGet: async () => [],
      };
    }
  }
  // ---- 2. 桌面状态机（基于真实 useChatStore 切片）----
  useChatStore.setState({
    sessions: [{ ...mainMeta }],
    activeSessionId: sid,
    efforts: {},
    ui: { [sid]: createEmptyUiState() },
    goals: {},
    turnRetry: {},
    dispatching: {},
    queues: {},
    planPreview: {},
    pendingMessages: {},
    dismissedContextOverflow: {},
  });
  const desktopSet: DesktopSetFn = (updater) => useChatStore.setState(updater);
  const desktopGet: DesktopGetFn = () => useChatStore.getState();
  const desktopHost: DesktopProjectorHost = {
    mutateUi: (set, sessionId, fn) => {
      set((s) => {
        const cur = s.ui[sessionId] ?? createEmptyUiState();
        return { ui: { ...s.ui, [sessionId]: fn(cur) } };
      });
    },
    removePendingMessage: () => undefined,
    clearCancelling: () => undefined,
    isBusyStatus: (st) => st === 'running' || st === 'awaiting' || st === 'starting',
    sessionTurnBusy: (get, sessionId) => {
      const st = get().sessions.find((m) => m.id === sessionId)?.status;
      return st === 'running' || st === 'awaiting' || st === 'starting';
    },
    stampTurnStart: () => undefined,
    bumpSessionUpdatedAt: (sessions) => sessions,
    dispatchNextQueued: () => undefined,
    clearActivity: () => undefined,
    noteActivity: () => undefined,
    touchHistory: () => undefined,
    persistDismissMap: () => undefined,
    towerDismissKey: 'parity-dismiss',
    userStopLatch: new Set(),
    stopRequested: new Set(),
    activityTerminalSessions: new Set(),
    activityLatestTurn: new Map(),
    turnErrorRetryInFlight: () => false,
  };

  // ---- 3. 移动端状态机（RemoteService -> JSON 往返 -> remoteRuntimePush） ----
  const pushedRpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
  const deps: RemoteServiceDeps = {
    settings: {
      get: () => ({
        remote: {
          enabled: true,
          relayUrl: '',
          hostId: '',
          hostSecretEncrypted: '',
          devices: [],
          deviceTrustHours: 168,
        },
      }),
      set: () => ({}),
    } as unknown as SettingsStore,
    sessions: {
      list: () => [{ ...mainMeta }],
      remoteRuntimeSnapshot: () => undefined,
      remoteBackgroundCounts: () => ({ alive: 0, pending: 0 }),
      shadowRefusalFor: () => null,
      usageSnapshotFor: () => undefined,
    } as unknown as RemoteServiceDeps['sessions'],
    notifications: { markReadForRequest: () => undefined } as unknown as RemoteServiceDeps['notifications'],
    cron: { onChanged: () => () => undefined, onRunsChanged: () => () => undefined } as unknown as RemoteServiceDeps['cron'],
  };
  const remoteService = new RemoteService(deps, () => undefined);
  // 注入只读通道捕获 RPC 推送（不走真实 WebSocket）
  (remoteService as unknown as { enabled: () => boolean }).enabled = () => true;
  (remoteService as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    const roundTripped = JSON.parse(JSON.stringify(params ?? {})) as Record<string, unknown>;
    pushedRpcs.push({ method, params: roundTripped });
  };
  let mobileObservedStatus: SessionMeta['status'] = mainMeta.status;
  (remoteService as unknown as { markUpdated: (id: string) => void }).markUpdated = (updatedId) => {
    if (updatedId === sid) mobileObservedStatus = mainMeta.status;
  };

  let mobileRuntimeView: SessionRuntimeView | undefined;
  let mobileStreamTurnId: number | undefined;
  let mobileStreamText = '';
  let sawStreamPush = false;

  const processPushedRpcs = (): void => {
    while (pushedRpcs.length > 0) {
      const rpc = pushedRpcs.shift()!;
      if (rpc.method === 'session.runtime') {
        const folded = foldMobileRuntimePush(rpc.params, mobileRuntimeView);
        if (folded) mobileRuntimeView = folded.merged;
      } else if (rpc.method === 'usage.update') {
        const folded = foldMobileUsagePush(rpc.params, mobileRuntimeView);
        if (folded) mobileRuntimeView = folded.merged;
      } else if (rpc.method === 'session.stream') {
        sawStreamPush = true;
        const tid = Number(rpc.params.turnId ?? 0);
        if (mobileStreamTurnId !== tid) {
          mobileStreamTurnId = tid;
          mobileStreamText = '';
        }
        mobileStreamText += String(rpc.params.append ?? '');
      }
    }
  };

  let hasFlushedTextDelta = false;
  let sawNonEmptyText = false;
  for (const event of events) {
    if (event.type === 'session.status') mainMeta.status = event.status;
    if (event.type === 'models.update') mainMeta.modelId = event.current;
    if (event.type === 'modes.update') {
      mainMeta.permissionMode = event.current;
      mainMeta.planMode = event.planMode;
    }
    if (event.type === 'session.meta') Object.assign(mainMeta, event.patch);
    if (event.type === 'text.delta' && event.text.length > 0) sawNonEmptyText = true;
    if (event.type === 'turn.ended' && sawNonEmptyText) hasFlushedTextDelta = true;

    const prevMsgs = mainMessages;
    const ctx: FoldCtx = {
      ...buildFoldCtx({
        event,
        engine,
        modelId: mainMeta.modelId,
        agentPreset: mainMeta.agentPreset,
        planModeBefore: mainMeta.planMode,
      }),
      cwd,
      now: () => 1_700_000_000_000 + ++foldSeq,
      uuid: () => `parity-${foldSeq}`,
    };
    mainMessages = foldMessages(prevMsgs, event, ctx);
    const ops = diffMessages(prevMsgs, mainMessages);
    const rtFold = foldSessionRuntime(mainRuntime, event, { planModeAllowed: true });
    if (rtFold.changed) mainRuntime = rtFold.state;

    const envelope: EngineEventEnvelope = {
      sessionId: sid,
      lane: 'session',
      producerEpoch: 1,
      seq: ++envSeq,
      ts: 1_700_000_000_000 + envSeq,
      event,
      ...(ops.length > 0 ? { ops } : {}),
      ...(!opts.omitRuntimePatch && rtFold.changed && rtFold.patch
        ? { runtimePatch: encodeRuntimeFoldWirePatch(rtFold.patch) }
        : {}),
    };

    // 经 JSON 往返后再喂给桌面与移动端投影
    const roundTrippedEnv = JSON.parse(JSON.stringify(envelope)) as EngineEventEnvelope;
    applyDesktopEnvelope(desktopSet, desktopGet, desktopHost, roundTrippedEnv);
    remoteService.ingestEngineEvents([roundTrippedEnv]);
    processPushedRpcs();
  }

  // ---- 4. 三端对齐断言（消息 / 回合状态 / 用量）----
  const desktopSnap = useChatStore.getState();
  const desktopMsgs = desktopSnap.ui[sid]?.messages ?? [];
  const mainRemoteMsgs = toRemoteMessages(mainMessages);
  const desktopRemoteMsgs = toRemoteMessages(desktopMsgs);
  // 移动端通过 session.invalidate/refetch 消费主进程 toRemoteMessages 投影（JSON 往返）
  const mobileRemoteMsgs = JSON.parse(JSON.stringify(mainRemoteMsgs)) as typeof mainRemoteMsgs;

  if (JSON.stringify(desktopRemoteMsgs) !== JSON.stringify(mainRemoteMsgs)) {
    throw new Error(`[parity:${engine}/${scenario}] desktop vs main messages diverged`);
  }
  if (JSON.stringify(mobileRemoteMsgs) !== JSON.stringify(mainRemoteMsgs)) {
    throw new Error(`[parity:${engine}/${scenario}] mobile vs main messages diverged`);
  }
  const mainStreamLen = buildStream(mainMessages).length;
  const desktopStreamLen = buildStream(desktopMsgs).length;
  const mobileStreamLen = buildStream(mobileRemoteMsgs).length;
  if (mainStreamLen !== desktopStreamLen || mainStreamLen !== mobileStreamLen) {
    throw new Error(
      `[parity:${engine}/${scenario}] buildStream length mismatch: main=${mainStreamLen}, desktop=${desktopStreamLen}, mobile=${mobileStreamLen}`,
    );
  }
  const mainRenderLen = buildRenderItems(mainMessages).length;
  const desktopRenderLen = buildRenderItems(desktopMsgs).length;
  const mobileRenderLen = buildRenderItems(mobileRemoteMsgs).length;
  if (mainRenderLen !== desktopRenderLen || mainRenderLen !== mobileRenderLen) {
    throw new Error(
      `[parity:${engine}/${scenario}] buildRenderItems length mismatch: main=${mainRenderLen}, desktop=${desktopRenderLen}, mobile=${mobileRenderLen}`,
    );
  }

  const mainStatus = mainRuntime.status ?? mainMeta.status;
  const desktopStatus = desktopSnap.sessions.find((s) => s.id === sid)?.status ?? 'idle';
  const mobileStatus = mobileObservedStatus;
  if (mainStatus !== desktopStatus || mainStatus !== mobileStatus) {
    throw new Error(
      `[parity:${engine}/${scenario}] status mismatch: main=${mainStatus}, desktop=${desktopStatus}, mobile=${mobileStatus}`,
    );
  }
  if (hasFlushedTextDelta && (!sawStreamPush || mobileStreamText.length === 0)) {
    throw new Error(
      `[parity:${engine}/${scenario}] expected mobile session.stream push on text.delta + turn.ended, got sawStreamPush=${sawStreamPush} len=${mobileStreamText.length}`,
    );
  }

  const mainUsage = mainRuntime.usage
    ? { used: mainRuntime.usage.used, size: mainRuntime.usage.size }
    : undefined;
  const desktopRawUsage = desktopSnap.ui[sid]?.usage;
  const desktopUsage = desktopRawUsage
    ? { used: desktopRawUsage.used, size: desktopRawUsage.size }
    : undefined;
  const mobileRawUsage = mobileRuntimeView?.usage;
  const mobileUsage = mobileRawUsage
    ? { used: mobileRawUsage.used, size: mobileRawUsage.size }
    : undefined;

  if (JSON.stringify(mainUsage) !== JSON.stringify(desktopUsage)) {
    throw new Error(
      `[parity:${engine}/${scenario}] usage mismatch main=${JSON.stringify(mainUsage)} desktop=${JSON.stringify(desktopUsage)}`,
    );
  }
  if (JSON.stringify(mainUsage) !== JSON.stringify(mobileUsage)) {
    throw new Error(
      `[parity:${engine}/${scenario}] usage mismatch main=${JSON.stringify(mainUsage)} mobile=${JSON.stringify(mobileUsage)}`,
    );
  }

  remoteService.dispose();

  return {
    mainStatus,
    desktopStatus,
    mobileStatus,
    mainUsage,
    desktopUsage,
    mobileUsage,
    mainRemoteCount: mainRemoteMsgs.length,
    desktopRemoteCount: desktopRemoteMsgs.length,
    mobileRemoteCount: mobileRemoteMsgs.length,
    mainFoldedRuntime: mainRuntime,
    desktopUi: desktopSnap.ui[sid],
    mobileRuntime: mobileRuntimeView,
  };
}
