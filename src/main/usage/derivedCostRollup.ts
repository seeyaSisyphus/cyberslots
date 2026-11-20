/**
 * derivedCostRollup — 宿主对话总账的派生子会话用量归并（含已释放 XAgent 子会话持久化快照）。
 *
 * 背景：
 *   - 赛马角色会话与活动 XAgent 子会话在 SessionManager 内保有消息文件，
 *     可直接由 `ownUsageCost(roleId)` 算出详细费用；
 *   - 非活动 XAgent 子会话使用任务快照；handover 前的历史段独立归并，
 *     避免实时累计与任务快照相互覆盖后漏算或双计。
 */
import type { EngineId, PricingEntry, SessionUsageCost, UsageModelSegment } from '@shared/types';
import type { UsageRow } from './usageLedger';
import { UsageGroupBuckets } from './usageGrouping';

export interface DerivedOwnUsageResult {
  cost: SessionUsageCost;
  rows: { calls: number; input: number; output: number; cached: number };
  genMs: number;
  rateMs: number;
  rateOutput: number;
}

export interface DerivedUsageSnapshot {
  derivedSessionId?: string;
  snapshotKey?: string;
  model?: string;
  engine?: EngineId;
  input: number;
  output: number;
  cached: number;
  calls?: number;
  byModel?: UsageModelSegment[];
  costUsd?: number;
  genMs?: number;
  rateMs?: number;
  rateOutput?: number;
  ts: number;
}

export interface PricedSegmentSample {
  model: string;
  display: string;
  input: number;
  output: number;
  cached: number;
  calls?: number;
  costUsd: number;
  pricing?: PricingEntry;
}

interface ModelAccumEntry {
  model: string;
  costUsd: number;
  input: number;
  output: number;
  cached: number;
  priced: boolean;
  hasUnpriced: boolean;
  costPartial: boolean;
}

function addIntoModelMap(
  modelMap: Map<string, ModelAccumEntry>,
  modelName: string,
  costUsd: number,
  input: number,
  output: number,
  cached: number,
  unpriced: boolean,
  costPartial: boolean,
): void {
  const key = modelName.toLowerCase();
  const cur = modelMap.get(key) ?? {
    model: modelName,
    costUsd: 0,
    input: 0,
    output: 0,
    cached: 0,
    priced: false,
    hasUnpriced: false,
    costPartial: false,
  };
  cur.costUsd += costUsd;
  cur.input += input;
  cur.output += output;
  cur.cached += cached;
  if (unpriced) cur.hasUnpriced = true;
  else cur.priced = true;
  if (costPartial) cur.costPartial = true;
  modelMap.set(key, cur);
}

/** 将赛马与非赛马派生子会话（活动实时账 + 持久化任务快照）的用量/费用归并进宿主 `out`。 */
export function rollupDerivedUsageCost(
  parentSessionId: string,
  out: SessionUsageCost,
  liveSources: readonly { id: string; isRace: boolean }[],
  closedSnapshots: readonly DerivedUsageSnapshot[],
  deps: {
    ownUsageCost: (id: string) => DerivedOwnUsageResult | null | undefined;
    priceRow: (row: UsageRow) => PricedSegmentSample[];
    usageGroupingEnabled: boolean;
  },
): SessionUsageCost {
  // 逐字段显式搬运，**严禁** `...m` 整体展开：宿主行自带的 `unpriced` 会被带进累加项，
  // 最后一步只按「priced 位」决定是否补 `unpriced`，于是「宿主无价 + 角色有价」这一格
  // 会残留 `unpriced: true`，界面上金额已有值却仍标「—」（2026-11-15 用例实证）。
  const modelMap = new Map<string, ModelAccumEntry>(
    out.byModel.map((m) => [
      m.model.toLowerCase(),
      {
        model: m.model,
        costUsd: m.costUsd,
        input: m.input,
        output: m.output,
        cached: m.cached,
        priced: m.unpriced !== true,
        hasUnpriced: m.unpriced === true,
        costPartial: m.costPartial === true,
      },
    ]),
  );

  const seenSessionIds = new Set<string>();
  const foldedSessionIds = new Set<string>();
  let foldedCount = 0;

  for (const { id: roleId, isRace } of liveSources) {
    if (!roleId || roleId === parentSessionId || seenSessionIds.has(roleId)) continue;
    seenSessionIds.add(roleId);
    const sub = deps.ownUsageCost(roleId);
    if (!sub) continue;
    foldedSessionIds.add(roleId);
    foldedCount += 1;
    if (isRace) {
      out.race.sessions += 1;
      out.race.calls += sub.rows.calls;
      out.race.input += sub.rows.input;
      out.race.output += sub.rows.output;
      out.race.cached += sub.rows.cached;
      out.race.genMs += sub.genMs;
      out.race.rateMs = (out.race.rateMs ?? 0) + sub.rateMs;
      out.race.rateOutput = (out.race.rateOutput ?? 0) + sub.rateOutput;
      out.race.costUsd += sub.cost.costUsd;
      out.race.costPartial = out.race.costPartial || sub.cost.costPartial;
    } else {
      // 非赛马派生子会话（如 XAgent）：在途与关闭快照共用 out.ledger 汇总，保障子会话回收前后 calls/token/速率/耗时守恒。
      out.ledger.calls += sub.rows.calls;
      out.ledger.input += sub.rows.input;
      out.ledger.output += sub.rows.output;
      out.ledger.cached += sub.rows.cached;
      out.ledger.genMs += sub.genMs;
      out.ledger.rateMs = (out.ledger.rateMs ?? 0) + sub.rateMs;
      out.ledger.rateOutput = (out.ledger.rateOutput ?? 0) + sub.rateOutput;
    }
    out.costUsd += sub.cost.costUsd;
    out.costPartial = out.costPartial || sub.cost.costPartial;
    for (const mb of sub.cost.byModel) {
      addIntoModelMap(
        modelMap,
        mb.model,
        mb.costUsd,
        mb.input,
        mb.output,
        mb.cached,
        mb.unpriced === true,
        mb.costPartial === true,
      );
    }
  }

  for (const snap of closedSnapshots) {
    if (snap.derivedSessionId) {
      if (snap.derivedSessionId === parentSessionId || foldedSessionIds.has(snap.derivedSessionId)) continue;
      const snapshotKey = snap.snapshotKey ?? snap.derivedSessionId;
      if (foldedSessionIds.has(snapshotKey)) continue;
      foldedSessionIds.add(snapshotKey);
    }
    const tokens = snap.input + snap.output + snap.cached;
    const hasPrecomputedCost = typeof snap.costUsd === 'number' && Number.isFinite(snap.costUsd) && snap.costUsd > 0;
    if (tokens <= 0 && !hasPrecomputedCost) continue;

    foldedCount += 1;
    out.ledger.calls += snap.calls ?? 1;
    out.ledger.input += snap.input;
    out.ledger.output += snap.output;
    out.ledger.cached += snap.cached;
    out.ledger.genMs += snap.genMs ?? 0;
    out.ledger.rateMs = (out.ledger.rateMs ?? 0) + (snap.rateMs ?? 0);
    out.ledger.rateOutput = (out.ledger.rateOutput ?? 0) + (snap.rateOutput ?? 0);
    const modelName = snap.model?.trim() || 'unknown';
    const row: UsageRow = {
      turnId: undefined,
      model: modelName,
      display: modelName,
      engine: snap.engine ?? 'codex',
      input: snap.input,
      output: snap.output,
      cached: snap.cached,
      calls: snap.calls ?? 1,
      ...(snap.byModel?.length ? { byModel: snap.byModel } : {}),
      ts: snap.ts,
    };
    const pricedSegs = deps.priceRow(row);
    const segTotalCost = pricedSegs.reduce((sum, seg) => sum + seg.costUsd, 0);
    const anySegPriced = pricedSegs.some((seg) => Boolean(seg.pricing));

    if (!anySegPriced && hasPrecomputedCost) {
      const buckets = new UsageGroupBuckets(deps.usageGroupingEnabled);
      for (const seg of pricedSegs) {
        buckets.add({ ...seg, costUsd: seg === pricedSegs[0] ? snap.costUsd! : 0 });
      }
      out.costUsd += snap.costUsd!;
      const bucketRows = buckets.rows();
      for (const v of bucketRows) {
        addIntoModelMap(
          modelMap,
          v.model,
          v === bucketRows[0] ? snap.costUsd! : 0,
          v.inputTokens,
          v.outputTokens,
          v.cachedTokens,
          false,
          false,
        );
      }
      continue;
    }

    const buckets = new UsageGroupBuckets(deps.usageGroupingEnabled);
    for (const seg of pricedSegs) {
      if (seg.input + seg.output + seg.cached > 0 && !seg.pricing) out.costPartial = true;
      buckets.add(seg);
    }
    out.costUsd += segTotalCost;
    for (const v of buckets.rows()) {
      addIntoModelMap(
        modelMap,
        v.model,
        v.costUsd,
        v.inputTokens,
        v.outputTokens,
        v.cachedTokens,
        !v.priced,
        Boolean(v.costPartial),
      );
    }
  }

  if (foldedCount > 0) {
    out.byModel = [...modelMap.values()]
      .map(({ priced, hasUnpriced, costPartial, ...m }) => {
        const partial = costPartial || (priced && hasUnpriced);
        return {
          ...m,
          ...(priced ? {} : { unpriced: true as const }),
          ...(partial ? { costPartial: true as const } : {}),
        };
      })
      .sort((a, b) => (b.costUsd - a.costUsd) || (b.input + b.output - (a.input + a.output)));
  }

  return out;
}
