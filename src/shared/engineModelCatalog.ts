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

/** opencode 的具名常量（枚举 / 档位 / 展示名三处共用）。
 *
 *  opencode 与其他引擎同列 readers 表；未知引擎返回 []，不落 opencode 目录。 */
const OPENCODE_ENGINE = 'opencode' as const;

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

  const readers: Record<EngineId, () => ModelOption[]> = {
    codex: () => visible((snap?.codex.catalogModels ?? []).map((m) => ({ value: m.slug, label: m.displayName ?? m.slug }))),
    kimi: () => {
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
    omp: () => visible((ompCatalog?.models ?? []).map((m) => ({
      value: m.slug,
      label: m.displayName ?? m.modelID,
      group: m.provider,
      groupLabel: modelProviderLabel(m.provider),
    }))),
    claude: () => visible(claudeModelOptions(snap?.claude, lang)),
    dsh: () => visible((dshCatalog?.models ?? []).map((m) => ({
      value: m.slug,
      label: m.displayName ?? m.model,
      group: m.provider,
      groupLabel: modelProviderLabel(m.provider),
    }))),
    pi: () => visible(piModels.map((m) => ({
      value: m.slug,
      label: m.displayName ?? m.modelID,
      group: m.provider,
      groupLabel: modelProviderLabel(m.provider),
    }))),
    antigravity: () => visible(antigravityModels.map((m) => ({ value: m.slug, label: m.displayName ?? m.slug }))),
    qoder: () => visible(qoderModels.map((m) => ({ value: m.slug, label: m.displayName ?? m.slug }))),
    opencode: () => visible((ocCatalog?.models ?? []).map((m) => ({
      value: m.slug,
      label: m.displayName ?? m.modelID,
      group: m.providerID,
      groupLabel: m.providerName ?? m.providerID,
    }))),
  };
  return readers[engine]?.() ?? [];
}

/** 引擎的默认模型（新会话/角色未显式指定时）。
 *
 *  codex/kimi 取引擎配置默认；omp/opencode 取**同一份可见集**首项（黑名单过滤后，
 *  否则「隐藏了目录首项却默认到它」是静默错值）；dsh/pi 目录无默认字段 → 首项；
 *  claude 的默认槽位恒为 `default`（跟随登录/`ANTHROPIC_MODEL`）。 */
export function engineModelDefault(engine: EngineId, src: EngineModelSource): string {
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels, qoderModels } = src;
  const defaults: Record<EngineId, () => string> = {
    codex: () => snap?.codex.model ?? snap?.codex.catalogModels?.[0]?.slug ?? '',
    kimi: () => snap?.kimi.defaultModel ?? enumerateEngineModelOptions('kimi', src)[0]?.value ?? '',
    omp: () => {
      const hidden = new Set(hiddenModelSlugs(src.settings, 'omp'));
      return (ompCatalog?.models ?? []).find((m) => !hidden.has(m.slug))?.slug ?? '';
    },
    claude: () => 'default',
    dsh: () => dshCatalog?.models[0]?.slug ?? '',
    pi: () => piModels[0]?.slug ?? '',
    antigravity: () => antigravityModels[0]?.slug ?? '',
    qoder: () => qoderModels[0]?.slug ?? '',
    opencode: () => {
      if (!ocCatalog) return '';
      const hidden = new Set(hiddenModelSlugs(src.settings, OPENCODE_ENGINE));
      const visible = ocCatalog.models.filter((m) => !hidden.has(m.slug));
      const def = visible.find((m) => ocCatalog.defaults[m.providerID] === m.modelID);
      return def?.slug ?? visible[0]?.slug ?? '';
    },
  };
  return defaults[engine]?.() ?? '';
}

/** 该引擎 + 模型支持的思考档位（无声明 → 空数组 = 控件禁用）。
 *  值域来自各引擎目录/配置的声明；codex/omp/claude 有引擎级兜底。 */
export function engineModelEfforts(engine: EngineId, modelId: string, src: EngineModelSource): string[] {
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, antigravityModels, qoderModels } = src;
  const readers: Record<EngineId, () => string[] | undefined> = {
    codex: () => {
      const entry = snap?.codex.catalogModels?.find((m) => m.slug === modelId);
      return entry?.efforts?.length ? entry.efforts : CODEX_FALLBACK_EFFORTS;
    },
    kimi: () => {
      // 值域来自 config.toml 的 support_efforts 声明（off + 档位，
      // always_thinking 模型无 off）；无声明的模型禁用控件。
      const entry = (snap?.kimi.providers ?? []).flatMap((p) => p.models).find((m) => m.alias === modelId);
      return entry?.efforts?.length && entry.efforts.length >= 2 ? entry.efforts : [];
    },
    opencode: () => ocCatalog?.models.find((m) => m.slug === modelId)?.efforts,
    dsh: () => dshCatalog?.models.find((m) => m.slug === modelId)?.efforts,
    pi: () => piModels.find((m) => m.slug === modelId)?.efforts,
    antigravity: () => {
      const canonical = antigravityCanonicalModelId(modelId, antigravityModels.map((m) => m.slug));
      return antigravityModels.find((m) => m.slug === canonical)?.efforts;
    },
    qoder: () => qoderModels.find((m) => m.slug === modelId)?.efforts,
    omp: () => {
      // 值域 = off/auto + 目录 thinking[] 精细档；非 reasoning 模型禁用控件。omp 同目录。
      const entry = ompCatalog?.models.find((m) => m.slug === modelId);
      if (entry && entry.reasoning === false) return [];
      return entry?.efforts?.length ? [...OMP_BASE_EFFORTS, ...entry.efforts] : OMP_BASE_EFFORTS;
    },
    claude: () => CLAUDE_EFFORTS,
  };
  return readers[engine]?.() ?? [];
}

const DEFAULT_EFFORTS_BY_ENGINE: Record<EngineId, string[]> = {
  codex: CODEX_FALLBACK_EFFORTS,
  claude: CLAUDE_EFFORTS,
  omp: OMP_BASE_EFFORTS,
  kimi: [],
  opencode: [],
  dsh: [],
  pi: [],
  antigravity: [],
  qoder: [],
};

/** 未选具体模型（跟随引擎默认）时的引擎级兜底档位 —— 桌面 `engineModelEfforts`
 *  与主进程手机目录的 `defaultEfforts` 同口径：codex/omp/claude 有引擎级兜底；
 *  kimi/opencode/dsh 必须由所选模型的声明决定（无声明 = 控件禁用）；pi 的档位
 *  值域是模型相关的且目录只在活会话启动后可得 —— 未就绪时返回空（手机端隐藏
 *  选择器/「跟随引擎」），不展示模型未必支持的七档超集。 */
export function engineDefaultEfforts(engine: EngineId): string[] {
  return DEFAULT_EFFORTS_BY_ENGINE[engine] ?? [];
}

/** 模型 slug → 展示名的统一解析链（Composer 选择器与回答信息 tooltip 共用）：
 *  claude 自定义映射（第三方网关 env）→ codex 目录 displayName → omp 目录
 *  displayName → claude 静态表 → 原始 slug。 */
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
    /** config.toml 的用户别名表（`[models.X]`）—— 别名即用户选定的展示名，见下。 */
    kimiModels?: KimiConfigModel[];
    claudeLabels?: Record<string, string> | null;
    lang: 'zh' | 'en';
    /** 紧凑位（输入框触发胶囊）：claude 网关映射只显示自定义名，省略「（别名）」。 */
    short?: boolean;
  },
): string {
  if (!id) return '';
  const lang = ctx.lang;
  const opts = ctx.short ? { short: true } : undefined;
  const readers: Record<EngineId, () => string> = {
    claude: () => sharedModelDisplayLabel(id, { claudeAliases: ctx.claudeLabels ?? {}, lang }, opts),
    omp: () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.ompCatalog?.models, (m) => m.slug, (m) => m.displayName),
        lang,
      }),
    opencode: () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.opencodeCatalog?.models, (m) => m.slug, (m) => m.displayName),
        lang,
      }),
    dsh: () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.dshCatalog?.models, (m) => m.slug, (m) => m.displayName),
        lang,
      }),
    pi: () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.piModels, (m) => m.slug, (m) => m.displayName),
        lang,
      }),
    antigravity: () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.antigravityModels, (m) => m.slug, (m) => m.displayName),
        lang,
      }),
    qoder: () =>
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.qoderModels, (m) => m.slug, (m) => m.displayName),
        lang,
      }),
    kimi: () =>
      // 目录 `display_name` 的语义是 `displayName ?? name ?? id`（引擎 catalog.ts 核实）：
      // 它是**用户自己写的名**，直接用最准（`kimi/k3` → config `display_name = "K3"`）。
      // 唯一要挡的是**回落态**：用户没写 display_name 时引擎回落到上游模型 id
      // （`Kimi K3` → `kimi-k3-1`）—— 此时别名才是用户选定的名字。
      // 不做去 provider 前缀：kimi 的 `kimi/k3` 是真实模型键，去前缀会与别名撞名。
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.kimiCatalog, (m) => m.model, (m) => m.displayName),
        aliasGuard: kimiAliasGuard(ctx.kimiModels),
        stripPrefix: false,
        lang,
      }),
    codex: () =>
      // codex / 未指定引擎：codex 目录展示名 → 静态品牌表 → 原 slug。
      sharedModelDisplayLabel(id, {
        labels: catalogLabelMap(ctx.codexCatalog, (c) => c.slug, (c) => c.displayName),
        staticLabels: STATIC_LABELS,
        stripPrefix: false,
        lang,
      }),
  };
  return ((engine ? readers[engine] : undefined) ?? readers.codex)();
}

/** 需求约定：思考深度默认取最大档（档位列表按 catalog 声明从低到高）。 */
export const maxEffort = (opts: string[]): string => opts[opts.length - 1] ?? '';

const ENGINE_CANONICALIZES_MODEL_ID: Record<EngineId, boolean> = {
  antigravity: true,
  codex: false,
  kimi: false,
  opencode: false,
  claude: false,
  dsh: false,
  omp: false,
  pi: false,
  qoder: false,
};

/** 归一引擎历史 modelId（如 Antigravity 旧会话带深度后缀 `…-high` 时折回 canonical 基名）。 */
export function canonicalizeEngineModelId(
  engine: EngineId,
  id: string,
  list: readonly string[],
): string {
  return ENGINE_CANONICALIZES_MODEL_ID[engine] ? antigravityCanonicalModelId(id, list) : id;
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

const ENGINE_THINKING_FALLBACKS: Record<
  EngineId,
  (fb: ThinkingFallbackEntry, modelId: string) => { efforts: string[]; defaultEffort?: string } | undefined
> = {
  kimi: catalogThinkingRule(2, true),
  pi: catalogThinkingRule(2, true),
  opencode: catalogThinkingRule(1, false),
  dsh: catalogThinkingRule(1, false),
  antigravity: catalogThinkingRule(1, false),
  qoder: catalogThinkingRule(1, false),
  claude: () => ({ efforts: CLAUDE_EFFORTS, defaultEffort: 'max' }),
  omp: (fb) => {
    // 档位值域来自模型目录 thinking[]；目录未水合时回落基础两档。
    const efforts = fb?.efforts?.length ? fb.efforts : OMP_BASE_EFFORTS;
    return { efforts, defaultEffort: fb?.defaultEffort ?? efforts[efforts.length - 1] };
  },
  codex: (fb) => {
    const efforts = fb?.efforts?.length ? fb.efforts : CODEX_FALLBACK_EFFORTS;
    const candidate = fb?.defaultEffort && efforts.includes(fb.defaultEffort) ? fb.defaultEffort : 'medium';
    const defaultEffort = efforts.includes(candidate) ? candidate : efforts[efforts.length - 1];
    return { efforts, defaultEffort };
  },
};

/** 手机端冷/预启动思考档兜底解析（各引擎口径由 `ENGINE_THINKING_FALLBACKS` 收口）。 */
export function resolveEngineThinkingFallback(
  engine: EngineId,
  fb: ThinkingFallbackEntry,
  modelId: string,
): { efforts: string[]; defaultEffort?: string } | undefined {
  return ENGINE_THINKING_FALLBACKS[engine]?.(fb, modelId);
}

const ENGINE_STRIPS_MODEL_PREFIX: Record<EngineId, boolean> = {
  kimi: false,
  codex: false,
  claude: true,
  opencode: true,
  omp: true,
  dsh: true,
  pi: true,
  antigravity: true,
  qoder: true,
};

/** 展示名缺条目时是否剥除 `provider/` 前缀（kimi/codex 的 `kimi/k3` 是真实模型键，保留原样）。 */
export function engineStripsModelPrefix(engine: string | undefined): boolean {
  if (!engine || !Object.hasOwn(ENGINE_STRIPS_MODEL_PREFIX, engine)) return true;
  return ENGINE_STRIPS_MODEL_PREFIX[engine as EngineId];
}

const OMP_RUNTIME_CATALOG_ENGINES: Record<EngineId, boolean> = {
  omp: true,
  codex: false,
  kimi: false,
  opencode: false,
  claude: false,
  dsh: false,
  pi: false,
  antigravity: false,
  qoder: false,
};

/** 该引擎是否共享 omp 运行时扩展目录（codebuddy 等）自愈重试逻辑。 */
export function engineSharesOmpRuntimeCatalog(engine: string | undefined): boolean {
  return Boolean(
    engine && Object.hasOwn(OMP_RUNTIME_CATALOG_ENGINES, engine) && OMP_RUNTIME_CATALOG_ENGINES[engine as EngineId],
  );
}

const CATALOG_PROVIDER_ENGINES: Record<EngineId, boolean> = {
  kimi: true,
  codex: false,
  claude: false,
  opencode: false,
  omp: false,
  dsh: false,
  pi: false,
  antigravity: false,
  qoder: false,
};

/** model provider 只认运行时目录权威字段的引擎（slug 本身可能含空格/斜杠，不能拆）。 */
export function engineUsesCatalogProvider(engine: string | undefined): boolean {
  return Boolean(
    engine && Object.hasOwn(CATALOG_PROVIDER_ENGINES, engine) && CATALOG_PROVIDER_ENGINES[engine as EngineId],
  );
}

const DSH_CATALOG_ENGINES: Record<EngineId, boolean> = {
  dsh: true,
  codex: false,
  kimi: false,
  opencode: false,
  claude: false,
  omp: false,
  pi: false,
  antigravity: false,
  qoder: false,
};

/** 思考档目录需懒拉取 dsh modelCatalog 的引擎。 */
export function engineUsesDshCatalog(engine: string | undefined): boolean {
  return Boolean(
    engine && Object.hasOwn(DSH_CATALOG_ENGINES, engine) && DSH_CATALOG_ENGINES[engine as EngineId],
  );
}
