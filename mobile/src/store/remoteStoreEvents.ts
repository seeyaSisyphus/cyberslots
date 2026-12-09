import type { AntigravityAccountPoolSnapshot } from '@shared/antigravity';
import { writeAntigravityPoolCache } from '@shared/antigravityPoolCache';
import type { AntigravityWarmupStatus } from '@shared/antigravityWarmup';
import type { DevicePerformanceMetrics } from '@shared/deviceMetrics';
import { isRemoteUploadPath } from '@shared/mobileAttachmentPolicy';
import { buildSyncEntityKey } from '@shared/remoteEventContracts';
import type { RemoteSyncEnvelopeMeta } from '@shared/remoteSync';
import {
  SUBAGENT_APPLY_EVENT,
  normalizeSubagentApplyStatus,
} from '@shared/subagentApply';
import type { RaceArtifactSelection, WebDebugCard } from '@shared/types';
import { sanitizeSessionLinkDraftItems, type SessionLinkDraftItem } from '@shared/sessionLink';
import { sanitizeWebDebugCard } from '@shared/webDebugCard';
import { sanitizeXAgentDispatch, type XAgentDispatchSpec } from '@shared/xagentDispatch';
import { handleSessionLinkPushEvent, reconcileMobileSessionLinkSettings } from './sessionLinkEvents';

import { approvalPushTag, dismissPushNotifications, reconcileActivePushNotifications } from '../pushDismiss';
import { RpcError } from '../rpc/client';
import type {
  CronRun,
  PendingApproval,
  PublicSettings,
  RemoteCronTask,
  RemoteNotificationItem,
  RemoteQueuedItem,
  RemoteQueueConsumedItem,
  RemoteRaceUpdatedEvent,
  RemoteSelectionRef,
  RemoteUserAttachment,
  SessionDigest,
  SessionSummary,
  SubagentApplyStatus,
} from '../rpc/protocol';
import { normalizeDispatchAborted } from './dispatchAborted';
import { reduceRaceUpdatedPush } from './raceSnapshotReducer';
import { clearRuntimeSwarmOnUndo, shouldClearSwarmDismiss } from './remoteRuntimePush';
import { archivedPatchFor, mergeVisibleSessions, upsertSession } from './sessionListReconcile';
import { applyStreamChunk, type StreamBufferEntry } from './streamBuffer';
import { remoteSyncGate, type PullToken } from './syncRequestGate';
import { applyTaskProgressEvent, applyToolActivityEvent, pruneTaskProgressForSession } from './taskProgressOverlay';
import type { RemoteStore } from './remoteStore';

/** 排队消息（手机端 outbox 镜像）。桌面队列是唯一权威：busy 时发送经
 *  session.enqueue RPC 委托给桌面（synced:true = 已委托，仅展示不本地派发）。 */
export interface QueuedMessage {
  id: string;
  text: string;
  createdAt: number;
  imageCount?: number;
  imageDatas?: RemoteUserAttachment[];
  /** 非图片附件张数（持久化保留；本体在 documentDatas，纯内存）。 */
  documentCount?: number;
  /** 非图片附件载荷（纯内存；编辑回填/补发时与 imageDatas 合并上送）。 */
  documentDatas?: RemoteUserAttachment[];
  /** 文件引用魔法贴路径（非图片附件）。 */
  fileAttachments?: string[];
  /** 选区/赛马产物魔法贴投影（气泡/队列行预览与编辑重建用）。 */
  selections?: RemoteSelectionRef[];
  /** 内置浏览器调试数据魔法贴元数据（队列行摘要展示用）。 */
  webDebugCard?: WebDebugCard;
  /** 仅内存：手机本机创建的赛马产物完整选区快照（重发/引导/编辑用，持久化时剥离）。 */
  localSelections?: RaceArtifactSelection[];
  /** 已委托桌面队列。 */
  synced?: boolean;
  /** 解除配对 / 换目标保留的未发送本地项，暂停自动派发。 */
  paused?: boolean;
  /** 引导已注入运行中回合、等待引擎消费（桌面快照推送的瞬态标记）。 */
  steering?: boolean;
  /** steer 是否已被引擎受理：false = 仍在途/尚未受理。 */
  steerAcked?: boolean;
  /** 不确定是否送达的超时兜底项。 */
  retryNonce?: string;
  /** 最近一次派发尝试时间戳。 */
  retryAt?: number;
  /** session.enqueue 超时兜底项关联的原 clientId。 */
  fallbackForClientId?: string;
  /** 目标模式提交的队列项。 */
  goal?: boolean;
  /** 本队列项挂载的单次跨引擎委派目标。 */
  xagentDispatch?: XAgentDispatchSpec;
  /** 本队列项附带的跨对话只读引用。 */
  sessionLinks?: SessionLinkDraftItem[];
}

/** 队列项 `fileAttachments` 清洗：只保留真正的工作区文件引用，排除上传文档。 */
export function workspaceFileRefs(paths: string[] | undefined): string[] | undefined {
  if (!paths?.length) return undefined;
  const kept = paths.filter((p) => !isRemoteUploadPath(p));
  return kept.length > 0 ? kept : undefined;
}

/** 全量刷新兜底清理：会话已回 idle/error/closed，清掉遗留的 dispatching/stream/thinking 标。 */
export function stripStaleActivity(
  summaries: SessionSummary[],
  dispatching: Record<string, boolean>,
  streamBySession: Record<string, StreamBufferEntry>,
  thinkingBySession?: Record<string, StreamBufferEntry>,
): Partial<Pick<RemoteStore, 'dispatching' | 'streamBySession' | 'thinkingBySession'>> {
  let touched = false;
  let thinkingTouched = false;
  const d = { ...dispatching };
  const s = { ...streamBySession };
  const th = thinkingBySession ? { ...thinkingBySession } : undefined;
  for (const sum of summaries) {
    if (sum.status === 'idle' || sum.status === 'error' || sum.status === 'closed') {
      if (d[sum.id] !== undefined) {
        delete d[sum.id];
        touched = true;
      }
      if (s[sum.id] !== undefined) {
        delete s[sum.id];
        touched = true;
      }
      if (th && th[sum.id] !== undefined) {
        delete th[sum.id];
        thinkingTouched = true;
      }
    }
  }
  if (!touched && !thinkingTouched) return {};
  return {
    ...(touched ? { dispatching: d, streamBySession: s } : {}),
    ...(thinkingTouched && th ? { thinkingBySession: th } : {}),
  };
}

export type SettledRpc<T> = { ok: true; v: T; sync?: RemoteSyncEnvelopeMeta } | { ok: false; err: unknown };

export interface RefreshAllSyncTokens {
  sessions?: PullToken;
  approvals?: PullToken;
  notifications?: PullToken;
  crons?: PullToken;
  settings?: PullToken;
}

function abortRefreshTokens(tokens?: RefreshAllSyncTokens): void {
  if (!tokens) return;
  if (tokens.sessions) remoteSyncGate.abortPull(tokens.sessions);
  if (tokens.approvals) remoteSyncGate.abortPull(tokens.approvals);
  if (tokens.notifications) remoteSyncGate.abortPull(tokens.notifications);
  if (tokens.crons) remoteSyncGate.abortPull(tokens.crons);
  if (tokens.settings) remoteSyncGate.abortPull(tokens.settings);
}

/** 归并 `refreshAll` 的六路并发行情并生成安全 store patch（过期 refreshAll 整体让位；仅 session.list 被并发 refreshSessions 抢先时只让位 sessions，其余四域照常按各自同步车道落地）。 */
export function resolveRefreshAllPatch(
  params: {
    /** refreshAll 自身代次（仅被更新的 refreshAll 抬升；并发 refreshSessions 不抬此代次）。 */
    epoch: number;
    currentEpoch: number;
    /** session.list 共享代次（refreshAll 与 refreshSessions 共用）；缺省回退 epoch/currentEpoch。 */
    sessionEpoch?: number;
    currentSessionEpoch?: number;
    archivedEpoch: number;
    results: [
      SettledRpc<SessionSummary[]>,
      SettledRpc<SessionSummary[]>,
      SettledRpc<PendingApproval[]>,
      SettledRpc<RemoteNotificationItem[]>,
      SettledRpc<RemoteCronTask[]>,
      SettledRpc<PublicSettings>,
    ];
    isBuried: (id: string) => boolean;
    syncTokens?: RefreshAllSyncTokens;
  },
  current: RemoteStore,
): {
  patch?: Partial<RemoteStore>;
  safeNotifications: RemoteNotificationItem[];
  safeApprovals: PendingApproval[];
  ok: boolean;
  linkDown: boolean;
  superseded: boolean;
} {
  const [sR, aR, apR, nR, cR, stR] = params.results;
  const linkLevel = (err: unknown): boolean =>
    err instanceof RpcError ? err.code === 4029 || err.code === -32000 : true;
  const linkDown = params.results.some((r) => !r.ok && linkLevel(r.err));
  const safeArchived = aR.ok && Array.isArray(aR.v) ? aR.v : current.archivedSessions;
  const archivedPatch = archivedPatchFor(params.archivedEpoch, current.archivedSessions, safeArchived);

  if (params.epoch !== params.currentEpoch) {
    abortRefreshTokens(params.syncTokens);
    const patch = Object.keys(archivedPatch).length > 0 ? archivedPatch : undefined;
    return {
      patch,
      safeNotifications: current.notifications,
      safeApprovals: current.approvals,
      ok: params.results.every((r) => r.ok),
      linkDown,
      superseded: true,
    };
  }

  const toks = params.syncTokens;
  const sessionEpoch = params.sessionEpoch ?? params.epoch;
  const currentSessionEpoch = params.currentSessionEpoch ?? params.currentEpoch;
  const sessionSuperseded = sessionEpoch !== currentSessionEpoch;

  let safeCrons = current.crons;
  let cronsApplied = false;
  if (cR.ok && Array.isArray(cR.v)) {
    if (!toks?.crons || remoteSyncGate.acceptScalarPull(toks.crons, cR.sync).accept) {
      safeCrons = cR.v;
      cronsApplied = true;
    }
  } else if (toks?.crons) {
    remoteSyncGate.abortPull(toks.crons);
  }

  let safeApprovals = current.approvals;
  let approvalsApplied = false;
  if (apR.ok && Array.isArray(apR.v)) {
    if (toks?.approvals) {
      const reconciled = remoteSyncGate.resolveCollectionPull(
        toks.approvals,
        current.approvals,
        apR.v,
        (a) => buildSyncEntityKey(a.sessionId, a.requestId),
        apR.sync,
      );
      if (reconciled.applied) {
        safeApprovals = reconciled.items;
        approvalsApplied = true;
      }
    } else {
      safeApprovals = apR.v;
      approvalsApplied = true;
    }
  } else if (toks?.approvals) {
    remoteSyncGate.abortPull(toks.approvals);
  }

  let safeNotifications = current.notifications;
  let notificationsApplied = false;
  if (nR.ok && Array.isArray(nR.v)) {
    if (!toks?.notifications || remoteSyncGate.acceptScalarPull(toks.notifications, nR.sync).accept) {
      safeNotifications = nR.v;
      notificationsApplied = true;
    }
  } else if (toks?.notifications) {
    remoteSyncGate.abortPull(toks.notifications);
  }

  let safeSettings = current.settings;
  let settingsApplied = false;
  if (stR.ok && stR.v && Array.isArray(stR.v.engineOrder)) {
    if (!toks?.settings || remoteSyncGate.acceptScalarPull(toks.settings, stR.sync).accept) {
      safeSettings = stR.v;
      settingsApplied = true;
    }
  } else if (toks?.settings) {
    remoteSyncGate.abortPull(toks.settings);
  }

  const basePatch: Partial<RemoteStore> = {
    ...archivedPatch,
    ...(approvalsApplied ? { approvals: safeApprovals } : {}),
    ...(notificationsApplied ? { notifications: safeNotifications } : {}),
    ...(cronsApplied ? { crons: safeCrons } : {}),
    ...(settingsApplied ? { settings: safeSettings } : {}),
  };

  let patch: Partial<RemoteStore> | undefined = Object.keys(basePatch).length > 0 ? basePatch : undefined;
  if (!sessionSuperseded && sR.ok && Array.isArray(sR.v)) {
    const filtered = sR.v.filter((s) => !params.isBuried(s.id));
    let nextList = filtered;
    let sessionsApplied = true;
    if (toks?.sessions) {
      const reconciled = remoteSyncGate.resolveCollectionPull(
        toks.sessions,
        current.sessions,
        filtered,
        (s) => s.id,
        sR.sync,
      );
      sessionsApplied = reconciled.applied;
      nextList = reconciled.items;
    }
    if (sessionsApplied) {
      const visible = mergeVisibleSessions(current.sessions, nextList);
      patch = {
        ...basePatch,
        sessions: visible,
        sessionsLoaded: true,
        ...stripStaleActivity(visible, current.dispatching, current.streamBySession, current.thinkingBySession),
      };
    }
  } else if (toks?.sessions) {
    remoteSyncGate.abortPull(toks.sessions);
  }

  return {
    patch,
    safeNotifications,
    safeApprovals,
    ok: params.results.every((r) => r.ok),
    linkDown,
    superseded: false,
  };
}

/** 合入桌面权威队列快照，同时保留本机未委托条目与暂存媒体负载。 */
export function buildQueuedSnapshotList(prev: QueuedMessage[], items: RemoteQueuedItem[]): QueuedMessage[] {
  const projectedIds = new Set(items.map((it) => it.id));
  const locals = prev.filter(
    (q) => !q.synced && !projectedIds.has(q.id) && !(q.fallbackForClientId && projectedIds.has(q.fallbackForClientId)),
  );
  const projected: QueuedMessage[] = items.map((it) => {
    const old = prev.find((q) => q.id === it.id) ?? prev.find((q) => q.fallbackForClientId === it.id);
    return {
      id: it.id,
      text: it.text,
      createdAt: old?.createdAt ?? Date.now(),
      imageCount: it.imageCount ?? old?.imageDatas?.length,
      imageDatas: old?.imageDatas,
      documentCount: it.documentCount ?? old?.documentDatas?.length ?? old?.documentCount,
      documentDatas: old?.documentDatas,
      fileAttachments: workspaceFileRefs(it.fileAttachments) ?? workspaceFileRefs(old?.fileAttachments),
      ...(it.selections?.length ? { selections: it.selections } : old?.selections?.length ? { selections: old.selections } : {}),
      ...(sanitizeWebDebugCard(it.webDebugCard ?? old?.webDebugCard) ? { webDebugCard: sanitizeWebDebugCard(it.webDebugCard ?? old?.webDebugCard) } : {}),
      ...(old?.localSelections?.length ? { localSelections: old.localSelections } : {}),
      steering: it.steering,
      steerAcked: it.steerAcked === false ? false : undefined,
      goal: it.goal || undefined,
      xagentDispatch: sanitizeXAgentDispatch(it.xagentDispatch ?? old?.xagentDispatch),
      ...(sanitizeSessionLinkDraftItems(it.sessionLinks ?? old?.sessionLinks)
        ? { sessionLinks: sanitizeSessionLinkDraftItems(it.sessionLinks ?? old?.sessionLinks) }
        : {}),
      synced: true,
    };
  });
  return [...locals, ...projected];
}

export interface RemoteEventDeps {
  call: <T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number) => Promise<T>;
  /** 账号池 WeakMap 缓存键（必须与订阅侧一致，即未经 `.bind()` 的 `client.call` 原函数引用）。 */
  poolCacheKey?: object;
  scheduleListRefresh: () => void;
  scheduleDigestRefresh: () => void;
  isSessionBuried: (sessionId: string) => boolean;
  clearCtxOverflow: (sessionId: string, usage: { used: number; size: number } | undefined) => void;
  foldRuntimePush: (p: Record<string, unknown>, cur: RemoteStore['runtimeBySession'][string]) => { sessionId: string; merged: RemoteStore['runtimeBySession'][string]; usage?: { used: number; size: number } } | undefined;
  foldUsagePush: (p: Record<string, unknown>, cur: RemoteStore['runtimeBySession'][string]) => { sessionId: string; merged: RemoteStore['runtimeBySession'][string] } | undefined;
}

/** 处理单条 relay 推送事件并更新 remoteStore 状态。 */
export function applyRemoteStoreEvent(
  method: string,
  paramsRaw: unknown,
  set: (partial: Partial<RemoteStore>) => void,
  get: () => RemoteStore,
  deps: RemoteEventDeps,
  sync?: RemoteSyncEnvelopeMeta,
): void {
  const p = (paramsRaw ?? {}) as Record<string, unknown>;
  switch (method) {
    case 'device.metrics': {
      set({ deviceMetrics: p as unknown as DevicePerformanceMetrics });
      break;
    }
    case 'antigravity.warmup': {
      if (!remoteSyncGate.acceptPush('antigravityWarmup', '*', sync).accept) break;
      set({ antigravityWarmupStatus: p as unknown as AntigravityWarmupStatus });
      break;
    }
    case 'antigravity.accountsUpdated': {
      if (Array.isArray(p.accounts)) {
        writeAntigravityPoolCache(deps.poolCacheKey ?? deps.call, p as unknown as AntigravityAccountPoolSnapshot);
      }
      break;
    }
    case 'settings.updated': {
      if (!Array.isArray(p.engineOrder)) break;
      if (!remoteSyncGate.acceptPush('settings', '*', sync).accept) break;
      const nextSettings = p as unknown as PublicSettings;
      set({ settings: nextSettings });
      reconcileMobileSessionLinkSettings(nextSettings);
      break;
    }
    case SUBAGENT_APPLY_EVENT: {
      const status = normalizeSubagentApplyStatus(paramsRaw);
      if (status && remoteSyncGate.acceptPush('subagentApply', status.engine, sync).accept) {
        get().setSubagentApplyStatus(status);
      }
      break;
    }
    case 'race.updated': {
      const payload = p as unknown as RemoteRaceUpdatedEvent;
      const cur = get();
      const res = reduceRaceUpdatedPush(
        {
          races: cur.races ?? [],
          raceViewModels: cur.raceViewModels ?? {},
          raceCursors: cur.raceCursors ?? {},
        },
        payload,
      );
      if (res.nextState) {
        set(res.nextState);
      } else if (res.fetchRaceId) {
        void get().loadRace(res.fetchRaceId);
      } else if (res.refetchAll) {
        void get().refreshRaces();
      }
      break;
    }
    case 'archive.deleteFlow': {
      // 归档批量删除的宿主投影：在途进度 / 停止态 / 收尾结算的唯一真源。
      get().applyArchiveDeleteFlowStatus(paramsRaw);
      break;
    }
    case 'session.listChanged':
      deps.scheduleListRefresh();
      break;
    case 'session.updated': {
      const summary = p as unknown as SessionSummary;
      if (!summary?.id || deps.isSessionBuried(summary.id)) break;
      if (!remoteSyncGate.acceptPush('sessions', summary.id, sync).accept) break;
      set({
        sessions: upsertSession(get().sessions, summary),
      });
      deps.scheduleDigestRefresh();
      if (
        summary.status === 'idle' ||
        summary.status === 'error' ||
        summary.status === 'closed'
      ) {
        const d = { ...get().dispatching };
        const s = { ...get().streamBySession };
        const th = { ...get().thinkingBySession };
        const hadD = d[summary.id] !== undefined;
        const cur = s[summary.id];
        const curTh = th[summary.id];
        if (hadD) delete d[summary.id];
        if (cur && !cur.ended) s[summary.id] = { ...cur, ended: true };
        if (curTh && !curTh.ended) th[summary.id] = { ...curTh, ended: true };
        if (hadD || (cur && !cur.ended) || (curTh && !curTh.ended)) {
          set({ dispatching: d, streamBySession: s, thinkingBySession: th });
        }
        if (summary.status === 'closed') {
          const localList = get().queues[summary.id];
          if (localList?.some((q) => !q.synced && q.steering)) {
            for (const q of localList) {
              if (!q.synced && q.steering) get().setQueuedSteering(summary.id, q.id, false, false);
            }
          }
        }
      }
      break;
    }
    case 'session.dispatchAborted': {
      const sid = String(p.sessionId);
      set({ dispatchAborted: { ...get().dispatchAborted, [sid]: normalizeDispatchAborted(p) } });
      break;
    }
    case 'session.dispatching': {
      const dispatching = { ...get().dispatching, [String(p.sessionId)]: !!p.active };
      set({ dispatching });
      deps.scheduleDigestRefresh();
      break;
    }
    case 'session.turnEnded': {
      const sid = String(p.sessionId);
      const cur = get().streamBySession[sid];
      const streamBySession = { ...get().streamBySession };
      if (cur) streamBySession[sid] = { ...cur, ended: true };
      const curTh = get().thinkingBySession[sid];
      const thinkingBySession = { ...get().thinkingBySession };
      if (curTh) thinkingBySession[sid] = { ...curTh, ended: true };
      const dispatching = { ...get().dispatching };
      delete dispatching[sid];
      set({ streamBySession, thinkingBySession, dispatching });
      get().invalidateMessages(sid);
      deps.scheduleDigestRefresh();
      break;
    }
    case 'session.invalidate': {
      const sid = String(p.sessionId);
      if (p.reason === 'undo') {
        get().clearStream(sid);
        const runtimeBySession = clearRuntimeSwarmOnUndo(get().runtimeBySession, sid);
        set({
          taskProgressByKey: pruneTaskProgressForSession(get().taskProgressByKey, sid),
          ...(runtimeBySession ? { runtimeBySession } : {}),
        });
        if (sid in get().swarmDismissed) get().dismissSwarm(sid, '');
      }
      get().invalidateMessages(sid);
      break;
    }
    case 'session.stream': {
      const sid = String(p.sessionId);
      if (document.hidden) break;
      const turnId = Number(p.turnId);
      const append = String(p.append ?? '');
      const offset = typeof p.offset === 'number' && Number.isFinite(p.offset) ? p.offset : undefined;
      const cur = get().streamBySession[sid];
      const { next, needResync } = applyStreamChunk(cur, { turnId, append, offset });
      const curTh = get().thinkingBySession[sid];
      const closeThinking = curTh && curTh.turnId === turnId && !curTh.ended;
      const patch: Partial<RemoteStore> = {};
      if (next !== cur) {
        patch.streamBySession = { ...get().streamBySession, [sid]: next };
      }
      if (closeThinking) {
        patch.thinkingBySession = { ...get().thinkingBySession, [sid]: { ...curTh, ended: true } };
      }
      if (patch.streamBySession || patch.thinkingBySession) set(patch);
      if (needResync) get().invalidateMessages(sid);
      break;
    }
    case 'session.thinking': {
      const sid = String(p.sessionId);
      const turnId = Number(p.turnId);
      const ended = p.ended === true;
      if (document.hidden) {
        if (ended) {
          const cur = get().thinkingBySession[sid];
          if (cur && cur.turnId === turnId && !cur.ended) {
            set({ thinkingBySession: { ...get().thinkingBySession, [sid]: { ...cur, ended: true } } });
          }
        }
        break;
      }
      const append = String(p.append ?? '');
      const offset = typeof p.offset === 'number' && Number.isFinite(p.offset) ? p.offset : undefined;
      const reset = p.reset === true;
      const messageId = typeof p.messageId === 'string' && p.messageId ? p.messageId : undefined;
      const cur = get().thinkingBySession[sid];
      const { next, needResync } = applyStreamChunk(cur, { turnId, append, offset, reset, ended, messageId });
      if (next !== cur) {
        set({ thinkingBySession: { ...get().thinkingBySession, [sid]: next } });
      }
      if (needResync) get().invalidateMessages(sid);
      break;
    }
    case 'session.runtime': {
      const next = deps.foldRuntimePush(p, get().runtimeBySession[String(p.sessionId)]);
      if (!next) break;
      set({ runtimeBySession: { ...get().runtimeBySession, [next.sessionId]: next.merged } });
      if (shouldClearSwarmDismiss(next.merged, get().swarmDismissed, next.sessionId)) {
        get().dismissSwarm(next.sessionId, '');
      }
      deps.clearCtxOverflow(next.sessionId, next.usage);
      break;
    }
    case 'usage.update': {
      const next = deps.foldUsagePush(p, get().runtimeBySession[String(p.sessionId)]);
      if (next) get().setRuntime(next.sessionId, next.merged);
      break;
    }
    case 'approval.new': {
      const card = p as unknown as PendingApproval;
      if (!card?.sessionId || !card?.requestId) break;
      if (!remoteSyncGate.acceptPush('approvals', buildSyncEntityKey(card.sessionId, card.requestId), sync).accept) break;
      set({ approvals: [...get().approvals.filter((a) => !(a.sessionId === card.sessionId && a.requestId === card.requestId)), card] });
      break;
    }
    case 'approval.resolved': {
      const sid = String(p.sessionId ?? '');
      const rid = String(p.requestId ?? '');
      if (!sid || !rid) break;
      if (!remoteSyncGate.acceptPush('approvals', buildSyncEntityKey(sid, rid), sync).accept) break;
      const approvals = get().approvals.filter((a) => !(a.sessionId === sid && a.requestId === rid));
      set({ approvals });
      void dismissPushNotifications([approvalPushTag(rid)]);
      reconcileActivePushNotifications(get().notifications, approvals);
      break;
    }
    case 'notification.updated': {
      if (!remoteSyncGate.acceptPush('notifications', '*', sync).accept) break;
      const next = Array.isArray(p.items) ? (p.items as RemoteNotificationItem[]) : [];
      set({ notifications: next });
      reconcileActivePushNotifications(next, get().approvals);
      break;
    }
    case 'cron.updated': {
      if (!Array.isArray(p.items)) break;
      if (!remoteSyncGate.acceptPush('crons', '*', sync).accept) break;
      set({ crons: p.items as RemoteCronTask[] });
      break;
    }
    case 'cron.runsUpdated': {
      if (!Array.isArray(p.runs)) break;
      if (!remoteSyncGate.acceptPush('cronRuns', '*', sync).accept) break;
      set({ cronRuns: p.runs as CronRun[] });
      break;
    }
    case 'session.queued': {
      const qsid = typeof p.sessionId === 'string' ? p.sessionId : '';
      if (!qsid) break;
      if (!remoteSyncGate.acceptPush('queues', qsid, sync).accept) break;
      const qitems = Array.isArray(p.items) ? (p.items as RemoteQueuedItem[]) : [];
      get().applyQueuedSnapshot(qsid, qitems);
      break;
    }
    case 'session.steerCancelled': {
      const scSid = typeof p.sessionId === 'string' ? p.sessionId : '';
      const scMsgId = typeof p.messageId === 'string' ? p.messageId : '';
      if (!scSid || !scMsgId) break;
      const localList = get().queues[scSid];
      if (localList?.some((q) => !q.synced && q.id === scMsgId && q.steering)) {
        get().setQueuedSteering(scSid, scMsgId, false, false);
      }
      break;
    }
    case 'session.queueConsumed': {
      const csid = typeof p.sessionId === 'string' ? p.sessionId : '';
      const citem = p.item as RemoteQueueConsumedItem | undefined;
      if (csid && citem && typeof citem.id === 'string' && typeof citem.text === 'string') {
        get().noteQueueConsumed(csid, citem);
      }
      break;
    }
    case 'session.toolActivity': {
      const sid = typeof p.sessionId === 'string' ? p.sessionId : '';
      const kind = p.kind === 'browser' || p.kind === 'computer' ? p.kind : '';
      if (!sid || !kind) break;
      if (!remoteSyncGate.acceptPush('toolActivity', buildSyncEntityKey(sid, kind), sync).accept) break;
      set({ toolActivity: applyToolActivityEvent(get().toolActivity, p) });
      break;
    }
    case 'session.taskProgress': {
      set({ taskProgressByKey: applyTaskProgressEvent(get().taskProgressByKey, p) });
      break;
    }
    case 'sessionLink.changed': {
      handleSessionLinkPushEvent(p, sync);
      break;
    }
    default:
      break;
  }
}

export type { SessionDigest, SubagentApplyStatus };
