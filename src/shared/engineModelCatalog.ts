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
  type QoderCatalogModelView,
} from './types';
import {
  applyHiddenModels,
  hiddenModelSlugs,
  modelDisplayLabel as sharedModelDisplayLabel,
  modelProviderLabel,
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
  qoderModels: readonly QoderCatalogModelView[];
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
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels, qoderModels, lang } = src;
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
    'qoder-probe': () => visible(qoderModels.map((m) => ({ value: m.slug, label: m.displayName ?? m.slug }))),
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
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels, qoderModels } = src;
  const source = engineManifest(engine)?.modelCatalogSource;
  if (!source) return '';
  const defaults: Record<EngineModelCatalogSource, () => string> = {
    'codex-config': () => snap?.codex.model ?? snap?.codex.catalogModels?.[0]?.slug ?? '',
    'kimi-catalog': () => snap?.kimi.defaultModel ?? enumerateEngineModelOptions(engine, src)[0]?.value ?? '',
    'omp-catalog': () => {
      const hidden = new Set(hiddenModelSlugs(src.settings, engine));
      return (ompCatalog?.models ?? []).find((m) => !hidden.has(m.slug))?.slug ?? '';
    },
    'claude-aliases': () => 'default',
    'dsh-catalog': () => dshCatalog?.models[0]?.slug ?? '',
    'pi-probe': () => piModels[0]?.slug ?? '',
    'antigravity-probe': () => antigravityModels[0]?.slug ?? '',
    'qoder-probe': () => qoderModels[0]?.slug ?? '',
    'opencode-catalog': () => {
      if (!ocCatalog) return '';
      const hidden = new Set(hiddenModelSlugs(src.settings, engine));
      const visible = ocCatalog.models.filter((m) => !hidden.has(m.slug));
      const def = visible.find((m) => ocCatalog.defaults[m.providerID] === m.modelID);
      return def?.slug ?? visible[0]?.slug ?? '';
    },
  };
  return defaults[source]();
}

export function engineModelEfforts(engine: EngineId, modelId: string, src: EngineModelSource): string[] {
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels, qoderModels } = src;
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
    'qoder-probe': () => qoderModels.find((m) => m.slug === modelId)?.efforts,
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
    qoderModels?: QoderCatalogModelView[];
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
    'qoder-probe': () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.qoderModels, (m) => m.slug, (m) => m.displayName),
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

export const maxEffort = (opts: string[]): string => opts[opts.length - 1] ?? '';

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
  'qoder-probe': catalogThinkingRule(1, false),
  'claude-aliases': () => ({ efforts: CLAUDE_EFFORTS, defaultEffort: 'max' }),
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
