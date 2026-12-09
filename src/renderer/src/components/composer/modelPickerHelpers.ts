import { fmtCtxWindow } from '@shared/format';
import { engineUsesCatalogProvider, engineUsesDshCatalog } from '@shared/engineModelCatalog';
import { engineUsesOmpCatalog, engineUsesOpencodeCatalog } from '@shared/engines';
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
  piCatalogEngine: boolean;
  codexCatalog: CodexCatalogModel[];
  ompCatalog: OmpCatalog | null;
  opencodeCatalog: OpencodeCatalog | null;
  dshCatalog: DshCatalog | null;
  piModels: PiConfigModelView[];
  kimiCatalog?: KimiCatalogModel[];
  labelFor: (slug: string) => string;
}

/** 分组解析所需的目录源（不含 `available` / `labelFor`）。 */
export type ModelGroupSource = Omit<BuildModelChoicesInput, 'available' | 'labelFor'>;

/** slug → provider 分组键 + 组头友好名（`group` 空 = 不分组）。 */
export interface ModelGroupInfo {
  group: string;
  groupLabel: string;
}

/** 建 `slug → 分组` 解析器：各引擎目录的 provider 字段名不同，一次建表 O(目录)，
 *  列表分组与仪表盘标题共用同一口径（目录命中优先，首条为准；缺条目才回落 slug 首段）。 */
export function createModelGroupResolver(input: ModelGroupSource): (slug: string) => ModelGroupInfo {
  const { engine, piCatalogEngine, ompCatalog, opencodeCatalog, dshCatalog, piModels, kimiCatalog } = input;
  const bySlug = new Map<string, string>();
  /** provider id → 目录友好名（仅收非空值，回落链由 `@shared/modelCatalog` 统一）。 */
  const names: Record<string, string> = {};
  /** slug → 条目自带友好名（opencode：组头取条目 `providerName`，`providerID` 缺省时仍成立）。 */
  const nameBySlug = new Map<string, string>();
  let labelOf: (provider: string) => string = (p) => modelProviderLabel(p);
  /** 目录缺该 slug 时是否回落 slug 首段。**仅**有 provider 维度的引擎（omp / opencode /
   *  dsh / pi）可回落；kimi 的 model 键本身即真值，codex / claude / antigravity 无 provider
   *  维度（带 `/` 的 slug 不是分组键）—— 一律不回落。 */
  let prefixFallback = false;
  const set = (key: string, provider: string | undefined): void => {
    if (provider !== undefined && !bySlug.has(key)) bySlug.set(key, provider);
  };

  if (engineUsesOmpCatalog(engine)) {
    for (const m of ompCatalog?.models ?? []) {
      set(m.slug, m.provider);
      if (m.provider && m.providerName) names[m.provider] = m.providerName;
    }
    labelOf = (p) => modelProviderLabel(p, names);
    prefixFallback = true;
  } else if (engineUsesOpencodeCatalog(engine)) {
    for (const m of opencodeCatalog?.models ?? []) {
      set(m.slug, m.providerID);
      // 首条为准（与重构前 `models.find(c => c.slug === slug)` 取首条同口径）。
      if (m.providerName && !nameBySlug.has(m.slug)) nameBySlug.set(m.slug, m.providerName);
      if (m.providerID && m.providerName && !(m.providerID in names)) names[m.providerID] = m.providerName;
    }
    labelOf = (p) => names[p] ?? p;
    prefixFallback = true;
  } else if (engineUsesDshCatalog(engine)) {
    for (const m of dshCatalog?.models ?? []) set(m.slug, m.provider);
    prefixFallback = true;
  } else if (piCatalogEngine) {
    for (const m of piModels) set(m.slug, m.provider);
    prefixFallback = true;
  } else if (engineUsesCatalogProvider(engine)) {
    for (const m of kimiCatalog ?? []) set(m.model, m.provider);
  }

  return (slug) => {
    const known = bySlug.get(slug);
    let group = known ?? '';
    if (known === undefined && prefixFallback) {
      const slash = slug.indexOf('/');
      if (slash > 0) group = slug.slice(0, slash);
    }
    if (!group) return { group: '', groupLabel: '' };
    // 目录命中权威 provider → 组头按 provider 统一（首条为准），同 provider 的多条目不分裂；
    // 缺权威 provider（回落 slug 首段）才用该条目自带友好名（与重构前 `ocEntry?.providerName` 同口径）。
    return { group, groupLabel: known !== undefined ? labelOf(group) : (nameBySlug.get(slug) ?? labelOf(group)) };
  };
}

/** label 是否已带 provider 前缀（大小写不敏感；同时认 provider 技术 id 与友好名）。 */
function hasProviderPrefix(label: string, ...candidates: readonly (string | undefined)[]): boolean {
  const lower = label.toLowerCase();
  return candidates.some((c) => !!c && lower.startsWith(`${c.toLowerCase()}/`));
}

/** 选择器仪表盘「当前模型」标题：多 provider 引擎（目录自带 provider 维度：omp / opencode /
 *  dsh / pi / kimi）一律 `<provider 友好名>/<模型短名>`，短名分属不同 provider 时仪表盘才分得清；
 *  无 provider 维度的引擎（codex / claude / antigravity）与解析不出 provider 的模型保持短名。
 *  label 已带 provider 前缀（`wb/…` / `WB/…`）或短名与 provider 友好名同字符串时不重复拼。
 *  输入框触发胶囊不吃该前缀（底栏最宽度敏感位，契约 102）。 */
export function activeModelHeading(input: ModelGroupSource, activeId: string, label: string): string {
  if (!activeId || !label) return label;
  const { group, groupLabel } = createModelGroupResolver(input)(activeId);
  if (!group) return label;
  const name = groupLabel || group;
  if (hasProviderPrefix(label, group, name) || label.toLowerCase() === name.toLowerCase()) return label;
  return `${name}/${label}`;
}

export function buildModelChoices(input: BuildModelChoicesInput): ModelOption[] {
  const {
    engine,
    available,
    piCatalogEngine,
    codexCatalog,
    ompCatalog,
    opencodeCatalog,
    dshCatalog,
    piModels,
    labelFor,
  } = input;
  const usesOmpCatalog = engineUsesOmpCatalog(engine);
  const usesOpencodeCatalog = engineUsesOpencodeCatalog(engine);
  const usesDshCatalog = engineUsesDshCatalog(engine);
  const groupOf = createModelGroupResolver(input);

  return available.map((slug) => {
    const entry = codexCatalog.find((c) => c.slug === slug);
    const oEntry = usesOmpCatalog ? ompCatalog?.models.find((c) => c.slug === slug) : undefined;
    const ocEntry = usesOpencodeCatalog ? opencodeCatalog?.models.find((c) => c.slug === slug) : undefined;
    const dEntry = usesDshCatalog ? dshCatalog?.models.find((m) => m.slug === slug) : undefined;
    const pEntry = piCatalogEngine ? piModels.find((m) => m.slug === slug) : undefined;

    const { group, groupLabel } = groupOf(slug);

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
