import type { AntigravityCatalogModelView } from '@shared/antigravity';
import { engineAcpEffortCatalog } from '@shared/engines';
import type { EngineId } from '@shared/types';

type AcpEffortEngine = 'antigravity' | 'qoder';
type AcpEffortModel = Pick<AntigravityCatalogModelView, 'slug' | 'efforts' | 'defaultEffort'>;

export function acpEffortSelectionSupported(engine: EngineId | undefined): engine is AcpEffortEngine {
  return engineAcpEffortCatalog(engine) !== undefined;
}

export function acpEffortModels(
  engine: EngineId | undefined,
  catalogs: Record<AcpEffortEngine, readonly AcpEffortModel[]>,
): readonly AcpEffortModel[] {
  const key = engineAcpEffortCatalog(engine);
  return key ? catalogs[key] : [];
}

export interface AcpEffortSelection {
  newOptions: string[];
  defaultEffort?: string;
  domainKnown: boolean;
}

export function resolveAcpEffortSelection(
  thinking: { model?: string; available: string[]; current?: string } | undefined,
  modelId: string,
  models: ReadonlyArray<Pick<AntigravityCatalogModelView, 'slug' | 'efforts' | 'defaultEffort'>>,
): AcpEffortSelection {
  const runtime = thinking?.model === modelId && thinking.available.length ? [...thinking.available] : undefined;
  if (runtime) {
    return { newOptions: runtime, defaultEffort: thinking?.current ?? runtime[runtime.length - 1], domainKnown: true };
  }
  const entry = models.find((model) => model.slug === modelId);
  if (!entry) return { newOptions: [], domainKnown: false };
  const newOptions = [...entry.efforts];
  return {
    newOptions,
    defaultEffort: entry.defaultEffort ?? newOptions[newOptions.length - 1],
    domainKnown: true,
  };
}
