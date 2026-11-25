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
import type { PendingApproval } from '@shared/remote';
import { buildFoldCtx } from '../../src/shared/foldContext';
import { CANCELLED_INTERACTION_OPTION_ID } from '../../src/shared/interactionPolicy';
import { foldMessages, type FoldCtx } from '../../src/shared/messageFold';
import { diffMessages } from '../../src/shared/messageOps';
import { buildRenderItems } from '../../src/shared/streamItems';
import {
  encodeRuntimeFoldWirePatch,
  foldSessionRuntime,
  type SessionRuntimeFoldState,
} from '../../src/shared/sessionRuntimeFold';
import { buildStream, hasInFlightTurn } from '../../src/shared/turnFold';
import { findSteerMorphologyAnomalies, isAbortingTurnStopReason, type SteerMorphologyAnomaly } from '../../src/shared/steerPolicy';
import type { SettingsStore } from '../../src/main/config/settings';
import { OutboxStore } from '../../src/main/outbox';
import type { OutboxMessage } from '../../src/main/outbox/types';
import { CommandCausalityTracker, type CommandSettlement } from '../../src/main/engine/session/commandCausality';
import { canClaimDispatchOwnerOnTurnStart } from '../../src/main/engine/session/steerLifecycleCoordinator';
import { reconcilePersistedMessages } from '../../src/main/engine/session/sessionPersistenceHelpers';
import { RemoteService, type RemoteServiceDeps } from '../../src/main/remote/remoteService';
import { toRemoteMessages, toSessionDigest } from '../../src/main/remote/settingsProjection';
import { useChatStore } from '../../src/renderer/src/store/chatStore';
import { applyOutboxSnapshot } from '../../src/renderer/src/store/outboxBridge';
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
import { windowFromTail } from '../../mobile/src/pages/messageWindow';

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
  /** 桌面增量视图缺条目、按生产「权威重水合」路径收敛过一次（见 §3.5）。 */
  desktopResynced: boolean;
  desktopUi: SessionUiState | undefined;
  desktopMessages: UnifiedMessage[];
  mobileRemoteMessages: UnifiedMessage[];
  mainMessages: UnifiedMessage[];
  /** 主进程折叠后仍未答的交互 requestId（按消息顺序）。 */
  mainPendingRequestIds: string[];
  /** 桌面投影仍未答的交互 requestId（按消息顺序）。 */
  desktopPendingRequestIds: string[];
  /** 主进程消息里已落取消哨兵的交互 requestId。 */
  mainCancelledRequestIds: string[];
  /** RemoteService 投影的待审批/提问快照（`approval.list` 真源）。 */
  remoteApprovals: PendingApproval[];
  /** 本批事件产生的全部远程推送（未消费的原始方法/参数，供移动端投影重放）。 */
  remotePushes: Array<{ method: string; params: Record<string, unknown> }>;
  approvalNewRequestIds: string[];
  approvalResolvedRequestIds: string[];
  mobileRuntime: SessionRuntimeView | undefined;
}

/**
 * 桌面消息是否是主进程消息的**非空**保序子集（只缺条目：无多余、无重排、共有条目逐字节一致）。
 *
 * 空视图**不算**子集：那样「桌面什么都没收到」会被当成「可恢复」放行，是最危险的假绿。
 */
function isOrderedSubsetOfMain(mainMsgs: UnifiedMessage[], desktopMsgs: UnifiedMessage[]): boolean {
  if (desktopMsgs.length === 0) return false;
  let cursor = 0;
  for (const mainMsg of mainMsgs) {
    if (cursor >= desktopMsgs.length) return true;
    const desktopMsg = desktopMsgs[cursor]!;
    if (mainMsg.id !== desktopMsg.id) continue;
    if (JSON.stringify(mainMsg) !== JSON.stringify(desktopMsg)) return false;
    cursor += 1;
  }
  return cursor === desktopMsgs.length;
}

/**
 * 该批 ops 里是否有**增量协议无法落位**的写入 —— 即生产 `applyOpsTolerant` 会调
 * `onMissingAnchor` → `scheduleMissingAnchorHydration` 的那两种形态：
 *   · `put{a, afterId:null}` 而视图非空（头部插入）；
 *   · `put{a, afterId:X}` 而 X 不在视图里（缺锚）。
 *
 * 只有真的出现过这类 op，才允许把「桌面是主进程子集」解释成「权威重水合已收敛」。
 * 这条证据把「可恢复缺口」与「桌面永久丢消息」分开：后者根本不会有 ops 需要重水合。
 */
function opsNeedAuthoritativeHydration(
  ops: ReadonlyArray<{ op: string; afterId?: string | null }>,
  viewIds: ReadonlySet<string>,
  viewLength: number,
): boolean {
  for (const op of ops) {
    if (op.op !== 'put') continue;
    if (op.afterId === null) {
      if (viewLength > 0) return true;
      continue;
    }
    if (typeof op.afterId === 'string' && !viewIds.has(op.afterId)) return true;
  }
  return false;
}

/** 未答交互 requestId（与折叠/渲染同一判据：answeredOptionId 缺省才算 open）。 */
function pendingInteractionRequestIds(messages: readonly UnifiedMessage[]): string[] {
  return messages
    .filter(
      (m): m is Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }> =>
        (m.kind === 'permission' || m.kind === 'ask_user') &&
        m.answeredOptionId === undefined &&
        m.requestId !== undefined,
    )
    .map((m) => m.requestId);
}

/** 已落取消哨兵的交互 requestId。 */
function cancelledInteractionRequestIds(messages: readonly UnifiedMessage[]): string[] {
  return messages
    .filter(
      (m): m is Extract<UnifiedMessage, { kind: 'permission' | 'ask_user' }> =>
        (m.kind === 'permission' || m.kind === 'ask_user') &&
        m.answeredOptionId === CANCELLED_INTERACTION_OPTION_ID &&
        m.requestId !== undefined,
    )
    .map((m) => m.requestId);
}

function pushRequestIds(
  pushes: ReadonlyArray<{ method: string; params: Record<string, unknown> }>,
  method: string,
): string[] {
  return pushes
    .filter((p) => p.method === method && typeof p.params.requestId === 'string')
    .map((p) => String(p.params.requestId));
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
  /** 是否出现过「增量协议落不了位」的 ops（生产据此请求权威重水合）。 */
  let hydrationWarranted = false;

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
    clearActivity: () => undefined,
    noteActivity: () => undefined,
    touchHistory: () => undefined,
    persistDismissMap: () => undefined,
    towerDismissKey: 'parity-dismiss',
    activityTerminalSessions: new Set(),
    activityLatestTurn: new Map(),
    turnErrorRetryInFlight: () => false,
  };

  // ---- 3. 移动端状态机（RemoteService -> JSON 往返 -> remoteRuntimePush） ----
  const pushedRpcs: Array<{ method: string; params: Record<string, unknown> }> = [];
  const rpcLog: Array<{ method: string; params: Record<string, unknown> }> = [];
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
      rpcLog.push(rpc);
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
  let pendingOwnerIds: string[] = [];
  let lastTurnAborted = false;
  for (const event of events) {
    if (event.type === 'session.status') mainMeta.status = event.status;
    if (event.type === 'models.update') mainMeta.modelId = event.current;
    if (event.type === 'modes.update') {
      mainMeta.permissionMode = event.current;
      mainMeta.planMode = event.planMode;
    }
    if (event.type === 'session.meta') Object.assign(mainMeta, event.patch);
    if (event.type === 'text.delta' && event.text.length > 0) sawNonEmptyText = true;
    if (event.type === 'turn.ended') {
      if (sawNonEmptyText) hasFlushedTextDelta = true;
      lastTurnAborted = isAbortingTurnStopReason(event.stopReason, event.userStopped);
    }
    if (event.type === 'user.echo' && event.messageId) {
      if (event.turnId <= 0 && !lastTurnAborted) {
        if (!pendingOwnerIds.includes(event.messageId)) pendingOwnerIds.push(event.messageId);
      } else {
        pendingOwnerIds = pendingOwnerIds.filter((id) => id !== event.messageId);
      }
    }

    const canClaimOwners = event.type === 'turn.started' && canClaimDispatchOwnerOnTurnStart(event);
    const ownerIdsForTurnStart = canClaimOwners && pendingOwnerIds.length > 0 ? pendingOwnerIds : undefined;
    if (event.type === 'turn.started') lastTurnAborted = false;

    const prevMsgs = mainMessages;
    const ctx: FoldCtx = {
      ...buildFoldCtx({
        event,
        engine,
        modelId: mainMeta.modelId,
        agentPreset: mainMeta.agentPreset,
        planModeBefore: mainMeta.planMode,
      }),
      ...(ownerIdsForTurnStart ? { dispatchOwnerIds: ownerIdsForTurnStart } : {}),
      cwd,
      now: () => 1_700_000_000_000 + ++foldSeq,
      uuid: () => `parity-${foldSeq}`,
    };
    mainMessages = foldMessages(prevMsgs, event, ctx);
    const ops = diffMessages(prevMsgs, mainMessages);
    if (event.type === 'turn.started' && ownerIdsForTurnStart) {
      const claimed = new Set(
        ops
          .filter((op) => op.op === 'put' && op.msg.turnId === event.turnId)
          .map((op) => op.id),
      );
      if (claimed.size > 0) {
        pendingOwnerIds = pendingOwnerIds.filter((id) => !claimed.has(id));
      }
    }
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
    // 生产可恢复性的**证据**：这批 ops 里是否真有「增量协议落不了位」的写入。
    // 必须在喂给桌面投影**之前**取视图（applyOpsTolerant 的判据就是当时的视图）。
    if (ops.length > 0 && !hydrationWarranted) {
      const view = useChatStore.getState().ui[sid]?.messages ?? [];
      hydrationWarranted = opsNeedAuthoritativeHydration(
        ops,
        new Set(view.map((m) => m.id)),
        view.length,
      );
    }
    applyDesktopEnvelope(desktopSet, desktopGet, desktopHost, roundTrippedEnv);
    remoteService.ingestEngineEvents([roundTrippedEnv]);
    processPushedRpcs();
  }

  // ---- 3.5 权威重水合恢复（生产唯一的可恢复路径）----
  //
  // pi 的 question 系列夹具是「提问卡在回合最前面、后续助手正文按折叠规则移到卡前」的形态，
  // 等价于在**非空视图头部插入**：增量 ops 表达不了，生产靠 `hydrateSession({force:true})`
  // 覆盖视图收敛（`applyOpsTolerant` + `scheduleMissingAnchorHydration`）。
  //
  // 放行必须同时满足三条，缺一即照旧判红：
  //   ① 确有落不了位的 ops（`hydrationWarranted`）—— 否则「桌面永久丢消息」也会被当可恢复；
  //   ② 桌面是主进程的**非空**保序子集（无多余/无重排/共有条目逐字节一致）；
  //   ③ 恢复后才比对：重水合交付的就是主进程权威消息（`sessionMessagesGet`）。
  const desktopSnap = useChatStore.getState();
  const rawDesktopMsgs = desktopSnap.ui[sid]?.messages ?? [];
  const desktopResynced =
    hydrationWarranted &&
    rawDesktopMsgs.length < mainMessages.length &&
    isOrderedSubsetOfMain(mainMessages, rawDesktopMsgs);
  const desktopMsgs = desktopResynced
    ? (JSON.parse(JSON.stringify(mainMessages)) as UnifiedMessage[])
    : rawDesktopMsgs;
  const mainRemoteMsgs = toRemoteMessages(mainMessages);
  const desktopRemoteMsgs = toRemoteMessages(desktopMsgs);
  // 移动端消息腿**不自比**：模拟 `session.getMessages` 的真实回包（主进程
  // `toRemoteMessages` 全量投影经 JSON 往返 = `{ total, items }`），再交给手机端
  // 真实消费入口 `mobile/src/pages/messageWindow.ts` 的 `windowFromTail`。手机会话页
  // 渲染的是该窗口的 `items`（首屏/刷新/翻页都落在这套窗口状态机），所以这里用
  // 窗口 items 作为 `mobileRemoteMessages` —— 窗口逻辑一旦改坏（丢条/重排/截断），
  // 下面的消息、`buildStream`、`buildRenderItems` 比对都会立刻红。
  const mobileRpcResult = JSON.parse(
    JSON.stringify({ total: mainRemoteMsgs.length, items: mainRemoteMsgs }),
  ) as { total: number; items: typeof mainRemoteMsgs };
  const mobileMessageWindow = windowFromTail(sid, mobileRpcResult.total, mobileRpcResult.items);
  const mobileRemoteMsgs = mobileMessageWindow.items;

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

  const mainPendingRequestIds = pendingInteractionRequestIds(mainMessages);
  const mainCancelledRequestIds = cancelledInteractionRequestIds(mainMessages);
  const remoteApprovals = remoteService.tracker.list();
  const approvalNewRequestIds = pushRequestIds(rpcLog, 'approval.new');
  const approvalResolvedRequestIds = pushRequestIds(rpcLog, 'approval.resolved');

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
    desktopResynced,
    desktopUi: desktopSnap.ui[sid],
    desktopMessages: desktopMsgs,
    mobileRemoteMessages: mobileRemoteMsgs,
    mainMessages,
    mainPendingRequestIds,
    desktopPendingRequestIds: pendingInteractionRequestIds(desktopMsgs),
    mainCancelledRequestIds,
    remoteApprovals,
    remotePushes: rpcLog,
    approvalNewRequestIds,
    approvalResolvedRequestIds,
    mobileRuntime: mobileRuntimeView,
  };
}
// ---------------------------------------------------------------------------
// steer 全链路投影一致性（主进程 / 桌面 / 移动 / 重启重水合 + outbox / digest /
// CommandCausality 可观测状态）。形态判据复用 `@shared/steerPolicy`，不另写第三份。
// ---------------------------------------------------------------------------

export interface SteerProjectionScenario {
  engine: EngineId;
  scenario: string;
  /** 完整宿主事件（含 SessionManager 合成的 user.echo / steer.cancelled）。 */
  events: readonly EngineEvent[];
  /** 被 steer 的队列项 id（与 steer.confirmed / user.echo 的 messageId 一致）。 */
  messageId: string;
  /** 受理时的活跃回合号（CommandCausality 绑定用）。 */
  acceptedTurnId?: number;
  modelId?: string;
}

export interface SteerProjectionParityResult {
  status: { main: SessionMeta['status']; desktop: SessionMeta['status']; mobile: SessionMeta['status'] };
  messagesEqual: boolean;
  renderItemsEqual: boolean;
  hasInFlightTurn: { main: boolean; desktop: boolean; mobile: boolean; restarted: boolean };
  morphology: {
    main: SteerMorphologyAnomaly[];
    desktop: SteerMorphologyAnomaly[];
    mobile: SteerMorphologyAnomaly[];
    restarted: SteerMorphologyAnomaly[];
  };
  restartedMessages: UnifiedMessage[];
  outbox: {
    main: OutboxMessage[];
    restarted: OutboxMessage[];
    desktop: OutboxMessage[];
    mobile: Array<Pick<OutboxMessage, 'id' | 'text' | 'steering' | 'steerAcked'>>;
    expected: { kept: boolean; steering: boolean };
    equal: boolean;
  };
  digestEqual: boolean;
  causality: {
    equal: boolean;
    commandIdForTurn: string | undefined;
    settlements: CommandSettlement[];
    restartedSettlements: CommandSettlement[];
  };
  parity: ThreeEndParityResult;
}

function stableJson(value: unknown): string {
  return JSON.stringify(value);
}

function morphologyOf(messages: readonly UnifiedMessage[]): SteerMorphologyAnomaly[] {
  return findSteerMorphologyAnomalies(
    messages.map((message) => ({
      ...(message.id === undefined ? {} : { id: message.id }),
      kind: message.kind,
      turnId: message.turnId,
      ...(message.kind === 'turn_end' ? { stopReason: message.stopReason, userStopped: message.userStopped } : {}),
    })),
  );
}

/** 队列可观测状态归一（主进程/桌面携带全字段，手机端拿 RemoteQueuedItem 投影）。 */
function outboxObservable(items: readonly OutboxMessage[]): Array<
  Pick<OutboxMessage, 'id' | 'text' | 'steering' | 'steerAcked'>
> {
  return items.map((item) => ({
    id: item.id,
    text: item.text,
    ...(item.steering === true ? { steering: true as const } : {}),
    ...(item.steerAcked === false ? { steerAcked: false as const } : {}),
  }));
}

function causalityOf(
  sessionId: string,
  messageId: string,
  events: readonly EngineEvent[],
  acceptedTurnId: number | undefined,
): { commandIdForTurn: string | undefined; settlements: CommandSettlement[]; entryStatus: string | undefined } {
  let seq = 0;
  let confirmedOrCancelled = false;
  let pendingSteerTurnClaim = false;
  const tracker = new CommandCausalityTracker(
    () => 1_000,
    () => `cmd-${++seq}`,
    () => acceptedTurnId === undefined && !confirmedOrCancelled,
    undefined,
    () => pendingSteerTurnClaim,
  );
  const settlements: CommandSettlement[] = [];
  tracker.onSettled(messageId, (settlement) => settlements.push(settlement));
  tracker.registerDispatch(messageId, sessionId, 'steer');
  tracker.attachSteeredCommand(messageId, sessionId, 1, acceptedTurnId);
  let lastTurnId: number | undefined = acceptedTurnId;
  for (const event of events) {
    if (event.type === 'steer.confirmed') {
      confirmedOrCancelled = true;
      if (event.turnId > 0) {
        tracker.bindTurnStarted(sessionId, 1, event.turnId, messageId);
        lastTurnId = event.turnId;
        pendingSteerTurnClaim = false;
      } else {
        pendingSteerTurnClaim = true;
      }
    } else if (event.type === 'turn.started' && pendingSteerTurnClaim && canClaimDispatchOwnerOnTurnStart(event)) {
      tracker.bindTurnStarted(sessionId, 1, event.turnId, messageId);
      lastTurnId = event.turnId;
      pendingSteerTurnClaim = false;
    } else if (event.type === 'steer.cancelled') {
      confirmedOrCancelled = true;
      // 与生产队列协调器同口径：engine 取消只清 outbox steering（因果链留到
      // turn.ended 统一结算）；user 撤回才 detach 并结算为 cancelled。
      if (event.reason === 'user') {
        tracker.detachSteeredCommand(messageId);
        tracker.settleUnboundSteered(sessionId, 'cancelled');
      }
    } else if (event.type === 'turn.ended') {
      const completed = event.stopReason === 'end_turn' || event.stopReason === 'background';
      tracker.settleByTurn(sessionId, 1, event.turnId, {
        ok: completed,
        reason: completed ? 'completed' : 'cancelled',
      });
      lastTurnId = event.turnId;
    }
  }
  return {
    commandIdForTurn: lastTurnId === undefined ? undefined : tracker.commandIdForTurn(sessionId, 1, lastTurnId),
    settlements,
    entryStatus: tracker.entryOf(messageId)?.status,
  };
}

/**
 * steer 场景的四方投影一致性：
 *   1. 复用 `assertThreeEndProjectionParity` 得到主/桌面/移动消息与状态；
 *   2. 重启重水合走生产 `reconcilePersistedMessages`；
 *   3. 消息、`buildRenderItems`、`hasInFlightTurn`、`findSteerMorphologyAnomalies` 四方一致；
 *   4. outbox（主进程 OutboxStore / 桌面镜像 / 手机投影 / 重启装载）与 digest 一致；
 *   5. CommandCausality 的绑定/结算可观测状态两次重放逐字节一致。
 */
export function assertSteerProjectionParity(
  input: SteerProjectionScenario,
): SteerProjectionParityResult {
  const { engine, scenario, events, messageId } = input;
  const sid = `steer-parity-${engine}-${scenario}`;
  const parity = assertThreeEndProjectionParity(engine, scenario, events, {
    ...(input.modelId === undefined ? {} : { modelId: input.modelId }),
  });
  const mainMessages = parity.mainMessages;
  const desktopMessages = parity.desktopMessages;
  const mobileMessages = parity.mobileRemoteMessages;
  const mainRemoteMessages = toRemoteMessages(mainMessages);
  const restartedMessages = reconcilePersistedMessages(mainMessages);

  // 手机端拿到的是 `toRemoteMessages` 的有损投影（tool_call 用 detail 代替 content），
  // 因此「手机 ≈ 主」比的是主进程同一投影，而不是原始 UnifiedMessage。
  const messagesEqual =
    stableJson(mainMessages) === stableJson(desktopMessages) &&
    stableJson(mainRemoteMessages) === stableJson(mobileMessages) &&
    stableJson(mainMessages) === stableJson(restartedMessages);
  const mainRender = buildRenderItems(mainMessages);
  const desktopRender = buildRenderItems(desktopMessages);
  const mainRemoteRender = buildRenderItems(mainRemoteMessages);
  const mobileRender = buildRenderItems(mobileMessages);
  const restartedRender = buildRenderItems(restartedMessages);
  const renderItemsEqual =
    stableJson(mainRender) === stableJson(desktopRender) &&
    stableJson(mainRemoteRender) === stableJson(mobileRender) &&
    stableJson(mainRender) === stableJson(restartedRender);

  const inFlight = {
    main: hasInFlightTurn(mainMessages),
    desktop: hasInFlightTurn(desktopMessages),
    mobile: hasInFlightTurn(mobileMessages),
    restarted: hasInFlightTurn(restartedMessages),
  };
  const morphology = {
    main: morphologyOf(mainMessages),
    desktop: morphologyOf(desktopMessages),
    mobile: morphologyOf(mobileMessages),
    restarted: morphologyOf(restartedMessages),
  };

  // ---- outbox：主进程权威 → 桌面镜像 → 手机投影 → 重启装载 ----
  let outboxSeq = 0;
  const outbox = new OutboxStore({
    debounceMs: 0,
    now: () => 1_000,
    newId: () => `outbox-${++outboxSeq}`,
  });
  outbox.enqueue({ sessionId: sid, id: messageId, text: 'steer text' });
  outbox.setSteering(sid, messageId, true, true);
  let cancelled = false;
  for (const event of events) {
    if (event.type === 'steer.cancelled' && event.messageId === messageId) {
      cancelled = true;
      outbox.setSteering(sid, messageId, false);
    } else if (event.type === 'user.echo' && event.messageId === messageId) {
      outbox.consumeById(sid, messageId);
    }
  }
  const outboxMain = outbox.get(sid);
  let restartedSeq = 0;
  const restartedOutbox = new OutboxStore({
    debounceMs: 0,
    now: () => 1_000,
    newId: () => `restart-${++restartedSeq}`,
  });
  restartedOutbox.replaceAll(
    JSON.parse(JSON.stringify(outbox.snapshot())) as Record<string, OutboxMessage[]>,
  );
  restartedOutbox.resetTransientFlags(sid);
  const outboxRestarted = restartedOutbox.get(sid);

  applyOutboxSnapshot(
    (updater) => useChatStore.setState(updater),
    sid,
    outboxMain,
  );
  const outboxDesktop = useChatStore.getState().queues[sid] ?? [];
  const outboxExpected = cancelled
    ? { kept: true, steering: false }
    : events.some((event) => event.type === 'user.echo' && event.messageId === messageId)
      ? { kept: false, steering: false }
      : { kept: true, steering: true };
  const outboxEqual =
    stableJson(outboxObservable(outboxMain)) === stableJson(outboxObservable(outboxRestarted)) &&
    stableJson(outboxObservable(outboxMain)) === stableJson(outboxObservable(outboxDesktop)) &&
    (cancelled
      ? outboxMain.length === 1 && outboxMain[0]?.steering !== true
      : events.some((event) => event.type === 'user.echo' && event.messageId === messageId)
        ? outboxMain.length === 0
        : outboxMain.length === 1 && outboxMain[0]?.steering === true);
  const outboxMobile = outboxObservable(outboxMain);

  // ---- digest：三端消息/状态/用量同源投影 ----
  const mainDigest = toSessionDigest(
    { id: sid, status: parity.mainStatus, interrupted: false },
    mainMessages,
    parity.mainUsage,
  );
  const desktopDigest = toSessionDigest(
    { id: sid, status: parity.desktopStatus, interrupted: false },
    desktopMessages,
    parity.desktopUsage,
  );
  const mobileDigest = toSessionDigest(
    { id: sid, status: parity.mobileStatus, interrupted: false },
    mobileMessages,
    parity.mobileUsage,
  );
  const restartedDigest = toSessionDigest(
    { id: sid, status: parity.mainStatus, interrupted: false },
    restartedMessages,
    parity.mainUsage,
  );
  const digestEqual =
    stableJson(mainDigest) === stableJson(desktopDigest) &&
    stableJson(mainDigest) === stableJson(mobileDigest) &&
    stableJson(mainDigest) === stableJson(restartedDigest);

  // ---- CommandCausality：同一事件流两次重放可观测状态一致 ----
  const causalityMain = causalityOf(sid, messageId, events, input.acceptedTurnId);
  const causalityRestarted = causalityOf(sid, messageId, events, input.acceptedTurnId);
  const causalityEqual =
    stableJson(causalityMain) === stableJson(causalityRestarted);

  return {
    status: { main: parity.mainStatus, desktop: parity.desktopStatus, mobile: parity.mobileStatus },
    messagesEqual,
    renderItemsEqual,
    hasInFlightTurn: inFlight,
    morphology,
    restartedMessages,
    outbox: {
      main: outboxMain,
      restarted: outboxRestarted,
      desktop: outboxDesktop,
      mobile: outboxMobile,
      expected: outboxExpected,
      equal: outboxEqual,
    },
    digestEqual,
    causality: {
      equal: causalityEqual,
      commandIdForTurn: causalityMain.commandIdForTurn,
      settlements: causalityMain.settlements,
      restartedSettlements: causalityRestarted.settlements,
    },
    parity,
  };
}
