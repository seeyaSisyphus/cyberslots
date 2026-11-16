import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  type AppSettings,
  type EngineId,
  type EngineUsageRow,
  type ModelUsageRow,
  type PricingEntry,
  type UnifiedMessage,
  type UsageBucket,
  type UsageStatsQuery,
  type UsageStatsResult,
} from '@shared/types';
import { stripGatewaySegments, stripModelVariantSuffix } from '@shared/modelName';
import { isInheritedTurnEnd, normalizeTurnUsage } from '@shared/usageSummary';
import { isImplausibleContextUsed } from '@shared/usageSeed';
import { log } from '../../log/logger';
import { writeJsonAtomic } from '../../util/atomicFile';
import {
  estimateRowCostUsd,
  findPricingWithGatewayFallback,
  pricingTable,
} from '../../usage/pricing';
import {
  UsageLedger,
  usageRowFpVariants,
  type LedgerEngineId,
  type UsageRow,
} from '../../usage/usageLedger';
import {
  dropPhantomCheckpointRows,
  type AuthoritativeRow,
} from '../../usage/phantomCheckpointRows';
import { UsageGroupBuckets } from '../../usage/usageGrouping';
import type { DirectUsageRecorder } from '../../usage/directUsage';
import {
  baselineSnapshots,
  cumulativeRowView,
  diffLedgerRows,
} from '../claude/cumulativeUsageRepair';
import { resolveClaudeActualModelId } from '../claude/resolveClaude';
import type { MessageStore } from '../messageStore';
import type { LiveSession } from './sessionTypes';

export const USAGE_ROW_CACHE_VERSION = 6;

export interface UsageRowCacheEntry {
  mtimeMs: number;
  gen?: string;
  stamp?: string;
  diskStamp?: string;
  resident?: boolean;
  fallbackModel?: string | undefined;
  fallbackEngine?: LedgerEngineId | undefined;
  sessionCreatedAt?: number | undefined;
  rows: UsageRow[];
}

export interface UsageLedgerHost {
  readonly sessions: Map<string, LiveSession>;
  readonly messageStore: Pick<
    MessageStore,
    'evictIfIdle' | 'isResident' | 'stamp' | 'diskStamp' | 'get' | 'mutatedAtOfIfResident'
  >;
  readonly settings: { get: () => Pick<AppSettings, 'cnyRate' | 'usageGrouping'> };
  readonly userDataDir: string;
  readonly usageLedger: Pick<UsageLedger, 'entries'>;
  readonly usageRollbackLedger: Pick<UsageLedger, 'entries'>;
  readonly usageCheckpointLedger: Pick<UsageLedger, 'entries'>;
  readonly directUsage: Pick<DirectUsageRecorder, 'entries'>;
  messagesFile: (sessionId: string) => string;
  diskMtimeMs: (sessionId: string) => number;
  tagsUsageRepairedOnWrite: (engine: LedgerEngineId) => boolean;
  usageRows: (
    sessionId: string,
    fallbackModel?: string,
    fallbackEngine?: LedgerEngineId,
    sessionCreatedAt?: number,
  ) => UsageRow[];
}

/** 计费归一化纯函数：解析别名、剥网关段与 `[1M]` 变体后缀并转小写。 */
export function normalizeModelName(model: string): string {
  let name = model.trim();
  if (!name) return '';
  name = resolveClaudeActualModelId(name.toLowerCase());
  const slash = name.indexOf('/');
  if (slash >= 0 && slash < name.length - 1) name = name.slice(slash + 1);
  name = stripGatewaySegments(name);
  name = name.replace(/\[[^\]]*\]/g, '').trim().toLowerCase();
  return name;
}

/** 行 → 按模型分账的归集段（usageStats / ownUsageCost / turnUsageCosts 共用唯一实现）。 */
export function rowSegments(
  row: UsageRow,
): Array<{
  model: string;
  display: string;
  input: number;
  output: number;
  cached: number;
  calls?: number;
  contextUsed?: number;
}> {
  const mainModel = normalizeModelName(row.model);
  const mainDisplay = stripModelVariantSuffix(resolveClaudeActualModelId(row.display || row.model));
  const contextUsed = isImplausibleContextUsed(row.contextUsed) ? undefined : row.contextUsed;
  const segs = row.byModel;
  if (!segs?.length) {
    return [
      {
        model: mainModel,
        display: mainDisplay,
        input: row.input,
        output: row.output,
        cached: row.cached,
        calls: row.calls,
        contextUsed,
      },
    ];
  }
  const out = segs.map((s) => {
    const model = normalizeModelName(s.model);
    return {
      model,
      display: stripModelVariantSuffix(resolveClaudeActualModelId(s.model)),
      input: s.inputTokens,
      output: s.outputTokens,
      cached: s.cachedInputTokens ?? 0,
      ...(s.calls != null ? { calls: s.calls } : {}),
      ...(model === mainModel ? { contextUsed } : {}),
    };
  });
  const sum = out.reduce(
    (a, s) => ({
      i: a.i + s.input,
      o: a.o + s.output,
      c: a.c + s.cached,
      n: a.n + (s.calls ?? 0),
    }),
    { i: 0, o: 0, c: 0, n: 0 },
  );
  const ri = row.input - sum.i;
  const ro = row.output - sum.o;
  const rc = row.cached - sum.c;
  const restCalls = row.calls - sum.n;
  if (ri > 0 || ro > 0 || rc > 0 || restCalls > 0) {
    const restDisplay = row.display
      ? mainDisplay
      : (out.find((s) => s.model === mainModel)?.display ?? mainDisplay);
    out.push({
      model: mainModel,
      display: restDisplay,
      input: Math.max(0, ri),
      output: Math.max(0, ro),
      cached: Math.max(0, rc),
      ...(restCalls > 0 ? { calls: restCalls } : {}),
      contextUsed,
    });
  }
  return out;
}

/** 段级计费（USD 口径）。 */
export function priceRowSegments(
  row: UsageRow,
  cnyRate: number,
  table: readonly PricingEntry[],
): Array<{
  model: string;
  display: string;
  input: number;
  output: number;
  cached: number;
  calls?: number;
  costUsd: number;
  pricing?: PricingEntry;
}> {
  return rowSegments(row).map((s) => {
    if (s.input + s.output + s.cached <= 0) return { ...s, costUsd: 0 };
    const entry =
      findPricingWithGatewayFallback(s.display, table) ??
      findPricingWithGatewayFallback(s.model, table);
    if (!entry) return { ...s, costUsd: 0 };
    return {
      ...s,
      costUsd: estimateRowCostUsd(
        entry,
        row.ts,
        s.input,
        s.output,
        s.cached,
        cnyRate,
        s.contextUsed,
      ),
      pricing: entry,
    };
  });
}

/** 从消息数组抽取 turn_end 用量行（含提问时刻与回合号）。 */
export function extractUsageRows(
  messages: readonly UnifiedMessage[],
  fallbackModel?: string,
  fromIndex = 0,
  fallbackEngine?: LedgerEngineId,
  sessionCreatedAt?: number,
): UsageRow[] {
  const toolCallsByTurn = new Map<number, number>();
  const questionByTurn = new Map<number, { id: string; createdAt: number }>();
  const orphanUsers: Array<{ id: string; createdAt: number; index: number }> = [];
  let lastTurnEndBeforeStart = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.kind === 'tool_call') {
      toolCallsByTurn.set(m.turnId, (toolCallsByTurn.get(m.turnId) ?? 0) + 1);
    } else if (m.kind === 'user') {
      if (m.turnId > 0) {
        const prev = questionByTurn.get(m.turnId);
        if (prev === undefined || m.createdAt < prev.createdAt) {
          questionByTurn.set(m.turnId, { id: m.id, createdAt: m.createdAt });
        }
      } else {
        orphanUsers.push({ id: m.id, createdAt: m.createdAt, index: i });
      }
    } else if (m.kind === 'turn_end' && i < fromIndex) {
      lastTurnEndBeforeStart = i;
    }
  }
  let orphanCursor = 0;
  let lastTurnEndIndex = lastTurnEndBeforeStart;
  return messages.flatMap((m, index) => {
    if (index < fromIndex || m.kind !== 'turn_end') return [];
    const previousTurnEndIndex = lastTurnEndIndex;
    lastTurnEndIndex = index;
    if (isInheritedTurnEnd(m, sessionCreatedAt)) return [];
    const u = normalizeTurnUsage(m.usage, toolCallsByTurn.get(m.turnId) ?? 0);
    if (!u) return [];
    const rawModel = m.resolvedModel || m.modelId || fallbackModel || '';
    const model = normalizeModelName(rawModel);
    let question = questionByTurn.get(m.turnId);
    if (!question) {
      while (
        orphanCursor < orphanUsers.length &&
        orphanUsers[orphanCursor]!.index < previousTurnEndIndex
      ) {
        orphanCursor++;
      }
      const cand = orphanUsers[orphanCursor];
      if (cand && cand.index > previousTurnEndIndex && cand.index < index) {
        orphanCursor++;
        question = { id: cand.id, createdAt: cand.createdAt };
      }
    }
    const byModel = m.usage?.byModel?.length ? m.usage.byModel.map((s) => ({ ...s })) : undefined;
    return [
      {
        ts: m.createdAt,
        turnId: m.turnId,
        calls: u.calls,
        input: u.input,
        output: u.output,
        cached: u.cached,
        contextUsed: u.contextUsed,
        model,
        ...(rawModel ? { display: rawModel } : {}),
        engine: (m.engine as LedgerEngineId) || fallbackEngine,
        questionTs: question?.createdAt,
        questionId: question?.id,
        questions: question ? 1 : 0,
        ...(m.usageRepaired ? { usageRepaired: true as const } : {}),
        ...(byModel ? { byModel } : {}),
        outputDurationMs: m.outputDurationMs,
        ...(m.subagentDurationMs !== undefined && m.subagentDurationMs > 0
          ? { genMs: Math.max(0, m.subagentDurationMs) }
          : {}),
      },
    ];
  });
}

/** 用量行缓存、台账读写对账与全量 usageStats 聚合协调器。 */
export class SessionUsageLedgerCoordinator {
  private readonly usageRowCacheGen = randomUUID();
  private readonly usageRowCache = new Map<string, UsageRowCacheEntry>();
  private persistUsageCacheTimer: NodeJS.Timeout | null = null;
  private persistUsageCacheChain: Promise<void> = Promise.resolve();
  private warmupUsageRowCacheTimer: NodeJS.Timeout | null = null;

  constructor(private readonly host: UsageLedgerHost) {}

  getUsageRowCache(): Map<string, UsageRowCacheEntry> {
    return this.usageRowCache;
  }

  getPersistUsageCacheTimer(): NodeJS.Timeout | null {
    return this.persistUsageCacheTimer;
  }

  setPersistUsageCacheTimer(timer: NodeJS.Timeout | null): void {
    this.persistUsageCacheTimer = timer;
  }

  getPersistUsageCacheChain(): Promise<void> {
    return this.persistUsageCacheChain;
  }

  getWarmupUsageRowCacheTimer(): NodeJS.Timeout | null {
    return this.warmupUsageRowCacheTimer;
  }

  setWarmupUsageRowCacheTimer(timer: NodeJS.Timeout | null): void {
    this.warmupUsageRowCacheTimer = timer;
  }

  dropCacheEntry(sessionId: string): void {
    this.usageRowCache.delete(sessionId);
    this.schedulePersistUsageRowCache();
  }

  disposeTimers(): void {
    if (this.persistUsageCacheTimer) {
      clearTimeout(this.persistUsageCacheTimer);
      this.persistUsageCacheTimer = null;
    }
    if (this.warmupUsageRowCacheTimer) {
      clearTimeout(this.warmupUsageRowCacheTimer);
      this.warmupUsageRowCacheTimer = null;
    }
  }

  flushCacheOnDispose(): Promise<void> {
    if (this.warmupUsageRowCacheTimer) {
      clearTimeout(this.warmupUsageRowCacheTimer);
      this.warmupUsageRowCacheTimer = null;
    }
    if (this.persistUsageCacheTimer) return this.persistUsageRowCacheNow();
    return this.persistUsageCacheChain;
  }

  loadUsageRowCache(): void {
    const file = join(this.host.userDataDir, 'usage-row-cache.json');
    if (!existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as {
        version?: number;
        entries?: Record<string, UsageRowCacheEntry>;
      };
      if (raw?.version !== USAGE_ROW_CACHE_VERSION) {
        log.info('session', 'usage row cache version mismatch, discarded', { found: raw?.version });
        return;
      }
      if (raw.entries && typeof raw.entries === 'object') {
        for (const [sid, item] of Object.entries(raw.entries)) {
          if (item && typeof item.mtimeMs === 'number' && Array.isArray(item.rows)) {
            this.usageRowCache.set(sid, item);
          }
        }
      }
      log.info('session', 'loaded usage row cache', { entries: this.usageRowCache.size });
    } catch (err) {
      log.warn('session', 'failed to load usage row cache', undefined, err);
    }
  }

  schedulePersistUsageRowCache(): void {
    if (this.persistUsageCacheTimer) return;
    this.persistUsageCacheTimer = setTimeout(() => {
      this.persistUsageCacheTimer = null;
      void this.persistUsageRowCacheNow();
    }, 2000);
    this.persistUsageCacheTimer.unref?.();
  }

  async persistUsageRowCacheNow(): Promise<void> {
    if (this.persistUsageCacheTimer) {
      clearTimeout(this.persistUsageCacheTimer);
      this.persistUsageCacheTimer = null;
    }
    const file = join(this.host.userDataDir, 'usage-row-cache.json');
    const entries: Record<string, UsageRowCacheEntry> = {};
    for (const [sid, val] of this.usageRowCache.entries()) {
      entries[sid] = val;
    }
    const obj = { version: USAGE_ROW_CACHE_VERSION, entries };
    const run = async (): Promise<void> => {
      try {
        await writeJsonAtomic(file, obj);
      } catch (err) {
        log.warn('session', 'failed to persist usage row cache', undefined, err);
      }
    };
    this.persistUsageCacheChain = this.persistUsageCacheChain.then(run, run);
    return this.persistUsageCacheChain;
  }

  scheduleWarmupUsageRowCache(): void {
    this.warmupUsageRowCacheTimer = setTimeout(() => {
      this.warmupUsageRowCacheTimer = null;
      void this.warmupUsageRowCache();
    }, 3000);
    this.warmupUsageRowCacheTimer.unref?.();
  }

  private async warmupUsageRowCache(): Promise<void> {
    const WARMUP_SESSIONS = 48;
    const targets = [...this.host.sessions.values()]
      .sort((a, b) => (b.meta.updatedAt ?? 0) - (a.meta.updatedAt ?? 0))
      .slice(0, WARMUP_SESSIONS);
    let checked = 0;
    let loaded = 0;
    for (const s of targets) {
      const id = s.meta.id;
      const f = this.host.messagesFile(id);
      let mtimeMs = 0;
      try {
        mtimeMs = statSync(f).mtimeMs;
      } catch {
        continue;
      }
      const hit = this.usageRowCache.get(id);
      const stale =
        !hit ||
        hit.fallbackModel !== s.meta.modelId ||
        hit.fallbackEngine !== s.meta.engine ||
        (hit.resident === false ? hit.mtimeMs !== mtimeMs : false);
      if (stale) {
        this.host.usageRows(id, s.meta.modelId, s.meta.engine);
        loaded++;
      }
      this.host.messageStore.evictIfIdle(id);
      checked++;
      if (checked % 8 === 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, 10);
        await promise;
      }
    }
    if (loaded > 0) {
      log.info('session', 'warmup usage row cache completed', {
        checked,
        loaded,
        candidates: targets.length,
      });
      await this.persistUsageRowCacheNow();
    }
  }

  /** 应用退出（disposeAll，契约 448）：先销毁定时器再清空行级缓存。 */
  clearAll(): void {
    this.disposeTimers();
    this.usageRowCache.clear();
  }

  usageRowCacheFresh(
    sessionId: string,
    hit: { resident?: boolean; gen?: string; stamp?: string; diskStamp?: string },
  ): boolean {
    if (this.host.messageStore.isResident(sessionId)) {
      return (
        hit.resident === true &&
        hit.gen === this.usageRowCacheGen &&
        hit.stamp !== undefined &&
        hit.stamp === this.host.messageStore.stamp(sessionId)
      );
    }
    return hit.diskStamp !== undefined && hit.diskStamp === this.host.messageStore.diskStamp(sessionId);
  }

  usageRows(
    sessionId: string,
    fallbackModel?: string,
    fallbackEngine?: LedgerEngineId,
    sessionCreatedAt?: number,
  ): UsageRow[] {
    const hit = this.usageRowCache.get(sessionId);
    if (
      hit &&
      this.usageRowCacheFresh(sessionId, hit) &&
      hit.fallbackModel === fallbackModel &&
      hit.fallbackEngine === fallbackEngine &&
      hit.sessionCreatedAt === sessionCreatedAt
    ) {
      return hit.rows;
    }
    let rows: UsageRow[] = [];
    try {
      rows = extractUsageRows(
        this.host.messageStore.get(sessionId),
        fallbackModel,
        0,
        fallbackEngine,
        sessionCreatedAt ?? this.host.sessions.get(sessionId)?.meta.createdAt,
      );
    } catch {
      rows = [];
    }
    this.usageRowCache.set(sessionId, {
      mtimeMs:
        this.host.messageStore.mutatedAtOfIfResident(sessionId) ?? this.host.diskMtimeMs(sessionId),
      gen: this.usageRowCacheGen,
      stamp: this.host.messageStore.stamp(sessionId),
      diskStamp: this.host.messageStore.diskStamp(sessionId),
      resident: this.host.messageStore.isResident(sessionId),
      fallbackModel,
      fallbackEngine,
      sessionCreatedAt,
      rows,
    });
    this.schedulePersistUsageRowCache();
    return rows;
  }

  onMessagesReplaced(sessionId: string, messages: UnifiedMessage[]): void {
    try {
      const meta = this.host.sessions.get(sessionId)?.meta;
      const rows = extractUsageRows(messages, meta?.modelId, 0, meta?.engine, meta?.createdAt);
      this.usageRowCache.set(sessionId, {
        mtimeMs:
          this.host.messageStore.mutatedAtOfIfResident(sessionId) ?? this.host.diskMtimeMs(sessionId),
        gen: this.usageRowCacheGen,
        stamp: this.host.messageStore.stamp(sessionId),
        diskStamp: this.host.messageStore.diskStamp(sessionId),
        resident: this.host.messageStore.isResident(sessionId),
        fallbackModel: meta?.modelId,
        fallbackEngine: meta?.engine,
        sessionCreatedAt: meta?.createdAt,
        rows,
      });
      this.schedulePersistUsageRowCache();
    } catch {
      this.usageRowCache.delete(sessionId);
    }
  }

  authoritativeRowsFor(sessionId: string): AuthoritativeRow[] {
    const out: AuthoritativeRow[] = [];
    const push = (r: {
      turnId?: number;
      input?: number;
      output?: number;
      cached?: number;
      calls?: number;
      contextUsed?: number;
    }): void => {
      out.push({
        turnId: r.turnId,
        input: r.input ?? 0,
        output: r.output ?? 0,
        cached: r.cached ?? 0,
        calls: r.calls ?? 0,
        contextUsed: r.contextUsed,
      });
    };
    try {
      const meta = this.host.sessions.get(sessionId)?.meta;
      for (const r of this.host.usageRows(sessionId, meta?.modelId, meta?.engine)) push(r);
    } catch {
      /* ignore */
    }
    for (const ledger of [this.host.usageRollbackLedger, this.host.usageLedger]) {
      for (const e of ledger.entries()) {
        if (e.sessionId !== sessionId) continue;
        for (const r of this.repairLedgerRows(sessionId, e.engine, e.rows)) push(r);
      }
    }
    return out;
  }

  repairLedgerRows(sessionId: string, engine: LedgerEngineId, rows: readonly UsageRow[]): UsageRow[] {
    if (
      !engine ||
      !this.host.tagsUsageRepairedOnWrite(engine) ||
      !rows.some((r) => r.byModel?.length && !r.usageRepaired)
    ) {
      return rows as UsageRow[];
    }
    try {
      const chain = [
        ...baselineSnapshots(
          this.host.messageStore.get(sessionId),
          this.host.sessions.get(sessionId)?.meta.createdAt,
        ),
      ];
      for (const r of rows) {
        if (r.byModel?.length && !r.usageRepaired && r.turnId !== undefined) {
          chain.push(cumulativeRowView(r.turnId, r.input, r.output, r.byModel));
        }
      }
      if (!chain.length) return rows as UsageRow[];
      return diffLedgerRows(rows, chain) as UsageRow[];
    } catch {
      return rows as UsageRow[];
    }
  }

  usageStats(query: UsageStatsQuery): UsageStatsResult {
    const HOUR = 3_600_000;
    const DAY = 24 * HOUR;
    const endTs = query.endTs;
    const startTs = Math.min(query.startTs, endTs);
    const hourly = endTs - startTs <= DAY;

    const bucketStarts: number[] = [];
    if (hourly) {
      const count = Math.max(1, Math.ceil((endTs - startTs) / HOUR));
      for (let i = 0; i < count; i++) bucketStarts.push(startTs + i * HOUR);
    } else {
      const first = new Date(startTs);
      first.setHours(0, 0, 0, 0);
      for (const d = new Date(first); d.getTime() <= endTs; d.setDate(d.getDate() + 1)) {
        bucketStarts.push(d.getTime());
      }
    }
    const buckets: UsageBucket[] = bucketStarts.map((ts) => ({
      ts,
      questions: 0,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
    }));
    const dayIndex = new Map<number, number>();
    if (!hourly) bucketStarts.forEach((ts, i) => dayIndex.set(ts, i));

    const totals = {
      questions: 0,
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      costUsd: 0,
      costPartial: false,
    };
    const cnyRate = this.host.settings.get().cnyRate;
    const pricingTbl = pricingTable();
    const bucketsForModel = new UsageGroupBuckets(
      this.host.settings.get().usageGrouping?.enabled === true,
    );
    const byEngineMap = new Map<EngineId, EngineUsageRow>();
    const seenRows = new Set<string>();
    const liveRowFp = new Set<string>();
    const rowFpVariants = usageRowFpVariants;
    const seenContent = new Set<string>();
    const isDuplicate = (r: {
      ts: number;
      turnId?: number;
      input: number;
      output: number;
      cached: number;
    }): boolean => {
      const keys = rowFpVariants(r);
      if (keys.some((k) => seenContent.has(k))) return true;
      for (const k of keys) seenContent.add(k);
      return false;
    };

    const bucketIndex = (ts: number): number | undefined => {
      if (hourly) {
        const idx = Math.floor((ts - startTs) / HOUR);
        return idx >= 0 && idx < buckets.length ? idx : undefined;
      }
      const d = new Date(ts);
      d.setHours(0, 0, 0, 0);
      return dayIndex.get(d.getTime());
    };

    const accum = (r: UsageRow, engine: LedgerEngineId): void => {
      const rowInRange = r.ts >= startTs && r.ts <= endTs;
      const questionCount = r.questions ?? 1;
      const questionTs = r.questionTs ?? r.ts;
      const questionInRange = questionCount > 0 && questionTs >= startTs && questionTs <= endTs;
      if (!rowInRange && !questionInRange) return;

      if (questionInRange) {
        totals.questions += questionCount;
        const qIdx = bucketIndex(questionTs);
        const qb = qIdx !== undefined ? buckets[qIdx] : undefined;
        if (qb) qb.questions += questionCount;
      }
      if (!rowInRange) return;

      const idx = bucketIndex(r.ts);
      const b = idx !== undefined ? buckets[idx] : undefined;
      if (!b) return;
      let cost = 0;
      const pricedSegs = priceRowSegments(r, cnyRate, pricingTbl);
      for (const s of pricedSegs) {
        cost += s.costUsd;
        if (s.input + s.output + s.cached > 0 && !s.pricing) totals.costPartial = true;
        bucketsForModel.add(s);
      }
      b.requests += r.calls;
      b.inputTokens += r.input;
      b.outputTokens += r.output;
      b.cachedTokens += r.cached;
      b.costUsd += cost;
      totals.requests += r.calls;
      totals.inputTokens += r.input;
      totals.outputTokens += r.output;
      totals.cachedTokens += r.cached;
      totals.costUsd += cost;
      if (engine !== 'vision' && engine !== 'titlegen' && engine !== 'qoder') {
        let eb = byEngineMap.get(engine);
        if (!eb) {
          eb = { engine, requests: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 };
          byEngineMap.set(engine, eb);
        }
        eb.requests += r.calls;
        eb.inputTokens += r.input;
        eb.outputTokens += r.output;
        eb.cachedTokens += r.cached;
        eb.costUsd += cost;
      }
    };
    const accumUnique = (r: UsageRow, engine: LedgerEngineId, sessionId: string): void => {
      if (r.turnId !== undefined) {
        const dedupeKey = `${sessionId}:turn:${r.turnId}`;
        if (seenRows.has(dedupeKey)) return;
        seenRows.add(dedupeKey);
      }
      accum(r, engine);
    };

    for (const s of this.host.sessions.values()) {
      if (startTs > 0) {
        const cached = this.usageRowCache.get(s.meta.id);
        let mtimeMs =
          cached && this.usageRowCacheFresh(s.meta.id, cached) ? cached.mtimeMs : undefined;
        if (mtimeMs === undefined) mtimeMs = this.host.messageStore.mutatedAtOfIfResident(s.meta.id);
        if (mtimeMs === undefined) {
          try {
            mtimeMs = statSync(this.host.messagesFile(s.meta.id)).mtimeMs;
          } catch {
            continue;
          }
        }
        if (mtimeMs < startTs) continue;
      }

      for (const r of this.host.usageRows(s.meta.id, s.meta.modelId, s.meta.engine)) {
        const rowEngine = r.engine || s.meta.engine;
        for (const k of rowFpVariants(r)) liveRowFp.add(k);
        for (const k of rowFpVariants(r)) seenContent.add(k);
        if (query.engine && rowEngine !== query.engine) continue;
        accumUnique(r, rowEngine, s.meta.id);
      }
    }
    for (const e of this.host.usageRollbackLedger.entries()) {
      for (const r of this.repairLedgerRows(e.sessionId, e.engine, e.rows)) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        if (isDuplicate(r)) continue;
        const rowEngine = r.engine || e.engine;
        if (query.engine && rowEngine !== query.engine) continue;
        accumUnique(r, rowEngine, e.sessionId);
      }
    }
    for (const e of this.host.usageLedger.entries()) {
      if (this.host.sessions.has(e.sessionId)) continue;
      for (const r of e.rows) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        if (rowFpVariants(r).some((k) => liveRowFp.has(k)) || isDuplicate(r)) continue;
        const rowEngine = r.engine || e.engine;
        if (query.engine && rowEngine !== query.engine) continue;
        accumUnique(r, rowEngine, e.sessionId);
      }
    }
    if (!query.engine) {
      for (const e of this.host.directUsage.entries()) {
        for (const r of e.rows) {
          if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
          accumUnique(r, e.engine, e.sessionId);
        }
      }
    }
    for (const e of this.host.usageCheckpointLedger.entries()) {
      const ckRows = dropPhantomCheckpointRows(
        this.repairLedgerRows(e.sessionId, e.engine, e.rows),
        this.authoritativeRowsFor(e.sessionId),
      );
      for (const r of ckRows) {
        if (startTs > 0 && r.ts < startTs && (r.questionTs ?? r.ts) < startTs) continue;
        if (isDuplicate(r)) continue;
        const rowEngine = r.engine || e.engine;
        if (query.engine && rowEngine !== query.engine) continue;
        accumUnique(r, rowEngine, e.sessionId);
      }
    }
    totals.totalTokens = totals.inputTokens + totals.outputTokens;
    const byModel: ModelUsageRow[] = bucketsForModel
      .rows()
      .map((r) => ({
        model: r.model,
        requests: r.requests,
        inputTokens: r.inputTokens,
        outputTokens: r.outputTokens,
        cachedTokens: r.cachedTokens,
        costUsd: r.costUsd,
        ...(r.pricing ? { pricing: r.pricing } : {}),
        ...(r.unpriced !== undefined ? { unpriced: r.unpriced } : {}),
        ...(r.costPartial !== undefined ? { costPartial: r.costPartial } : {}),
      }))
      .sort((a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens));
    const byEngine = [...byEngineMap.values()].sort(
      (a, b) => b.inputTokens + b.outputTokens - (a.inputTokens + a.outputTokens),
    );
    return { bucketMs: hourly ? HOUR : DAY, buckets, totals, byModel, byEngine };
  }
}
