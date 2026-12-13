/**
 * engineModelCatalog — 引擎 → 模型选项 / 思考档 / 默认模型 / 展示名的**纯函数单一真源**
 * （桌面渲染层与主进程共用；不依赖 React、store、DOM）。
 *
 * 由来（2026-11-05 用户裁决）：这份实现原先住在
 * `src/renderer/src/components/race/modelCatalogs.ts`，但它的消费方早已不止赛马
 * （Composer / MessageItem / ScheduledView / SettingsView / SettingsSubagents /
 * SettingsRace 都 import 它），且主进程 `rpcHandler` 为手机端目录**另写了一份**
 * claude 选项枚举 —— 两份实现分叉后，设置页与对话内模型列表显示不同（用户实测：
 * 设置页只显示「Claude Sonnet」）。本文件把「引擎枚举」从 race/ 提到共享层：
 *
 *   · 桌面：`enumerateEngineModelOptions` / `engineModelEfforts` / `engineModelDefault`；
 *   · 主进程：`claudeModelOptions` / `engineDefaultEfforts`（手机目录投影）。
 *
 * **claude 的 `value` 恒为别名槽位**（default/sonnet/opus/haiku/fable/custom），
 * 不是实际模型 id —— CLI 用 `--model <别名>` 由 `~/.claude/settings.json` 的
 * `ANTHROPIC_DEFAULT_*_MODEL` 解析（见 `ClaudeAdapter` / `resolveClaude`）。
 * 实际模型名只进 `label`（`claudeModelLabel`：`wb/g:deepseek-flash（Sonnet）`）。
 *
 * 引擎差异集中在本文件（`check-engine-literals` 逐文件计数、只减不增）；共享的
 * 展示名/分组/隐藏过滤纯逻辑仍在 `@shared/modelCatalog`，本文件只做引擎枚举。
 */

import { antigravityCanonicalModelId, type AntigravityCatalogModelView } from './antigravity';
import { engineManifest, type EngineModelCatalogSource } from './engines';
import {
  OMP_BASE_EFFORTS,
  type AppSettings,
  type ClaudeConfigSnapshot,
  type CodexCatalogModel,
  type DshCatalog,
  type EngineConfigsSnapshot,
  type EngineId,
  type KimiCatalogModel,
  type KimiConfigModel,
  type OmpCatalog,
  type OpencodeCatalog,
  type PiConfigModelView,
} from './types';
import {
  applyHiddenModels,
  formatModelHeadingWithProvider,
  hiddenModelSlugs,
  modelDisplayLabel as sharedModelDisplayLabel,
  modelProviderLabel,
  modelProviderOf,
  type ModelOption,
} from './modelCatalog';
import { CLAUDE_LABELS, CLAUDE_MODELS, claudeModelLabel } from './claudeModelLabels';

export type { ModelOption } from './modelCatalog';

export const CODEX_FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
/** Claude 思考档（/effort 斜杠命令的档位，与 ClaudeAdapter.CLAUDE_EFFORTS 对齐）。 */
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** 静态品牌表（目录缺条目时的兜底）：claude 的裸 slug 友好名。 */
const STATIC_LABELS: Readonly<Record<string, string>> = { ...CLAUDE_LABELS };

/** 目录条目 → `id → 展示名` 表（缺展示名的条目不進表，回落链继续往下走）。 */
function catalogLabelMap<T>(
  items: readonly T[] | null | undefined,
  idOf: (item: T) => string,
  labelOf: (item: T) => string | undefined,
): Record<string, string> | undefined {
  if (!items?.length) return undefined;
  const out: Record<string, string> = {};
  for (const item of items) {
    const id = idOf(item);
    const label = labelOf(item);
    if (id && label) out[id] = label;
  }
  return Object.keys(out).length ? out : undefined;
}

/** kimi 别名守卫表：alias → 上游 model id（`cfg?.model !== kimiName` 判据的数据源）。 */
function kimiAliasGuard(models: readonly KimiConfigModel[] | null | undefined): Record<string, string> | undefined {
  if (!models?.length) return undefined;
  const out: Record<string, string> = {};
  for (const m of models) if (!(m.alias in out)) out[m.alias] = m.model;
  return out;
}

/** 引擎目录的数据源（纯数据，便于直接单测枚举口径；由端内注入）。 */
export interface EngineModelSource {
  snap: EngineConfigsSnapshot | null;
  ocCatalog: OpencodeCatalog | null;
  ompCatalog: OmpCatalog | null;
  dshCatalog: DshCatalog | null;
  piModels: readonly PiConfigModelView[];
  antigravityModels: readonly AntigravityCatalogModelView[];
  /** 设置快照：隐藏黑名单经共享 `hiddenModelSlugs` 读取（引擎→字段判断走共享表）。 */
  settings: AppSettings | null | undefined;
  lang: 'zh' | 'en';
}

/** Claude 模型下拉的**唯一枚举**（桌面设置/赛马/定时任务 + 主进程手机目录共用）。
 *
 *  `value` 恒为别名槽位（下发真值），`label` 由 `claudeModelLabel` 正名：
 *  配置了网关映射时显示实际模型名（`wb/g:deepseek-flash（Sonnet）`），否则内置
 *  友好名（`Claude Sonnet`）。`custom` 槽位仅在 `ANTHROPIC_CUSTOM_MODEL_OPTION`
 *  存在时追加（`modelLabels.custom` 即其展示名）。
 *
 *  **不得**改用别名映射里的实际 id 作 value：CLI 的 `--model` 收的是别名，
 *  实际 id 带 `[1M]` 窗口标记（不是模型身份），当 value 会破坏既有选择与路由。 */
export function claudeModelOptions(
  snap: ClaudeConfigSnapshot | null | undefined,
  lang: 'zh' | 'en',
): ModelOption[] {
  const labels = snap?.modelLabels;
  const opts: ModelOption[] = CLAUDE_MODELS.map((m) => ({
    value: m.value,
    label: claudeModelLabel(m.value, labels?.[m.value], lang),
  }));
  if (labels?.custom) opts.push({ value: 'custom', label: claudeModelLabel('custom', labels.custom, lang) });
  return opts;
}

/** 引擎 → 模型选择项（短名 + provider 分组 + 隐藏过滤）的**唯一枚举入口**。
 *  纯函数：不读 store、不碰 DOM，数据全部由 `src` 注入。 */
export function enumerateEngineModelOptions(engine: EngineId, src: EngineModelSource): ModelOption[] {
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels, lang } = src;
  const hidden = hiddenModelSlugs(src.settings, engine);
  const visible = (options: ModelOption[]): ModelOption[] => [...applyHiddenModels(options, hidden)];
  const source = engineManifest(engine)?.modelCatalogSource;
  if (!source) return [];

  const readers: Record<EngineModelCatalogSource, () => ModelOption[]> = {
    'codex-config': () => visible((snap?.codex.catalogModels ?? []).map((m) => ({ value: m.slug, label: m.displayName ?? m.slug }))),
    'kimi-catalog': () => {
      const providerOf = new Map<string, string>();
      const seen = new Set<string>();
      const out: ModelOption[] = [];
      for (const p of snap?.kimi.providers ?? []) {
        for (const m of p.models) {
          if (!providerOf.has(m.alias)) providerOf.set(m.alias, p.id);
          if (seen.has(m.alias)) continue;
          seen.add(m.alias);
          const group = providerOf.get(m.alias);
          out.push({ value: m.alias, label: m.alias, ...(group ? { group, groupLabel: modelProviderLabel(group) } : {}) });
        }
      }
      return visible(out);
    },
    'omp-catalog': () => visible((ompCatalog?.models ?? []).map((m) => ({
      value: m.slug,
      label: m.displayName ?? m.modelID,
      group: m.provider,
      groupLabel: modelProviderLabel(m.provider),
    }))),
    'claude-aliases': () => visible(claudeModelOptions(snap?.claude, lang)),
    'dsh-catalog': () => visible((dshCatalog?.models ?? []).map((m) => ({
      value: m.slug,
      label: m.displayName ?? m.model,
      group: m.provider,
      groupLabel: modelProviderLabel(m.provider),
    }))),
    'pi-probe': () => visible(piModels.map((m) => ({
      value: m.slug,
      label: m.displayName ?? m.modelID,
      group: m.provider,
      groupLabel: modelProviderLabel(m.provider),
    }))),
    'antigravity-probe': () => visible(antigravityModels.map((m) => ({ value: m.slug, label: m.displayName ?? m.slug }))),
    'opencode-catalog': () => visible((ocCatalog?.models ?? []).map((m) => ({
      value: m.slug,
      label: m.displayName ?? m.modelID,
      group: m.providerID,
      groupLabel: m.providerName ?? m.providerID,
    }))),
  };
  return readers[source]();
}

export function engineModelDefault(engine: EngineId, src: EngineModelSource): string {
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels } = src;
  const source = engineManifest(engine)?.modelCatalogSource;
  if (!source) return '';
  const defaults: Record<EngineModelCatalogSource, () => string> = {
    'codex-config': () =>
      snap?.codex.model ||
      snap?.codex.catalogModels?.find((m) => m.isDefault)?.slug ||
      snap?.codex.catalogModels?.[0]?.slug ||
      '',
    'kimi-catalog': () => snap?.kimi.defaultModel ?? enumerateEngineModelOptions(engine, src)[0]?.value ?? '',
    'omp-catalog': () => {
      const hidden = new Set(hiddenModelSlugs(src.settings, engine));
      return (ompCatalog?.models ?? []).find((m) => !hidden.has(m.slug))?.slug ?? '';
    },
    'claude-aliases': () => 'default',
    'dsh-catalog': () => {
      const def = dshCatalog?.defaultSelection;
      if (def) {
        const slug = `${def.provider}/${def.model}`;
        if (dshCatalog?.models.some((m) => m.slug === slug)) return slug;
      }
      return dshCatalog?.models[0]?.slug ?? '';
    },
    'pi-probe': () => {
      const hidden = new Set(hiddenModelSlugs(src.settings, engine));
      return piModels.find((m) => !hidden.has(m.slug))?.slug ?? '';
    },
    'antigravity-probe': () => antigravityModels[0]?.slug ?? '',
    'opencode-catalog': () => {
      if (!ocCatalog) return '';
      const hidden = new Set(hiddenModelSlugs(src.settings, engine));
      const visible = ocCatalog.models.filter((m) => !hidden.has(m.slug));
      const explicit = ocCatalog.defaultModel ? visible.find((m) => m.slug === ocCatalog.defaultModel) : undefined;
      const defaultsMap = ocCatalog.defaults;
      const def =
        explicit ??
        (defaultsMap ? visible.find((m) => Boolean(m.providerID) && defaultsMap[m.providerID] === m.modelID) : undefined);
      return def?.slug ?? visible[0]?.slug ?? '';
    },
  };
  return defaults[source]();
}

export function engineModelEfforts(engine: EngineId, modelId: string, src: EngineModelSource): string[] {
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels } = src;
  const source = engineManifest(engine)?.modelCatalogSource;
  if (!source) return [];
  const readers: Record<EngineModelCatalogSource, () => string[] | undefined> = {
    'codex-config': () => {
      const entry = snap?.codex.catalogModels?.find((m) => m.slug === modelId);
      return entry?.efforts?.length ? entry.efforts : CODEX_FALLBACK_EFFORTS;
    },
    'kimi-catalog': () => {
      const entry = (snap?.kimi.providers ?? []).flatMap((p) => p.models).find((m) => m.alias === modelId);
      return entry?.efforts?.length && entry.efforts.length >= 2 ? entry.efforts : [];
    },
    'opencode-catalog': () => ocCatalog?.models.find((m) => m.slug === modelId)?.efforts,
    'dsh-catalog': () => dshCatalog?.models.find((m) => m.slug === modelId)?.efforts,
    'pi-probe': () => piModels.find((m) => m.slug === modelId)?.efforts,
    'antigravity-probe': () => {
      const canonical = antigravityCanonicalModelId(modelId, antigravityModels.map((m) => m.slug));
      return antigravityModels.find((m) => m.slug === canonical)?.efforts;
    },
    'omp-catalog': () => {
      const entry = ompCatalog?.models.find((m) => m.slug === modelId);
      if (entry && entry.reasoning === false) return [];
      return entry?.efforts?.length ? [...OMP_BASE_EFFORTS, ...entry.efforts] : OMP_BASE_EFFORTS;
    },
    'claude-aliases': () => CLAUDE_EFFORTS,
  };
  return readers[source]() ?? [];
}

export function engineDefaultEfforts(engine: EngineId): string[] {
  const defaults = engineManifest(engine)?.defaultEfforts;
  return defaults ? [...defaults] : [];
}

/** 该引擎+模型的默认思考档位（引擎配置/目录默认值，无声明返回 undefined）。 */
export function engineModelDefaultEffort(engine: EngineId, modelId: string, src: EngineModelSource): string | undefined {
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels } = src;
  const source = engineManifest(engine)?.modelCatalogSource;
  if (!source) return undefined;
  const readers: Record<EngineModelCatalogSource, () => string | undefined> = {
    'codex-config': () => {
      const entry = snap?.codex.catalogModels?.find((m) => m.slug === modelId);
      const efforts = entry?.efforts?.length ? entry.efforts : CODEX_FALLBACK_EFFORTS;
      return [snap?.codex.reasoningEffort, entry?.defaultEffort, 'medium'].find(
        (e): e is string => !!e && efforts.includes(e),
      ) ?? efforts[efforts.length - 1];
    },
    'claude-aliases': () => 'high',
    'kimi-catalog': () => {
      const entry = (snap?.kimi.providers ?? []).flatMap((p) => p.models).find((m) => m.alias === modelId);
      const efforts = entry?.efforts?.length && entry.efforts.length >= 2 ? entry.efforts : [];
      if (!efforts.length) return undefined;
      return entry?.defaultEffort && efforts.includes(entry.defaultEffort)
        ? entry.defaultEffort
        : efforts[efforts.length - 1];
    },
    'omp-catalog': () => {
      const entry = ompCatalog?.models.find((m) => m.slug === modelId);
      if (entry && entry.reasoning === false) return undefined;
      const efforts = entry?.efforts?.length ? [...OMP_BASE_EFFORTS, ...entry.efforts] : OMP_BASE_EFFORTS;
      return efforts[efforts.length - 1];
    },
    'opencode-catalog': () => {
      const entry = ocCatalog?.models.find((m) => m.slug === modelId);
      const efforts = entry?.efforts ?? [];
      if (!efforts.length) return undefined;
      return entry?.defaultEffort && efforts.includes(entry.defaultEffort) ? entry.defaultEffort : efforts[0];
    },
    'dsh-catalog': () => {
      const entry = dshCatalog?.models.find((m) => m.slug === modelId);
      const efforts = entry?.efforts ?? [];
      if (!efforts.length) return undefined;
      const dshDef = dshCatalog?.defaultSelection;
      const selEffort = dshDef && `${dshDef.provider}/${dshDef.model}` === modelId ? dshDef.reasoningEffort : undefined;
      return [selEffort, entry?.defaultEffort].find((e): e is string => !!e && efforts.includes(e)) ?? efforts[efforts.length - 1];
    },
    'pi-probe': () => {
      const entry = piModels.find((m) => m.slug === modelId);
      const efforts = entry?.efforts ?? [];
      if (!efforts.length) return undefined;
      return entry?.defaultEffort && efforts.includes(entry.defaultEffort)
        ? entry.defaultEffort
        : efforts[efforts.length - 1];
    },
    'antigravity-probe': () => {
      const canonical = antigravityCanonicalModelId(modelId, antigravityModels.map((m) => m.slug));
      const entry = antigravityModels.find((m) => m.slug === canonical);
      const efforts = entry?.efforts ?? [];
      if (!efforts.length) return undefined;
      return entry?.defaultEffort && efforts.includes(entry.defaultEffort)
        ? entry.defaultEffort
        : efforts[efforts.length - 1];
    },
  };
  return readers[source]();
}

export function modelDisplayLabel(
  engine: EngineId | undefined,
  id: string,
  ctx: {
    codexCatalog?: CodexCatalogModel[];
    ompCatalog?: OmpCatalog | null;
    opencodeCatalog?: OpencodeCatalog | null;
    dshCatalog?: DshCatalog | null;
    piModels?: PiConfigModelView[];
    antigravityModels?: AntigravityCatalogModelView[];
    kimiCatalog?: KimiCatalogModel[];
    kimiModels?: KimiConfigModel[];
    claudeLabels?: Record<string, string> | null;
    lang: 'zh' | 'en';
    short?: boolean;
  },
): string {
  if (!id) return '';
  const lang = ctx.lang;
  const opts = ctx.short ? { short: true } : undefined;
  const readers: Record<EngineModelCatalogSource, () => string> = {
    'claude-aliases': () => sharedModelDisplayLabel(id, { claudeAliases: ctx.claudeLabels ?? {}, lang }, opts),
    'omp-catalog': () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.ompCatalog?.models, (m) => m.slug, (m) => m.displayName),
        lang,
      }),
    'opencode-catalog': () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.opencodeCatalog?.models, (m) => m.slug, (m) => m.displayName),
        lang,
      }),
    'dsh-catalog': () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.dshCatalog?.models, (m) => m.slug, (m) => m.displayName),
        lang,
      }),
    'pi-probe': () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.piModels, (m) => m.slug, (m) => m.displayName),
        lang,
      }),
    'antigravity-probe': () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.antigravityModels, (m) => m.slug, (m) => m.displayName),
        lang,
      }),
    'kimi-catalog': () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.kimiCatalog, (m) => m.model, (m) => m.displayName),
        aliasGuard: kimiAliasGuard(ctx.kimiModels),
        stripPrefix: false,
        lang,
      }),
    'codex-config': () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.codexCatalog, (c) => c.slug, (c) => c.displayName),
        staticLabels: STATIC_LABELS,
        stripPrefix: false,
        lang,
      }),
  };
  const source = engine ? engineManifest(engine)?.modelCatalogSource : undefined;
  return readers[source ?? 'codex-config']();
}

export function canonicalizeEngineModelId(
  engine: EngineId,
  id: string,
  list: readonly string[],
): string {
  return engineManifest(engine)?.canonicalizesModelId ? antigravityCanonicalModelId(id, list) : id;
}

export type ThinkingFallbackEntry = { efforts: string[]; defaultEffort?: string } | undefined;

const catalogThinkingRule =
  (minimum: number, defaultToLast: boolean) =>
  (fb: ThinkingFallbackEntry, modelId: string): { efforts: string[]; defaultEffort?: string } | undefined => {
    if (!modelId || !fb?.efforts?.length || fb.efforts.length < minimum) return undefined;
    const efforts = fb.efforts;
    const defaultEffort = fb.defaultEffort && efforts.includes(fb.defaultEffort)
      ? fb.defaultEffort
      : defaultToLast ? efforts[efforts.length - 1] : undefined;
    return { efforts, defaultEffort };
  };

const THINKING_FALLBACK_BY_SOURCE: Record<
  EngineModelCatalogSource,
  (fb: ThinkingFallbackEntry, modelId: string) => { efforts: string[]; defaultEffort?: string } | undefined
> = {
  'kimi-catalog': catalogThinkingRule(2, true),
  'pi-probe': catalogThinkingRule(2, true),
  'opencode-catalog': catalogThinkingRule(1, false),
  'dsh-catalog': catalogThinkingRule(1, false),
  'antigravity-probe': catalogThinkingRule(1, false),
  'claude-aliases': () => ({ efforts: CLAUDE_EFFORTS }),
  'omp-catalog': (fb) => {
    const efforts = fb?.efforts?.length ? fb.efforts : OMP_BASE_EFFORTS;
    return { efforts, defaultEffort: fb?.defaultEffort ?? efforts[efforts.length - 1] };
  },
  'codex-config': (fb) => {
    const efforts = fb?.efforts?.length ? fb.efforts : CODEX_FALLBACK_EFFORTS;
    const candidate = fb?.defaultEffort && efforts.includes(fb.defaultEffort) ? fb.defaultEffort : 'medium';
    const defaultEffort = efforts.includes(candidate) ? candidate : efforts[efforts.length - 1];
    return { efforts, defaultEffort };
  },
};

export function resolveEngineThinkingFallback(
  engine: EngineId,
  fb: ThinkingFallbackEntry,
  modelId: string,
): { efforts: string[]; defaultEffort?: string } | undefined {
  const source = engineManifest(engine)?.modelCatalogSource;
  return source ? THINKING_FALLBACK_BY_SOURCE[source](fb, modelId) : undefined;
}

export function engineStripsModelPrefix(engine: string | undefined): boolean {
  return engineManifest(engine)?.stripsModelPrefix ?? true;
}

export function engineSharesOmpRuntimeCatalog(engine: string | undefined): boolean {
  return engineManifest(engine)?.sharesOmpRuntimeCatalog === true;
}

export function engineUsesCatalogProvider(engine: string | undefined): boolean {
  return engineManifest(engine)?.usesCatalogProvider === true;
}

export function engineUsesDshCatalog(engine: string | undefined): boolean {
  return engineManifest(engine)?.usesDshCatalog === true;
}

/** 引擎的模型目录是否具备 provider 维度（多 provider 引擎：omp / opencode / dsh / pi / kimi）。 */
export function engineHasModelProvider(engine: string | undefined): boolean {
  const m = engineManifest(engine);
  if (!m) return false;
  return Boolean(
    m.usesOmpCatalog ||
    m.usesOpencodeCatalog ||
    m.usesDshCatalog ||
    m.usesPiProbeCatalog ||
    m.usesCatalogProvider,
  );
}

/** 目录缺失该 slug 时是否允许回落首段 `/` 作为 provider id（仅 slug 结构恒为 `<provider>/<model>` 的引擎；
 *  kimi 的 model 键本身即真值，codex / claude / antigravity 无 provider 维度）。 */
export function engineModelProviderPrefixFallback(engine: string | undefined): boolean {
  const m = engineManifest(engine);
  if (!m) return false;
  return Boolean(m.usesOmpCatalog || m.usesOpencodeCatalog || m.usesDshCatalog || m.usesPiProbeCatalog);
}

/** 消费侧（移动端 `SessionToolbar` 等）从 wire `runtime.models` 解析单条模型的 provider 分组与友好名。
 *  与桌面 `createModelGroupResolver` 同口径：无 provider 维度引擎恒返回空；kimi 不回落 slug 首段；
 *  组头友好名走 `modelProviderLabel(group, providerNames)`。 */
export function resolveWireModelGroup(
  engine: string | undefined,
  value: string,
  providers?: Readonly<Record<string, string>> | null,
  providerNames?: Readonly<Record<string, string>> | null,
): { group: string; groupLabel: string } {
  if (!value || !engineHasModelProvider(engine)) return { group: '', groupLabel: '' };
  const known = providers?.[value];
  const group = known ?? (engineModelProviderPrefixFallback(engine) ? modelProviderOf(value) : '');
  if (!group) return { group: '', groupLabel: '' };
  return { group, groupLabel: modelProviderLabel(group, providerNames) };
}

/** 基于 wire `runtime.models` 计算选择器仪表盘「当前模型」标题（双端同口径契约 102）。 */
export function wireActiveModelHeading(
  engine: string | undefined,
  activeId: string,
  label: string,
  providers?: Readonly<Record<string, string>> | null,
  providerNames?: Readonly<Record<string, string>> | null,
): string {
  if (!activeId || !label) return label;
  const { group, groupLabel } = resolveWireModelGroup(engine, activeId, providers, providerNames);
  return formatModelHeadingWithProvider(label, group, groupLabel);
}

/** 引擎是否使用内置静态模型目录（如 claude 别名槽位），无需等待动态拉取模型列表即可视作目录就绪。 */
export function engineHasStaticModelCatalog(engine: string | undefined): boolean {
  return engineManifest(engine)?.modelCatalogSource === 'claude-aliases';
}

/** 引擎对应的底层模型目录是否已就绪（供选择器和调度器判断空 efforts 属于「未加载」还是「无思考档位」）。 */
export function engineModelCatalogKnown(engine: EngineId, src: EngineModelSource): boolean {
  const source = engineManifest(engine)?.modelCatalogSource;
  if (!source) return false;
  const knownBySource: Record<EngineModelCatalogSource, () => boolean> = {
    'claude-aliases': () => true,
    'codex-config': () => (src.snap?.codex.catalogModels?.length ?? 0) > 0,
    'kimi-catalog': () => Boolean(src.snap?.kimi.providers?.some((p) => p.models.length > 0)),
    'opencode-catalog': () => (src.ocCatalog?.models.length ?? 0) > 0,
    'omp-catalog': () => (src.ompCatalog?.models.length ?? 0) > 0,
    'dsh-catalog': () => (src.dshCatalog?.models.length ?? 0) > 0,
    'pi-probe': () => src.piModels.length > 0,
    'antigravity-probe': () => src.antigravityModels.length > 0,
  };
  return knownBySource[source]();
}

/** 指定引擎+模型是否命中当前已加载目录（区分「目录内明确无思考档」与「目录外/已隐藏幽灵模型」）。 */
export function engineModelKnown(engine: EngineId, modelId: string, src: EngineModelSource): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels } = src;
  const source = engineManifest(engine)?.modelCatalogSource;
  if (!source) return false;
  const knownBySource: Record<EngineModelCatalogSource, () => boolean> = {
    'claude-aliases': () => true,
    'codex-config': () => Boolean(snap?.codex.catalogModels?.some((m) => m.slug === trimmed)),
    'kimi-catalog': () => Boolean((snap?.kimi.providers ?? []).some((p) => p.models.some((m) => m.alias === trimmed))),
    'opencode-catalog': () => Boolean(ocCatalog?.models.some((m) => m.slug === trimmed)),
    'omp-catalog': () => Boolean(ompCatalog?.models.some((m) => m.slug === trimmed)),
    'dsh-catalog': () => Boolean(dshCatalog?.models.some((m) => m.slug === trimmed)),
    'pi-probe': () => piModels.some((m) => m.slug === trimmed),
    'antigravity-probe': () => {
      const canonical = antigravityCanonicalModelId(trimmed, antigravityModels.map((m) => m.slug));
      return antigravityModels.some((m) => m.slug === canonical);
    },
  };
  return knownBySource[source]();
}
