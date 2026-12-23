import type { EngineEvent, KimiCatalogModel } from '@shared/types';
import type { ChatSetFn } from './chatStoreTypes';

export function mergeKimiCatalog(
  previous: readonly KimiCatalogModel[] | undefined,
  next: readonly KimiCatalogModel[] | undefined,
): readonly KimiCatalogModel[] | undefined {
  return next?.length ? [...next] : previous;
}

let runtimeCatalogRevision = 0;

export function kimiRuntimeCatalogRevision(): number {
  return runtimeCatalogRevision;
}

export function isKimiCatalogWriteCurrent(isCurrent: () => boolean, revision: number): boolean {
  return isCurrent() && revision === runtimeCatalogRevision;
}

function sameKimiCatalog(
  previous: readonly KimiCatalogModel[],
  next: readonly KimiCatalogModel[],
): boolean {
  if (previous.length !== next.length) return false;
  const left = previous.map((entry) => JSON.stringify(entry)).sort();
  const right = next.map((entry) => JSON.stringify(entry)).sort();
  return left.every((entry, index) => entry === right[index]);
}

export function syncKimiRuntimeCatalog(set: ChatSetFn, catalog: readonly KimiCatalogModel[] | undefined): void {
  if (!catalog?.length) return;
  set((state) => {
    if (sameKimiCatalog(state.kimiCatalog ?? [], catalog)) return {};
    runtimeCatalogRevision += 1;
    return { kimiCatalog: [...catalog], kimiCatalogError: undefined, kimiCatalogLoading: false };
  });
}

export function mergeKimiCatalogFromRuntimePatch(
  previous: readonly KimiCatalogModel[] | undefined,
  catalog: readonly KimiCatalogModel[] | undefined,
): readonly KimiCatalogModel[] | undefined {
  return mergeKimiCatalog(previous, catalog);
}

/** 仅显式携带目录的 models.update 才能刷新全局缓存；fold 时保留的旧目录不得回灌。 */
export function kimiCatalogFromRuntimeUpdate(
  event: EngineEvent,
): readonly KimiCatalogModel[] | undefined {
  if (event.type === 'models.update') return event.catalog;
  return undefined;
}
