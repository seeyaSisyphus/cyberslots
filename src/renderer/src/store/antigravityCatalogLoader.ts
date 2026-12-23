import type { AntigravityCatalogSnapshot } from '@shared/ipc';
import {
  antigravityCatalogTargetKey,
  type AntigravityCatalogModelView,
  type AntigravityCatalogTargetSlot,
} from '@shared/antigravity';
import { engineManifest } from '@shared/engines';
import type { EngineId } from '@shared/types';

import { rlog } from '../log/logger';

export const EMPTY_ANTIGRAVITY_MODELS: AntigravityCatalogModelView[] = [];

export function needsAntigravityCatalog(engine: EngineId | undefined): boolean {
  return engineManifest(engine)?.usesAntigravityProbeCatalog === true;
}

export interface AntigravityCatalogLoaderSlice {
  /** 池级模型总集（跨账号去重并集，供 XAgent / 赛马 / 自动任务 / 设置页选型使用）。 */
  antigravityModels: AntigravityCatalogModelView[];
  /** 池级目录最近一次失败原因（槽位级失败只进单槽资源，不污染池级状态）。 */
  antigravityCatalogError?: string;
  /** 按账号槽位分桶的单槽模型目录（供已绑定槽位的对话内模型选择器使用，不混入他槽）。 */
  antigravitySlotModels: Partial<Record<number, AntigravityCatalogModelView[]>>;
  /** 当前活跃单槽模型目录（供尚未绑定槽位的对话内模型选择器使用，不回落总集）。 */
  antigravityActiveSlotModels: AntigravityCatalogModelView[];
  /** 按目标键（pool / active / slot:<n>）追踪在途拉取态。 */
  antigravityCatalogLoading?: Partial<Record<string, boolean>>;
}

export interface AntigravityCatalogLoaderDeps {
  get: () => AntigravityCatalogLoaderSlice;
  set: (
    patch:
      | Partial<AntigravityCatalogLoaderSlice>
      | ((state: AntigravityCatalogLoaderSlice) => Partial<AntigravityCatalogLoaderSlice>),
  ) => void;
  force?: boolean;
  slot?: AntigravityCatalogTargetSlot;
}

const seqByTarget = new Map<string, number>();
const inflightByTarget = new Map<
  string,
  { seq: number; force: boolean; promise: Promise<AntigravityCatalogSnapshot | undefined> }
>();
const dirtyTargets = new Set<string>();
const slotLoadedEpoch = new Map<number, number>();
let allSlotsEpoch = 0;
let poolDirtiedEpoch = 0;

/** 清理已失效且未重拉的 Antigravity 目标 loading 位，防止挂起/丢弃请求永久转圈。 */
export function clearIdleAntigravityCatalogLoading(
  set: AntigravityCatalogLoaderDeps['set'],
): void {
  set((state) => {
    const cur = state.antigravityCatalogLoading;
    if (!cur) return {};
    let changed = false;
    const next: Partial<Record<string, boolean>> = {};
    for (const [key, value] of Object.entries(cur)) {
      if (!value) continue;
      if (inflightByTarget.has(key)) next[key] = true;
      else changed = true;
    }
    return changed ? { antigravityCatalogLoading: next } : {};
  });
}

function invalidateTargetKey(key: string): void {
  seqByTarget.set(key, (seqByTarget.get(key) ?? 0) + 1);
  inflightByTarget.delete(key);
  dirtyTargets.add(key);
}

/**
 * 失效指定目标的 Antigravity 目录缓存：
 * - 递增对应 target 的请求代次并移除在途合流项，确保标脏前已发出的旧响应无法回写旧数据或清除新脏标；
 * - 支持同时失效 `pool`、`'active'`、指定数字槽与全量数字槽（`allSlots`）。
 */
export function invalidateAntigravityCatalog(opts?: {
  pool?: boolean;
  active?: boolean;
  slots?: readonly number[];
  allSlots?: boolean;
}): void {
  if (!opts || opts.pool) invalidateTargetKey('pool');
  if (!opts || opts.active) invalidateTargetKey('active');
  if (opts?.allSlots) {
    allSlotsEpoch += 1;
    for (const key of new Set([...seqByTarget.keys(), ...inflightByTarget.keys()])) {
      if (key.startsWith('slot:')) invalidateTargetKey(key);
    }
  }
  for (const slot of opts?.slots ?? []) {
    invalidateTargetKey(antigravityCatalogTargetKey(slot));
  }
}

/** 标记池级总集与当前活跃单槽缓存已陈旧（兼容既有调用点，内部走按代次失效）。 */
export function markAntigravityPoolCatalogStale(): void {
  invalidateAntigravityCatalog({ pool: true, active: true });
}

/** 返回当前正在途的 Antigravity 目录加载目标，供失效推送重触发避免冷启动/升级在途请求被自取消后卡空。 */
export function listInflightAntigravityCatalogTargets(): {
  pool: boolean;
  active: boolean;
  slots: number[];
} {
  let pool = false;
  let active = false;
  const slots: number[] = [];
  for (const key of inflightByTarget.keys()) {
    if (key === 'pool') pool = true;
    else if (key === 'active') active = true;
    else if (key.startsWith('slot:')) {
      const slot = Number(key.slice('slot:'.length));
      if (Number.isInteger(slot) && slot > 0) slots.push(slot);
    }
  }
  return { pool, active, slots };
}

/** 对话内模型选择器与思考深度专用：严格按会话绑定槽位取单槽模型列表，绝不混入池级总集。 */
export function antigravityModelsForSession(
  slice: Pick<AntigravityCatalogLoaderSlice, 'antigravitySlotModels' | 'antigravityActiveSlotModels'>,
  slot: number | undefined,
): AntigravityCatalogModelView[] {
  if (slot !== undefined) {
    return slice.antigravitySlotModels[slot] ?? EMPTY_ANTIGRAVITY_MODELS;
  }
  return slice.antigravityActiveSlotModels;
}

/** 已知模型展示名 / 上下文窗口元数据专用（绝不用于思考档位或可选列表）：单槽优先，单槽未命中或未就绪时可回落池级总集。 */
export function antigravityMetadataModelsForSession(
  slice: Pick<
    AntigravityCatalogLoaderSlice,
    'antigravityModels' | 'antigravitySlotModels' | 'antigravityActiveSlotModels'
  >,
  slot: number | undefined,
): AntigravityCatalogModelView[] {
  const slotModels = antigravityModelsForSession(slice, slot);
  return slotModels.length > 0 ? slotModels : slice.antigravityModels;
}

/** 按指定 modelId 查找已知模型的展示名 / 上下文窗口元数据（单槽优先，逐模型回落池级总集）。 */
export function findAntigravityModelMetadata(
  slice: Pick<
    AntigravityCatalogLoaderSlice,
    'antigravityModels' | 'antigravitySlotModels' | 'antigravityActiveSlotModels'
  >,
  slot: number | undefined,
  modelId: string | undefined,
): AntigravityCatalogModelView | undefined {
  if (!modelId) return undefined;
  const slotHit = antigravityModelsForSession(slice, slot).find((m) => m.slug === modelId);
  if (slotHit) return slotHit;
  return slice.antigravityModels.find((m) => m.slug === modelId);
}

function existingModelsFor(
  slice: AntigravityCatalogLoaderSlice,
  slot: AntigravityCatalogTargetSlot | undefined,
): AntigravityCatalogModelView[] {
  if (slot === undefined) return slice.antigravityModels;
  if (slot === 'active') return slice.antigravityActiveSlotModels;
  return slice.antigravitySlotModels[slot] ?? EMPTY_ANTIGRAVITY_MODELS;
}

function isTargetDirty(slot: AntigravityCatalogTargetSlot | undefined, targetKey: string): boolean {
  if (dirtyTargets.has(targetKey)) return true;
  if (typeof slot === 'number') {
    const loaded = slotLoadedEpoch.get(slot);
    return loaded !== undefined && loaded < allSlotsEpoch;
  }
  return false;
}

export async function loadAntigravityCatalogAction({
  get,
  set,
  force,
  slot,
}: AntigravityCatalogLoaderDeps): Promise<AntigravityCatalogSnapshot | undefined> {
  const isForce = !!force;
  const targetKey = antigravityCatalogTargetKey(slot);
  const dirty = isTargetDirty(slot, targetKey);
  if (!isForce && !dirty && existingModelsFor(get(), slot).length > 0 && !get().antigravityCatalogError) return undefined;

  const inflight = inflightByTarget.get(targetKey);
  if (inflight && (!isForce || inflight.force)) return inflight.promise;

  const fn = window.cyberslots?.antigravityCatalogGet;
  if (typeof fn !== 'function') return undefined;

  const seq = (seqByTarget.get(targetKey) ?? 0) + 1;
  seqByTarget.set(targetKey, seq);
  const epochAtStart = allSlotsEpoch;
  const poolEpochAtStart = poolDirtiedEpoch;
  set((state) => {
    if (state.antigravityCatalogLoading?.[targetKey] === true) return {};
    return {
      antigravityCatalogLoading: { ...state.antigravityCatalogLoading, [targetKey]: true },
    };
  });

  const promise = (async (): Promise<AntigravityCatalogSnapshot | undefined> => {
    try {
      if (seqByTarget.get(targetKey) !== seq) return undefined;
      const snap = await fn(isForce, slot);
      // 带 error 的快照不得被当作就绪目录写回或清脏标，避免错误态旧快照钉死缓存。
      const accept = !snap.error && snap.models.length > 0 && Boolean(snap.cliIdentity);
      if (seqByTarget.get(targetKey) === seq && slot === undefined) {
        set({ antigravityCatalogError: snap.error });
      }
      if (seqByTarget.get(targetKey) === seq && accept) {
        if (slot === undefined) {
          // 若在途期间有单槽目录刚落盘并标脏了 pool，不得清掉新脏标或用旧响应覆盖已有非空总集；
          // 仅在冷态尚无数据时先展示本次结果，下次打开面板会因脏标仍在而重拉完整并集。
          if (poolDirtiedEpoch === poolEpochAtStart) {
            dirtyTargets.delete(targetKey);
            set({ antigravityModels: snap.models, antigravityCatalogError: undefined });
          } else if (get().antigravityModels.length === 0) {
            set({ antigravityModels: snap.models, antigravityCatalogError: undefined });
          }
        } else if (slot === 'active') {
          dirtyTargets.delete(targetKey);
          poolDirtiedEpoch += 1;
          dirtyTargets.add('pool');
          set({ antigravityActiveSlotModels: snap.models });
        } else {
          // 某具体槽刚落盘/刷新单槽目录后，标记池级总集待更新，下次跨引擎面板打开即拿到最新并集。
          dirtyTargets.delete(targetKey);
          slotLoadedEpoch.set(slot, epochAtStart);
          poolDirtiedEpoch += 1;
          dirtyTargets.add('pool');
          set((state) => ({
            antigravitySlotModels: { ...state.antigravitySlotModels, [slot]: snap.models },
          }));
        }
      }
      return snap;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (seqByTarget.get(targetKey) === seq && slot === undefined) {
        set({ antigravityCatalogError: message });
      }
      rlog.warn('chat', 'antigravity catalog load failed', { force: isForce, slot, error: message });
      return { models: [], error: message };
    }
  })();

  if (seqByTarget.get(targetKey) === seq) {
    inflightByTarget.set(targetKey, { seq, force: isForce, promise });
  }
  try {
    return await promise;
  } finally {
    const stillActiveForThisSeq = inflightByTarget.get(targetKey)?.seq === seq;
    if (stillActiveForThisSeq) inflightByTarget.delete(targetKey);
    if (stillActiveForThisSeq || !inflightByTarget.has(targetKey)) {
      set((state) => {
        if (!state.antigravityCatalogLoading?.[targetKey]) return {};
        const next = { ...state.antigravityCatalogLoading };
        delete next[targetKey];
        return { antigravityCatalogLoading: next };
      });
    }
  }
}

export function resetAntigravityCatalogLoaderForTest(): void {
  seqByTarget.clear();
  inflightByTarget.clear();
  dirtyTargets.clear();
  slotLoadedEpoch.clear();
  allSlotsEpoch = 0;
  poolDirtiedEpoch = 0;
}
