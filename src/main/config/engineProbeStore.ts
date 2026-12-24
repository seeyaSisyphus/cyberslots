/**
 * engineProbeStore — 16 槽位（fast/full × 8 引擎）只读配置探针单元存储。
 *
 * 职责边界（零策略原则）：
 *  - 只维护槽位数据（value / configKey / storedAt / generation / revision）、
 *    按槽位/批次的在飞单飞去重，以及基于 `createLatestWinsGate` 的落盘世代守卫；
 *  - 绝不内置 TTL、SWR、`unknown` 准入规则、诊断日志或 bootstrap 持久化——策略一律归消费方；
 *  - 子集写入硬约束：`readEngineConfigs({ engines: subset })` 会为未请求引擎填充 `unknown` 占位，
 *    本存储只允许写入 `requestedEngines` 中的槽位，绝不触碰或覆盖未请求引擎槽位；
 *  - 全部可变状态收口在 `createEngineProbeStore()` 闭包内，避免顶层无界 Map（perf-hygiene P7）。
 */

import { ENGINE_IDS } from '@shared/engines';
import type { EngineConfigsSnapshot, EngineId } from '@shared/types';
import { createLatestWinsGate, type LatestWinsToken } from '../util/concurrency';

export type EngineProbeTier = 'fast' | 'full';

export interface EngineProbeOpts {
  claudeCliPath?: string;
  dshCliPath?: string;
  dshSourceDir?: string;
  piCliPath?: string;
  antigravityCliPath?: string;
}

export interface EngineProbeCell<E extends EngineId = EngineId> {
  readonly engine: E;
  readonly tier: EngineProbeTier;
  readonly configKey: string;
  readonly value: EngineConfigsSnapshot[E];
  readonly storedAt: number;
  readonly generation: number;
  readonly revision: number;
}

export interface EngineProbeFullSnapshot {
  readonly snap: EngineConfigsSnapshot;
  readonly configKey: string;
  readonly oldestStoredAt: number;
  readonly newestStoredAt: number;
  readonly generation: number;
  readonly revision: number;
}

export type EngineProbeCommitPredicate = <E extends EngineId>(
  engine: E,
  value: EngineConfigsSnapshot[E],
  snap: EngineConfigsSnapshot,
) => boolean;

export interface EngineProbeCommitOptions {
  readonly configKey: string;
  readonly snap: EngineConfigsSnapshot;
  /** 仅写入该子集；省略表示全量 ENGINE_IDS。未列出的引擎即便在 snap 中含占位也不会被写入。 */
  readonly engines?: readonly EngineId[];
  readonly shouldCommitCell?: EngineProbeCommitPredicate;
  readonly now?: () => number;
}

export interface EngineProbeCommitResult {
  readonly committedEngines: readonly EngineId[];
  readonly generation: number;
  readonly revision: number;
}

export interface EngineProbeLoadSettledContext {
  readonly snap: EngineConfigsSnapshot;
  readonly requestedEngines: readonly EngineId[];
  readonly currentEngines: readonly EngineId[];
  readonly committedEngines: readonly EngineId[];
  readonly hasCurrentToken: boolean;
  readonly generation: number;
  readonly revision: number;
}

export interface EngineProbeLoadRequest {
  readonly tier: EngineProbeTier;
  readonly configKey: string;
  /** 请求引擎子集；省略表示全量 ENGINE_IDS。 */
  readonly engines?: readonly EngineId[];
  readonly force?: boolean;
  /** 强制跳过所有在飞单飞合流（例如升级前后 cliUpdateDeps.readCurrent 单引擎直读）。 */
  readonly bypassInFlight?: boolean;
  readonly shouldCommitCell?: EngineProbeCommitPredicate;
  readonly now?: () => number;
  /** 仅在领航请求（非合流跟随方）落定时回调，供消费方执行副作用。 */
  readonly onSettled?: (ctx: EngineProbeLoadSettledContext) => void;
}

export interface EngineProbeLoadResult {
  readonly snap: EngineConfigsSnapshot;
  readonly requestedEngines: readonly EngineId[];
  readonly currentEngines: readonly EngineId[];
  readonly committedEngines: readonly EngineId[];
  readonly generation: number;
  readonly revision: number;
  readonly coalesced: boolean;
}

export interface EngineProbeStore {
  getCell<E extends EngineId>(tier: EngineProbeTier, engine: E): EngineProbeCell<E> | undefined;
  getFullSnapshot(tier: EngineProbeTier, filter?: { configKey?: string }): EngineProbeFullSnapshot | undefined;
  hasInFlight(
    tier: EngineProbeTier,
    configKey: string,
    engines?: readonly EngineId[],
    opts?: { forceOnly?: boolean },
  ): boolean;
  inFlightCount(): number;
  generation(): number;
  revision(): number;
  commitSnapshot(tier: EngineProbeTier, opts: EngineProbeCommitOptions): EngineProbeCommitResult;
  load(
    req: EngineProbeLoadRequest,
    loader: () => Promise<EngineConfigsSnapshot>,
  ): Promise<EngineProbeLoadResult>;
  invalidate(): void;
  invalidateTier(tier: EngineProbeTier): void;
  invalidateEngine(engine: EngineId): void;
  resetForTest(): void;
}

interface InternalInFlight {
  readonly tier: EngineProbeTier;
  readonly configKey: string;
  readonly engines: ReadonlySet<EngineId>;
  readonly force: boolean;
  readonly generation: number;
  readonly promise: Promise<EngineProbeLoadResult>;
}

const VALID_ENGINE_ID_SET: ReadonlySet<EngineId> = new Set(ENGINE_IDS);

function cellKey(tier: EngineProbeTier, engine: EngineId): string {
  return `${tier}\0${engine}`;
}

function normalizeEngines(engines?: readonly EngineId[]): EngineId[] {
  if (!engines) return [...ENGINE_IDS];
  const seen = new Set<EngineId>();
  const out: EngineId[] = [];
  for (const id of engines) {
    if (!VALID_ENGINE_ID_SET.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/** 构造与 tier + CLI 路径参数绑定的规范化 configKey（供各消费方共享同一键口径）。 */
export function engineConfigProbeKey(tier: EngineProbeTier, opts: EngineProbeOpts): string {
  return `${tier}\0${opts.claudeCliPath ?? ''}|${opts.dshCliPath ?? ''}|${opts.dshSourceDir ?? ''}|${opts.piCliPath ?? ''}|${opts.antigravityCliPath ?? ''}`;
}

/** 创建 16 槽位（fast/full × 8 引擎）配置探针存储实例。 */
export function createEngineProbeStore(): EngineProbeStore {
  const cells: Record<EngineProbeTier, Partial<Record<EngineId, EngineProbeCell>>> = {
    fast: {},
    full: {},
  };
  const inFlights = new Set<InternalInFlight>();
  const gate = createLatestWinsGate<string>();
  let storeGeneration = 0;
  let storeRevision = 0;

  const findInFlight = (
    tier: EngineProbeTier,
    configKey: string,
    requestedEngines: readonly EngineId[],
    forceOnly: boolean,
  ): InternalInFlight | undefined => {
    for (const entry of inFlights) {
      if (entry.tier !== tier) continue;
      if (entry.configKey !== configKey) continue;
      if (entry.generation !== storeGeneration) continue;
      if (forceOnly && !entry.force) continue;
      if (requestedEngines.every((id) => entry.engines.has(id))) return entry;
    }
    return undefined;
  };

  const commitWithTokens = (
    tier: EngineProbeTier,
    tokens: readonly { engine: EngineId; token: LatestWinsToken<string> }[],
    configKey: string,
    snap: EngineConfigsSnapshot,
    shouldCommitCell: EngineProbeCommitPredicate | undefined,
    now: () => number,
    startRevision: number,
  ): { currentEngines: EngineId[]; committedEngines: EngineId[]; commitRevision: number } => {
    const currentEngines: EngineId[] = [];
    const eligible: Array<{ engine: EngineId; value: EngineConfigsSnapshot[EngineId] }> = [];
    for (const { engine, token } of tokens) {
      if (!gate.isCurrent(token)) continue;
      currentEngines.push(engine);
      const value = snap[engine];
      if (value === undefined) continue;
      if (shouldCommitCell && !shouldCommitCell(engine, value, snap)) continue;
      eligible.push({ engine, value });
    }
    let commitRevision = startRevision;
    const committedEngines: EngineId[] = [];
    if (eligible.length > 0) {
      storeRevision += 1;
      commitRevision = storeRevision;
      const storedAt = now();
      const tierCells = cells[tier];
      for (const { engine, value } of eligible) {
        tierCells[engine] = {
          engine,
          tier,
          configKey,
          value,
          storedAt,
          generation: storeGeneration,
          revision: commitRevision,
        };
        committedEngines.push(engine);
      }
    }
    return { currentEngines, committedEngines, commitRevision };
  };

  const removeInFlightsMatching = (predicate: (entry: InternalInFlight) => boolean): void => {
    for (const entry of inFlights) {
      if (predicate(entry)) inFlights.delete(entry);
    }
  };

  return {
    getCell<E extends EngineId>(tier: EngineProbeTier, engine: E): EngineProbeCell<E> | undefined {
      return cells[tier][engine] as EngineProbeCell<E> | undefined;
    },

    getFullSnapshot(tier: EngineProbeTier, filter?: { configKey?: string }): EngineProbeFullSnapshot | undefined {
      const tierCells = cells[tier];
      const snap = {} as Record<EngineId, EngineConfigsSnapshot[EngineId]>;
      let oldestStoredAt = Number.POSITIVE_INFINITY;
      let newestStoredAt = Number.NEGATIVE_INFINITY;
      let maxRevision = -1;
      let commonConfigKey: string | undefined;
      for (const id of ENGINE_IDS) {
        const cell = tierCells[id];
        if (!cell) return undefined;
        if (filter?.configKey !== undefined && cell.configKey !== filter.configKey) return undefined;
        if (commonConfigKey === undefined) commonConfigKey = cell.configKey;
        else if (commonConfigKey !== cell.configKey) return undefined;
        snap[id] = cell.value;
        if (cell.storedAt < oldestStoredAt) oldestStoredAt = cell.storedAt;
        if (cell.storedAt > newestStoredAt) newestStoredAt = cell.storedAt;
        if (cell.revision > maxRevision) maxRevision = cell.revision;
      }
      if (commonConfigKey === undefined) return undefined;
      return {
        snap: snap as unknown as EngineConfigsSnapshot,
        configKey: commonConfigKey,
        oldestStoredAt,
        newestStoredAt,
        generation: storeGeneration,
        revision: maxRevision,
      };
    },

    hasInFlight(
      tier: EngineProbeTier,
      configKey: string,
      engines?: readonly EngineId[],
      opts?: { forceOnly?: boolean },
    ): boolean {
      const requested = normalizeEngines(engines);
      if (requested.length === 0) return false;
      return findInFlight(tier, configKey, requested, opts?.forceOnly === true) !== undefined;
    },

    inFlightCount(): number {
      return inFlights.size;
    },

    generation(): number {
      return storeGeneration;
    },

    revision(): number {
      return storeRevision;
    },

    commitSnapshot(tier: EngineProbeTier, opts: EngineProbeCommitOptions): EngineProbeCommitResult {
      const requested = normalizeEngines(opts.engines);
      const startRevision = storeRevision;
      const startGeneration = storeGeneration;
      if (requested.length === 0) {
        return { committedEngines: [], generation: startGeneration, revision: startRevision };
      }
      const tokens = requested.map((engine) => ({
        engine,
        token: gate.begin(cellKey(tier, engine)),
      }));
      const { committedEngines, commitRevision } = commitWithTokens(
        tier,
        tokens,
        opts.configKey,
        opts.snap,
        opts.shouldCommitCell,
        opts.now ?? Date.now,
        startRevision,
      );
      return { committedEngines, generation: storeGeneration, revision: commitRevision };
    },

    load(
      req: EngineProbeLoadRequest,
      loader: () => Promise<EngineConfigsSnapshot>,
    ): Promise<EngineProbeLoadResult> {
      const requestedEngines = normalizeEngines(req.engines);
      const force = req.force === true;
      const bypassInFlight = req.bypassInFlight === true;
      const now = req.now ?? Date.now;

      if (requestedEngines.length === 0) {
        const startGeneration = storeGeneration;
        const startRevision = storeRevision;
        return loader().then((snap) => ({
          snap,
          requestedEngines: [],
          currentEngines: [],
          committedEngines: [],
          generation: startGeneration,
          revision: startRevision,
          coalesced: false,
        }));
      }

      if (!bypassInFlight) {
        const existing = findInFlight(req.tier, req.configKey, requestedEngines, force);
        if (existing) {
          return existing.promise.then((res) => ({
            ...res,
            requestedEngines,
            coalesced: true,
          }));
        }
      }

      const startGeneration = storeGeneration;
      const startRevision = storeRevision;
      const tokens = requestedEngines.map((engine) => ({
        engine,
        token: gate.begin(cellKey(req.tier, engine)),
      }));

      let entry!: InternalInFlight;
      const promise = loader()
        .then((snap): EngineProbeLoadResult => {
          const { currentEngines, committedEngines, commitRevision } = commitWithTokens(
            req.tier,
            tokens,
            req.configKey,
            snap,
            req.shouldCommitCell,
            now,
            startRevision,
          );
          const result: EngineProbeLoadResult = {
            snap,
            requestedEngines,
            currentEngines,
            committedEngines,
            generation: startGeneration,
            revision: commitRevision,
            coalesced: false,
          };
          req.onSettled?.({
            snap,
            requestedEngines,
            currentEngines,
            committedEngines,
            hasCurrentToken: currentEngines.length > 0,
            generation: startGeneration,
            revision: commitRevision,
          });
          return result;
        })
        .finally(() => {
          inFlights.delete(entry);
        });

      entry = {
        tier: req.tier,
        configKey: req.configKey,
        engines: new Set(requestedEngines),
        force,
        generation: startGeneration,
        promise,
      };
      inFlights.add(entry);
      return promise;
    },

    invalidate(): void {
      storeGeneration += 1;
      storeRevision += 1;
      cells.fast = {};
      cells.full = {};
      inFlights.clear();
      gate.invalidateAll();
    },

    invalidateTier(tier: EngineProbeTier): void {
      storeRevision += 1;
      cells[tier] = {};
      removeInFlightsMatching((entry) => entry.tier === tier);
      for (const id of ENGINE_IDS) gate.invalidate(cellKey(tier, id));
    },

    invalidateEngine(engine: EngineId): void {
      storeRevision += 1;
      delete cells.fast[engine];
      delete cells.full[engine];
      removeInFlightsMatching((entry) => entry.engines.has(engine));
      gate.invalidate(cellKey('fast', engine));
      gate.invalidate(cellKey('full', engine));
    },

    resetForTest(): void {
      storeGeneration = 0;
      storeRevision = 0;
      cells.fast = {};
      cells.full = {};
      inFlights.clear();
      gate.invalidateAll();
    },
  };
}

/** 主进程共享的 16 槽位配置探针存储单例（无内置策略，策略归各消费方）。 */
export const engineProbeStore: EngineProbeStore = createEngineProbeStore();
