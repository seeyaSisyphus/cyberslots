import type { AntigravityCatalogModelView } from '@shared/antigravity';
import type { EngineId } from '@shared/types';

type AcpEffortEngine = 'antigravity' | 'qoder';
type AcpEffortModel = Pick<AntigravityCatalogModelView, 'slug' | 'efforts' | 'defaultEffort'>;
const ACP_EFFORT_ENGINES: Partial<Record<EngineId, true>> = { antigravity: true, qoder: true };

export function acpEffortSelectionSupported(engine: EngineId | undefined): engine is AcpEffortEngine {
  return engine !== undefined && ACP_EFFORT_ENGINES[engine] === true;
}

export function acpEffortModels(
  engine: EngineId | undefined,
  catalogs: Record<AcpEffortEngine, readonly AcpEffortModel[]>,
): readonly AcpEffortModel[] {
  if (!acpEffortSelectionSupported(engine)) return [];
  const models: Record<AcpEffortEngine, readonly AcpEffortModel[]> = {
    antigravity: catalogs.antigravity,
    qoder: catalogs.qoder,
  };
  return models[engine];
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
