import type { AntigravityCatalogSnapshot } from '@shared/ipc';
import type { AntigravityCatalogModelView } from '@shared/antigravity';
import type { EngineId } from '@shared/types';

import { rlog } from '../log/logger';

const ANTIGRAVITY_CATALOG_ENGINES: Partial<Record<EngineId, true>> = { antigravity: true };

export function needsAntigravityCatalog(engine: EngineId | undefined): boolean {
  return !!engine && ANTIGRAVITY_CATALOG_ENGINES[engine] === true;
}

export interface AntigravityCatalogLoaderSlice {
  antigravityModels: AntigravityCatalogModelView[];
}

export interface AntigravityCatalogLoaderDeps {
  get: () => AntigravityCatalogLoaderSlice;
  set: (patch: Partial<AntigravityCatalogLoaderSlice>) => void;
  force?: boolean;
}

let requestSeq = 0;
let inflight: { seq: number; promise: Promise<AntigravityCatalogSnapshot | undefined> } | null = null;

export async function loadAntigravityCatalogAction({
  get,
  set,
  force,
}: AntigravityCatalogLoaderDeps): Promise<AntigravityCatalogSnapshot | undefined> {
  if (!force && get().antigravityModels.length > 0) return undefined;
  if (!force && inflight) return inflight.promise;
  const seq = ++requestSeq;
  const promise = (async (): Promise<AntigravityCatalogSnapshot | undefined> => {
    try {
      const snap = await window.cyberslots.antigravityCatalogGet(!!force);
      const accept = snap.models.length > 0 && Boolean(snap.cliIdentity);
      if (seq === requestSeq && accept) set({ antigravityModels: snap.models });
      return snap;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rlog.warn('chat', 'antigravity catalog load failed', { force: !!force, error: message });
      return { models: [], error: message };
    }
  })();
  inflight = { seq, promise };
  try {
    return await promise;
  } finally {
    if (inflight?.seq === seq) inflight = null;
  }
}

export function resetAntigravityCatalogLoaderForTest(): void {
  requestSeq = 0;
  inflight = null;
}
