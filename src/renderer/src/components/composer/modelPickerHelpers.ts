import { fmtCtxWindow } from '@shared/format';
import { engineUsesCatalogProvider } from '@shared/engineModelCatalog';
import type { ModelOption } from '@shared/modelCatalog';
import { modelProviderLabel } from '@shared/modelCatalog';
import type {
  CodexCatalogModel,
  DshCatalog,
  EngineId,
  KimiCatalogModel,
  OmpCatalog,
  OpencodeCatalog,
  PiConfigModelView,
} from '@shared/types';

export interface BuildModelChoicesInput {
  engine: EngineId | undefined;
  available: string[];
  isOmp: boolean;
  isOpencode: boolean;
  isDsh: boolean;
  piCatalogEngine: boolean;
  codexCatalog: CodexCatalogModel[];
  ompCatalog: OmpCatalog | null;
  opencodeCatalog: OpencodeCatalog | null;
  dshCatalog: DshCatalog | null;
  piModels: PiConfigModelView[];
  kimiCatalog?: KimiCatalogModel[];
  labelFor: (slug: string) => string;
}

export function buildModelChoices(input: BuildModelChoicesInput): ModelOption[] {
  const {
    engine,
    available,
    isOmp,
    isOpencode,
    isDsh,
    piCatalogEngine,
    codexCatalog,
    ompCatalog,
    opencodeCatalog,
    dshCatalog,
    piModels,
    kimiCatalog,
    labelFor,
  } = input;

  /** omp 目录的 provider 友好名（仅收非空值，回落链由 `@shared/modelCatalog` 统一）。 */
  const ompProviderNames: Record<string, string> = {};
  for (const m of ompCatalog?.models ?? []) {
    if (m.provider && m.providerName) ompProviderNames[m.provider] = m.providerName;
  }

  return available.map((slug) => {
    const entry = codexCatalog.find((c) => c.slug === slug);
    const oEntry = isOmp ? ompCatalog?.models.find((c) => c.slug === slug) : undefined;
    const ocEntry = isOpencode ? opencodeCatalog?.models.find((c) => c.slug === slug) : undefined;
    const dEntry = isDsh ? dshCatalog?.models.find((m) => m.slug === slug) : undefined;
    const pEntry = piCatalogEngine ? piModels.find((m) => m.slug === slug) : undefined;

    let group = '';
    let groupLabel = '';
    if (isOmp) {
      group = oEntry?.provider ?? (slug.includes('/') ? slug.slice(0, slug.indexOf('/')) : '');
      groupLabel = group ? modelProviderLabel(group, ompProviderNames) : '';
    } else if (isOpencode) {
      group = ocEntry?.providerID ?? (slug.includes('/') ? slug.slice(0, slug.indexOf('/')) : '');
      groupLabel = group ? (ocEntry?.providerName ?? group) : '';
    } else if (isDsh) {
      group = dEntry?.provider ?? (slug.includes('/') ? slug.slice(0, slug.indexOf('/')) : '');
      groupLabel = group ? modelProviderLabel(group) : '';
    } else if (piCatalogEngine) {
      group = pEntry?.provider ?? (slug.includes('/') ? slug.slice(0, slug.indexOf('/')) : '');
      groupLabel = group ? modelProviderLabel(group) : '';
    } else if (engineUsesCatalogProvider(engine)) {
      group = kimiCatalog?.find((m) => m.model === slug)?.provider ?? '';
      groupLabel = group ? modelProviderLabel(group) : '';
    }

    const ctxWindow =
      entry?.contextWindow ??
      oEntry?.contextWindow ??
      ocEntry?.contextWindow ??
      dEntry?.contextWindow ??
      pEntry?.contextWindow;
    const image =
      entry?.inputModalities?.includes('image') === true ||
      ocEntry?.inputModalities?.includes('image') === true;
    const metaInfo =
      ctxWindow || image
        ? { ...(ctxWindow ? { ctx: fmtCtxWindow(ctxWindow) } : {}), ...(image ? { image: true } : {}) }
        : undefined;

    return {
      value: slug,
      label: labelFor(slug),
      ...(group ? { group, groupLabel: groupLabel || group } : {}),
      ...(metaInfo ? { meta: metaInfo } : {}),
    };
  });
}
