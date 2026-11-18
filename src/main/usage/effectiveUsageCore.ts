/**
 * effectiveUsageCore — 四出口共用的有效用量行归一、段级分账/计价与跨源去重真源。
 *
 * 收口 `ownUsageCost`、`snapshotSessionUsage`、`turnUsageCosts` 与 `usageStats`
 * 对同一会话的口径边界：
 *   1. 模型计费键归一（`normalizeUsageModelKey`）与多模型归集段（`computeRowSegments`）；
 *   2. 段级 USD 计价（`computePricedRowSegments`）；
 *   3. 跨来源有效行合并（`collectEffectiveSessionRows`）：消息行 > 回退台账 >
 *      检查点台账（带 `dropPhantomCheckpointRows`） > 可选实时在途快照，并同时按
 *      `turnId` 与内容指纹变体（`usageRowFpVariants`）去重，确保无 `turnId` 的历史
 *      遗留副本不在 `ownUsageCost` / `snapshotSessionUsage` 中双计。
 *
 * 分层约束（check-deps D7）：本模块属 `src/main/usage/`，只依赖 `@shared/*` 与同层
 * `./*`，严禁反向依赖 `src/main/engine/`；Claude 模型别名解析通过可选回调参数
 * `resolveAlias` 注入。
 */

import type { PricingEntry } from '@shared/types';
import { stripGatewaySegments, stripModelVariantSuffix } from '@shared/modelName';
import { isImplausibleContextUsed } from '@shared/usageSeed';
import {
  estimateRowCostUsd,
  findPricingWithGatewayFallback,
} from './pricing';
import {
  usageRowFpVariants,
  type LedgerEngineId,
  type UsageLedgerEntry,
  type UsageRow,
} from './usageLedger';
import {
  dropPhantomCheckpointRows,
  type AuthoritativeRow,
} from './phantomCheckpointRows';

export interface UsageRowSegment {
  model: string;
  display: string;
  input: number;
  output: number;
  cached: number;
  calls?: number;
  contextUsed?: number;
}

export interface PricedRowSegment {
  model: string;
  display: string;
  input: number;
  output: number;
  cached: number;
  calls?: number;
  contextUsed?: number;
  costUsd: number;
  pricing?: PricingEntry;
}

export type EffectiveRowProvenance = 'live' | 'rollback' | 'checkpoint' | 'inflight';

export interface EffectiveSessionRow {
  row: UsageRow;
  provenance: EffectiveRowProvenance;
}

export interface CollectEffectiveSessionRowsOptions {
  sessionId: string;
  liveRows: readonly UsageRow[];
  rollbackEntries: readonly UsageLedgerEntry[];
  checkpointEntries: readonly UsageLedgerEntry[];
  repairLedgerRows: (sessionId: string, engine: LedgerEngineId, rows: readonly UsageRow[]) => UsageRow[];
  authoritativeRowsFor: (sessionId: string) => readonly AuthoritativeRow[];
  inFlightRows?: readonly UsageRow[];
}

const IDENTITY_ALIAS = (m: string): string => m;

/** 计费归一化纯函数：解析别名、剥网关段与 `[1M]` 变体后缀并转小写。 */
export function normalizeUsageModelKey(
  model: string,
  resolveAlias: (m: string) => string = IDENTITY_ALIAS,
): string {
  let name = model.trim();
  if (!name) return '';
  name = resolveAlias(name.toLowerCase());
  const slash = name.indexOf('/');
  if (slash >= 0 && slash < name.length - 1) name = name.slice(slash + 1);
  name = stripGatewaySegments(name);
  name = name.replace(/\[[^\]]*\]/g, '').trim().toLowerCase();
  return name;
}

/** 行 → 按模型分账的归集段（usageStats / ownUsageCost / snapshotSessionUsage / turnUsageCosts 共用唯一实现）。 */
export function computeRowSegments(
  row: UsageRow,
  resolveAlias: (m: string) => string = IDENTITY_ALIAS,
): UsageRowSegment[] {
  const mainModel = normalizeUsageModelKey(row.model, resolveAlias);
  const mainDisplay = stripModelVariantSuffix(resolveAlias(row.display || row.model));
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
  const out: UsageRowSegment[] = segs.map((s) => {
    const model = normalizeUsageModelKey(s.model, resolveAlias);
    return {
      model,
      display: stripModelVariantSuffix(resolveAlias(s.model)),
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
export function computePricedRowSegments(
  row: UsageRow,
  cnyRate: number,
  table: readonly PricingEntry[],
  resolveAlias: (m: string) => string = IDENTITY_ALIAS,
): PricedRowSegment[] {
  return computeRowSegments(row, resolveAlias).map((s) => {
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

/**
 * 合并单一会话的全部生效用量行，并附带每行的来源 provenance。
 *
 * - `liveRows` 作为事实基准全量保留并登记 `liveTurnIds`、`seenTurnIds` 与 `seenContent`（`usageRowFpVariants`）；
 * - 随后合并 `rollbackEntries`（`'rollback'`）与经 `dropPhantomCheckpointRows` 过滤的 `checkpointEntries`（`'checkpoint'`），
 *   同时按 `turnId` 与 `seenContent` 去重；
 * - 若传入 `inFlightRows`（仅在途回合），在 `liveTurnIds` 未覆盖且总 token >= 同 `turnId` 已有检查点时覆盖为 `'inflight'`。
 */
export function collectEffectiveSessionRows(
  opts: CollectEffectiveSessionRowsOptions,
): EffectiveSessionRow[] {
  const effective: EffectiveSessionRow[] = [];
  const seenTurnIds = new Set<number>();
  const liveTurnIds = new Set<number>();
  const seenContent = new Set<string>();

  const markSeen = (r: UsageRow): void => {
    if (r.turnId !== undefined) seenTurnIds.add(r.turnId);
    for (const k of usageRowFpVariants(r)) seenContent.add(k);
  };

  const isDuplicate = (r: UsageRow): boolean => {
    if (r.turnId !== undefined && seenTurnIds.has(r.turnId)) return true;
    const fps = usageRowFpVariants(r);
    if (fps.some((k) => seenContent.has(k))) return true;
    return false;
  };

  for (const r of opts.liveRows) {
    effective.push({ row: r, provenance: 'live' });
    if (r.turnId !== undefined) liveTurnIds.add(r.turnId);
    markSeen(r);
  }

  for (const e of opts.rollbackEntries) {
    if (e.sessionId !== opts.sessionId) continue;
    const repaired = opts.repairLedgerRows(opts.sessionId, e.engine, e.rows);
    for (const r of repaired) {
      if (isDuplicate(r)) continue;
      markSeen(r);
      effective.push({ row: r, provenance: 'rollback' });
    }
  }

  const checkpointForSession = opts.checkpointEntries.filter((e) => e.sessionId === opts.sessionId);
  if (checkpointForSession.length > 0) {
    const phantomBase = opts.authoritativeRowsFor(opts.sessionId);
    for (const e of checkpointForSession) {
      const repaired = opts.repairLedgerRows(opts.sessionId, e.engine, e.rows);
      for (const r of dropPhantomCheckpointRows(repaired, phantomBase)) {
        if (isDuplicate(r)) continue;
        markSeen(r);
        effective.push({ row: r, provenance: 'checkpoint' });
      }
    }
  }

  if (opts.inFlightRows && opts.inFlightRows.length > 0) {
    for (const inflightRow of opts.inFlightRows) {
      if (inflightRow.turnId !== undefined && liveTurnIds.has(inflightRow.turnId)) continue;
      const snapTok = inflightRow.input + inflightRow.output + inflightRow.cached;
      if (snapTok <= 0) continue;
      let maxExistingTok = -1;
      if (inflightRow.turnId !== undefined) {
        for (const item of effective) {
          if (item.row.turnId === inflightRow.turnId) {
            const tok = item.row.input + item.row.output + item.row.cached;
            if (tok > maxExistingTok) maxExistingTok = tok;
          }
        }
      }
      if (snapTok >= maxExistingTok) {
        if (inflightRow.turnId !== undefined) {
          for (let i = effective.length - 1; i >= 0; i -= 1) {
            if (effective[i]!.row.turnId === inflightRow.turnId) effective.splice(i, 1);
          }
        }
        effective.push({ row: inflightRow, provenance: 'inflight' });
      }
    }
  }

  return effective;
}
