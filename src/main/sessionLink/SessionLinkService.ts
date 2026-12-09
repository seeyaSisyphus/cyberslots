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

import { createHash, randomUUID } from 'node:crypto';
import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { redactErrorRaw } from '@shared/errorDetail';
import { serializeSelections } from '@shared/selectionChips';
import {
  DEFAULT_SESSION_LINK_SETTINGS,
  SESSION_LINK_PROTOCOL_VERSION,
  SESSION_LINK_TOTAL_READ_CHARS,
  computeWorkspaceScopeKey,
  createSessionLinkDraftId,
  deriveSessionLinkExecutionPlan,
  isEligibleSessionLinkTarget,
  isSessionHiddenFromLinkCatalog,
  sanitizeSessionLinkDraftItems,
  sanitizeSessionLinkReadScope,
  validateRawSessionLinkDispatchRequest,
  type SessionLinkCandidate,
  type SessionLinkDispatchAck,
  type SessionLinkDraftItem,
  type SessionLinkLoopReason,
  type SessionLinkOutlineResponse,
  type SessionLinkPromptMeta,
  type SessionLinkRecordView,
  type SessionLinkSystemNotice,
  type SessionLinkUiStateSnapshot,
} from '@shared/sessionLink';
import {
  buildImplicitSessionLinkPrompt,
  expandSessionLinkDisplayText,
} from '@shared/sessionLinkChips';
import {
  evaluateSessionLinkDispatchGuard,
  resolveActiveChainLineage,
} from '@shared/sessionLinkLoopGuard';
import { scopeDefaultBudget, type SessionSliceOutput } from '@shared/sessionLinkSlice';
import { SessionScopedRegistry } from '@shared/sessionScopedRegistry';
import { truncateOneLine } from '@shared/text';
import type { McpToolCallMeta, McpToolResult } from '../infra/mcpLoopback';
import { log } from '../log/logger';
import { SessionLinkReader } from './SessionLinkReader';
import {
  ackFromExistingNonceRecord,
  assembleAutoReturnBatch,
  buildSessionsMcpManifestJson,
  classifySettlementFailure,
  extractTurnSummary,
  formatAuditNoticeFallbackText,
  formatLoopReasonText,
  mcpTextResult,
  safeSessionLinkError,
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

interface TurnQuotaLedger {
  generation: number;
  readUsed: number;
  fanoutUsed: number;
}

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
  private readonly turnQuotas = this.sessionResources.createMap<string, TurnQuotaLedger>();
  private nextQuotaGen = 1;
  private readonly closedSessions = new Set<string>();
  private readonly archivedStates = new Map<string, boolean>();
  private readonly unarchivedWakeSources = new Set<string>();
  private readonly composerActiveUntil = this.sessionResources.createMap<string, number>();
  private readonly lifecycleEpoch = new Map<string, number>();
  private readonly pendingReturns = new Map<
    string,
    { timer?: ReturnType<typeof setTimeout>; linkIds: string[]; retries: number; alerted?: boolean }
  >();
  private readonly deferredReturnSources = new Set<string>();
  private readonly deferredSummaryReads = new Map<string, CommandSettlementView>();
  private readonly settlementRetryTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly settlementUnsubs = new Map<string, () => void>();
  private readonly nonceCache = new Map<string, SessionLinkDispatchAck | Promise<SessionLinkDispatchAck>>();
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

  private getOrCreateTurnQuota(sessionId: string): TurnQuotaLedger {
    let ledger = this.turnQuotas.get(sessionId);
    if (!ledger) {
      ledger = { generation: this.nextQuotaGen++, readUsed: 0, fanoutUsed: 0 };
      this.turnQuotas.set(sessionId, ledger);
    }
    return ledger;
  }

  private reserveTurnRead(
    sessionId: string,
    desiredChars: number,
    minChars: number,
  ):
    | { ok: true; generation: number; reserved: number; remainingBefore: number }
    | { ok: false; used: number } {
    const ledger = this.getOrCreateTurnQuota(sessionId);
    const remaining = SESSION_LINK_TOTAL_READ_CHARS - ledger.readUsed;
    if (remaining < minChars) {
      return { ok: false, used: ledger.readUsed };
    }
    const reserved = Math.min(remaining, Math.max(minChars, desiredChars));
    ledger.readUsed += reserved;
    return { ok: true, generation: ledger.generation, reserved, remainingBefore: remaining };
  }

  private settleTurnRead(
    sessionId: string,
    reservation: { generation: number; reserved: number; remainingBefore: number },
    actualChars: number,
  ): void {
    const ledger = this.turnQuotas.get(sessionId);
    if (!ledger || ledger.generation !== reservation.generation) return;
    const consumed = Math.min(reservation.remainingBefore, Math.max(0, actualChars));
    ledger.readUsed = Math.max(0, ledger.readUsed - reservation.reserved + consumed);
  }

  private reserveTurnFanout(sessionId: string): { generation: number; fanoutBefore: number } {
    const ledger = this.getOrCreateTurnQuota(sessionId);
    const fanoutBefore = ledger.fanoutUsed;
    ledger.fanoutUsed += 1;
    return { generation: ledger.generation, fanoutBefore };
  }

  private rollbackTurnFanout(sessionId: string, generation: number): void {
    const ledger = this.turnQuotas.get(sessionId);
    if (!ledger || ledger.generation !== generation) return;
    ledger.fanoutUsed = Math.max(0, ledger.fanoutUsed - 1);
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
        const slMeta = it.sessionLink;
        if (!slMeta?.linkId || this.deps.store.getRecord(slMeta.linkId)) continue;
        const ts = typeof it.createdAt === 'number' ? it.createdAt : this.now();
        const recovered: SessionLinkRecordView = {
          linkId: slMeta.linkId,
          sourceSessionId: slMeta.source.sessionId,
          sourceTitle: slMeta.source.title,
          targetSessionId: meta.id,
          targetTitle: meta.title || meta.id,
          targetEngine: meta.engine,
          targetMessageId: it.id,
          mode: 'dispatch',
          awaitReturn: Boolean(slMeta.awaitReturn),
          status: 'pending',
          createdAt: ts,
          updatedAt: ts,
          depth: slMeta.depth ?? 1,
          rootSessionId: slMeta.rootSessionId ?? slMeta.source.sessionId,
          via: slMeta.via ?? 'ui',
        };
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
      this.deferredSummaryReads.set(rec.linkId, settlement);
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
    for (const timer of this.settlementRetryTimers) {
      clearTimeout(timer);
    }
    this.settlementRetryTimers.clear();
    this.deferredReturnSources.clear();
    this.deferredSummaryReads.clear();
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
    this.turnQuotas.delete(sessionId);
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
      for (const [linkId, settlement] of [...this.deferredSummaryReads.entries()]) {
        const rec = this.deps.store.getRecord(linkId);
        if (!rec || (rec.status !== 'pending' && rec.status !== 'running')) {
          this.deferredSummaryReads.delete(linkId);
          continue;
        }
        if (rec.targetSessionId === sessionId) {
          this.deferredSummaryReads.delete(linkId);
          void this.onLinkCommandSettled(linkId, settlement, 0);
        }
      }
    }
    const meta = this.deps.sessions.metaOf(sessionId);
    this.syncArchivedTransition(meta);
    if (!meta || meta.archived) return;
    if (meta.status === 'closed' && !this.unarchivedWakeSources.has(sessionId)) return;
    this.closedSessions.delete(sessionId);
    if (!this.deferredReturnSources.has(sessionId)) return;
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
      for (const [linkId, settlement] of [...this.deferredSummaryReads.entries()]) {
        const rec = this.deps.store.getRecord(linkId);
        if (!rec || (rec.status !== 'pending' && rec.status !== 'running')) {
          this.deferredSummaryReads.delete(linkId);
          continue;
        }
        const tMeta = this.deps.sessions.metaOf(rec.targetSessionId);
        if (tMeta && (tMeta.status !== 'closed' || rec.completionPending)) {
          this.deferredSummaryReads.delete(linkId);
          void this.onLinkCommandSettled(linkId, settlement, 0);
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

  onSessionDeleted(sessionId: string): void {
    this.closedSessions.delete(sessionId);
    this.archivedStates.delete(sessionId);
    this.unarchivedWakeSources.delete(sessionId);
    this.deferredReturnSources.delete(sessionId);
    this.lifecycleEpoch.set(sessionId, (this.lifecycleEpoch.get(sessionId) ?? 0) + 1);
    this.sessionResources.disposeSession(sessionId);
    for (const [linkId] of [...this.deferredSummaryReads.entries()]) {
      const rec = this.deps.store.getRecord(linkId);
      if (!rec || rec.sourceSessionId === sessionId || rec.targetSessionId === sessionId) {
        this.deferredSummaryReads.delete(linkId);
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
    for (const r of this.deps.store.listRecords()) {
      if ((r.sourceSessionId === sessionId || r.targetSessionId === sessionId) && r.clientNonceKey) {
        this.nonceCache.delete(r.clientNonceKey);
      }
    }
    if (this.deps.store.cancelByDeletedSession(sessionId)) {
      this.emitState();
    }
  }

  dismissAlerts(sessionId?: string): void {
    if (this.deps.store.dismissAlerts(sessionId)) {
      this.emitState();
    }
  }

  async cancelLink(linkId: string): Promise<boolean> {
    await this.deps.store.ensureLoaded();
    this.deferredSummaryReads.delete(linkId);
    const rec = this.deps.store.getRecord(linkId);
    if (!rec || (rec.status !== 'pending' && rec.status !== 'running')) {
      return false;
    }
    if (rec.clientNonceKey) {
      this.nonceCache.delete(rec.clientNonceKey);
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
    this.emitState();
    return true;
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

    const rawNonce = typeof req.clientNonce === 'string' ? req.clientNonce.trim() : '';
    const nonceKey = rawNonce
      ? createHash('sha256').update(`${req.hostSessionId}\0${rawNonce}`).digest('hex')
      : '';
    if (nonceKey) {
      // 优先以记录当前真实状态为准：防初次回执 ok:true 后任务转为 cancelled/failed/blocked 仍被旧 ACK 掩盖。
      const existingRec = this.deps.store.getRecordByClientNonceKey(nonceKey);
      if (existingRec) return ackFromExistingNonceRecord(existingRec);
      const persistedAck = this.deps.store.getClientNonceAck(nonceKey);
      if (persistedAck) return persistedAck;
      if (this.nonceCache.has(nonceKey)) {
        return this.nonceCache.get(nonceKey)!;
      }
    }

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
        const selPrefix = req.selections?.length ? serializeSelections(req.selections, lang) : '';
        // 宿主即使空闲只要 Outbox 非空就必须走 FIFO 排队，绝不越过既有队首直接抢发。
        if (this.isSessionBusyOrQueued(req.hostSessionId) && this.deps.sessions.enqueuePrompt) {
          await this.deps.sessions.enqueuePrompt({
            sessionId: req.hostSessionId,
            text: selPrefix + req.text,
            attachments: req.attachments,
            ...(req.effort ? { effort: req.effort } : {}),
            clientId: req.userMessageId || `sl_rd_${randomUUID().slice(0, 12)}`,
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
          userMessageId: req.userMessageId,
          origin: 'user',
          selections: req.selections,
          displayText,
          sessionLinks: plan.readTargets.length > 0 ? plan.readTargets : undefined,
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

      return this.executeDispatch({
        sourceSessionId: req.hostSessionId,
        targetSessionId: plan.dispatchTarget.targetSessionId,
        rawPrompt: req.text,
        attachments: req.attachments,
        selections: req.selections,
        readLinks: plan.readTargets,
        awaitReturn: plan.dispatchTarget.awaitReturn ?? settings.defaultAwaitReturn,
        effort: req.effort,
        via: 'ui',
        lang,
        fanoutCount: 0,
        isAutomated: false,
        clientNonce: req.clientNonce?.trim() || undefined,
        ...(nonceKey ? { clientNonceKey: nonceKey } : {}),
      });
    };

    const p = runSubmit();
    if (nonceKey) {
      if (this.nonceCache.size >= MAX_NONCE_CACHE) {
        const oldest = this.nonceCache.keys().next().value;
        if (oldest !== undefined) this.nonceCache.delete(oldest);
      }
      this.nonceCache.set(nonceKey, p);
      try {
        const ack = await p;
        if (ack.ok) {
          this.nonceCache.set(nonceKey, ack);
          this.deps.store.setClientNonceAck(nonceKey, ack);
          try {
            await this.deps.store.flushOrThrow();
          } catch (flushErr) {
            log.warn('sessionLink', 'client nonce ack flush failed (record nonceKey still durable)', {
              nonceKey,
              error: safeSessionLinkError(flushErr),
            });
          }
        } else {
          this.nonceCache.delete(nonceKey);
        }
        return ack;
      } catch (err) {
        this.nonceCache.delete(nonceKey);
        throw err;
      }
    }
    return p;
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
    try {
      if (this.stopped) {
        return mcpTextResult('SessionLink service is stopped.', true);
      }
      await this.deps.store.ensureLoaded();
      if (this.stopped) {
        return mcpTextResult('SessionLink service is stopped.', true);
      }
      const settings = this.deps.settings.get() ?? DEFAULT_SESSION_LINK_SETTINGS;
      if (!settings.enabled || !settings.mcpToolsEnabled) {
        return mcpTextResult('SessionLink MCP tools are disabled in CyberSlots settings.', true);
      }
      const hostMeta = this.deps.sessions.metaOf(sessionId);
      if (!hostMeta || hostMeta.archived || isSessionHiddenFromLinkCatalog(hostMeta)) {
        return mcpTextResult(`Caller session ineligible or not found: ${sessionId}`, true);
      }
      this.closedSessions.delete(sessionId);
      if (this.deferredReturnSources.has(sessionId)) {
        this.onSessionActivated(sessionId);
      }

      switch (name) {
        case 'session_list': {
          const query = typeof rawArgs.query === 'string' ? rawArgs.query : undefined;
          const includeArchived = rawArgs.include_archived === true;
          const items = this.listCandidates({ hostSessionId: sessionId, query, includeArchived });
          return mcpTextResult({ sessions: items });
        }
        case 'session_outline': {
          const targetId = typeof rawArgs.session_id === 'string' ? rawArgs.session_id.trim() : '';
          if (!targetId) return mcpTextResult('session_id is required', true);
          const offset = typeof rawArgs.offset === 'number' ? rawArgs.offset : undefined;
          const limit = typeof rawArgs.limit === 'number' ? rawArgs.limit : undefined;
          const readRes = this.reserveTurnRead(sessionId, 6_000, 350);
          if (!readRes.ok) {
            return mcpTextResult(
              `Per-turn SessionLink read budget exhausted (${readRes.used}/${SESSION_LINK_TOTAL_READ_CHARS} chars used).`,
              true,
            );
          }
          let committed = false;
          try {
            const outline = await this.getOutline({
              hostSessionId: sessionId,
              targetSessionId: targetId,
              offset,
              limit,
              charBudget: readRes.reserved,
            });
            const serialized = JSON.stringify(outline);
            this.settleTurnRead(sessionId, readRes, serialized.length);
            committed = true;
            return mcpTextResult(outline);
          } finally {
            if (!committed) this.settleTurnRead(sessionId, readRes, 0);
          }
        }
        case 'session_read': {
          const targetId = typeof rawArgs.session_id === 'string' ? rawArgs.session_id.trim() : '';
          if (!targetId) return mcpTextResult('session_id is required', true);
          const scope = sanitizeSessionLinkReadScope(rawArgs.scope, settings.defaultReadScope);
          const turnIds = Array.isArray(rawArgs.turn_ids)
            ? rawArgs.turn_ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            : undefined;
          const includeTools = rawArgs.include_tools === true;
          const reqBudget = typeof rawArgs.char_budget === 'number' ? rawArgs.char_budget : undefined;

          const readRes = this.reserveTurnRead(sessionId, reqBudget ?? scopeDefaultBudget(scope), 800);
          if (!readRes.ok) {
            return mcpTextResult(
              `Per-turn SessionLink read budget exhausted (${readRes.used}/${SESSION_LINK_TOTAL_READ_CHARS} chars used).`,
              true,
            );
          }
          let committed = false;
          try {
            const slice = await this.readSlice({
              hostSessionId: sessionId,
              targetSessionId: targetId,
              scope,
              turnIds,
              includeTools,
              charBudget: readRes.reserved,
            });
            this.settleTurnRead(sessionId, readRes, slice.text.length);
            committed = true;
            return mcpTextResult(slice.text);
          } finally {
            if (!committed) this.settleTurnRead(sessionId, readRes, 0);
          }
        }
        case 'session_dispatch': {
          const targetId =
            typeof rawArgs.target_session_id === 'string' ? rawArgs.target_session_id.trim() : '';
          const prompt = typeof rawArgs.prompt === 'string' ? rawArgs.prompt.trim() : '';
          if (!targetId || !prompt) {
            return mcpTextResult('target_session_id and prompt are required', true);
          }
          const readIds = Array.isArray(rawArgs.read_session_ids)
            ? rawArgs.read_session_ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, 6)
            : [];
          const readLinks: SessionLinkDraftItem[] = readIds.map((rid) => ({
            id: createSessionLinkDraftId(rid),
            targetSessionId: rid,
            mode: 'read',
            readScope: settings.defaultReadScope,
          }));
          // 先以 generation token 原子预占扇出与读取配额，防止跨 turn 异步竞态或 dispatch.read_session_ids 绕过 40K 总帽。
          const fanoutRes = this.reserveTurnFanout(sessionId);
          let readRes: { generation: number; reserved: number; remainingBefore: number } | undefined;
          if (readLinks.length > 0) {
            const desiredRead = readLinks.length * scopeDefaultBudget(settings.defaultReadScope);
            const r = this.reserveTurnRead(sessionId, desiredRead, 350);
            if (!r.ok) {
              this.rollbackTurnFanout(sessionId, fanoutRes.generation);
              return mcpTextResult(
                `Per-turn SessionLink read budget exhausted (${r.used}/${SESSION_LINK_TOTAL_READ_CHARS} chars used).`,
                true,
              );
            }
            readRes = r;
          }
          let succeeded = false;
          try {
            const ack = await this.executeDispatch({
              sourceSessionId: sessionId,
              targetSessionId: targetId,
              rawPrompt: prompt,
              readLinks,
              awaitReturn:
                typeof rawArgs.await_return === 'boolean'
                  ? rawArgs.await_return
                  : settings.defaultAwaitReturn,
              via: 'mcp',
              lang: this.deps.settings.getLanguage(),
              fanoutCount: fanoutRes.fanoutBefore,
              isAutomated: true,
              ...(readRes ? { dispatchReadBudget: readRes.reserved } : {}),
            });
            if (!ack.ok) {
              return mcpTextResult(ack.error || `Dispatch blocked (${ack.blockedReason ?? 'unknown'})`, true);
            }
            succeeded = true;
            return mcpTextResult({
              dispatched: true,
              link_id: ack.linkId,
              target_session_id: ack.targetSessionId,
              queued: Boolean(ack.queued),
            });
          } finally {
            if (!succeeded) {
              this.rollbackTurnFanout(sessionId, fanoutRes.generation);
              if (readRes) this.settleTurnRead(sessionId, readRes, 0);
            }
          }
        }
        default:
          return mcpTextResult(`Unknown tool: ${name}`, true);
      }
    } catch (err) {
      return mcpTextResult(safeSessionLinkError(err), true);
    }
  }

  private async executeDispatch(input: {
    sourceSessionId: string;
    targetSessionId: string;
    rawPrompt: string;
    attachments?: string[];
    selections?: SessionLinkSubmitUiRequest['selections'];
    readLinks: SessionLinkDraftItem[];
    awaitReturn: boolean;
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

    const linkId = input.clientNonce
      ? `sl_${createHash('sha256').update(`${sourceMeta.id}:${input.clientNonce}`).digest('hex').slice(0, 12)}`
      : `sl_${randomUUID().slice(0, 12)}`;
    const commandId = `sl_cmd_${linkId}`;
    const targetMessageId = input.clientNonce
      ? `sl_msg_${createHash('sha256').update(`msg:${sourceMeta.id}:${input.clientNonce}`).digest('hex').slice(0, 16)}`
      : randomUUID();
    const ts = this.now();

    const expanded = expandSessionLinkDisplayText(input.rawPrompt, input.readLinks);
    const cleanText =
      expanded.trim() ||
      buildImplicitSessionLinkPrompt(
        input.rawPrompt,
        [...input.readLinks, { id: linkId, targetSessionId: targetMeta.id, mode: 'dispatch', readScope: 'recent_3' }],
        input.lang,
      );

    const promptMeta: SessionLinkPromptMeta = {
      version: 1,
      linkId,
      source: {
        sessionId: sourceMeta.id,
        title: sourceMeta.title || sourceMeta.id,
        engine: sourceMeta.engine,
        workspaceKey: hostWs,
      },
      awaitReturn: input.awaitReturn,
      depth: guard.nextDepth,
      rootSessionId: guard.rootSessionId,
      via: input.via,
      ...(input.dispatchReadBudget !== undefined ? { dispatchReadBudget: input.dispatchReadBudget } : {}),
    };

    const initialTargetBusy = this.isSessionBusyOrQueued(targetMeta.id);

    const record: SessionLinkRecordView = {
      linkId,
      sourceSessionId: sourceMeta.id,
      sourceTitle: sourceMeta.title || sourceMeta.id,
      targetSessionId: targetMeta.id,
      targetTitle: targetMeta.title || targetMeta.id,
      targetEngine: targetMeta.engine,
      targetMessageId,
      mode: 'dispatch',
      awaitReturn: input.awaitReturn,
      status: initialTargetBusy ? 'pending' : 'running',
      createdAt: ts,
      updatedAt: ts,
      ...(chain.activeLinkId ? { parentLinkId: chain.activeLinkId } : {}),
      ...(input.clientNonce ? { clientNonce: input.clientNonce } : {}),
      ...(input.clientNonceKey ? { clientNonceKey: input.clientNonceKey } : {}),
      depth: guard.nextDepth,
      rootSessionId: guard.rootSessionId,
      via: input.via,
    };

    // 先将链记录严格落盘（fail-closed），再产生外部队列/执行/审计副作用，防崩溃或写入失败导致无根派发。
    this.deps.store.upsertRecord(record);
    try {
      await this.deps.store.flushOrThrow();
    } catch (persistErr) {
      this.deps.store.removeRecord(linkId);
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
    await this.appendAuditNotice(sourceMeta.id, {
      type: 'sessionLink',
      linkId,
      action: 'dispatched',
      targetSessionId: targetMeta.id,
      targetTitle: targetMeta.title || targetMeta.id,
      targetEngine: targetMeta.engine,
      targetMessageId,
      awaitReturn: input.awaitReturn,
      summary: truncateOneLine(redactErrorRaw(cleanText), 240),
      via: input.via,
    });

    // async 审计落盘后重查最新记录、来源与目标，防期间用户 cancel / stop / delete / archive 后用入口快照回写覆盖。
    const latestRec = this.deps.store.getRecord(linkId);
    if (this.stopped || !latestRec || (latestRec.status !== 'pending' && latestRec.status !== 'running')) {
      return {
        ok: false,
        mode: 'dispatch',
        linkId,
        targetSessionId: targetMeta.id,
        error: this.stopped ? 'SessionLink service is stopped' : 'Link was cancelled before dispatch',
      };
    }

    const latestSourceMeta = this.deps.sessions.metaOf(sourceMeta.id);
    const latestTargetMeta = this.deps.sessions.metaOf(targetMeta.id);
    if (
      !latestSourceMeta ||
      latestSourceMeta.archived ||
      !latestTargetMeta ||
      latestTargetMeta.archived ||
      isSessionHiddenFromLinkCatalog(latestTargetMeta)
    ) {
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
          displayText: cleanText,
          sessionLinks: input.readLinks.length > 0 ? input.readLinks : undefined,
          sessionLink: promptMeta,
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
        displayText: cleanText,
        sessionLinks: input.readLinks.length > 0 ? input.readLinks : undefined,
        sessionLink: promptMeta,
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
    const ts = this.now();
    const linkId = `sl_blk_${randomUUID().slice(0, 10)}`;
    const reasonMsg = formatLoopReasonText(opts.reason, opts.lang);
    this.deps.store.upsertRecord({
      linkId,
      sourceSessionId: opts.sourceMeta.id,
      sourceTitle: opts.sourceMeta.title || opts.sourceMeta.id,
      targetSessionId: opts.targetMeta.id,
      targetTitle: opts.targetMeta.title || opts.targetMeta.id,
      targetEngine: opts.targetMeta.engine,
      mode: 'dispatch',
      awaitReturn: opts.awaitReturn,
      status: 'blocked',
      blockedReason: opts.reason,
      createdAt: ts,
      updatedAt: ts,
      settledAt: ts,
      depth: opts.depth,
      rootSessionId: opts.rootSessionId,
      via: opts.via,
      error: reasonMsg,
    });
    this.deps.store.addAlert({
      id: `sl_al_${randomUUID().slice(0, 10)}`,
      sessionId: opts.sourceMeta.id,
      counterpartSessionId: opts.targetMeta.id,
      reason: opts.reason,
      message: reasonMsg,
      createdAt: ts,
    });
    this.emitState();

    await this.appendAuditNotice(opts.sourceMeta.id, {
      type: 'sessionLink',
      linkId,
      action: 'loopBlocked',
      targetSessionId: opts.targetMeta.id,
      targetTitle: opts.targetMeta.title || opts.targetMeta.id,
      targetEngine: opts.targetMeta.engine,
      reason: opts.reason,
      error: reasonMsg,
      via: opts.via,
    });

    return {
      ok: false,
      mode: 'dispatch',
      linkId,
      targetSessionId: opts.targetMeta.id,
      blockedReason: opts.reason,
      error: reasonMsg,
    };
  }

  private async onLinkCommandSettled(
    linkId: string,
    settlement: CommandSettlementView,
    readAttempt = 0,
  ): Promise<void> {
    if (this.stopped) return;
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
    this.deps.store.upsertRecord({
      ...rec,
      completionPending: true,
      ...(settlement.turnId !== undefined ? { settlementTurnId: settlement.turnId } : {}),
      settledAt: rec.settledAt ?? ts,
      updatedAt: ts,
    });
    await this.deps.store.flush();
    if (this.stopped) return;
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
      this.scheduleCompletionRetry(linkId, settlement, readAttempt);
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
      this.scheduleCompletionRetry(linkId, settlement, readAttempt);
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
  }

  private scheduleCompletionRetry(linkId: string, settlement: CommandSettlementView, attempt: number): void {
    // 始终挂接恢复映射，即使超出前期快试窗口仍保持有界指数退避自愈定时器，避免空闲静默停滞。
    this.deferredSummaryReads.set(linkId, settlement);
    if (attempt >= MAX_COMPLETION_RETRIES) return;
    const delay =
      attempt < 4
        ? Math.min(2_000, this.completionRetryBaseMs * (attempt + 1))
        : Math.min(
            COMPLETION_RETRY_MAX_BACKOFF_MS,
            this.completionRetryBaseMs * Math.pow(2, Math.min(7, attempt)),
          );
    const retryTimer = setTimeout(() => {
      this.settlementRetryTimers.delete(retryTimer);
      void this.onLinkCommandSettled(linkId, settlement, attempt + 1);
    }, delay);
    retryTimer.unref?.();
    this.settlementRetryTimers.add(retryTimer);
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

    const epochAtStart = this.lifecycleEpoch.get(sourceSessionId) ?? 0;
    const srcMeta = this.deps.sessions.metaOf(sourceSessionId);
    if (!srcMeta) {
      this.pendingReturns.delete(sourceSessionId);
      this.deferredReturnSources.delete(sourceSessionId);
      return;
    }
    if (srcMeta.archived || this.isSourceClosed(sourceSessionId, srcMeta)) {
      this.pendingReturns.delete(sourceSessionId);
      this.deferredReturnSources.add(sourceSessionId);
      return;
    }

    const userStopped = this.deps.sessions.isUserStopped?.(sourceSessionId);
    const blockStatus = this.deps.sessions.automatedPromptBlockingStatus?.(sourceSessionId);
    const hasErrorHold =
      Boolean(this.deps.sessions.isErrorHeld?.(sourceSessionId)) || blockStatus === 'awaiting';
    const typingUntil = this.composerActiveUntil.get(sourceSessionId) ?? 0;

    if (userStopped) {
      this.deps.store.addAlert({
        id: `sl_al_${randomUUID().slice(0, 10)}`,
        sessionId: sourceSessionId,
        reason: 'user_stopped',
        message: formatLoopReasonText('user_stopped', this.deps.settings.getLanguage()),
        createdAt: this.now(),
      });
      this.pendingReturns.delete(sourceSessionId);
      this.emitState();
      return;
    }

    if (hasErrorHold) {
      if (!entry.alerted) {
        entry.alerted = true;
        this.deps.store.addAlert({
          id: `sl_al_${randomUUID().slice(0, 10)}`,
          sessionId: sourceSessionId,
          reason: 'error_hold',
          message: formatLoopReasonText('error_hold', this.deps.settings.getLanguage()),
          createdAt: this.now(),
        });
        this.emitState();
      }
      this.pendingReturns.delete(sourceSessionId);
      return;
    }

    // 正在输入或会话忙/Outbox 非空时让路重排（保持来源 FIFO 与输入礼让），绝不越过既有队首抢发。
    if (
      this.now() < typingUntil ||
      this.isSessionBusyOrQueued(sourceSessionId) ||
      blockStatus === 'running'
    ) {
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
      sourceArchived: srcMeta.archived,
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
    if (
      this.stopped ||
      (this.lifecycleEpoch.get(sourceSessionId) ?? 0) !== epochAtStart ||
      !freshSrcMeta
    ) {
      return;
    }
    if (freshSrcMeta.archived || this.isSourceClosed(sourceSessionId, freshSrcMeta)) {
      this.deferredReturnSources.add(sourceSessionId);
      return;
    }
    if (
      this.deps.sessions.isUserStopped?.(sourceSessionId) ||
      this.deps.sessions.isErrorHeld?.(sourceSessionId) ||
      this.deps.sessions.automatedPromptBlockingStatus?.(sourceSessionId) === 'awaiting' ||
      this.isSessionBusyOrQueued(sourceSessionId)
    ) {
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
        for (const rec of deliverRecords) {
          await this.appendAuditNotice(sourceSessionId, {
            type: 'sessionLink',
            linkId: rec.linkId,
            action: 'returned',
            targetSessionId: rec.targetSessionId,
            targetTitle: rec.targetTitle,
            targetEngine: rec.targetEngine,
            summary: truncateOneLine(redactErrorRaw(rec.summary || ''), 300),
            via: rec.via,
          });
        }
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
      if ((this.lifecycleEpoch.get(sourceSessionId) ?? 0) === epochAtStart && this.deps.sessions.hasSession(sourceSessionId)) {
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

  private emitState(): void {
    try {
      this.deps.notify.onStateChanged(this.getState());
    } catch (err) {
      log.warn('sessionLink', 'state change notification failed', { error: safeSessionLinkError(err) });
    }
  }
}
