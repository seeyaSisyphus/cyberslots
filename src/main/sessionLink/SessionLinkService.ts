/**
 * SessionLinkService — 跨对话互读与直接委派的核心领域协调器。
 *
 * 职责：
 * - 统一收口 UI（`submitFromUi`）与 MCP 工具（`handleToolCall`）两条通道，共用同一套
 *   资格校验、跨工作区访问控制、防环路守卫（`sessionLinkLoopGuard`）及上下文切片物化；
 * - 派发模型执行权唯一语义：包含 `dispatch` 链接时**仅目标会话跑模型**，宿主只写入
 *   `kind: 'system'` (`notice.type === 'sessionLink'`) 审计卡；
 * - 支持 `awaitReturn` 结果自动回传（`CommandCausalityTracker.onSettled` 驱动，带 800ms
 *   聚合防抖、用户输入让路及停止/错误锁存 fail-closed）。
 */

import { randomUUID } from 'node:crypto';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { serializeSelections } from '@shared/selectionChips';
import {
  DEFAULT_SESSION_LINK_SETTINGS,
  SESSION_LINK_PROTOCOL_VERSION,
  SESSION_LINK_TOTAL_READ_CHARS,
  computeWorkspaceScopeKey,
  deriveSessionLinkExecutionPlan,
  isEligibleSessionLinkTarget,
  isSessionHiddenFromLinkCatalog,
  sanitizeSessionLinkDraftItems,
  validateRawSessionLinkDispatchRequest,
  type SessionLinkCandidate,
  type SessionLinkDispatchAck,
  type SessionLinkDraftItem,
  type SessionLinkLoopReason,
  type SessionLinkOutlineResponse,
  type SessionLinkReadScope,
  type SessionLinkRecordView,
  type SessionLinkSystemNotice,
  type SessionLinkUiStateSnapshot,
} from '@shared/sessionLink';
import { validateSessionLinkDispatchInput } from '@shared/sessionLinkChips';
import type { SessionSliceOutput } from '@shared/sessionLinkSlice';
import {
  evaluateSessionLinkDispatchGuard,
  resolveActiveChainLineage,
} from '@shared/sessionLinkLoopGuard';
import { SessionScopedRegistry } from '@shared/sessionScopedRegistry';
import type { McpToolCallMeta, McpToolResult } from '../infra/mcpLoopback';
import { log } from '../log/logger';
import { SessionLinkReader } from './SessionLinkReader';
import {
  SessionLinkTurnQuotaTracker,
  handleSessionLinkMcpToolCall,
} from './sessionLinkMcpHandler';
import {
  assembleAutoReturnBatch,
  buildDispatchedAuditNotice,
  buildDispatchTargetPromptArtifacts,
  buildLoopBlockedArtifacts,
  buildReturnedAuditNotice,
  buildSessionsMcpManifestJson,
  classifyAutoReturnGate,
  classifySettlementFailure,
  clearNonceEntriesForSession,
  computeDispatchBudgetAllocation,
  computeSubmitNonceKey,
  createDispatchRecordAndPromptMeta,
  createSessionLinkAlert,
  evictNonceCacheIfFull,
  extractRawDispatchTargetId,
  extractTurnSummary,
  extractUiDispatchSourceContext,
  formatAuditNoticeFallbackText,
  hasMidFlightDispatchAborted,
  lookupNonceReplayAck,
  recoverOrphanRecordFromOutbox,
  resolveDispatchStopOrCancelError,
  safeSessionLinkError,
  validateSourceContextDispatchSnapshot,
} from './sessionLinkReturnHelpers';
import type { SessionLinkStore } from './SessionLinkStore';
import type {
  CommandSettlementView,
  SessionLinkNotifyPort,
  SessionLinkReadSliceRequest,
  SessionLinkServicePort,
  SessionLinkSessionPort,
  SessionLinkSettingsPort,
  SessionLinkSubmitUiRequest,
} from './ports';

const AUTO_RETURN_DEBOUNCE_MS = 800;
const AUTO_RETURN_TYPING_YIELD_MS = 12_000;
const AUTO_RETURN_RETRY_DELAY_MS = 1_500;
const AUTO_RETURN_MAX_BACKOFF_MS = 12_000;
const COMPLETION_RETRY_MAX_BACKOFF_MS = 30_000;
const MAX_COMPLETION_RETRIES = 32;
const MAX_ACTIVE_LINKS = 200;
const MAX_NONCE_CACHE = 128;

export interface SessionLinkServiceDeps {
  sessions: SessionLinkSessionPort;
  settings: SessionLinkSettingsPort;
  store: SessionLinkStore;
  notify: SessionLinkNotifyPort;
  now?: () => number;
  returnDebounceMs?: number;
  completionRetryBaseMs?: number;
}

export class SessionLinkService implements SessionLinkServicePort {
  private readonly reader: SessionLinkReader;
  private readonly sessionResources = new SessionScopedRegistry({
    evictionPolicy: { kind: 'session-bound' },
  });
  private readonly quotas = new SessionLinkTurnQuotaTracker(this.sessionResources);
  private readonly closedSessions = new Set<string>();
  private readonly archivedStates = new Map<string, boolean>();
  private readonly unarchivedWakeSources = new Set<string>();
  private readonly composerActiveUntil = this.sessionResources.createMap<string, number>();
  private readonly lifecycleEpoch = new Map<string, number>();
  private readonly deletionEpoch = new Map<string, number>();
  private readonly pendingReturns = new Map<
    string,
    { timer?: ReturnType<typeof setTimeout>; linkIds: string[]; retries: number; alerted?: boolean }
  >();
  private readonly deferredReturnSources = new Set<string>();
  private readonly errorHoldAlerted = new Set<string>();
  private readonly deferredSummaryReads = new Map<
    string,
    { settlement: CommandSettlementView; attempt: number; targetWasClosed?: boolean }
  >();
  private readonly settlementRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly completionInFlight = new Set<string>();
  private readonly autoReturnInFlight = new Set<string>();
  private readonly deletedBeforeInit = new Set<string>();
  private readonly dismissedBeforeInit = new Set<string>();
  private initialized = false;
  private readonly settlementUnsubs = new Map<string, () => void>();
  private readonly nonceCache = new Map<string, SessionLinkDispatchAck | Promise<SessionLinkDispatchAck>>();
  private readonly nonceMeta = new Map<string, { sourceSessionId: string; targetSessionId?: string }>();
  private stopped = false;
  private readonly now: () => number;
  private readonly returnDebounceMs: number;
  private readonly completionRetryBaseMs: number;

  constructor(private readonly deps: SessionLinkServiceDeps) {
    this.reader = new SessionLinkReader(deps.sessions, deps.settings);
    this.now = deps.now ?? (() => Date.now());
    this.returnDebounceMs = deps.returnDebounceMs ?? AUTO_RETURN_DEBOUNCE_MS;
    this.completionRetryBaseMs = Math.max(1, deps.completionRetryBaseMs ?? 250);
  }

  private syncArchivedTransition(meta: SessionMeta | undefined): void {
    if (!meta) return;
    const isArchived = Boolean(meta.archived);
    const prev = this.archivedStates.get(meta.id);
    if (prev !== isArchived) this.archivedStates.set(meta.id, isArchived);
    if (prev === true && !isArchived) {
      this.closedSessions.delete(meta.id);
      this.unarchivedWakeSources.add(meta.id);
    } else if (isArchived) {
      this.unarchivedWakeSources.delete(meta.id);
    }
  }

  private isSessionBusyOrQueued(sessionId: string): boolean {
    return (
      this.deps.sessions.isSessionBusy(sessionId) ||
      this.deps.sessions.isDispatching?.(sessionId) === true ||
      (this.deps.sessions.outboxList?.(sessionId)?.length ?? 0) > 0
    );
  }

  private isSourceClosed(sessionId: string, meta?: SessionMeta): boolean {
    const m = meta ?? this.deps.sessions.metaOf(sessionId);
    if (!m) return true;
    if (this.closedSessions.has(sessionId) && m.status !== 'running') return true;
    if (m.status === 'closed') return !this.unarchivedWakeSources.has(sessionId);
    return false;
  }

  async init(): Promise<void> {
    await this.deps.store.ensureLoaded();
    if (this.stopped) return;
    let preInitChanged = false;
    for (const deletedId of this.deletedBeforeInit) {
      if (this.applyDeletedSessionToStore(deletedId)) preInitChanged = true;
    }
    this.deletedBeforeInit.clear();
    for (const scope of this.dismissedBeforeInit) {
      if (this.deps.store.dismissAlerts(scope === '*' ? undefined : scope)) preInitChanged = true;
    }
    this.dismissedBeforeInit.clear();
    if (preInitChanged) await this.deps.store.flush();
    if (this.stopped) return;
    for (const meta of this.deps.sessions.list()) {
      this.archivedStates.set(meta.id, Boolean(meta.archived));
    }
    const { resumedPending, unreturnedCompleted, pendingCompletions } = this.deps.store.reconcileOnStartup((rec) => {
      if (!this.deps.sessions.hasSession(rec.targetSessionId)) return false;
      const queued = this.deps.sessions.outboxList?.(rec.targetSessionId) ?? [];
      const cmdId = `sl_cmd_${rec.linkId}`;
      return queued.some((it) => it.commandId === cmdId || it.id === rec.targetMessageId);
    });
    let recoveredOrphans = false;
    for (const meta of this.deps.sessions.list()) {
      const queued = this.deps.sessions.outboxList?.(meta.id) ?? [];
      for (const it of queued) {
        if (!it.sessionLink?.linkId || this.deps.store.getRecord(it.sessionLink.linkId)) continue;
        const recovered = recoverOrphanRecordFromOutbox(meta, it, this.now());
        if (!recovered) continue;
        this.deps.store.upsertRecord(recovered);
        resumedPending.push(recovered);
        recoveredOrphans = true;
      }
    }
    if (recoveredOrphans) await this.deps.store.flush();
    if (this.stopped) return;

    for (const rec of resumedPending) {
      const cmdId = `sl_cmd_${rec.linkId}`;
      const unsub = this.deps.sessions.onCommandSettled(cmdId, (settlement) => {
        void this.onLinkCommandSettled(rec.linkId, settlement);
      });
      this.settlementUnsubs.set(rec.linkId, unsub);
    }

    for (const rec of pendingCompletions) {
      if (this.stopped) return;
      const settlement: CommandSettlementView = { status: 'done', turnId: rec.settlementTurnId };
      this.deferredSummaryReads.set(rec.linkId, { settlement, attempt: 0 });
      void this.onLinkCommandSettled(rec.linkId, settlement, 0);
    }

    const reconciledReturns: SessionLinkRecordView[] = [];
    for (const rec of unreturnedCompleted) {
      if (this.stopped) return;
      const srcMeta = this.deps.sessions.metaOf(rec.sourceSessionId);
      if (!srcMeta) continue;
      // 正向引擎受理证据（returnAcceptedAt）优先无条件对账，不因启动时会话 status==='closed' 或归档而搁浅。
      if (rec.returnAcceptedAt) {
        const ts = rec.returnAcceptedAt;
        this.deps.store.upsertRecord({ ...rec, returnedAt: ts, updatedAt: this.now() });
        reconciledReturns.push(rec);
        continue;
      }
      if (srcMeta.archived || this.isSourceClosed(rec.sourceSessionId, srcMeta)) {
        this.deferredReturnSources.add(rec.sourceSessionId);
        continue;
      }
      this.scheduleAutoReturn(rec.sourceSessionId, rec.linkId);
    }
    if (reconciledReturns.length > 0) await this.deps.store.flush();
    if (this.stopped) return;
    this.initialized = true;
    this.emitState();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const unsub of this.settlementUnsubs.values()) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
    }
    this.settlementUnsubs.clear();
    for (const entry of this.pendingReturns.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.pendingReturns.clear();
    for (const timer of this.settlementRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.settlementRetryTimers.clear();
    this.deferredReturnSources.clear();
    this.errorHoldAlerted.clear();
    this.deferredSummaryReads.clear();
    this.deletedBeforeInit.clear();
    this.dismissedBeforeInit.clear();
    this.nonceCache.clear();
    this.nonceMeta.clear();
    this.sessionResources.disposeAll();
    await this.deps.store.flush();
  }

  getState(): SessionLinkUiStateSnapshot {
    const settings = this.deps.settings.get() ?? DEFAULT_SESSION_LINK_SETTINGS;
    return {
      protocolVersion: SESSION_LINK_PROTOCOL_VERSION,
      settings,
      records: this.deps.store.listRecords(),
      alerts: this.deps.store.listAlerts(),
    };
  }

  listCandidates(req: {
    hostSessionId: string;
    query?: string;
    includeArchived?: boolean;
  }): SessionLinkCandidate[] {
    return this.reader.listCandidates(req);
  }

  async getOutline(req: {
    hostSessionId: string;
    targetSessionId: string;
    offset?: number;
    limit?: number;
    charBudget?: number;
  }): Promise<SessionLinkOutlineResponse> {
    await this.deps.store.ensureLoaded();
    return this.reader.getOutline(req);
  }

  async getSourceOutline(req: {
    hostSessionId: string;
    offset?: number;
    limit?: number;
    charBudget?: number;
  }): Promise<SessionLinkOutlineResponse> {
    await this.deps.store.ensureLoaded();
    return this.reader.getSourceOutline(req);
  }

  async readSlice(req: SessionLinkReadSliceRequest): Promise<SessionSliceOutput> {
    await this.deps.store.ensureLoaded();
    return this.reader.readSlice(req);
  }

  async materializeReadLinks(
    hostSessionId: string,
    links: readonly SessionLinkDraftItem[],
    totalBudget?: number,
  ): Promise<string> {
    await this.deps.store.ensureLoaded();
    return this.reader.materializeReadLinks(hostSessionId, links, totalBudget);
  }

  setComposerPresence(sessionId: string, active: boolean): void {
    if (!sessionId) return;
    if (active) {
      this.composerActiveUntil.set(sessionId, this.now() + AUTO_RETURN_TYPING_YIELD_MS);
    } else {
      this.composerActiveUntil.delete(sessionId);
    }
  }

  noteUserTyping(sessionId: string): void {
    if (!sessionId) return;
    this.composerActiveUntil.set(sessionId, this.now() + AUTO_RETURN_TYPING_YIELD_MS);
  }

  onTurnEnded(sessionId: string): void {
    this.quotas.clear(sessionId);
    const pending = this.pendingReturns.get(sessionId);
    if (pending && pending.linkIds.length > 0) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.retries = 0;
      pending.timer = setTimeout(() => {
        void this.flushAutoReturn(sessionId);
      }, this.returnDebounceMs);
      pending.timer.unref?.();
    }
  }

  onSessionClosed(sessionId: string): void {
    this.closedSessions.add(sessionId);
    this.unarchivedWakeSources.delete(sessionId);
    this.lifecycleEpoch.set(sessionId, (this.lifecycleEpoch.get(sessionId) ?? 0) + 1);
    this.sessionResources.disposeSession(sessionId);
    const pending = this.pendingReturns.get(sessionId);
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      if (pending.linkIds.length > 0) {
        this.deferredReturnSources.add(sessionId);
      }
      this.pendingReturns.delete(sessionId);
    }
    // 亦检查持久化账本中该会话尚未回传的 completed 项，关窗期保留挂起以便重开后补送。
    if (this.deps.sessions.hasSession(sessionId) && !this.deps.sessions.metaOf(sessionId)?.archived) {
      const hasDeferred = this.deps.store
        .listRecords()
        .some((r) => r.sourceSessionId === sessionId && r.status === 'completed' && r.awaitReturn && !r.returnedAt);
      if (hasDeferred) this.deferredReturnSources.add(sessionId);
    }
  }

  onSessionActivated(sessionId: string): void {
    if (this.stopped || !sessionId) return;
    if (this.deferredSummaryReads.size > 0) {
      for (const [linkId, entry] of [...this.deferredSummaryReads.entries()]) {
        if (this.completionInFlight.has(linkId)) continue;
        const rec = this.deps.store.getRecord(linkId);
        if (!rec || (rec.status !== 'pending' && rec.status !== 'running')) {
          this.deferredSummaryReads.delete(linkId);
          this.clearSettlementRetryTimer(linkId);
          continue;
        }
        if (rec.targetSessionId === sessionId && (!this.settlementRetryTimers.has(linkId) || entry.targetWasClosed)) {
          this.deferredSummaryReads.delete(linkId);
          this.clearSettlementRetryTimer(linkId);
          void this.onLinkCommandSettled(linkId, entry.settlement, entry.attempt);
        }
      }
    }
    const meta = this.deps.sessions.metaOf(sessionId);
    this.syncArchivedTransition(meta);
    if (!meta || meta.archived) return;
    if (meta.status === 'closed' && !this.unarchivedWakeSources.has(sessionId)) return;
    this.closedSessions.delete(sessionId);
    if (!this.deferredReturnSources.has(sessionId)) return;
    const stillErrorHeld =
      Boolean(this.deps.sessions.isErrorHeld?.(sessionId)) ||
      this.deps.sessions.automatedPromptBlockingStatus?.(sessionId) === 'awaiting';
    if (stillErrorHeld) return;
    this.errorHoldAlerted.delete(sessionId);
    this.deferredReturnSources.delete(sessionId);
    for (const rec of this.deps.store.listRecords()) {
      if (rec.sourceSessionId === sessionId && rec.status === 'completed' && rec.awaitReturn && !rec.returnedAt) {
        this.scheduleAutoReturn(sessionId, rec.linkId);
      }
    }
  }

  onSessionsMetasChanged(): void {
    if (this.stopped) return;
    for (const meta of this.deps.sessions.list()) {
      this.syncArchivedTransition(meta);
    }
    if (this.deferredSummaryReads.size > 0) {
      for (const [linkId, entry] of [...this.deferredSummaryReads.entries()]) {
        if (this.completionInFlight.has(linkId)) continue;
        const rec = this.deps.store.getRecord(linkId);
        if (!rec || (rec.status !== 'pending' && rec.status !== 'running')) {
          this.deferredSummaryReads.delete(linkId);
          this.clearSettlementRetryTimer(linkId);
          continue;
        }
        const tMeta = this.deps.sessions.metaOf(rec.targetSessionId);
        if (
          tMeta &&
          tMeta.status !== 'closed' &&
          (!this.settlementRetryTimers.has(linkId) || entry.targetWasClosed)
        ) {
          this.deferredSummaryReads.delete(linkId);
          this.clearSettlementRetryTimer(linkId);
          void this.onLinkCommandSettled(linkId, entry.settlement, entry.attempt);
        }
      }
    }
    if (this.deferredReturnSources.size === 0) return;
    for (const sessionId of [...this.deferredReturnSources]) {
      const meta = this.deps.sessions.metaOf(sessionId);
      if (!meta) {
        this.deferredReturnSources.delete(sessionId);
        continue;
      }
      if (!meta.archived && (meta.status !== 'closed' || this.unarchivedWakeSources.has(sessionId))) {
        this.onSessionActivated(sessionId);
      }
    }
  }

  private clearSettlementRetryTimer(linkId: string): void {
    const timer = this.settlementRetryTimers.get(linkId);
    if (timer) {
      clearTimeout(timer);
      this.settlementRetryTimers.delete(linkId);
    }
  }

  private removePendingOutboxForRecord(rec: SessionLinkRecordView): void {
    if (
      typeof this.deps.sessions.outboxRemove !== 'function' ||
      typeof this.deps.sessions.outboxList !== 'function'
    ) {
      return;
    }
    const queued = this.deps.sessions.outboxList(rec.targetSessionId) ?? [];
    const cmdId = `sl_cmd_${rec.linkId}`;
    for (const item of queued) {
      if (item.commandId === cmdId || (rec.targetMessageId && item.id === rec.targetMessageId)) {
        this.deps.sessions.outboxRemove(rec.targetSessionId, item.id);
      }
    }
  }

  private applyDeletedSessionToStore(sessionId: string): boolean {
    let removedOutbox = false;
    for (const rec of this.deps.store.listRecords()) {
      if (rec.status === 'pending' && rec.sourceSessionId === sessionId && rec.targetSessionId !== sessionId) {
        const unsub = this.settlementUnsubs.get(rec.linkId);
        if (unsub) {
          this.settlementUnsubs.delete(rec.linkId);
          try {
            unsub();
          } catch {
            /* ignore */
          }
        }
        this.clearSettlementRetryTimer(rec.linkId);
        this.removePendingOutboxForRecord(rec);
        removedOutbox = true;
      }
    }
    clearNonceEntriesForSession(this.nonceCache, this.nonceMeta, this.deps.store.listRecords(), sessionId);
    const storeChanged = this.deps.store.cancelByDeletedSession(sessionId);
    return storeChanged || removedOutbox;
  }

  onSessionDeleted(sessionId: string): void {
    if (!this.initialized) {
      this.deletedBeforeInit.add(sessionId);
    }
    this.closedSessions.delete(sessionId);
    this.archivedStates.delete(sessionId);
    this.unarchivedWakeSources.delete(sessionId);
    this.deferredReturnSources.delete(sessionId);
    this.errorHoldAlerted.delete(sessionId);
    this.lifecycleEpoch.set(sessionId, (this.lifecycleEpoch.get(sessionId) ?? 0) + 1);
    this.deletionEpoch.set(sessionId, (this.deletionEpoch.get(sessionId) ?? 0) + 1);
    this.sessionResources.disposeSession(sessionId);
    for (const [linkId] of [...this.deferredSummaryReads.entries()]) {
      const rec = this.deps.store.getRecord(linkId);
      if (!rec || rec.sourceSessionId === sessionId || rec.targetSessionId === sessionId) {
        this.deferredSummaryReads.delete(linkId);
        this.clearSettlementRetryTimer(linkId);
      }
    }
    for (const [linkId, unsub] of [...this.settlementUnsubs.entries()]) {
      const rec = this.deps.store.getRecord(linkId);
      if (rec && (rec.sourceSessionId === sessionId || rec.targetSessionId === sessionId)) {
        try {
          unsub();
        } catch {
          /* ignore */
        }
        this.settlementUnsubs.delete(linkId);
      }
    }
    for (const [srcId, entry] of [...this.pendingReturns.entries()]) {
      if (srcId === sessionId) {
        if (entry.timer) clearTimeout(entry.timer);
        this.pendingReturns.delete(srcId);
        continue;
      }
      entry.linkIds = entry.linkIds.filter((lid) => this.deps.store.getRecord(lid)?.targetSessionId !== sessionId);
      if (entry.linkIds.length === 0) {
        if (entry.timer) clearTimeout(entry.timer);
        this.pendingReturns.delete(srcId);
      }
    }
    if (this.applyDeletedSessionToStore(sessionId)) {
      this.emitState();
    }
  }

  dismissAlerts(sessionId?: string): void {
    if (!this.initialized) {
      this.dismissedBeforeInit.add(sessionId ?? '*');
    }
    if (this.deps.store.dismissAlerts(sessionId)) {
      this.emitState();
    }
  }

  async cancelLink(linkId: string): Promise<boolean> {
    await this.deps.store.ensureLoaded();
    this.deferredSummaryReads.delete(linkId);
    this.clearSettlementRetryTimer(linkId);
    const rec = this.deps.store.getRecord(linkId);
    if (!rec || (rec.status !== 'pending' && rec.status !== 'running')) {
      return false;
    }
    if (rec.clientNonceKey) {
      this.nonceCache.delete(rec.clientNonceKey);
      this.nonceMeta.delete(rec.clientNonceKey);
    }
    const unsub = this.settlementUnsubs.get(linkId);
    if (unsub) {
      try {
        unsub();
      } catch {
        /* ignore */
      }
      this.settlementUnsubs.delete(linkId);
    }
    const ts = this.now();
    this.deps.store.upsertRecord({
      ...rec,
      status: 'cancelled',
      cancelReason: 'user_cancelled',
      updatedAt: ts,
      settledAt: ts,
    });
    if (rec.status === 'pending') {
      this.removePendingOutboxForRecord(rec);
    }
    await this.deps.store.flush();
    this.emitState();
    return true;
  }

  async peekClientNonceReplay(
    hostSessionId: string,
    clientNonce: string,
  ): Promise<SessionLinkDispatchAck | undefined> {
    if (this.stopped) return undefined;
    await this.deps.store.ensureLoaded();
    if (this.stopped) return undefined;
    const nonceKey = computeSubmitNonceKey(hostSessionId, clientNonce);
    if (!nonceKey) return undefined;
    const res = lookupNonceReplayAck({
      nonceKey,
      nonceCache: this.nonceCache,
      nonceMeta: this.nonceMeta,
      getRecordByNonceKey: (k) => this.deps.store.getRecordByClientNonceKey(k),
      getPersistedAck: (k) => this.deps.store.getClientNonceAck(k),
      hasSession: (id) => this.deps.sessions.hasSession(id),
      getRecord: (id) => this.deps.store.getRecord(id),
    });
    if (!res) return undefined;
    if (typeof (res as Promise<unknown>).then === 'function') {
      const ack = await (res as Promise<SessionLinkDispatchAck>).catch(() => undefined);
      return ack?.ok ? ack : undefined;
    }
    return (res as SessionLinkDispatchAck).ok ? (res as SessionLinkDispatchAck) : undefined;
  }

  async submitFromUi(req: SessionLinkSubmitUiRequest): Promise<SessionLinkDispatchAck> {
    if (this.stopped) {
      return { ok: false, mode: 'dispatch', error: 'SessionLink service is stopped' };
    }
    await this.deps.store.ensureLoaded();
    if (this.stopped) {
      return { ok: false, mode: 'dispatch', error: 'SessionLink service is stopped' };
    }
    const settings = this.deps.settings.get() ?? DEFAULT_SESSION_LINK_SETTINGS;
    if (!settings.enabled) {
      return { ok: false, mode: 'dispatch', error: 'SessionLink is disabled in settings' };
    }

    const hostMeta = this.deps.sessions.metaOf(req.hostSessionId);
    if (!hostMeta || hostMeta.archived || isSessionHiddenFromLinkCatalog(hostMeta)) {
      return {
        ok: false,
        mode: 'dispatch',
        error: 'Archived or internal sessions cannot initiate SessionLink operations',
      };
    }
    this.closedSessions.delete(req.hostSessionId);
    if (this.deferredReturnSources.has(req.hostSessionId)) {
      this.onSessionActivated(req.hostSessionId);
    }

    const nonceKey = computeSubmitNonceKey(req.hostSessionId, req.clientNonce);
    const hasSess = (id: string): boolean => this.deps.sessions.hasSession(id);
    const getRec = (id: string) => this.deps.store.getRecord(id);
    if (nonceKey) {
      const replayed = lookupNonceReplayAck({
        nonceKey,
        nonceCache: this.nonceCache,
        nonceMeta: this.nonceMeta,
        getRecordByNonceKey: (k) => this.deps.store.getRecordByClientNonceKey(k),
        getPersistedAck: (k) => this.deps.store.getClientNonceAck(k),
        hasSession: hasSess,
        getRecord: getRec,
      });
      if (replayed) return replayed;
    }
    const rawTargetId = extractRawDispatchTargetId(req.links);
    const srcDelEpochAtStart = this.deletionEpoch.get(req.hostSessionId) ?? 0;
    const targetDelEpochAtStart = rawTargetId ? (this.deletionEpoch.get(rawTargetId) ?? 0) : 0;

    const runSubmit = async (): Promise<SessionLinkDispatchAck> => {
      // 严禁畸形/缺失/归档目标的 dispatch 被 sanitize 静默丢弃后回落到宿主 A 跑模型。
      const rawCheck = validateRawSessionLinkDispatchRequest(
        req.links,
        (id) => this.deps.sessions.metaOf(id),
        (t) => isSessionHiddenFromLinkCatalog(t as SessionMeta),
      );
      if (!rawCheck.ok) {
        return {
          ok: false,
          mode: 'dispatch',
          error: rawCheck.error,
        };
      }
      const hasRawDispatch =
        Array.isArray(req.links) &&
        req.links.some((r) => Boolean(r && typeof r === 'object' && r.mode === 'dispatch'));

      const links = sanitizeSessionLinkDraftItems(req.links, settings.defaultReadScope) ?? [];
      const plan = deriveSessionLinkExecutionPlan(links);
      const lang = this.deps.settings.getLanguage();

      if (hasRawDispatch && (!plan.hasDispatch || !plan.dispatchTarget)) {
        return {
          ok: false,
          mode: 'dispatch',
          error: 'Invalid or ineligible dispatch target session',
        };
      }

      if (!plan.hasDispatch || !plan.dispatchTarget) {
        const displayText = req.displayText ?? req.text;
        const userMessageId = req.userMessageId || `sl_rd_${randomUUID().slice(0, 12)}`;
        const selPrefix = req.selections?.length ? serializeSelections(req.selections, lang) : '';
        // 宿主即使空闲只要 Outbox 非空就必须走 FIFO 排队，绝不越过既有队首直接抢发（selections 交由出队统一序列化，禁止预拼接导致双份信封）。
        if (this.isSessionBusyOrQueued(req.hostSessionId) && this.deps.sessions.enqueuePrompt) {
          await this.deps.sessions.enqueuePrompt({
            sessionId: req.hostSessionId,
            text: req.text,
            attachments: req.attachments,
            ...(req.effort ? { effort: req.effort } : {}),
            clientId: userMessageId,
            selections: req.selections,
            displayText,
            sessionLinks: plan.readTargets.length > 0 ? plan.readTargets : undefined,
          });
          return { ok: true, mode: 'read', queued: true };
        }
        const delivery = await this.deps.sessions.prompt({
          sessionId: req.hostSessionId,
          text: selPrefix + req.text,
          attachments: req.attachments,
          effort: req.effort,
          userMessageId,
          origin: 'user',
          selections: req.selections,
          displayText,
          sessionLinks: plan.readTargets.length > 0 ? plan.readTargets : undefined,
          ack: 'dispatch',
        });
        if (!delivery.delivered) {
          return {
            ok: false,
            mode: 'read',
            error: safeSessionLinkError(delivery.reason || 'prompt_not_delivered'),
          };
        }
        return { ok: true, mode: 'read' };
      }

      if (plan.hasDispatch) {
        const inputCheck = validateSessionLinkDispatchInput({
          text: req.text,
          links,
          hasAttachments: Boolean(req.attachments?.length),
          hasSelections: Boolean(req.selections?.length),
        });
        if (!inputCheck.ok) {
          return {
            ok: false,
            mode: 'dispatch',
            error: 'Dispatch task instructions cannot be empty without referenced or source context',
          };
        }
      }

      return this.executeDispatch({
        sourceSessionId: req.hostSessionId,
        targetSessionId: plan.dispatchTarget.targetSessionId,
        rawPrompt: req.text,
        attachments: req.attachments,
        selections: req.selections,
        readLinks: plan.readTargets,
        awaitReturn: plan.dispatchTarget.awaitReturn ?? settings.defaultAwaitReturn,
        sourceContext: extractUiDispatchSourceContext(plan.dispatchTarget),
        effort: req.effort,
        via: 'ui',
        lang,
        fanoutCount: 0,
        isAutomated: false,
        clientNonce: req.clientNonce?.trim() || undefined,
        ...(nonceKey ? { clientNonceKey: nonceKey } : {}),
      });
    };

    if (!nonceKey) {
      return runSubmit();
    }

    evictNonceCacheIfFull(this.nonceCache, this.nonceMeta, MAX_NONCE_CACHE);
    let guardedSubmit!: Promise<SessionLinkDispatchAck>;
    guardedSubmit = (async (): Promise<SessionLinkDispatchAck> => {
      try {
        const ack = await runSubmit();
        const resolvedTargetId = ack.targetSessionId || rawTargetId;
        const deletedOrAbortedMidFlight = hasMidFlightDispatchAborted({
          stopped: this.stopped,
          srcDelEpochNow: this.deletionEpoch.get(req.hostSessionId) ?? 0,
          srcDelEpochAtStart,
          sourceSessionId: req.hostSessionId,
          resolvedTargetId,
          targetDelEpochNow: resolvedTargetId ? (this.deletionEpoch.get(resolvedTargetId) ?? 0) : 0,
          targetDelEpochAtStart,
          ack,
          hasSession: hasSess,
          getRecord: getRec,
        });
        const stillCurrent = this.nonceCache.get(nonceKey) === guardedSubmit;
        if (ack.ok && !deletedOrAbortedMidFlight) {
          if (stillCurrent) {
            this.nonceCache.set(nonceKey, ack);
            this.nonceMeta.set(nonceKey, {
              sourceSessionId: req.hostSessionId,
              ...(resolvedTargetId ? { targetSessionId: resolvedTargetId } : {}),
            });
            this.deps.store.setClientNonceAck(nonceKey, ack, {
              sourceSessionId: req.hostSessionId,
              ...(resolvedTargetId ? { targetSessionId: resolvedTargetId } : {}),
            });
            try {
              await this.deps.store.flushOrThrow();
            } catch (flushErr) {
              log.warn('sessionLink', 'client nonce ack flush failed (record nonceKey still durable)', {
                nonceKey,
                error: safeSessionLinkError(flushErr),
              });
            }
          }
          return ack;
        }
        if (stillCurrent) {
          this.nonceCache.delete(nonceKey);
          this.nonceMeta.delete(nonceKey);
        }
        if (ack.ok && deletedOrAbortedMidFlight) {
          return {
            ok: false,
            mode: ack.mode,
            linkId: ack.linkId,
            targetSessionId: ack.targetSessionId,
            error: 'Session was deleted or link terminated during dispatch',
          };
        }
        return ack;
      } catch (err) {
        if (this.nonceCache.get(nonceKey) === guardedSubmit) {
          this.nonceCache.delete(nonceKey);
          this.nonceMeta.delete(nonceKey);
        }
        throw err;
      }
    })();
    this.nonceCache.set(nonceKey, guardedSubmit);
    this.nonceMeta.set(nonceKey, {
      sourceSessionId: req.hostSessionId,
      ...(rawTargetId ? { targetSessionId: rawTargetId } : {}),
    });
    return guardedSubmit;
  }

  manifestJson(): string {
    return buildSessionsMcpManifestJson();
  }

  async handleToolCall(
    sessionId: string,
    name: string,
    rawArgs: Record<string, unknown>,
    _meta?: McpToolCallMeta,
  ): Promise<McpToolResult> {
    return handleSessionLinkMcpToolCall(
      {
        isStopped: () => this.stopped,
        ensureStoreLoaded: () => this.deps.store.ensureLoaded(),
        settings: this.deps.settings,
        metaOf: (id) => this.deps.sessions.metaOf(id),
        markSessionActiveForMcp: (id) => {
          this.closedSessions.delete(id);
          if (this.deferredReturnSources.has(id)) {
            this.onSessionActivated(id);
          }
        },
        quotas: this.quotas,
        listCandidates: (req) => this.listCandidates(req),
        getOutline: (req) => this.getOutline(req),
        readSlice: (req) => this.readSlice(req),
        executeDispatch: (input) => this.executeDispatch(input),
      },
      sessionId,
      name,
      rawArgs,
    );
  }

  private async executeDispatch(input: {
    sourceSessionId: string;
    targetSessionId: string;
    rawPrompt: string;
    attachments?: string[];
    selections?: SessionLinkSubmitUiRequest['selections'];
    readLinks: SessionLinkDraftItem[];
    awaitReturn: boolean;
    sourceContext?: {
      scope: SessionLinkReadScope;
      turnIds?: string[];
      turnIndices?: number[];
    };
    effort?: string;
    via: 'ui' | 'mcp';
    lang: 'zh' | 'en';
    fanoutCount: number;
    isAutomated: boolean;
    clientNonce?: string;
    clientNonceKey?: string;
    dispatchReadBudget?: number;
  }): Promise<SessionLinkDispatchAck> {
    const settings = this.deps.settings.get() ?? DEFAULT_SESSION_LINK_SETTINGS;
    const sourceMeta = this.deps.sessions.metaOf(input.sourceSessionId);
    const targetMeta = this.deps.sessions.metaOf(input.targetSessionId);
    if (!sourceMeta) {
      return { ok: false, mode: 'dispatch', error: `Source session not found: ${input.sourceSessionId}` };
    }
    if (sourceMeta.archived || isSessionHiddenFromLinkCatalog(sourceMeta)) {
      return {
        ok: false,
        mode: 'dispatch',
        error: 'Archived or internal sessions cannot initiate cross-session dispatch',
      };
    }
    if (!targetMeta) {
      return { ok: false, mode: 'dispatch', error: `Target session not found: ${input.targetSessionId}` };
    }
    if (this.deps.store.countActiveRecords() >= MAX_ACTIVE_LINKS) {
      return {
        ok: false,
        mode: 'dispatch',
        error: 'Too many active cross-session links in flight; wait for pending links to settle',
      };
    }

    const hostWs = computeWorkspaceScopeKey(sourceMeta);
    const targetWs = computeWorkspaceScopeKey(targetMeta);
    const elig = isEligibleSessionLinkTarget({
      targetSessionId: targetMeta.id,
      hostSessionId: sourceMeta.id,
      targetWorkspaceKey: targetWs,
      hostWorkspaceKey: hostWs,
      allowCrossWorkspace: settings.allowCrossWorkspace,
      mode: 'dispatch',
      archived: targetMeta.archived,
      hidden: isSessionHiddenFromLinkCatalog(targetMeta),
    });
    if (!elig.ok) {
      return {
        ok: false,
        mode: 'dispatch',
        error:
          elig.reason === 'archived_dispatch'
            ? 'Archived session is read-only and cannot execute dispatched tasks'
            : elig.reason === 'cross_workspace_blocked'
              ? 'Cross-workspace SessionLink dispatch is disabled in settings'
              : `Target session ineligible (${elig.reason})`,
      };
    }
    if (elig.crossWorkspace && ((input.attachments?.length ?? 0) > 0 || (input.selections?.length ?? 0) > 0)) {
      return {
        ok: false,
        mode: 'dispatch',
        error: 'Cross-workspace dispatch cannot forward attachments or workspace code selections',
      };
    }

    const recentRecords = this.deps.store.listRecords();
    const chain = resolveActiveChainLineage(sourceMeta.id, recentRecords);
    if (chain.ambiguous) {
      const reason: SessionLinkLoopReason = 'cycle';
      return this.recordLoopBlocked({
        sourceMeta,
        targetMeta,
        reason,
        awaitReturn: input.awaitReturn,
        via: input.via,
        depth: chain.depth + 1,
        rootSessionId: chain.rootSessionId,
        lang: input.lang,
      });
    }

    const guard = evaluateSessionLinkDispatchGuard({
      sourceSessionId: sourceMeta.id,
      targetSessionId: targetMeta.id,
      currentDepth: chain.depth,
      rootSessionId: chain.rootSessionId,
      lineageSessionIds: chain.lineage,
      fanoutInCurrentTurn: input.fanoutCount,
      recentRecords,
      settings,
      now: this.now(),
      targetUserStopLatch: this.deps.sessions.isUserStopped?.(targetMeta.id),
      targetErrorHoldLatch:
        Boolean(this.deps.sessions.isErrorHeld?.(targetMeta.id)) ||
        this.deps.sessions.automatedPromptBlockingStatus?.(targetMeta.id) === 'awaiting',
      isAutomated: input.isAutomated,
    });

    if (!guard.allowed) {
      return this.recordLoopBlocked({
        sourceMeta,
        targetMeta,
        reason: guard.reason ?? 'cycle',
        awaitReturn: input.awaitReturn,
        via: input.via,
        depth: guard.nextDepth,
        rootSessionId: guard.rootSessionId,
        lang: input.lang,
      });
    }

    const ts = this.now();
    const { linkId, commandId, targetMessageId, promptMeta, record } = createDispatchRecordAndPromptMeta({
      sourceMeta,
      targetMeta,
      hostWs,
      targetBusy: this.isSessionBusyOrQueued(targetMeta.id),
      awaitReturn: input.awaitReturn,
      depth: guard.nextDepth,
      rootSessionId: guard.rootSessionId,
      activeLinkId: chain.activeLinkId,
      clientNonce: input.clientNonce,
      clientNonceKey: input.clientNonceKey,
      via: input.via,
      now: ts,
    });

    const { cleanText, cleanDisplayText } = buildDispatchTargetPromptArtifacts({
      linkId,
      rawPrompt: input.rawPrompt,
      targetSessionId: targetMeta.id,
      readLinks: input.readLinks,
      includeSourceContext: Boolean(input.sourceContext),
      lang: input.lang,
    });

    const budgetAlloc = computeDispatchBudgetAllocation({
      promptMeta,
      lang: input.lang,
      dispatchReadBudget: input.dispatchReadBudget,
      readLinksCount: input.readLinks.length,
      sourceScope: input.sourceContext?.scope,
    });
    let remainingBudget = budgetAlloc.remainingBudget;
    let sourceSnapshot: { text: string; scope: SessionLinkReadScope; turnCount: number } | undefined;
    if (input.sourceContext) {
      try {
        sourceSnapshot = await this.reader.materializeSourceContext({
          sourceSessionId: sourceMeta.id,
          targetSessionId: targetMeta.id,
          scope: input.sourceContext.scope,
          turnIds: input.sourceContext.turnIds,
          turnIndices: input.sourceContext.turnIndices,
          charBudget: budgetAlloc.sourceCap,
        });
      } catch (srcErr) {
        return {
          ok: false,
          mode: 'dispatch',
          linkId,
          targetSessionId: targetMeta.id,
          error: safeSessionLinkError(srcErr),
        };
      }
      const srcErr = validateSourceContextDispatchSnapshot({
        stopped: this.stopped,
        livePair: this.isLiveSessionPair(sourceMeta.id, targetMeta.id),
        rawPrompt: input.rawPrompt,
        readLinks: input.readLinks,
        attachments: input.attachments,
        selections: input.selections,
        sourceContext: input.sourceContext,
        sourceSnapshot,
      });
      if (srcErr) {
        return {
          ok: false,
          mode: 'dispatch',
          linkId,
          targetSessionId: targetMeta.id,
          error: srcErr,
        };
      }
      if (sourceSnapshot.text) {
        remainingBudget = Math.max(0, remainingBudget - (sourceSnapshot.text.length + 2));
      }
    }
    if (input.readLinks.length > 0 || input.dispatchReadBudget !== undefined || input.sourceContext) {
      promptMeta.dispatchReadBudget = Math.min(SESSION_LINK_TOTAL_READ_CHARS, remainingBudget);
    }
    record.status = this.isSessionBusyOrQueued(targetMeta.id) ? 'pending' : 'running';

    // 先将链记录严格落盘（fail-closed），再产生外部队列/执行/审计副作用，防崩溃或写入失败导致无根派发。
    try {
      if (typeof this.deps.store.persistRecordOrRollback === 'function') {
        await this.deps.store.persistRecordOrRollback(record);
      } else {
        this.deps.store.upsertRecord(record);
        try {
          await this.deps.store.flushOrThrow();
        } catch (err) {
          this.deps.store.removeRecord(linkId);
          throw err;
        }
      }
    } catch (persistErr) {
      return { ok: false, mode: 'dispatch', linkId, targetSessionId: targetMeta.id, error: safeSessionLinkError(persistErr) };
    }
    if (this.stopped) {
      this.deps.store.upsertRecord({
        ...record,
        status: 'cancelled',
        cancelReason: 'stopped',
        error: 'SessionLink service is stopped',
        updatedAt: this.now(),
        settledAt: this.now(),
      });
      await this.deps.store.flush();
      return { ok: false, mode: 'dispatch', linkId, targetSessionId: targetMeta.id, error: 'SessionLink service is stopped' };
    }
    this.emitState();

    // 在来源会话仅写入系统审计卡（不跑来源会话模型！）
    await this.appendAuditNotice(
      sourceMeta.id,
      buildDispatchedAuditNotice({
        linkId,
        targetMeta,
        targetMessageId,
        awaitReturn: input.awaitReturn,
        cleanText,
        via: input.via,
        sourceContextScope: input.sourceContext?.scope,
        sourceSnapshot,
      }),
    );

    // async 审计落盘后重查最新记录、来源与目标，防期间用户 cancel / stop / delete / archive 后用入口快照回写覆盖。
    const latestRec = this.deps.store.getRecord(linkId);
    const earlyStopErr = resolveDispatchStopOrCancelError(this.stopped, latestRec);
    if (earlyStopErr || !latestRec) {
      return {
        ok: false,
        mode: 'dispatch',
        linkId,
        targetSessionId: targetMeta.id,
        error: earlyStopErr ?? 'Link was cancelled before dispatch',
      };
    }

    if (!this.isLiveSessionPair(sourceMeta.id, targetMeta.id)) {
      const failErr = 'Source or target session unavailable or archived before dispatch';
      this.deps.store.upsertRecord({
        ...latestRec,
        status: 'cancelled',
        cancelReason: 'target_unavailable',
        error: failErr,
        updatedAt: this.now(),
        settledAt: this.now(),
      });
      await this.deps.store.flush();
      this.emitState();
      return { ok: false, mode: 'dispatch', linkId, targetSessionId: targetMeta.id, error: failErr };
    }

    // 多次 await 之后重算实时忙碌状态（含 Outbox 非空 FIFO 保护）并先严格落盘，防止崩溃时状态错位。
    const targetBusy = this.isSessionBusyOrQueued(targetMeta.id);
    const expectedStatus = targetBusy ? 'pending' : 'running';
    let dispatchRec = latestRec;
    if (dispatchRec.status !== expectedStatus) {
      dispatchRec = { ...dispatchRec, status: expectedStatus, updatedAt: this.now() };
      this.deps.store.upsertRecord(dispatchRec);
      try {
        await this.deps.store.flushOrThrow();
      } catch (flushErr) {
        const safeErr = safeSessionLinkError(flushErr);
        this.deps.store.upsertRecord({
          ...dispatchRec,
          status: 'failed',
          error: safeErr,
          updatedAt: this.now(),
          settledAt: this.now(),
        });
        await this.deps.store.flush();
        this.emitState();
        return { ok: false, mode: 'dispatch', linkId, targetSessionId: targetMeta.id, error: safeErr };
      }
      if (this.stopped) {
        this.deps.store.upsertRecord({
          ...dispatchRec,
          status: 'cancelled',
          cancelReason: 'stopped',
          error: 'SessionLink service is stopped',
          updatedAt: this.now(),
          settledAt: this.now(),
        });
        await this.deps.store.flush();
        return { ok: false, mode: 'dispatch', linkId, targetSessionId: targetMeta.id, error: 'SessionLink service is stopped' };
      }
      this.emitState();
    }

    const recBeforeAttach = this.deps.store.getRecord(linkId);
    const attachStopErr = resolveDispatchStopOrCancelError(this.stopped, recBeforeAttach);
    if (attachStopErr) {
      return {
        ok: false,
        mode: 'dispatch',
        linkId,
        targetSessionId: targetMeta.id,
        error: attachStopErr,
      };
    }

    const unsub = this.deps.sessions.onCommandSettled(commandId, (settlement) => {
      void this.onLinkCommandSettled(linkId, settlement);
    });
    this.settlementUnsubs.set(linkId, unsub);

    try {
      if (targetBusy && this.deps.sessions.enqueuePrompt) {
        await this.deps.sessions.enqueuePrompt({
          sessionId: targetMeta.id,
          text: cleanText,
          attachments: input.attachments,
          ...(input.effort ? { effort: input.effort } : {}),
          clientId: targetMessageId,
          selections: input.selections,
          displayText: cleanDisplayText,
          sessionLinks: input.readLinks.length > 0 ? input.readLinks : undefined,
          sessionLink: promptMeta,
          ...(sourceSnapshot?.text ? { dispatchContext: sourceSnapshot.text } : {}),
          ...(input.via === 'mcp' ? { source: 'auto' as const } : {}),
          commandId,
        });
        return {
          ok: true,
          mode: 'dispatch',
          linkId,
          targetSessionId: targetMeta.id,
          targetMessageId,
          queued: true,
        };
      }

      const selPrefix =
        !elig.crossWorkspace && input.selections?.length
          ? serializeSelections(input.selections, input.lang)
          : '';
      const delivery = await this.deps.sessions.prompt({
        sessionId: targetMeta.id,
        text: selPrefix + cleanText,
        attachments: input.attachments,
        effort: input.effort,
        userMessageId: targetMessageId,
        origin: input.via === 'mcp' ? 'auto' : 'user',
        selections: input.selections,
        displayText: cleanDisplayText,
        sessionLinks: input.readLinks.length > 0 ? input.readLinks : undefined,
        sessionLink: promptMeta,
        ...(sourceSnapshot?.text ? { dispatchContext: sourceSnapshot.text } : {}),
        commandId,
        skipAutoTitle: true,
        ack: 'dispatch',
      });
      if (!delivery.delivered) {
        const safeErr = safeSessionLinkError(delivery.reason || 'prompt_not_delivered');
        await this.onLinkCommandSettled(linkId, {
          status: delivery.reason === 'superseded' ? 'superseded' : 'aborted',
          error: safeErr,
        });
        return {
          ok: false,
          mode: 'dispatch',
          linkId,
          targetSessionId: targetMeta.id,
          error: safeErr,
        };
      }

      return {
        ok: true,
        mode: 'dispatch',
        linkId,
        targetSessionId: targetMeta.id,
        targetMessageId,
        queued: false,
      };
    } catch (err) {
      const safeErr = safeSessionLinkError(err);
      await this.onLinkCommandSettled(linkId, { status: 'error', error: safeErr });
      return { ok: false, mode: 'dispatch', linkId, targetSessionId: targetMeta.id, error: safeErr };
    }
  }

  private async recordLoopBlocked(opts: {
    sourceMeta: SessionMeta;
    targetMeta: SessionMeta;
    reason: SessionLinkLoopReason;
    awaitReturn: boolean;
    via: 'ui' | 'mcp';
    depth: number;
    rootSessionId: string;
    lang: 'zh' | 'en';
  }): Promise<SessionLinkDispatchAck> {
    const artifacts = buildLoopBlockedArtifacts({
      ...opts,
      ts: this.now(),
      linkId: `sl_blk_${randomUUID().slice(0, 10)}`,
      alertId: `sl_al_${randomUUID().slice(0, 10)}`,
    });
    this.deps.store.upsertRecord(artifacts.record);
    this.deps.store.addAlert(artifacts.alert);
    this.emitState();
    await this.appendAuditNotice(opts.sourceMeta.id, artifacts.notice);
    return artifacts.ack;
  }

  private async onLinkCommandSettled(
    linkId: string,
    settlement: CommandSettlementView,
    readAttempt = 0,
  ): Promise<void> {
    if (this.stopped || this.completionInFlight.has(linkId)) return;
    this.clearSettlementRetryTimer(linkId);
    this.completionInFlight.add(linkId);
    try {
      const unsub = this.settlementUnsubs.get(linkId);
      if (unsub) {
        this.settlementUnsubs.delete(linkId);
        try {
          unsub();
        } catch {
          /* ignore */
        }
      }
      const rec = this.deps.store.getRecord(linkId);
      if (!rec) return;
      if (rec.status === 'cancelled' || rec.status === 'blocked' || rec.status === 'completed' || rec.status === 'failed') {
        return;
      }

      const ts = this.now();
      if (settlement.status !== 'done') {
        const { nextStatus, cancelReason, safeError } = classifySettlementFailure(settlement.status, settlement.error);
        if (rec.clientNonceKey) {
          this.nonceCache.delete(rec.clientNonceKey);
          this.nonceMeta.delete(rec.clientNonceKey);
        }
        this.deps.store.upsertRecord({
          ...rec,
          status: nextStatus,
          error: safeError,
          cancelReason,
          updatedAt: ts,
          settledAt: ts,
        });
        await this.deps.store.flush();
        if (this.stopped) return;
        this.emitState();
        if (this.deps.sessions.hasSession(rec.sourceSessionId)) {
          await this.appendAuditNotice(rec.sourceSessionId, {
            type: 'sessionLink',
            linkId: rec.linkId,
            action: 'failed',
            targetSessionId: rec.targetSessionId,
            targetTitle: rec.targetTitle,
            targetEngine: rec.targetEngine,
            error: safeError || settlement.status,
            via: rec.via,
          });
        }
        return;
      }

      // 已收到 done 结算立即写入并刷盘 completionPending，杜绝读消息前硬崩溃导致误标 restarted。
      if (!rec.completionPending || (settlement.turnId !== undefined && rec.settlementTurnId !== settlement.turnId)) {
        this.deps.store.upsertRecord({
          ...rec,
          completionPending: true,
          ...(settlement.turnId !== undefined ? { settlementTurnId: settlement.turnId } : {}),
          settledAt: rec.settledAt ?? ts,
          updatedAt: ts,
        });
        await this.deps.store.flush();
        if (this.stopped) return;
      }
      const preReadRec = this.deps.store.getRecord(linkId);
      if (!preReadRec || (preReadRec.status !== 'pending' && preReadRec.status !== 'running')) {
        return;
      }

      let targetMsgs: readonly UnifiedMessage[];
      try {
        targetMsgs =
          typeof this.deps.sessions.getMessagesAsync === 'function'
            ? await this.deps.sessions.getMessagesAsync(preReadRec.targetSessionId)
            : this.deps.sessions.getMessages(preReadRec.targetSessionId);
      } catch (readErr) {
        log.warn('sessionLink', 'failed reading target messages on settlement; keeping active for retry', {
          linkId,
          attempt: readAttempt,
          error: safeSessionLinkError(readErr),
        });
        if (this.stopped) return;
        this.scheduleCompletionRetry(linkId, settlement, readAttempt, preReadRec.targetSessionId);
        return;
      }
      if (this.stopped) return;
      // async 读取后重读最新记录，若期间被用户 cancel / delete / blocked 绝不覆盖为 completed。
      const latestRec = this.deps.store.getRecord(linkId);
      if (!latestRec || (latestRec.status !== 'pending' && latestRec.status !== 'running')) {
        return;
      }

      const summary =
        extractTurnSummary(targetMsgs, settlement.turnId, latestRec.targetMessageId) ||
        '(No text output from target turn)';

      this.deps.store.upsertRecord({
        ...latestRec,
        status: 'completed',
        summary,
        completionPending: undefined,
        settlementTurnId: undefined,
        updatedAt: ts,
        settledAt: latestRec.settledAt ?? ts,
      });
      try {
        await this.deps.store.flushOrThrow();
      } catch (flushErr) {
        log.warn('sessionLink', 'failed persisting completed sessionLink record; retaining completionPending for retry', {
          linkId,
          error: safeSessionLinkError(flushErr),
        });
        this.deps.store.upsertRecord({
          ...latestRec,
          completionPending: true,
          ...(settlement.turnId !== undefined ? { settlementTurnId: settlement.turnId } : {}),
          settledAt: latestRec.settledAt ?? ts,
          updatedAt: ts,
        });
        this.scheduleCompletionRetry(linkId, settlement, readAttempt, latestRec.targetSessionId);
        return;
      }
      this.deferredSummaryReads.delete(linkId);
      if (this.stopped) return;
      this.emitState();

      const srcMeta = this.deps.sessions.metaOf(latestRec.sourceSessionId);
      this.syncArchivedTransition(srcMeta);
      if (latestRec.awaitReturn && srcMeta) {
        if (srcMeta.archived || this.isSourceClosed(latestRec.sourceSessionId, srcMeta)) {
          this.deferredReturnSources.add(latestRec.sourceSessionId);
        } else {
          this.scheduleAutoReturn(latestRec.sourceSessionId, latestRec.linkId);
        }
      }
    } finally {
      this.completionInFlight.delete(linkId);
    }
  }

  private scheduleCompletionRetry(
    linkId: string,
    settlement: CommandSettlementView,
    attempt: number,
    targetSessionId?: string,
  ): void {
    const nextAttempt = attempt + 1;
    const targetWasClosed = targetSessionId
      ? this.deps.sessions.metaOf(targetSessionId)?.status === 'closed'
      : undefined;
    // 始终挂接恢复映射，即使超出前期快试窗口仍保持有界指数退避自愈定时器，避免空闲静默停滞。
    this.deferredSummaryReads.set(linkId, { settlement, attempt: nextAttempt, targetWasClosed });
    this.clearSettlementRetryTimer(linkId);
    if (attempt >= MAX_COMPLETION_RETRIES) return;
    const delay =
      attempt < 4
        ? Math.min(2_000, this.completionRetryBaseMs * (attempt + 1))
        : Math.min(
            COMPLETION_RETRY_MAX_BACKOFF_MS,
            this.completionRetryBaseMs * Math.pow(2, Math.min(7, attempt)),
          );
    const retryTimer = setTimeout(() => {
      if (this.settlementRetryTimers.get(linkId) === retryTimer) {
        this.settlementRetryTimers.delete(linkId);
      }
      void this.onLinkCommandSettled(linkId, settlement, nextAttempt);
    }, delay);
    retryTimer.unref?.();
    this.settlementRetryTimers.set(linkId, retryTimer);
  }

  private scheduleAutoReturn(sourceSessionId: string, linkId: string): void {
    if (this.stopped) return;
    const entry = this.pendingReturns.get(sourceSessionId) ?? { linkIds: [], retries: 0 };
    if (!entry.linkIds.includes(linkId)) entry.linkIds.push(linkId);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      void this.flushAutoReturn(sourceSessionId);
    }, this.returnDebounceMs);
    entry.timer.unref?.();
    this.pendingReturns.set(sourceSessionId, entry);
  }

  private async flushAutoReturn(sourceSessionId: string): Promise<void> {
    if (this.stopped) return;
    const entry = this.pendingReturns.get(sourceSessionId);
    if (!entry || entry.linkIds.length === 0) {
      this.pendingReturns.delete(sourceSessionId);
      return;
    }
    if (this.autoReturnInFlight.has(sourceSessionId)) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        void this.flushAutoReturn(sourceSessionId);
      }, this.returnDebounceMs);
      entry.timer.unref?.();
      return;
    }
    this.autoReturnInFlight.add(sourceSessionId);
    try {
      await this.flushAutoReturnInner(sourceSessionId, entry);
    } finally {
      this.autoReturnInFlight.delete(sourceSessionId);
    }
  }

  private async flushAutoReturnInner(
    sourceSessionId: string,
    entry: { timer?: ReturnType<typeof setTimeout>; linkIds: string[]; retries: number; alerted?: boolean },
  ): Promise<void> {

    const epochAtStart = this.lifecycleEpoch.get(sourceSessionId) ?? 0;
    const srcMeta = this.deps.sessions.metaOf(sourceSessionId);
    const userStopped = this.deps.sessions.isUserStopped?.(sourceSessionId);
    const blockStatus = this.deps.sessions.automatedPromptBlockingStatus?.(sourceSessionId);
    const hasErrorHold =
      Boolean(this.deps.sessions.isErrorHeld?.(sourceSessionId)) || blockStatus === 'awaiting';
    const typingUntil = this.composerActiveUntil.get(sourceSessionId) ?? 0;
    const preGate = classifyAutoReturnGate({
      hasMeta: Boolean(srcMeta),
      archivedOrClosed: Boolean(srcMeta && (srcMeta.archived || this.isSourceClosed(sourceSessionId, srcMeta))),
      userStopped,
      errorHeld: hasErrorHold,
      busyOrTyping:
        this.now() < typingUntil || this.isSessionBusyOrQueued(sourceSessionId) || blockStatus === 'running',
    });

    if (preGate === 'missing') {
      this.pendingReturns.delete(sourceSessionId);
      this.deferredReturnSources.delete(sourceSessionId);
      return;
    }
    if (preGate === 'closed_or_archived') {
      this.pendingReturns.delete(sourceSessionId);
      this.deferredReturnSources.add(sourceSessionId);
      return;
    }
    if (preGate === 'user_stopped') {
      this.deps.store.addAlert(
        createSessionLinkAlert(sourceSessionId, 'user_stopped', this.deps.settings.getLanguage(), this.now()),
      );
      this.pendingReturns.delete(sourceSessionId);
      this.emitState();
      return;
    }
    if (preGate === 'error_hold') {
      if (!entry.alerted && !this.errorHoldAlerted.has(sourceSessionId)) {
        entry.alerted = true;
        this.errorHoldAlerted.add(sourceSessionId);
        this.deps.store.addAlert(
          createSessionLinkAlert(sourceSessionId, 'error_hold', this.deps.settings.getLanguage(), this.now()),
        );
        this.emitState();
      }
      this.deferredReturnSources.add(sourceSessionId);
      this.pendingReturns.delete(sourceSessionId);
      return;
    }
    if (preGate === 'busy') {
      entry.retries += 1;
      const delay = Math.min(AUTO_RETURN_MAX_BACKOFF_MS, AUTO_RETURN_RETRY_DELAY_MS * Math.min(8, entry.retries));
      entry.timer = setTimeout(() => {
        void this.flushAutoReturn(sourceSessionId);
      }, delay);
      entry.timer.unref?.();
      return;
    }

    const allPending = entry.linkIds.splice(0, entry.linkIds.length);
    this.pendingReturns.delete(sourceSessionId);

    let srcMsgs: readonly UnifiedMessage[];
    try {
      srcMsgs =
        typeof this.deps.sessions.getMessagesAsync === 'function'
          ? await this.deps.sessions.getMessagesAsync(sourceSessionId)
          : this.deps.sessions.getMessages(sourceSessionId);
    } catch (readErr) {
      log.warn('sessionLink', 'auto-return source message read failed; retrying', {
        sourceSessionId,
        error: safeSessionLinkError(readErr),
      });
      if (this.stopped || (this.lifecycleEpoch.get(sourceSessionId) ?? 0) !== epochAtStart) return;
      for (const remId of allPending) this.scheduleAutoReturn(sourceSessionId, remId);
      return;
    }
    if (this.stopped || (this.lifecycleEpoch.get(sourceSessionId) ?? 0) !== epochAtStart) return;
    if (this.isSourceClosed(sourceSessionId)) {
      this.deferredReturnSources.add(sourceSessionId);
      return;
    }

    const { alreadyAcceptedRecords, deliverRecords, overflowLinkIds, envelope } = assembleAutoReturnBatch({
      allPending,
      getRecord: (id) => this.deps.store.getRecord(id),
      userStopped,
      hasErrorHold,
      sourceArchived: srcMeta?.archived,
      lang: this.deps.settings.getLanguage(),
    });
    for (const rec of alreadyAcceptedRecords) {
      this.deps.store.upsertRecord({ ...rec, returnedAt: rec.returnAcceptedAt, updatedAt: this.now() });
    }
    if (alreadyAcceptedRecords.length > 0) {
      await this.deps.store.flush();
      if (this.stopped) return;
      this.emitState();
    }
    for (const remId of overflowLinkIds) {
      this.scheduleAutoReturn(sourceSessionId, remId);
    }
    if (!envelope || deliverRecords.length === 0) return;

    const priorMsgId = deliverRecords[0]!.returnMessageId;
    const priorUnacceptedCollision =
      Boolean(priorMsgId) &&
      !deliverRecords[0]!.returnAcceptedAt &&
      srcMsgs.some((m) => m.id === priorMsgId);
    const batchMessageId = priorUnacceptedCollision
      ? `sl_ret_${deliverRecords[0]!.linkId}_${randomUUID().slice(0, 8)}`
      : priorMsgId || `sl_ret_${deliverRecords[0]!.linkId}`;
    const batchCommandId = deliverRecords[0]!.returnCommandId || `sl_rcmd_${deliverRecords[0]!.linkId}`;
    const preDispatchAt = this.now();
    for (let i = 0; i < deliverRecords.length; i++) {
      const rec = deliverRecords[i]!;
      const updatedRec: SessionLinkRecordView = {
        ...rec,
        returnMessageId: batchMessageId,
        returnCommandId: batchCommandId,
        returnDispatchedAt: preDispatchAt,
        updatedAt: preDispatchAt,
      };
      deliverRecords[i] = updatedRec;
      this.deps.store.upsertRecord(updatedRec);
    }
    try {
      await this.deps.store.flushOrThrow();
    } catch (flushErr) {
      log.warn('sessionLink', 'auto-return pre-dispatch flush failed; retrying before prompt', {
        sourceSessionId,
        error: safeSessionLinkError(flushErr),
      });
      for (const rec of deliverRecords) {
        this.scheduleAutoReturn(sourceSessionId, rec.linkId);
      }
      return;
    }
    // async flushOrThrow 期间若已 close / delete / stop / archive / 加锁，绝不触发 prompt 重新唤醒会话。
    const freshSrcMeta = this.deps.sessions.metaOf(sourceSessionId);
    if (this.stopped || (this.lifecycleEpoch.get(sourceSessionId) ?? 0) !== epochAtStart) return;
    const freshBlockStatus = this.deps.sessions.automatedPromptBlockingStatus?.(sourceSessionId);
    const freshGate = classifyAutoReturnGate({
      hasMeta: Boolean(freshSrcMeta),
      archivedOrClosed: Boolean(freshSrcMeta && (freshSrcMeta.archived || this.isSourceClosed(sourceSessionId, freshSrcMeta))),
      userStopped: this.deps.sessions.isUserStopped?.(sourceSessionId),
      errorHeld: Boolean(this.deps.sessions.isErrorHeld?.(sourceSessionId)) || freshBlockStatus === 'awaiting',
      busyOrTyping: freshBlockStatus === 'running' || this.isSessionBusyOrQueued(sourceSessionId),
    });
    if (freshGate === 'missing' || freshGate === 'user_stopped') return;
    if (freshGate === 'closed_or_archived' || freshGate === 'error_hold') {
      this.deferredReturnSources.add(sourceSessionId);
      return;
    }
    if (freshGate === 'busy') {
      for (const rec of deliverRecords) this.scheduleAutoReturn(sourceSessionId, rec.linkId);
      return;
    }

    try {
      const delivery = await this.deps.sessions.prompt({
        sessionId: sourceSessionId,
        text: envelope,
        userMessageId: batchMessageId,
        origin: 'auto',
        displayText: envelope,
        commandId: batchCommandId,
        skipAutoTitle: true,
        ack: 'dispatch',
      });
      if (delivery.delivered) {
        // 已获引擎受理（delivered===true）：无论期间是否触发 stopped/close，必须先落盘 acceptance 防重启重发。
        const returnedAt = this.now();
        this.unarchivedWakeSources.delete(sourceSessionId);
        this.errorHoldAlerted.delete(sourceSessionId);
        for (const rec of deliverRecords) {
          this.deps.store.upsertRecord({
            ...rec,
            returnAcceptedAt: returnedAt,
            returnedAt,
            updatedAt: returnedAt,
          });
        }
        await this.deps.store.flushOrThrow().catch(() => this.deps.store.flush());
        if (this.stopped || (this.lifecycleEpoch.get(sourceSessionId) ?? 0) !== epochAtStart) {
          return;
        }
        this.emitState();
        await Promise.allSettled(
          deliverRecords.map((rec) => this.appendAuditNotice(sourceSessionId, buildReturnedAuditNotice(rec))),
        );
        return;
      }
      if (this.stopped || (this.lifecycleEpoch.get(sourceSessionId) ?? 0) !== epochAtStart) {
        return;
      }
      // 未真正投递进引擎时保留待回传并重新排队，绝不提前标记已回传。
      for (const rec of deliverRecords) {
        this.scheduleAutoReturn(sourceSessionId, rec.linkId);
      }
      return;
    } catch (err) {
      log.warn('sessionLink', 'auto-return prompt failed; scheduling retry', {
        sourceSessionId,
        error: safeSessionLinkError(err),
      });
      if (!this.stopped && (this.lifecycleEpoch.get(sourceSessionId) ?? 0) === epochAtStart && this.deps.sessions.hasSession(sourceSessionId)) {
        const requeue = this.pendingReturns.get(sourceSessionId) ?? { linkIds: [], retries: entry.retries + 1 };
        for (const rec of deliverRecords) {
          if (!requeue.linkIds.includes(rec.linkId)) requeue.linkIds.push(rec.linkId);
        }
        requeue.retries = entry.retries + 1;
        const delay = Math.min(AUTO_RETURN_MAX_BACKOFF_MS, AUTO_RETURN_RETRY_DELAY_MS * Math.min(8, requeue.retries));
        if (requeue.timer) clearTimeout(requeue.timer);
        requeue.timer = setTimeout(() => {
          void this.flushAutoReturn(sourceSessionId);
        }, delay);
        requeue.timer.unref?.();
        this.pendingReturns.set(sourceSessionId, requeue);
      }
    }
  }

  private async appendAuditNotice(
    sessionId: string,
    notice: SessionLinkSystemNotice,
  ): Promise<void> {
    if (!this.deps.sessions.hasSession(sessionId)) return;
    const fallbackText = formatAuditNoticeFallbackText(notice, this.deps.settings.getLanguage());
    try {
      await this.deps.sessions.appendSystemNote(sessionId, {
        kind: 'system',
        id: `sl_note_${randomUUID().slice(0, 12)}`,
        turnId: -1,
        text: fallbackText,
        notice,
        createdAt: this.now(),
      });
    } catch (err) {
      log.warn('sessionLink', 'failed appending sessionLink audit notice', {
        sessionId,
        action: notice.action,
        error: safeSessionLinkError(err),
      });
    }
  }

  private isLiveSessionPair(sourceSessionId: string, targetSessionId: string): boolean {
    const src = this.deps.sessions.metaOf(sourceSessionId);
    const tgt = this.deps.sessions.metaOf(targetSessionId);
    return Boolean(src && !src.archived && tgt && !tgt.archived && !isSessionHiddenFromLinkCatalog(tgt));
  }

  private emitState(): void {
    try {
      this.deps.notify.onStateChanged(this.getState());
    } catch (err) {
      log.warn('sessionLink', 'state change notification failed', { error: safeSessionLinkError(err) });
    }
  }
}
