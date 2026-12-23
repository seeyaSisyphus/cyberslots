import { engineSupportsSessionProviderSwitch, resolveCodexCatalogForSession } from '@shared/codexProvider';
import { hiddenModelSlugs } from '@shared/modelCatalog';
import { codexVisibleDefaultModel } from '../components/modelPickerFallback';
import { engineModelDefault } from '@shared/engineModelCatalog';
import { antigravityModelsForSession } from './antigravityCatalogLoader';
import type { ChatState } from './chatStoreTypes';
import { getEngineConfigsSnapshot } from './engineConfigsSnapshot';

export function resolveSessionEffortCatalog(state: ChatState, sessionId: string) {
  const meta = state.sessions.find((item) => item.id === sessionId);
  const models = state.ui[sessionId]?.models;
  const sessionCodex = resolveCodexCatalogForSession({
    engine: meta?.engine,
    sessionProviderId: meta?.codexProviderId,
    codexSnap: getEngineConfigsSnapshot()?.codex,
    codexProviderCatalogs: state.codexProviderCatalogs,
    globalCatalog: state.codexCatalog,
    globalDefaultEffort: state.codexDefaultEffort,
    globalDefaultModel: state.codexDefaultModel,
  });
  const defaultActiveModel =
    !models?.current && !meta?.modelId && meta
      ? engineSupportsSessionProviderSwitch(meta.engine)
        ? codexVisibleDefaultModel({
            codexDefaultModel: sessionCodex.defaultModel,
            codexCatalog: sessionCodex.catalog,
            hidden: hiddenModelSlugs(state.settings, meta.engine),
          })
        : engineModelDefault(meta.engine, {
            snap: null,
            settings: state.settings ?? undefined,
            ompCatalog: state.ompCatalog ?? null,
            ocCatalog: state.opencodeCatalog ?? null,
            dshCatalog: state.dshCatalog ?? null,
            piModels: state.piModels,
            antigravityModels: antigravityModelsForSession(state, meta.antigravityAccountSlot),
            lang: state.settings?.language ?? 'zh',
          })
      : '';
  return { meta, models, sessionCodex, defaultActiveModel };
}
