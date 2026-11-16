import {
  type AppSettings,
  type EngineEvent,
  type EngineId,
  type PricingCurrency,
  type SessionMeta,
  type SessionUsageCost,
  type TurnUsageCost,
  type TurnUsageCostRequest,
  type UnifiedMessage,
  type UsageInfo,
  type UsageModelSegment,
} from '@shared/types';
import type { SessionPolicy } from '@shared/sessionPolicy';
import { isInheritedTurnEnd, normalizeTurnUsage, summarizeMessages } from '@shared/usageSummary';
import { usageSeedFromMessages } from '@shared/usageSeed';
import { log } from '../../log/logger';
import {
  entryCurrency,
  estimateRowCost,
  estimateRowCostUsd,
  findPricingWithGatewayFallback,
  pricingTable,
} from '../../usage/pricing';
import type { LedgerEngineId, UsageLedger, UsageRow } from '../../usage/usageLedger';
import { dropPhantomCheckpointRows, type AuthoritativeRow } from '../../usage/phantomCheckpointRows';
import { UsageGroupBuckets } from '../../usage/usageGrouping';
import { rollupDerivedUsageCost, type DerivedUsageSnapshot } from '../../usage/derivedCostRollup';
import { asContextWindowAware, asTelemetryReadable, type FacetedEngineAdapter } from '../EngineAdapter';
import type { MessageStartupFacts } from '../messageStore';
import { TurnOutputDurationTracker } from '../outputDuration';
import { maxTurnIdWithFallback } from './usageSeedStart';
import type { LiveSession } from './sessionTypes';
import { normalizeModelName, priceRowSegments, rowSegments } from './sessionUsageLedgerCoordinator';

/** 路径 B 静默窗复核延迟（ms）。 */
export const DEFERRED_REALIZE_QUIET_MS = 1_500;

export interface InFlightTurnEntry {
  turnId: number;
  engine: EngineId;
  model: string;
  lastWritten?: { calls: number; input: number; output: number; cached: number };
}

export interface UsageRuntimeHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => Pick<AppSettings, 'cnyRate' | 'usageGrouping' | 'notifications'> };
  readonly usageRollbackLedger: Pick<UsageLedger, 'entries'>;
  readonly usageCheckpointLedger: Pick<UsageLedger, 'entries' | 'append' | 'removeTurns'>;
  resolveModelContextWindow: (engine: EngineId, modelId: string) => Promise<number | undefined>;
  readonly turnOpen: Set<string>;
  readonly turnOutputDuration: Map<string, TurnOutputDurationTracker>;
  readonly turnIdBase: Map<string, number>;
  readonly maxSessionTurnId: Map<string, number>;
  readonly bgFlushTs: Map<string, number>;
  readonly deferredCompletion: Set<string>;
  readonly deferredRealizeTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly lastUsageSnapshot: Map<string, { used: number; size: number }>;
  readonly usageSeedCache: Map<string, { stamp: string; used: number | undefined }>;
  readonly inFlightTurn: Map<string, InFlightTurnEntry>;
  policyOf: (meta: SessionMeta) => SessionPolicy;
  messageStampForRemote: (sessionId: string) => string | undefined;
  getMessages: (sessionId: string) => UnifiedMessage[];
  knownContextWindowFor: (engine: EngineId, modelId: string, excludeSessionId?: string) => number | undefined;
  persistMetas: () => void;
  forward: (sessionId: string, event: EngineEvent) => void;
  raceRoleSessionsOf: (sessionId: string) => string[];
  derivedSessionSources?: (sessionId: string) => Array<{ id: string; isRace: boolean }>;
  derivedClosedSnapshots?: (sessionId: string) => DerivedUsageSnapshot[];
  usageRows: (
    sessionId: string,
    fallbackModel?: string,
    fallbackEngine?: LedgerEngineId,
    sessionCreatedAt?: number,
  ) => UsageRow[];
  repairLedgerRows: (sessionId: string, engine: LedgerEngineId, rows: readonly UsageRow[]) => UsageRow[];
  authoritativeRowsFor: (sessionId: string) => AuthoritativeRow[];
  notifyTaskComplete: (meta: SessionMeta) => void;
  onDeferredRealized?: (sessionId: string) => void;
  flushBackgroundUsage: (sessionId: string, adapterOverride?: FacetedEngineAdapter) => void;
  tagsUsageRepairedOnWrite: (engine: LedgerEngineId) => boolean;
  ownUsageCost: (sessionId: string) => {
    cost: SessionUsageCost;
    rows: { calls: number; input: number; output: number; cached: number };
    genMs: number;
    rateMs: number;
    rateOutput: number;
  } | null;
}

/** 运行时用量快照、单回合/会话计价、检查点兜底冲账与窗口同步协调器。 */
export class SessionUsageRuntimeCoordinator {
  constructor(private readonly host: UsageRuntimeHost) {}

  usageSnapshotFor(sessionId: string): { used: number; size: number } | undefined {
    const live = this.host.lastUsageSnapshot.get(sessionId);
    if (live && live.size > 0) return live;
    const s = this.host.sessions.get(sessionId);
    const meta = s?.meta;
    if (!meta) return undefined;
    const stamp = this.host.messageStampForRemote(sessionId) ?? `${meta.updatedAt}`;
    const hit = this.host.usageSeedCache.get(sessionId);
    let used: number | undefined;
    if (hit && hit.stamp === stamp) {
      used = hit.used;
    } else {
      used = usageSeedFromMessages(this.host.getMessages(sessionId), meta.contextWindow, meta.branchSeedTokens)?.used;
      this.host.usageSeedCache.set(sessionId, { stamp, used });
      if (this.host.usageSeedCache.size > 256) {
        const oldest = this.host.usageSeedCache.keys().next().value;
        if (oldest) this.host.usageSeedCache.delete(oldest);
      }
    }
    if (used === undefined) return undefined;
    return { used, size: meta.contextWindow && meta.contextWindow > 0 ? meta.contextWindow : 0 };
  }

  syncContextWindowForModel(sessionId: string, modelId: string): void {
    const cached = this.host.lastUsageSnapshot.get(sessionId) ?? this.seedSnapshotForBridge(sessionId);
    const s = this.host.sessions.get(sessionId);
    if (!s) return;
    const engine = s.meta.engine;
    void this.host.resolveModelContextWindow(engine, modelId)
      .then((resolved) => {
        const size = resolved && resolved > 0 ? resolved : this.host.knownContextWindowFor(engine, modelId, sessionId);
        if (!size || size <= 0) return;
        asContextWindowAware(this.host.sessions.get(sessionId)?.adapter)?.setContextWindow(size);
        const live = this.host.sessions.get(sessionId);
        if (!live || live.meta.modelId !== modelId) return;
        const cur = this.host.lastUsageSnapshot.get(sessionId) ?? cached;
        if (live.meta.contextWindow !== size) {
          live.meta.contextWindow = size;
          this.host.persistMetas();
        }
        if (!cur || cur.size === size) return;
        this.host.lastUsageSnapshot.set(sessionId, { ...cur, size });
        this.host.forward(sessionId, { type: 'usage.update', used: cur.used, size, origin: 'model-switch' });
      })
      .catch((err) => log.warn('session', 'context window sync failed', { sessionId, modelId }, err instanceof Error ? err : undefined));
  }

  seedSnapshotForBridge(sessionId: string): { used: number; size: number } | undefined {
    const seed = this.host.sessions.get(sessionId)?.meta.branchSeedTokens;
    return seed && seed > 0 ? { used: seed, size: 0 } : undefined;
  }

  sessionUsageCost(sessionId: string): SessionUsageCost {
    const own = this.host.ownUsageCost(sessionId);
    const out: SessionUsageCost = own?.cost ?? {
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };
    const meta = this.host.sessions.get(sessionId)?.meta;
    if (!meta || this.host.policyOf(meta).usageRollupExcluded) return out;
    const derivedSources: Array<{ id: string; isRace: boolean }> = [
      ...this.host.raceRoleSessionsOf(sessionId).map((id) => ({ id, isRace: true })),
      ...(this.host.derivedSessionSources?.(sessionId) ?? []),
    ];
    const closedSnapshots = this.host.derivedClosedSnapshots?.(sessionId) ?? [];
    const cnyRate = this.host.settings.get().cnyRate;
    const pricingTbl = pricingTable();
    const usageGroupingEnabled = this.host.settings.get().usageGrouping?.enabled === true;
    return rollupDerivedUsageCost(sessionId, out, derivedSources, closedSnapshots, {
      ownUsageCost: (id) => this.host.ownUsageCost(id),
      priceRow: (r) => priceRowSegments(r, cnyRate, pricingTbl),
      usageGroupingEnabled,
    });
  }

  private collectEffectiveRows(sessionId: string, meta: SessionMeta): { liveRows: UsageRow[]; ledgerRows: UsageRow[] } {
    const liveRows = this.host.usageRows(sessionId, meta.modelId, meta.engine);
    const ledgerRows: UsageRow[] = [];
    const seenTurnIds = new Set(liveRows.map((r) => r.turnId).filter((t): t is number => t !== undefined));
    const phantomBase = this.host.usageCheckpointLedger.entries().some((e) => e.sessionId === sessionId)
      ? this.host.authoritativeRowsFor(sessionId)
      : [];
    for (const ledger of [this.host.usageRollbackLedger, this.host.usageCheckpointLedger]) {
      for (const e of ledger.entries()) {
        if (e.sessionId !== sessionId) continue;
        const repairedRows = this.host.repairLedgerRows(sessionId, e.engine, e.rows);
        const rows =
          ledger === this.host.usageCheckpointLedger
            ? dropPhantomCheckpointRows(repairedRows, phantomBase)
            : repairedRows;
        for (const r0 of rows) {
          if (r0.turnId !== undefined) {
            if (seenTurnIds.has(r0.turnId)) continue;
            seenTurnIds.add(r0.turnId);
          }
          ledgerRows.push(r0);
        }
      }
    }
    return { liveRows, ledgerRows };
  }

  /** 按当前生效行（消息文件 + 回退/检查点台账 + 实时在途快照，按 turnId 去重取大）
   *  提取未分组的原样用量快照与估算费用（供子会话回收前留档，严禁双计）。 */
  snapshotSessionUsage(sessionId: string): { usage: UsageInfo; costUsd?: number; resolvedModel?: string } | undefined {
    const s = this.host.sessions.get(sessionId);
    if (!s) return undefined;
    const { liveRows, ledgerRows } = this.collectEffectiveRows(sessionId, s.meta);
    const effectiveRows: UsageRow[] = [...liveRows, ...ledgerRows];
    const liveTurnIds = new Set(liveRows.map((r) => r.turnId).filter((t): t is number => t !== undefined));

    const inflight = this.host.inFlightTurn.get(sessionId);
    const liveSnap = inflight ? asTelemetryReadable(s.adapter)?.snapshotInFlightUsage?.() : undefined;
    if (
      inflight &&
      liveSnap &&
      liveSnap.inputTokens + liveSnap.outputTokens + liveSnap.cachedInputTokens > 0 &&
      !liveTurnIds.has(inflight.turnId)
    ) {
      const inflightRow = this.checkpointRow(
        inflight.turnId,
        inflight.model,
        liveSnap.apiCalls || 1,
        liveSnap.inputTokens,
        liveSnap.outputTokens,
        liveSnap.cachedInputTokens,
        liveSnap.contextUsed,
        Date.now(),
        inflight.engine,
        liveSnap.byModel,
        liveSnap.durationMs,
        liveSnap.toolCalls,
      );
      const snapTok = inflightRow.input + inflightRow.output + inflightRow.cached;
      let maxExistingTok = -1;
      for (const r of effectiveRows) {
        if (r.turnId === inflight.turnId) {
          const tok = r.input + r.output + r.cached;
          if (tok > maxExistingTok) maxExistingTok = tok;
        }
      }
      if (snapTok >= maxExistingTok) {
        for (let i = effectiveRows.length - 1; i >= 0; i -= 1) {
          if (effectiveRows[i]!.turnId === inflight.turnId) effectiveRows.splice(i, 1);
        }
        effectiveRows.push(inflightRow);
      }
    }

    if (effectiveRows.length === 0) return undefined;
    const cnyRate = this.host.settings.get().cnyRate;
    const pricingTbl = pricingTable();
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let apiCalls = 0;
    let contextUsed: number | undefined;
    let resolvedModel = s.meta.modelId || '';
    let latestTurnId = -1;
    let latestTs = -1;
    let costUsd = 0;
    let anyPriced = false;
    let sawExplicitByModel = false;
    const byModelMap = new Map<string, UsageModelSegment>();

    for (const r of effectiveRows) {
      inputTokens += r.input;
      outputTokens += r.output;
      cachedInputTokens += r.cached;
      apiCalls += r.calls;
      if (typeof r.contextUsed === 'number' && Number.isFinite(r.contextUsed) && r.contextUsed > 0) {
        contextUsed = r.contextUsed;
      }
      if (r.byModel?.length) sawExplicitByModel = true;

      const segs = rowSegments(r);
      const rowDisplay = (segs[0]?.display || r.display || r.model).trim();
      const rTurn = r.turnId ?? -1;
      if (rowDisplay && (rTurn > latestTurnId || (rTurn === latestTurnId && r.ts >= latestTs))) {
        latestTurnId = rTurn;
        latestTs = r.ts;
        resolvedModel = rowDisplay;
      }

      for (const seg of segs) {
        const segName = (seg.display || seg.model).trim();
        if (!segName) continue;
        const key = segName.toLowerCase();
        const cur = byModelMap.get(key);
        if (!cur) {
          byModelMap.set(key, {
            model: segName,
            inputTokens: seg.input,
            outputTokens: seg.output,
            ...(seg.cached > 0 ? { cachedInputTokens: seg.cached } : {}),
            ...(seg.calls != null ? { calls: seg.calls } : {}),
          });
        } else {
          cur.inputTokens += seg.input;
          cur.outputTokens += seg.output;
          if (seg.cached > 0) cur.cachedInputTokens = (cur.cachedInputTokens ?? 0) + seg.cached;
          if (seg.calls != null) cur.calls = (cur.calls ?? 0) + seg.calls;
        }
      }

      for (const ps of priceRowSegments(r, cnyRate, pricingTbl)) {
        if (ps.pricing) {
          anyPriced = true;
          costUsd += ps.costUsd;
        }
      }
    }

    if (contextUsed === undefined) {
      const snapCtx = this.host.lastUsageSnapshot.get(sessionId)?.used;
      if (typeof snapCtx === 'number' && Number.isFinite(snapCtx) && snapCtx > 0) {
        contextUsed = snapCtx;
      }
    }
    if (inputTokens + outputTokens + cachedInputTokens <= 0 && apiCalls <= 0) return undefined;

    const usage: UsageInfo = {
      inputTokens,
      outputTokens,
      cachedInputTokens,
      ...(apiCalls > 0 ? { apiCalls } : {}),
      ...(contextUsed !== undefined ? { contextUsed } : {}),
      ...(byModelMap.size > 1 || sawExplicitByModel ? { byModel: [...byModelMap.values()] } : {}),
    };
    return {
      usage,
      ...(anyPriced ? { costUsd } : {}),
      ...(resolvedModel ? { resolvedModel } : {}),
    };
  }

  ownUsageCost(sessionId: string): {
    cost: SessionUsageCost;
    rows: { calls: number; input: number; output: number; cached: number };
    genMs: number;
    rateMs: number;
    rateOutput: number;
  } | null {
    const meta = this.host.sessions.get(sessionId)?.meta;
    if (!meta) return null;
    const cnyRate = this.host.settings.get().cnyRate;
    const out: SessionUsageCost = {
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };
    const rows = { calls: 0, input: 0, output: 0, cached: 0 };
    const bucketsForModel = new UsageGroupBuckets(this.host.settings.get().usageGrouping?.enabled === true);
    const { liveRows, ledgerRows } = this.collectEffectiveRows(sessionId, meta);
    const pricingTbl = pricingTable();
    const accumRow = (r: UsageRow): void => {
      for (const s of priceRowSegments(r, cnyRate, pricingTbl)) {
        out.costUsd += s.costUsd;
        if (s.input + s.output + s.cached > 0 && !s.pricing) out.costPartial = true;
        bucketsForModel.add(s);
      }
    };
    for (const r of liveRows) {
      rows.calls += r.calls;
      rows.input += r.input;
      rows.output += r.output;
      rows.cached += r.cached;
      accumRow(r);
    }
    for (const r0 of ledgerRows) {
      out.ledger.calls += r0.calls;
      out.ledger.input += r0.input;
      out.ledger.output += r0.output;
      out.ledger.cached += r0.cached;
      out.ledger.genMs += r0.genMs ?? 0;
      const ms = Math.max(0, r0.outputDurationMs ?? 0);
      if (ms > 0 && r0.output > 0) {
        out.ledger.rateMs! += ms;
        out.ledger.rateOutput! += r0.output;
      }
      out.ledger.toolCalls += r0.toolCalls ?? 0;
      rows.calls += r0.calls;
      rows.input += r0.input;
      rows.output += r0.output;
      rows.cached += r0.cached;
      accumRow(r0);
    }
    for (const v of bucketsForModel.rows()) {
      out.byModel.push({
        model: v.model,
        costUsd: v.costUsd,
        input: v.inputTokens,
        output: v.outputTokens,
        cached: v.cachedTokens,
        ...(v.priced ? {} : { unpriced: true }),
        ...(v.costPartial ? { costPartial: true } : {}),
      });
    }
    out.byModel.sort((a, b) => (b.costUsd - a.costUsd) || (b.input + b.output - (a.input + a.output)));
    let summary = { genMs: 0, rateMs: 0, rateOutput: 0 };
    try {
      summary = summarizeMessages(this.host.getMessages(sessionId).filter((m) => !isInheritedTurnEnd(m, meta.createdAt)));
    } catch {
      summary = { genMs: 0, rateMs: 0, rateOutput: 0 };
    }
    return {
      cost: out,
      rows,
      genMs: summary.genMs + out.ledger.genMs,
      rateMs: summary.rateMs + out.ledger.rateMs!,
      rateOutput: summary.rateOutput + out.ledger.rateOutput!,
    };
  }

  turnUsageCosts(sessionId: string, turns: TurnUsageCostRequest[]): TurnUsageCost[] {
    const meta = this.host.sessions.get(sessionId)?.meta;
    if (!meta || !Array.isArray(turns) || turns.length === 0) return [];
    const out: TurnUsageCost[] = [];
    const cnyRate = this.host.settings.get().cnyRate;
    const table = pricingTable();
    for (const turn of turns) {
      if (!turn || typeof turn.messageId !== 'string') continue;
      const u = normalizeTurnUsage(turn.usage);
      if (!u || u.input + u.output + u.cached <= 0) continue;
      const rawModel = turn.resolvedModel || turn.modelId || meta.modelId || '';
      const model = normalizeModelName(rawModel);
      const segs = rowSegments({
        ts: turn.createdAt,
        calls: u.calls,
        input: u.input,
        output: u.output,
        cached: u.cached,
        contextUsed: u.contextUsed,
        model,
        display: rawModel,
        byModel: turn.usage?.byModel,
      });
      let nativeSum = 0;
      let usdSum = 0;
      let currency: PricingCurrency | undefined;
      let mixed = false;
      let priced = false;
      for (const s of segs) {
        const entry = findPricingWithGatewayFallback(s.display, table) ?? findPricingWithGatewayFallback(s.model, table);
        if (!entry) continue;
        priced = true;
        const cur = entryCurrency(entry);
        nativeSum += estimateRowCost(entry, turn.createdAt, s.input, s.output, s.cached, s.contextUsed);
        usdSum += estimateRowCostUsd(entry, turn.createdAt, s.input, s.output, s.cached, cnyRate, s.contextUsed);
        if (currency === undefined) currency = cur;
        else if (currency !== cur) mixed = true;
      }
      if (!priced) continue;
      out.push({
        messageId: turn.messageId,
        cost: mixed ? usdSum : nativeSum,
        currency: mixed ? 'usd' : (currency ?? 'usd'),
      });
    }
    return out;
  }

  withSessionTurnId(sessionId: string, event: EngineEvent): EngineEvent {
    const raw = (event as { turnId?: number }).turnId;
    if (typeof raw !== 'number' || raw <= 0) return event;
    const base = this.host.turnIdBase.get(sessionId) ?? 0;
    const mapped = base + raw;
    if (mapped > (this.host.maxSessionTurnId.get(sessionId) ?? 0)) this.host.maxSessionTurnId.set(sessionId, mapped);
    return { ...event, turnId: mapped } as EngineEvent;
  }

  trackTurnOutputDuration(sessionId: string, event: EngineEvent): EngineEvent {
    let tracker = this.host.turnOutputDuration.get(sessionId);
    if (!tracker) {
      tracker = new TurnOutputDurationTracker();
      this.host.turnOutputDuration.set(sessionId, tracker);
    }
    if (event.type === 'usage.subagent-duration') {
      tracker.observeUsageSubagentDuration(event as Extract<EngineEvent, { type: 'usage.subagent-duration' }>);
      return event;
    }
    const enriched = tracker.observe(event);
    if (event.type === 'turn.ended') this.host.turnOutputDuration.delete(sessionId);
    return enriched;
  }

  sessionMaxTurnId(sessionId: string, startupFacts: MessageStartupFacts): number {
    let max = maxTurnIdWithFallback(
      startupFacts,
      Math.max(this.host.maxSessionTurnId.get(sessionId) ?? 0, startupFacts.maxTurnId),
      () => this.host.getMessages(sessionId),
    );
    for (const e of [...this.host.usageCheckpointLedger.entries(), ...this.host.usageRollbackLedger.entries()]) {
      if (e.sessionId !== sessionId) continue;
      for (const r of e.rows) if (r.turnId !== undefined && r.turnId > max) max = r.turnId;
    }
    return max;
  }

  checkpointRow(
    turnId: number | undefined,
    model: string,
    calls: number,
    input: number,
    output: number,
    cached: number,
    contextUsed: number | undefined,
    ts = Date.now(),
    engine?: LedgerEngineId,
    byModel?: UsageModelSegment[],
    genMs?: number,
    toolCalls?: number,
    outputDurationMs?: number,
  ): UsageRow {
    const tagsUsageRepaired =
      typeof engine === 'string' && this.host.tagsUsageRepairedOnWrite(engine);
    return {
      ts,
      turnId,
      calls,
      input,
      output,
      cached,
      contextUsed,
      model,
      engine,
      questions: 0,
      ...(tagsUsageRepaired ? { usageRepaired: true as const } : {}),
      ...(byModel?.length ? { byModel: byModel.map((s) => ({ ...s })) } : {}),
      ...(genMs !== undefined && genMs > 0 ? { genMs } : {}),
      ...(toolCalls !== undefined && toolCalls > 0 ? { toolCalls } : {}),
      outputDurationMs,
    };
  }

  scheduleDeferredRealize(sessionId: string): void {
    const prev = this.host.deferredRealizeTimers.get(sessionId);
    if (prev) clearTimeout(prev);
    const s0 = this.host.sessions.get(sessionId);
    if (!s0) return;
    const seenUsedAt = s0.adapterLastUsedAt;
    this.host.deferredRealizeTimers.set(
      sessionId,
      setTimeout(() => {
        this.host.deferredRealizeTimers.delete(sessionId);
        const s = this.host.sessions.get(sessionId);
        if (!s || !this.host.deferredCompletion.has(sessionId)) return;
        if (s.bgAlive > 0 || s.bgPending > 0 || this.host.turnOpen.has(sessionId)) return;
        if (s.adapterLastUsedAt !== seenUsedAt) {
          this.scheduleDeferredRealize(sessionId);
          return;
        }
        this.host.deferredCompletion.delete(sessionId);
        log.info('session', 'background drained and engine quiet; deferred completion realized', { sessionId });
        s.meta.completedAt = Date.now();
        this.host.persistMetas();
        const prefs = this.host.settings.get().notifications;
        if (prefs.taskComplete && !s.meta.title.startsWith('⏰')) this.host.notifyTaskComplete(s.meta);
        this.host.onDeferredRealized?.(sessionId);
      }, DEFERRED_REALIZE_QUIET_MS),
    );
  }

  flushBackgroundUsage(sessionId: string, adapterOverride?: FacetedEngineAdapter): void {
    const s = this.host.sessions.get(sessionId);
    const adapter = adapterOverride ?? s?.adapter;
    const u = asTelemetryReadable(adapter)?.takeBackgroundUsage?.();
    if (!s || !u) return;
    const input = u.inputTokens ?? 0;
    const output = u.outputTokens ?? 0;
    const cached = u.cachedInputTokens ?? 0;
    const calls = u.apiCalls ?? (input + output + cached > 0 ? 1 : 0);
    if (!input && !output && !cached && !calls && !(u.durationMs ?? 0)) return;
    const ts = Math.max(Date.now(), (this.host.bgFlushTs.get(sessionId) ?? 0) + 1);
    this.host.bgFlushTs.set(sessionId, ts);
    const model = u.byModel?.[0]?.model ?? s.meta.modelId ?? '';
    const row = this.checkpointRow(
      undefined,
      model,
      calls,
      input,
      output,
      cached,
      undefined,
      ts,
      s.meta.engine,
      u.byModel,
      u.durationMs,
      u.toolCalls,
    );
    void this.host.usageCheckpointLedger.append(sessionId, s.meta.engine, [row], { merge: true });
    log.info('session', 'background usage flushed to checkpoint ledger', {
      sessionId,
      engine: s.meta.engine,
      model,
      input,
      output,
      cached,
      calls: u.apiCalls ?? 0,
      genMs: u.durationMs ?? 0,
    });
  }

  trackUsageCheckpoint(sessionId: string, event: EngineEvent): void {
    if (event.type !== 'turn.started' && event.type !== 'turn.ended') return;
    const s = this.host.sessions.get(sessionId);
    if (!s) return;
    if (event.type === 'turn.ended') this.host.flushBackgroundUsage(sessionId);
    if (event.type === 'turn.started') {
      if (event.turnId > 0) {
        this.host.inFlightTurn.set(sessionId, { turnId: event.turnId, engine: s.meta.engine, model: s.meta.modelId || '' });
      }
      return;
    }
    const lossy = (event.stopReason === 'error' || event.stopReason === 'background') && event.showStats !== true;
    if (!lossy) {
      void this.host.usageCheckpointLedger.removeTurns(sessionId, [event.turnId]);
      this.host.inFlightTurn.delete(sessionId);
      return;
    }
    if (event.turnId <= 0) return;
    const inflight = this.host.inFlightTurn.get(sessionId) ?? { turnId: event.turnId, engine: s.meta.engine, model: s.meta.modelId || '' };
    const u = event.usage;
    const usable = u != null && u.approx !== true && (u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cachedInputTokens ?? 0) > 0;
    let row: UsageRow | null = null;
    if (usable && u) {
      row = this.checkpointRow(inflight.turnId, event.resolvedModel || inflight.model, u.apiCalls || 1, u.inputTokens ?? 0, u.outputTokens ?? 0, u.cachedInputTokens ?? 0, u.contextUsed, Date.now(), inflight.engine, u.byModel, u.durationMs, u.toolCalls, event.outputDurationMs);
    } else {
      const snap = asTelemetryReadable(s.adapter)?.snapshotInFlightUsage?.();
      if (snap && snap.inputTokens + snap.outputTokens + snap.cachedInputTokens > 0) {
        row = this.checkpointRow(inflight.turnId, inflight.model, snap.apiCalls || 1, snap.inputTokens, snap.outputTokens, snap.cachedInputTokens, snap.contextUsed, Date.now(), inflight.engine, snap.byModel, snap.durationMs, snap.toolCalls, event.outputDurationMs);
      }
    }
    if (row) void this.host.usageCheckpointLedger.append(sessionId, inflight.engine, [row], { merge: true });
    this.host.inFlightTurn.delete(sessionId);
  }

  sweepUsageCheckpoints(): void {
    for (const [sessionId, s] of this.host.sessions) {
      if (s.adapter) this.host.flushBackgroundUsage(sessionId);
    }
    if (this.host.inFlightTurn.size === 0) return;
    for (const [sessionId, inflight] of this.host.inFlightTurn) {
      const snap = asTelemetryReadable(this.host.sessions.get(sessionId)?.adapter)?.snapshotInFlightUsage?.();
      if (!snap || snap.inputTokens + snap.outputTokens + snap.cachedInputTokens === 0) continue;
      const last = inflight.lastWritten;
      if (last && last.calls === snap.apiCalls && last.input === snap.inputTokens && last.output === snap.outputTokens && last.cached === snap.cachedInputTokens) continue;
      const row = this.checkpointRow(inflight.turnId, inflight.model, snap.apiCalls || 1, snap.inputTokens, snap.outputTokens, snap.cachedInputTokens, snap.contextUsed, Date.now(), inflight.engine, snap.byModel, snap.durationMs, snap.toolCalls);
      void this.host.usageCheckpointLedger.append(sessionId, inflight.engine, [row], { merge: true });
      inflight.lastWritten = { calls: snap.apiCalls, input: snap.inputTokens, output: snap.outputTokens, cached: snap.cachedInputTokens };
    }
  }

  checkpointInFlightUsage(sessionId: string, adapter: FacetedEngineAdapter | undefined): void {
    const inflight = this.host.inFlightTurn.get(sessionId);
    const snap = asTelemetryReadable(adapter)?.snapshotInFlightUsage?.();
    if (!inflight || !snap) return;
    if (snap.inputTokens + snap.outputTokens + snap.cachedInputTokens <= 0) return;
    const row = this.checkpointRow(
      inflight.turnId,
      inflight.model,
      snap.apiCalls || 1,
      snap.inputTokens,
      snap.outputTokens,
      snap.cachedInputTokens,
      snap.contextUsed,
      Date.now(),
      inflight.engine,
      snap.byModel,
      snap.durationMs,
      snap.toolCalls,
    );
    void this.host.usageCheckpointLedger.append(sessionId, inflight.engine, [row], { merge: true });
  }
}
