import { isActiveBackgroundTask, projectBackgroundActivity, type BackgroundTaskSnapshot } from '@shared/backgroundTask';
import { engineSupportsSessionProviderSwitch } from '@shared/codexProvider';
import type { CodexProviderSessionScope } from '../modelContextWindow';
import { usesClaudeModelLabels } from '@shared/claudeModelLabels';
import {
  type AppSettings,
  type EngineEvent,
  type EngineId,
  type PricingCurrency,
  type PricingEntry,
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
import { PERF_BUDGETS, PERF_SLOW_OPS_PER_WINDOW, PERF_THROTTLE_MS, PERF_WINDOW_MS, perfLoggingEnabled } from '@shared/perfBudgets';
import { perfNow } from '@shared/perfWindow';
import { log } from '../../log/logger';
import {
  entryCurrency,
  estimateRowCost,
  noteUnpricedModelUsage,
  pricingTable,
} from '../../usage/pricing';
import {
  collectEffectiveSessionRows,
  type EffectiveSessionRow,
} from '../../usage/effectiveUsageCore';
import type { CheckpointSource, LedgerEngineId, UsageLedger, UsageLedgerEntry, UsageRow } from '../../usage/usageLedger';
import type { AuthoritativeRow } from '../../usage/phantomCheckpointRows';
import { UsageGroupBuckets } from '../../usage/usageGrouping';
import { rollupDerivedUsageCost, type DerivedUsageSnapshot } from '../../usage/derivedCostRollup';
import type { FacetedEngineAdapter, InFlightUsageSnapshot } from '../EngineAdapter';
import { asContextWindowAware, asTelemetryReadable } from '../EngineAdapter';
import { readClaudeAliasModelMap } from '../engineHostBridges';
import type { MessageStartupFacts } from '../messageStore';
import { TurnOutputDurationTracker } from '../outputDuration';
import {
  buildCheckpointRowFromSnapshot,
  buildCheckpointRowFromUsage,
} from './sessionUsageCheckpointRow';
import { maxTurnIdWithFallback } from './usageSeedStart';
import type { LiveSession } from './sessionTypes';
import { normalizeModelName, priceRowSegments, rowSegments } from './sessionUsageLedgerCoordinator';
import {
  buildCheckpointSig,
  deleteTurnSlot,
  getTurnSlot,
  listTurnSlots,
  sameCheckpointSig,
  upsertTurnSlot,
  type InFlightCheckpointSig,
  type InFlightTurnSlot,
  type InFlightTurnStore,
} from './inFlightTurnTracker';

/** 路径 B 静默窗复核延迟（ms）。 */
export const DEFERRED_REALIZE_QUIET_MS = 1_500;

const USAGE_COST_CACHE_MAX = 512;

type OwnUsageCostResult = {
  cost: SessionUsageCost;
  rows: { calls: number; input: number; output: number; cached: number };
  genMs: number;
  rateMs: number;
  rateOutput: number;
};

interface MessageTimingSummaryCacheEntry {
  stampA: string;
  stampB: string;
  createdAt: number | undefined;
  summary: { genMs: number; rateMs: number; rateOutput: number };
}

interface OwnUsageCostCacheEntry {
  stampA: string;
  stampB: string;
  createdAt: number | undefined;
  modelId: string;
  engine: EngineId;
  cnyRate: number;
  usageGroupingEnabled: boolean;
  pricingTbl: readonly PricingEntry[];
  claudeAliasSig: string;
  liveRows: readonly UsageRow[];
  sessionRollback: UsageLedgerEntry | undefined;
  result: OwnUsageCostResult;
}

const CLAUDE_ALIAS_SET = new Set(['default', 'custom', 'sonnet', 'opus', 'haiku', 'fable']);

function mayUseClaudeAlias(
  engine: EngineId,
  liveRows: readonly UsageRow[],
  rollback: UsageLedgerEntry | undefined,
): boolean {
  if (usesClaudeModelLabels(engine)) return true;
  const checkRows = (rows: readonly UsageRow[]): boolean =>
    rows.some(
      (r) =>
        usesClaudeModelLabels(r.engine) ||
        CLAUDE_ALIAS_SET.has(r.model) ||
        (r.display !== undefined && CLAUDE_ALIAS_SET.has(r.display)) ||
        (r.byModel?.some((s) => CLAUDE_ALIAS_SET.has(s.model)) ?? false),
    );
  return checkRows(liveRows) || (rollback ? usesClaudeModelLabels(rollback.engine) || checkRows(rollback.rows) : false);
}

function claudeAliasFingerprint(): string {
  const map = readClaudeAliasModelMap();
  return Object.keys(map)
    .sort()
    .map((k) => `${k}=${map[k]!.actualId}:${map[k]!.label ?? ''}`)
    .join('\0');
}

function sameUsageRow(a: UsageRow, b: UsageRow): boolean {
  if (a === b) return true;
  return (
    a.ts === b.ts &&
    a.turnId === b.turnId &&
    a.calls === b.calls &&
    a.input === b.input &&
    a.output === b.output &&
    a.cached === b.cached &&
    a.contextUsed === b.contextUsed &&
    a.model === b.model &&
    a.display === b.display &&
    a.engine === b.engine &&
    a.genMs === b.genMs &&
    a.untimedOutput === b.untimedOutput &&
    a.wallMs === b.wallMs &&
    a.toolCalls === b.toolCalls &&
    a.usageRepaired === b.usageRepaired &&
    (a.byModel?.length ?? 0) === (b.byModel?.length ?? 0) &&
    (a.byModel === b.byModel ||
      (a.byModel !== undefined &&
        b.byModel !== undefined &&
        a.byModel.every(
          (sa, i) =>
            sa.model === b.byModel![i]!.model &&
            sa.inputTokens === b.byModel![i]!.inputTokens &&
            sa.outputTokens === b.byModel![i]!.outputTokens &&
            sa.cachedInputTokens === b.byModel![i]!.cachedInputTokens &&
            sa.calls === b.byModel![i]!.calls,
        )))
  );
}

function sameSessionLedgerEntry(
  a: UsageLedgerEntry | undefined,
  b: UsageLedgerEntry | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.engine !== b.engine || a.rows.length !== b.rows.length) return false;
  for (let i = 0; i < a.rows.length; i += 1) {
    if (!sameUsageRow(a.rows[i]!, b.rows[i]!)) return false;
  }
  return true;
}

function cloneOwnUsageCostResult(res: OwnUsageCostResult): OwnUsageCostResult {
  return {
    cost: {
      costUsd: res.cost.costUsd,
      costPartial: res.cost.costPartial,
      byModel: res.cost.byModel.map((m) => ({ ...m })),
      ledger: { ...res.cost.ledger },
      race: { ...res.cost.race },
    },
    rows: { ...res.rows },
    genMs: res.genMs,
    rateMs: res.rateMs,
    rateOutput: res.rateOutput,
  };
}

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export type { InFlightCheckpointSig };
export type InFlightTurnEntry = InFlightTurnSlot;

export interface UsageRuntimeHost {
  readonly sessions: Map<string, LiveSession>;
  readonly settings: { get: () => Pick<AppSettings, 'cnyRate' | 'usageGrouping' | 'notifications'> };
  readonly usageRollbackLedger: Pick<UsageLedger, 'entries'>;
  readonly usageCheckpointLedger: Pick<UsageLedger, 'entries' | 'append' | 'removeTurns'>;
  resolveModelContextWindow: (engine: EngineId, modelId: string, codexProviderId?: string) => Promise<number | undefined>;
  resolveCodexProviderForSession?: (sessionProviderId?: string) => Promise<CodexProviderSessionScope | undefined>;
  readonly turnOpen: Set<string>;
  readonly turnOutputDuration: Map<string, TurnOutputDurationTracker>;
  readonly turnIdBase: Map<string, number>;
  readonly maxSessionTurnId: Map<string, number>;
  readonly bgFlushTs: Map<string, number>;
  readonly deferredCompletion: Set<string>;
  readonly deferredRealizeTimers: Map<string, ReturnType<typeof setTimeout>>;
  readonly lastUsageSnapshot: Map<string, { used: number; size: number }>;
  readonly usageSeedCache: Map<string, { stamp: string; used: number | undefined }>;
  readonly inFlightTurn: InFlightTurnStore;
  policyOf: (meta: SessionMeta) => SessionPolicy;
  messageRevisionStamp: (sessionId: string) => string | undefined;
  getMessages: (sessionId: string) => UnifiedMessage[];
  knownContextWindowFor: (engine: EngineId, modelId: string, excludeSessionId?: string, codexProvider?: CodexProviderSessionScope) => number | undefined;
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
  hasActiveDerived?: (sessionId: string) => boolean;
  hasPendingDerivedContinuation?: (sessionId: string) => boolean;
  isDispatching?: (sessionId: string) => boolean;
  onDeferredRealized?: (sessionId: string) => void;
  onBackgroundTasksDrained?: (sessionId: string) => void;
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
  private readonly lastBgTaskActiveCount = new Map<string, number>();
  private readonly lastBgNonMonitorActiveCount = new Map<string, number>();
  private readonly recentCheckpointQuintuples = new Map<string, Array<{ turnId: number; quintuple: string }>>();
  private readonly messageSummaryCache = new Map<string, MessageTimingSummaryCacheEntry>();
  private readonly ownUsageCostCache = new Map<string, OwnUsageCostCacheEntry>();
  private pricingWarnWindowAt = 0;
  private pricingWarnCount = 0;
  private lastPricingWarnAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly host: UsageRuntimeHost) {}

  private cachedMessageTimingSummary(
    sessionId: string,
    createdAt: number | undefined,
    preStamp: string | undefined,
  ): { summary: { genMs: number; rateMs: number; rateOutput: number }; ok: boolean; postStamp: string | undefined } {
    if (preStamp) {
      const hit = this.messageSummaryCache.get(sessionId);
      if (hit && (hit.stampA === preStamp || hit.stampB === preStamp) && hit.createdAt === createdAt) {
        touchLru(this.messageSummaryCache, sessionId, hit, USAGE_COST_CACHE_MAX);
        return { summary: hit.summary, ok: true, postStamp: hit.stampB };
      }
    }
    let summary = { genMs: 0, rateMs: 0, rateOutput: 0 };
    let ok = true;
    try {
      const raw = summarizeMessages(
        this.host.getMessages(sessionId).filter((m) => !isInheritedTurnEnd(m, createdAt)),
      );
      summary = { genMs: raw.genMs, rateMs: raw.rateMs, rateOutput: raw.rateOutput };
    } catch {
      ok = false;
      summary = { genMs: 0, rateMs: 0, rateOutput: 0 };
    }
    const postStamp = preStamp ? (this.host.messageRevisionStamp(sessionId) ?? preStamp) : undefined;
    if (ok && preStamp && postStamp) {
      touchLru(
        this.messageSummaryCache,
        sessionId,
        { stampA: preStamp, stampB: postStamp, createdAt, summary },
        USAGE_COST_CACHE_MAX,
      );
    }
    return { summary, ok, postStamp };
  }

  liveUsageSnapshotFor(sessionId: string): { used: number; size: number } | undefined {
    const live = this.host.lastUsageSnapshot.get(sessionId);
    return live && live.size > 0 ? live : undefined;
  }

  usageSnapshotFor(sessionId: string): { used: number; size: number } | undefined {
    const live = this.liveUsageSnapshotFor(sessionId);
    if (live) return live;
    const s = this.host.sessions.get(sessionId);
    const meta = s?.meta;
    if (!meta) return undefined;
    const stamp = this.host.messageRevisionStamp(sessionId) ?? `${meta.updatedAt}`;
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
    const requestedProviderId = s.meta.codexProviderId;
    void this.host.resolveModelContextWindow(engine, modelId, requestedProviderId)
      .then(async (resolved) => {
        let size = resolved && resolved > 0 ? resolved : undefined;
        if (size === undefined) {
          const providerScope = engineSupportsSessionProviderSwitch(engine)
            ? await this.host.resolveCodexProviderForSession?.(requestedProviderId)
            : undefined;
          size = this.host.knownContextWindowFor(engine, modelId, sessionId, providerScope);
        }
        if (!size || size <= 0) return;
        const live = this.host.sessions.get(sessionId);
        if (
          !live ||
          live.meta.engine !== engine ||
          live.meta.modelId !== modelId ||
          live.meta.codexProviderId !== requestedProviderId
        ) return;
        asContextWindowAware(live.adapter)?.setContextWindow(size);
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
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0, wallMs: 0 },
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

  private collectEffectiveRows(
    sessionId: string,
    meta: SessionMeta,
    buildInFlightRows?: (liveTurnIds: ReadonlySet<number>) => UsageRow[],
    prefetched?: {
      liveRows: UsageRow[];
      rollbackEntries: UsageLedgerEntry[];
      checkpointEntries: UsageLedgerEntry[];
    },
  ): { liveRows: UsageRow[]; ledgerRows: UsageRow[]; rows: EffectiveSessionRow[] } {
    const liveRows = prefetched?.liveRows ?? this.host.usageRows(sessionId, meta.modelId, meta.engine);
    const liveTurnIds = new Set(liveRows.map((r) => r.turnId).filter((t): t is number => t !== undefined));
    const inFlightRows = buildInFlightRows ? buildInFlightRows(liveTurnIds) : undefined;
    const rows = collectEffectiveSessionRows({
      sessionId,
      liveRows,
      rollbackEntries: prefetched?.rollbackEntries ?? this.host.usageRollbackLedger.entries(),
      checkpointEntries: prefetched?.checkpointEntries ?? this.host.usageCheckpointLedger.entries(),
      repairLedgerRows: (sid, engine, rs) => this.host.repairLedgerRows(sid, engine, rs),
      authoritativeRowsFor: (sid) => this.host.authoritativeRowsFor(sid),
      inFlightRows,
    });
    return {
      liveRows: rows.filter((item) => item.provenance === 'live').map((item) => item.row),
      ledgerRows: rows.filter((item) => item.provenance !== 'live').map((item) => item.row),
      rows,
    };
  }

  /** 按当前生效行（消息文件 + 回退/检查点台账 + 实时在途快照，按 turnId 与内容指纹去重）
   *  提取未分组的原样用量快照与估算费用（供子会话回收前留档，严禁双计）。 */
  snapshotSessionUsage(sessionId: string): {
    usage: UsageInfo;
    costUsd?: number;
    resolvedModel?: string;
    genMs?: number;
    rateMs?: number;
    rateOutput?: number;
  } | undefined {
    const s = this.host.sessions.get(sessionId);
    if (!s) return undefined;
    const activeEpoch = s.adapterEpoch ?? 0;
    const { rows: effectiveEntries } = this.collectEffectiveRows(sessionId, s.meta, (liveTurnIds) => {
      const inFlightRows: UsageRow[] = [];
      for (const inflight of listTurnSlots(this.host.inFlightTurn, sessionId)) {
        if (inflight.adapterEpoch !== undefined && inflight.adapterEpoch < activeEpoch) continue;
        if (liveTurnIds.has(inflight.turnId)) continue;
        const liveSnap = asTelemetryReadable(s.adapter)?.snapshotInFlightUsage?.(inflight.rawTurnId);
        if (
          !liveSnap ||
          (liveSnap.inputTokens + liveSnap.outputTokens + liveSnap.cachedInputTokens <= 0 &&
            (liveSnap.mainGenMs ?? 0) + (liveSnap.subagentGenMs ?? 0) <= 0)
        ) {
          continue;
        }
        inFlightRows.push(
          this.checkpointRowFromSnapshot({
            turnId: inflight.turnId,
            model: inflight.model,
            engine: inflight.engine,
            source: 'inflight',
            snap: liveSnap,
            startedAt: inflight.startedAt,
            ts: Date.now(),
          }),
        );
      }
      return inFlightRows;
    });

    if (effectiveEntries.length === 0) return undefined;
    const cnyRate = this.host.settings.get().cnyRate;
    const pricingTbl = pricingTable();
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let apiCalls = 0;
    let ledgerGenMs = 0;
    let ledgerRateMs = 0;
    let ledgerRateOutput = 0;
    let contextUsed: number | undefined;
    let resolvedModel = s.meta.modelId || '';
    let latestTurnId = -1;
    let latestTs = -1;
    let costUsd = 0;
    let anyPriced = false;
    let sawExplicitByModel = false;
    const byModelMap = new Map<string, UsageModelSegment>();

    for (const { row: r, provenance } of effectiveEntries) {
      inputTokens += r.input;
      outputTokens += r.output;
      cachedInputTokens += r.cached;
      apiCalls += r.calls;
      if (provenance !== 'live') {
        const rowGenMs = Math.max(0, r.genMs ?? 0);
        ledgerGenMs += rowGenMs;
        const rowUntimed = Math.max(0, r.untimedOutput ?? 0);
        const timedOut = rowGenMs > 0 ? Math.max(0, r.output - rowUntimed) : 0;
        if (rowGenMs > 0 && timedOut > 0) {
          ledgerRateMs += rowGenMs;
          ledgerRateOutput += timedOut;
        }
      }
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
        } else if (ps.input + ps.output + ps.cached > 0) {
          noteUnpricedModelUsage(ps.display || ps.model, {
            engine: r.engine || s.meta.engine,
            surface: 'snapshotSessionUsage',
          });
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

    const stamp = this.host.messageRevisionStamp(sessionId);
    const { summary: msgSummary } = this.cachedMessageTimingSummary(sessionId, s.meta.createdAt, stamp);
    const genMs = msgSummary.genMs + ledgerGenMs;
    const rateMs = msgSummary.rateMs + ledgerRateMs;
    const rateOutput = msgSummary.rateOutput + ledgerRateOutput;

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
      ...(genMs > 0 ? { genMs } : {}),
      ...(rateMs > 0 ? { rateMs } : {}),
      ...(rateOutput > 0 ? { rateOutput } : {}),
    };
  }

  ownUsageCost(sessionId: string): OwnUsageCostResult | null {
    const startedAt = perfNow();
    const meta = this.host.sessions.get(sessionId)?.meta;
    if (!meta) return null;
    const settings = this.host.settings.get();
    const cnyRate = settings.cnyRate;
    const usageGroupingEnabled = settings.usageGrouping?.enabled === true;
    const pricingTbl = pricingTable();
    const preStamp = this.host.messageRevisionStamp(sessionId);
    const rawLiveRows = this.host.usageRows(sessionId, meta.modelId, meta.engine);
    const rollbackEntries = this.host.usageRollbackLedger.entries();
    const checkpointEntries = this.host.usageCheckpointLedger.entries();
    const sessionRollback = rollbackEntries.find((e) => e.sessionId === sessionId);
    const hasCheckpoint = checkpointEntries.some((e) => e.sessionId === sessionId);
    const claudeAliasSig = mayUseClaudeAlias(meta.engine, rawLiveRows, sessionRollback)
      ? claudeAliasFingerprint()
      : '';
    if (preStamp && !hasCheckpoint) {
      const hit = this.ownUsageCostCache.get(sessionId);
      if (
        hit &&
        (hit.stampA === preStamp || hit.stampB === preStamp) &&
        hit.createdAt === meta.createdAt &&
        hit.modelId === meta.modelId &&
        hit.engine === meta.engine &&
        hit.cnyRate === cnyRate &&
        hit.usageGroupingEnabled === usageGroupingEnabled &&
        hit.pricingTbl === pricingTbl &&
        hit.claudeAliasSig === claudeAliasSig &&
        hit.liveRows === rawLiveRows &&
        sameSessionLedgerEntry(hit.sessionRollback, sessionRollback)
      ) {
        touchLru(this.ownUsageCostCache, sessionId, hit, USAGE_COST_CACHE_MAX);
        this.notePricingDuration(sessionId, startedAt, true);
        return cloneOwnUsageCostResult(hit.result);
      }
    }
    const out: SessionUsageCost = {
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0, wallMs: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };
    const rows = { calls: 0, input: 0, output: 0, cached: 0 };
    const bucketsForModel = new UsageGroupBuckets(usageGroupingEnabled);
    const { liveRows, ledgerRows } = this.collectEffectiveRows(sessionId, meta, undefined, {
      liveRows: rawLiveRows,
      rollbackEntries,
      checkpointEntries,
    });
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
      const rowGenMs = Math.max(0, r0.genMs ?? 0);
      out.ledger.genMs += rowGenMs;
      out.ledger.wallMs = (out.ledger.wallMs ?? 0) + Math.max(0, r0.wallMs ?? 0);
      const rowUntimed = Math.max(0, r0.untimedOutput ?? 0);
      const timedOut = rowGenMs > 0 ? Math.max(0, r0.output - rowUntimed) : 0;
      if (rowGenMs > 0 && timedOut > 0) {
        out.ledger.rateMs! += rowGenMs;
        out.ledger.rateOutput! += timedOut;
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
    const timing = this.cachedMessageTimingSummary(sessionId, meta.createdAt, preStamp);
    const result: OwnUsageCostResult = {
      cost: out,
      rows,
      genMs: timing.summary.genMs + out.ledger.genMs,
      rateMs: timing.summary.rateMs + out.ledger.rateMs!,
      rateOutput: timing.summary.rateOutput + out.ledger.rateOutput!,
    };
    if (timing.ok && preStamp && timing.postStamp && !hasCheckpoint) {
      touchLru(
        this.ownUsageCostCache,
        sessionId,
        {
          stampA: preStamp,
          stampB: timing.postStamp,
          createdAt: meta.createdAt,
          modelId: meta.modelId,
          engine: meta.engine,
          cnyRate,
          usageGroupingEnabled,
          pricingTbl,
          claudeAliasSig,
          liveRows: rawLiveRows,
          sessionRollback,
          result: cloneOwnUsageCostResult(result),
        },
        USAGE_COST_CACHE_MAX,
      );
    }
    this.notePricingDuration(sessionId, startedAt, false);
    return result;
  }

  private notePricingDuration(sessionId: string, startedAt: number, cacheHit: boolean): void {
    if (!perfLoggingEnabled()) return;
    const now = perfNow();
    const ms = Math.max(0, now - startedAt);
    if (ms < PERF_BUDGETS['usage.price'].warnMs) return;
    if (now - this.pricingWarnWindowAt >= PERF_WINDOW_MS) {
      this.pricingWarnWindowAt = now;
      this.pricingWarnCount = 0;
    }
    if (this.pricingWarnCount >= PERF_SLOW_OPS_PER_WINDOW || now - this.lastPricingWarnAt < PERF_THROTTLE_MS.storePrice) return;
    this.pricingWarnCount += 1;
    this.lastPricingWarnAt = now;
    log.warn('perf.store', 'usage pricing slow', { sessionId, ms: Math.round(ms * 10) / 10, cacheHit });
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
      const segs = priceRowSegments(
        {
          ts: turn.createdAt,
          calls: u.calls,
          input: u.input,
          output: u.output,
          cached: u.cached,
          contextUsed: u.contextUsed,
          model,
          display: rawModel,
          byModel: turn.usage?.byModel,
        },
        cnyRate,
        table,
      );
      let nativeSum = 0;
      let usdSum = 0;
      let currency: PricingCurrency | undefined;
      let mixed = false;
      let priced = false;
      for (const s of segs) {
        if (!s.pricing) {
          if (s.input + s.output + s.cached > 0) {
            noteUnpricedModelUsage(s.display || s.model, { engine: meta.engine, surface: 'turnUsageCosts' });
          }
          continue;
        }
        priced = true;
        const cur = entryCurrency(s.pricing);
        nativeSum += estimateRowCost(s.pricing, turn.createdAt, s.input, s.output, s.cached, s.contextUsed);
        usdSum += s.costUsd;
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

  checkpointRowFromSnapshot(args: {
    turnId?: number;
    model: string;
    engine?: LedgerEngineId;
    source: CheckpointSource;
    snap: InFlightUsageSnapshot;
    startedAt?: number;
    ts?: number;
  }): UsageRow {
    const tagsUsageRepaired =
      typeof args.engine === 'string' && this.host.tagsUsageRepairedOnWrite(args.engine);
    return buildCheckpointRowFromSnapshot({ ...args, tagsUsageRepaired });
  }

  checkpointRowFromUsage(args: {
    turnId?: number;
    model: string;
    engine?: LedgerEngineId;
    source: CheckpointSource;
    usage: UsageInfo;
    apiDurationMs?: number;
    subagentDurationMs?: number;
    durationMs?: number;
    startedAt?: number;
    ts?: number;
  }): UsageRow {
    const tagsUsageRepaired =
      typeof args.engine === 'string' && this.host.tagsUsageRepairedOnWrite(args.engine);
    return buildCheckpointRowFromUsage({ ...args, tagsUsageRepaired });
  }

  private recordCheckpointAppend(sessionId: string, engine: LedgerEngineId, row: UsageRow): void {
    const tokens = row.input + row.output + row.cached;
    if (tokens > 0 && row.turnId !== undefined) {
      const quintuple = `${engine}|${normalizeModelName(row.model)}|${row.input}|${row.output}|${row.cached}`;
      const list = this.recentCheckpointQuintuples.get(sessionId) ?? [];
      const prior = list.find((it) => it.turnId !== row.turnId && it.quintuple === quintuple);
      if (prior) {
        log.warn('usage', 'checkpoint.phantom_suspect', {
          sessionId,
          turnId: row.turnId,
          matchedTurnId: prior.turnId,
          engine,
          model: row.model,
          input: row.input,
          output: row.output,
          cached: row.cached,
          ...(row.checkpointSource ? { checkpointSource: row.checkpointSource } : {}),
        });
      }
      const nextList = list.filter((it) => it.turnId !== row.turnId);
      nextList.push({ turnId: row.turnId, quintuple });
      if (nextList.length > 8) nextList.shift();
      this.recentCheckpointQuintuples.set(sessionId, nextList);
    }
    void this.host.usageCheckpointLedger.append(sessionId, engine, [row], { merge: true });
  }

  onBackgroundTasksSnapshot(sessionId: string, snapshot: BackgroundTaskSnapshot): void {
    const prevActive = this.lastBgTaskActiveCount.get(sessionId) ?? 0;
    const prevNonMonitorActive = this.lastBgNonMonitorActiveCount.get(sessionId) ?? 0;
    const nextActive = snapshot.activeCount;
    const nextNonMonitorActive = snapshot.tasks.reduce(
      (count, task) => (isActiveBackgroundTask(task) && task.kind !== 'monitor' ? count + 1 : count),
      0,
    );
    if (nextActive > 0) {
      this.lastBgTaskActiveCount.set(sessionId, nextActive);
    } else {
      this.lastBgTaskActiveCount.delete(sessionId);
    }
    if (nextNonMonitorActive > 0) {
      this.lastBgNonMonitorActiveCount.set(sessionId, nextNonMonitorActive);
      return;
    }
    this.lastBgNonMonitorActiveCount.delete(sessionId);
    const activeDrained = prevActive > 0 && nextActive === 0;
    const nonMonitorDrained = prevNonMonitorActive > 0 && nextNonMonitorActive === 0;
    if (!activeDrained && !nonMonitorDrained) return;
    const s = this.host.sessions.get(sessionId);
    if (!s || this.host.turnOpen.has(sessionId)) return;
    const bgActivity = projectBackgroundActivity({
      bgAlive: s.bgAlive,
      bgPending: s.bgPending,
      tasks: snapshot.tasks,
    });
    if (bgActivity.blocksTurnCompletion || bgActivity.hostActive > 0 || this.host.hasActiveDerived?.(sessionId)) {
      return;
    }
    if (this.host.deferredCompletion.has(sessionId)) {
      this.scheduleDeferredRealize(sessionId);
    } else if (activeDrained) {
      this.host.onBackgroundTasksDrained?.(sessionId);
    }
  }

  scheduleDeferredRealize(sessionId: string): void {
    const prev = this.host.deferredRealizeTimers.get(sessionId);
    if (prev) clearTimeout(prev);
    const s0 = this.host.sessions.get(sessionId);
    if (!s0 || s0.meta.archived) return;
    const seenUsedAt = s0.adapterLastUsedAt;
    this.host.deferredRealizeTimers.set(
      sessionId,
      setTimeout(() => {
        this.host.deferredRealizeTimers.delete(sessionId);
        const s = this.host.sessions.get(sessionId);
        if (!s || !this.host.deferredCompletion.has(sessionId)) return;
        if (s.meta.archived) {
          this.host.deferredCompletion.delete(sessionId);
          return;
        }
        const bgActivity = projectBackgroundActivity({
          bgAlive: s.bgAlive,
          bgPending: s.bgPending,
          tasks: s.bgTasks?.snapshot().tasks,
        });
        if (
          bgActivity.blocksTurnCompletion ||
          bgActivity.hostActive > 0 ||
          this.host.hasActiveDerived?.(sessionId) ||
          this.host.turnOpen.has(sessionId) ||
          s.meta.status === 'running' ||
          s.meta.status === 'awaiting'
        ) {
          return;
        }
        if (
          s.meta.status === 'starting' ||
          this.host.isDispatching?.(sessionId) ||
          s.adapterLastUsedAt !== seenUsedAt ||
          this.host.hasPendingDerivedContinuation?.(sessionId)
        ) {
          this.scheduleDeferredRealize(sessionId);
          return;
        }
        this.host.deferredCompletion.delete(sessionId);
        log.info('session', 'background drained and engine quiet; deferred completion realized', { sessionId });
        const realizedAt = Date.now();
        s.meta.completedAt = realizedAt;
        // 只在出错、归档或用户主动销毁（closedByUser）时抑制未读与完成通知；
        // 引擎自然退出回报 status='closed'（!s.closedByUser）仍应兑现最终完成。
        const okToNotify = s.meta.status !== 'error' && !s.closedByUser && !s.meta.archived;
        if (okToNotify) s.meta.unread = true;
        this.host.persistMetas();
        this.host.forward(sessionId, {
          type: 'session.meta',
          patch: { completedAt: realizedAt, ...(okToNotify ? { unread: true } : {}) },
        });
        const prefs = this.host.settings.get().notifications;
        if (okToNotify && prefs.taskComplete && !s.meta.title.startsWith('⏰')) {
          this.host.notifyTaskComplete(s.meta);
        }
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
    const genMs = (u.genMs ?? 0) || ((u.mainGenMs ?? 0) + (u.subagentGenMs ?? 0));
    if (!input && !output && !cached && !calls && !genMs) return;
    const ts = Math.max(Date.now(), (this.host.bgFlushTs.get(sessionId) ?? 0) + 1);
    this.host.bgFlushTs.set(sessionId, ts);
    const model = u.byModel?.[0]?.model ?? s.meta.modelId ?? '';
    const row = this.checkpointRowFromUsage({
      model,
      engine: s.meta.engine,
      source: 'adapter',
      usage: { ...u, apiCalls: calls },
      ts,
    });
    this.recordCheckpointAppend(sessionId, s.meta.engine, row);
    log.info('session', 'background usage flushed to checkpoint ledger', {
      sessionId,
      engine: s.meta.engine,
      model,
      input,
      output,
      cached,
      calls: u.apiCalls ?? 0,
      genMs: row.genMs ?? 0,
    });
  }

  trackUsageCheckpoint(sessionId: string, event: EngineEvent): void {
    if (event.type !== 'turn.started' && event.type !== 'turn.ended') return;
    const s = this.host.sessions.get(sessionId);
    if (!s) return;
    if (event.type === 'turn.ended') this.host.flushBackgroundUsage(sessionId);
    const base = this.host.turnIdBase.get(sessionId) ?? 0;
    const rawTurnIdFor = (turnId: number): number => (turnId > base ? turnId - base : turnId);
    if (event.type === 'turn.started') {
      if (event.turnId > 0) {
        upsertTurnSlot(this.host.inFlightTurn, sessionId, {
          turnId: event.turnId,
          rawTurnId: rawTurnIdFor(event.turnId),
          adapterEpoch: s.adapterEpoch ?? 0,
          engine: s.meta.engine,
          model: s.meta.modelId || '',
          startedAt: Date.now(),
        });
      }
      return;
    }
    const lossy = (event.stopReason === 'error' || event.stopReason === 'background') && event.showStats !== true;
    if (!lossy) {
      void this.host.usageCheckpointLedger.removeTurns(sessionId, [event.turnId]);
      deleteTurnSlot(this.host.inFlightTurn, sessionId, event.turnId);
      return;
    }
    if (event.turnId <= 0) return;
    const inflight = getTurnSlot(this.host.inFlightTurn, sessionId, event.turnId) ?? {
      turnId: event.turnId,
      rawTurnId: rawTurnIdFor(event.turnId),
      adapterEpoch: s.adapterEpoch ?? 0,
      engine: s.meta.engine,
      model: s.meta.modelId || '',
    };
    const u = event.usage;
    const uGenMs = (u?.genMs ?? 0) || ((u?.mainGenMs ?? 0) + (u?.subagentGenMs ?? 0));
    const usable =
      u != null &&
      u.approx !== true &&
      ((u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.cachedInputTokens ?? 0) > 0 || uGenMs > 0);
    let row: UsageRow | null = null;
    if (usable && u) {
      row = this.checkpointRowFromUsage({
        turnId: inflight.turnId,
        model: event.resolvedModel || inflight.model,
        engine: inflight.engine,
        source: 'adapter',
        usage: { ...u, apiCalls: u.apiCalls || 1 },
        apiDurationMs: event.apiDurationMs,
        subagentDurationMs: event.subagentDurationMs,
        durationMs: event.durationMs,
        startedAt: inflight.startedAt,
        ts: Date.now(),
      });
    } else {
      const snap = asTelemetryReadable(s.adapter)?.snapshotInFlightUsage?.(inflight.rawTurnId);
      if (
        snap &&
        (snap.inputTokens + snap.outputTokens + snap.cachedInputTokens > 0 ||
          (snap.mainGenMs ?? 0) + (snap.subagentGenMs ?? 0) > 0)
      ) {
        row = this.checkpointRowFromSnapshot({
          turnId: inflight.turnId,
          model: inflight.model,
          engine: inflight.engine,
          source: 'inflight',
          snap,
          startedAt: inflight.startedAt,
          ts: Date.now(),
        });
      }
    }
    if (row) this.recordCheckpointAppend(sessionId, inflight.engine, row);
    deleteTurnSlot(this.host.inFlightTurn, sessionId, event.turnId);
  }

  sweepUsageCheckpoints(): void {
    for (const [sessionId, s] of this.host.sessions) {
      if (s.adapter) this.host.flushBackgroundUsage(sessionId);
    }
    if (this.host.inFlightTurn.size === 0) return;
    for (const [sessionId, inflight] of this.host.inFlightTurn) {
      const s = this.host.sessions.get(sessionId);
      const activeEpoch = s?.adapterEpoch ?? 0;
      if (inflight.adapterEpoch !== undefined && inflight.adapterEpoch < activeEpoch) continue;
      const snap = asTelemetryReadable(s?.adapter)?.snapshotInFlightUsage?.(inflight.rawTurnId);
      if (
        !snap ||
        (snap.inputTokens + snap.outputTokens + snap.cachedInputTokens === 0 &&
          (snap.mainGenMs ?? 0) + (snap.subagentGenMs ?? 0) === 0)
      ) {
        continue;
      }
      const nextSig = buildCheckpointSig(snap);
      if (sameCheckpointSig(inflight.lastWritten, nextSig)) continue;
      const row = this.checkpointRowFromSnapshot({
        turnId: inflight.turnId,
        model: inflight.model,
        engine: inflight.engine,
        source: 'inflight',
        snap,
        startedAt: inflight.startedAt,
        ts: Date.now(),
      });
      this.recordCheckpointAppend(sessionId, inflight.engine, row);
      inflight.lastWritten = nextSig;
    }
  }

  checkpointInFlightUsage(sessionId: string, adapter: FacetedEngineAdapter | undefined): void {
    const activeEpoch = this.host.sessions.get(sessionId)?.adapterEpoch ?? 0;
    const telemetry = asTelemetryReadable(adapter);
    for (const inflight of listTurnSlots(this.host.inFlightTurn, sessionId)) {
      if (inflight.adapterEpoch !== undefined && inflight.adapterEpoch < activeEpoch) continue;
      const snap = telemetry?.snapshotInFlightUsage?.(inflight.rawTurnId);
      if (
        !snap ||
        (snap.inputTokens + snap.outputTokens + snap.cachedInputTokens <= 0 &&
          (snap.mainGenMs ?? 0) + (snap.subagentGenMs ?? 0) <= 0)
      ) {
        continue;
      }
      const row = this.checkpointRowFromSnapshot({
        turnId: inflight.turnId,
        model: inflight.model,
        engine: inflight.engine,
        source: 'inflight',
        snap,
        startedAt: inflight.startedAt,
        ts: Date.now(),
      });
      this.recordCheckpointAppend(sessionId, inflight.engine, row);
    }
  }

  checkpointAllInFlight(): void {
    for (const [sessionId, inflight] of this.host.inFlightTurn) {
      const s = this.host.sessions.get(sessionId);
      const activeEpoch = s?.adapterEpoch ?? 0;
      if (inflight.adapterEpoch !== undefined && inflight.adapterEpoch < activeEpoch) continue;
      const snap = asTelemetryReadable(s?.adapter)?.snapshotInFlightUsage?.(inflight.rawTurnId);
      if (
        !snap ||
        (snap.inputTokens + snap.outputTokens + snap.cachedInputTokens <= 0 &&
          (snap.mainGenMs ?? 0) + (snap.subagentGenMs ?? 0) <= 0)
      ) {
        continue;
      }
      const row = this.checkpointRowFromSnapshot({
        turnId: inflight.turnId,
        model: inflight.model,
        engine: inflight.engine,
        source: 'inflight',
        snap,
        startedAt: inflight.startedAt,
        ts: Date.now(),
      });
      this.recordCheckpointAppend(sessionId, inflight.engine, row);
    }
    this.host.inFlightTurn.clear();
  }
}
