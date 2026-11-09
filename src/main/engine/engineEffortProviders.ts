import { OMP_BASE_EFFORTS, type EngineId } from '@shared/types';

import { antigravityEffortViewForModel } from './antigravity/antigravityCatalog';
import { fetchOmpCatalogCached } from './ompShared/resolveOmp';
import type { DshCatalogService } from './dsh/DshCatalog';
import type { OpencodeServerHost } from './opencode/OpencodeServerHost';
import { piEffortsForModel } from './pi/piCatalog';
import { qoderEffortsForModel } from './qoder/qoderCatalog';

type EffortView = { efforts: string[]; defaultEffort?: string };
type Hosts = { opencode: OpencodeServerHost; dsh: DshCatalogService; antigravityCatalogKey?: string };
const providers: Partial<Record<EngineId, (modelId: string, hosts: Hosts) => EffortView | undefined | Promise<EffortView | undefined>>> = {
  pi: (modelId) => piEffortsForModel(modelId),
  antigravity: (modelId, hosts) => antigravityEffortViewForModel(modelId, hosts.antigravityCatalogKey),
  qoder: (modelId) => qoderEffortsForModel(modelId),
  omp: async (modelId) => {
    const entry = (await fetchOmpCatalogCached()).models.find((m) => m.slug === modelId);
    if (entry?.reasoning === false) return undefined;
    const efforts = entry?.efforts?.length ? [...OMP_BASE_EFFORTS, ...entry.efforts] : [...OMP_BASE_EFFORTS];
    return { efforts, defaultEffort: efforts[efforts.length - 1] };
  },
  opencode: async (modelId, hosts) => {
    const entry = (await hosts.opencode.getCatalog(false)).models.find((m) => m.slug === modelId);
    return entry?.efforts?.length ? { efforts: entry.efforts, defaultEffort: entry.defaultEffort } : undefined;
  },
  dsh: async (modelId, hosts) => {
    const entry = (await hosts.dsh.get(false)).models.find((m) => m.slug === modelId);
    return entry?.efforts?.length ? { efforts: entry.efforts, defaultEffort: entry.defaultEffort } : undefined;
  },
};

export async function engineEffortsFor(
  engine: EngineId,
  modelId: string,
  hosts: Hosts,
): Promise<EffortView | undefined> {
  if (!modelId) return undefined;
  try {
    return await providers[engine]?.(modelId, hosts);
  } catch {
    return undefined;
  }
}
