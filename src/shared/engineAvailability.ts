import { normalizeEngineId } from './domain/engine';
import { mapEngineManifests } from './engines';
import type { EngineConfigsSnapshot, EngineId, EngineMap, PartialEngineMap } from './types';

export function engineAvailabilityFromSnapshot(snap: EngineConfigsSnapshot): EngineMap<boolean> {
  return mapEngineManifests((m) => m.availableInSnapshot(snap));
}

/**
 * 把 `engine.listAvailable` 返回的列表收敛为双端可用的可用性字典：
 * - 空列表或非数组（探测未回/旧夹具）返回 `null`，避免加载态误隐藏；
 * - 旧宿主退役 id 经 `normalizeEngineId` 归一，未知 id 丢弃。
 */
export function engineAvailabilityMapFromList(
  list: readonly { id: unknown; available: boolean }[] | null | undefined,
): PartialEngineMap<boolean> | null {
  if (!Array.isArray(list) || list.length === 0) return null;
  const out: PartialEngineMap<boolean> = {};
  for (const item of list) {
    if (!item) continue;
    const id = normalizeEngineId(item.id);
    if (id) out[id] = Boolean(item.available);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * 按本机安装/可用状态过滤引擎列表（双端用量统计共享真源）：
 * - `availability` 尚未探测就绪（null/undefined）时保留全量顺序，避免加载期闪烁；
 * - 已就绪时仅保留 `availability[id] === true` 的引擎（未装隐藏，装好后按需自动出现）。
 */
export function filterAvailableEngines<T extends EngineId>(
  engines: readonly T[],
  availability: Partial<Record<string, boolean>> | null | undefined,
): T[] {
  if (!availability) return [...engines];
  return engines.filter((engine) => availability[engine] === true);
}
