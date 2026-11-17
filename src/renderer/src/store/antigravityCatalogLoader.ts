import type { AntigravityCatalogSnapshot } from '@shared/ipc';
import type { AntigravityCatalogModelView } from '@shared/antigravity';
import { engineManifest } from '@shared/engines';
import type { EngineId } from '@shared/types';

import { rlog } from '../log/logger';

export function needsAntigravityCatalog(engine: EngineId | undefined): boolean {
  return engineManifest(engine)?.usesAntigravityProbeCatalog === true;
}

export interface AntigravityCatalogLoaderSlice {
  antigravityModels: AntigravityCatalogModelView[];
}

export interface AntigravityCatalogLoaderDeps {
  get: () => AntigravityCatalogLoaderSlice;
  set: (patch: Partial<AntigravityCatalogLoaderSlice>) => void;
  force?: boolean;
  slot?: number;
}

let requestSeq = 0;
let loadedSlot: number | undefined;
let inflight: { seq: number; key: string; promise: Promise<AntigravityCatalogSnapshot | undefined> } | null = null;

export async function loadAntigravityCatalogAction({
  get,
  set,
  force,
  slot,
}: AntigravityCatalogLoaderDeps): Promise<AntigravityCatalogSnapshot | undefined> {
  const slotChanged = slot !== undefined && slot !== loadedSlot;
  const key = `${slot ?? 'default'}:${!!force}`;
  if (!force && !slotChanged && get().antigravityModels.length > 0) return undefined;
  if (!force && inflight && inflight.key === key) return inflight.promise;
  const seq = ++requestSeq;
  const promise = (async (): Promise<AntigravityCatalogSnapshot | undefined> => {
    const fn = window.cyberslots?.antigravityCatalogGet;
    if (typeof fn !== 'function') return undefined;
    try {
      const snap = await fn(!!force, slot);
      const accept = snap.models.length > 0 && Boolean(snap.cliIdentity);
      if (seq === requestSeq && accept) {
        loadedSlot = slot;
        set({ antigravityModels: snap.models });
      }
      return snap;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      rlog.warn('chat', 'antigravity catalog load failed', { force: !!force, slot, error: message });
      return { models: [], error: message };
    }
  })();
  inflight = { seq, key, promise };
  try {
    return await promise;
  } finally {
    if (inflight?.seq === seq) inflight = null;
  }
}

export function resetAntigravityCatalogLoaderForTest(): void {
  requestSeq = 0;
  loadedSlot = undefined;
  inflight = null;
}
