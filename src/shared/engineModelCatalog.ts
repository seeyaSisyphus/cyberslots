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
 *  放在文件顶部：engineParity 的 `regex-window` 探针窗口会扫到这里的 `'opencode'`
 *  字面量，矩阵据此把 opencode 登记为 registered —— **不得**为了躲探针把它藏到
 *  窗口外（那是规避门禁，契约 205）。末尾 `return []` 才是未知引擎兜底，
 *  不再像旧实现那样把 opencode 目录当 fallthrough 目标。 */
const OPENCODE_ENGINE: EngineId = 'opencode';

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
 *  **不得**改用 `actualModels` 的实际 id 作 value：CLI 的 `--model` 收的是别名，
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
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, qoderModels, lang } = src;
  const hidden = hiddenModelSlugs(src.settings, engine);
  const visible = (options: ModelOption[]): ModelOption[] => [...applyHiddenModels(options, hidden)];

  if (engine === 'codex') {
    return visible((snap?.codex.catalogModels ?? []).map((m) => ({ value: m.slug, label: m.displayName ?? m.slug })));
  }
  if (engine === 'kimi') {
    // provider 只认 config.toml 的 `[providers.<id>]` 归属；同一别名多处声明时取首个
    // （与旧实现的 `Set` 去重 + 首次出现序一致）。无 provider 表 → 不分组。
    const providers = snap?.kimi.providers ?? [];
    const providerOf = new Map<string, string>();
    for (const p of providers) {
      for (const m of p.models) if (!providerOf.has(m.alias)) providerOf.set(m.alias, p.id);
    }
    const seen = new Set<string>();
    const out: ModelOption[] = [];
    for (const p of providers) {
      for (const m of p.models) {
        if (seen.has(m.alias)) continue;
        seen.add(m.alias);
        const group = providerOf.get(m.alias);
        out.push({
          value: m.alias,
          label: m.alias,
          ...(group ? { group, groupLabel: modelProviderLabel(group) } : {}),
        });
      }
    }
    return visible(out);
  }
  if (engine === 'omp') {
    // **绝不落下方 opencode fallthrough**（那会出别家模型）。黑名单取
    // `ompHiddenModels`，与桌面 Composer、主进程 rpcHandler / remoteService、
    // 手机端同口径。
    return visible(
      (ompCatalog?.models ?? []).map((m) => ({
        value: m.slug,
        label: m.displayName ?? m.modelID,
        group: m.provider,
        groupLabel: modelProviderLabel(m.provider),
      })),
    );
  }
  if (engine === 'claude') {
    return visible(claudeModelOptions(snap?.claude, lang));
  }
  if (engine === 'dsh') {
    return visible(
      (dshCatalog?.models ?? []).map((m) => ({
        value: m.slug,
        label: m.displayName ?? m.model,
        group: m.provider,
        groupLabel: modelProviderLabel(m.provider),
      })),
    );
  }
  if (engine === 'pi') {
    // 目录来自活会话的 get_available_models（主进程缓存投影）。
    return visible(
      piModels.map((m) => ({
        value: m.slug,
        label: m.displayName ?? m.modelID,
        group: m.provider,
        groupLabel: modelProviderLabel(m.provider),
      })),
    );
  }
  if (engine === 'qoder') {
    // 目录来自主进程一次性 ACP 探针（session/new + 逐模型 reasoning_effort）。
    return visible(
      qoderModels.map((m) => ({
        value: m.slug,
        label: m.displayName ?? m.slug,
      })),
    );
  }
  if (engine === OPENCODE_ENGINE) {
    return visible(
      (ocCatalog?.models ?? []).map((m) => ({
        value: m.slug,
        label: m.displayName ?? m.modelID,
        group: m.providerID,
        groupLabel: m.providerName ?? m.providerID,
      })),
    );
  }
  // 未知引擎（含已退役但漏归一的旧数据）不落别家目录：返回空集，让 UI 明确无候选。
  return [];
}

/** 引擎的默认模型（新会话/角色未显式指定时）。
 *
 *  codex/kimi 取引擎配置默认；omp/opencode 取**同一份可见集**首项（黑名单过滤后，
 *  否则「隐藏了目录首项却默认到它」是静默错值）；dsh/pi 目录无默认字段 → 首项；
 *  claude 的默认槽位恒为 `default`（跟随登录/`ANTHROPIC_MODEL`）。 */
export function engineModelDefault(engine: EngineId, src: EngineModelSource): string {
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, qoderModels } = src;
  if (engine === 'codex') return snap?.codex.model ?? snap?.codex.catalogModels?.[0]?.slug ?? '';
  if (engine === 'kimi') return snap?.kimi.defaultModel ?? enumerateEngineModelOptions('kimi', src)[0]?.value ?? '';
  if (engine === 'omp') {
    const hidden = new Set(hiddenModelSlugs(src.settings, 'omp'));
    return (ompCatalog?.models ?? []).find((m) => !hidden.has(m.slug))?.slug ?? '';
  }
  if (engine === 'claude') return 'default';
  // dsh 目录无默认模型字段 — 取目录首项（空目录 = 引擎默认）。
  if (engine === 'dsh') return dshCatalog?.models[0]?.slug ?? '';
  if (engine === 'pi') return piModels[0]?.slug ?? '';
  if (engine === 'qoder') return qoderModels[0]?.slug ?? '';
  if (engine === OPENCODE_ENGINE && ocCatalog) {
    const hidden = new Set(hiddenModelSlugs(src.settings, 'opencode'));
    const visible = ocCatalog.models.filter((m) => !hidden.has(m.slug));
    const def = visible.find((m) => ocCatalog.defaults[m.providerID] === m.modelID);
    return def?.slug ?? visible[0]?.slug ?? '';
  }
  // 未知引擎不落别家目录（与 `enumerateEngineModelOptions` 的末尾 return [] 同口径）：
  // 旧实现让 opencode 分支做 fallthrough，`defaultModel('antigravity')` 会返回
  // opencode 目录首项 —— 与「未知引擎无候选」自相矛盾。
  return '';
}

/** 该引擎 + 模型支持的思考档位（无声明 → 空数组 = 控件禁用）。
 *  值域来自各引擎目录/配置的声明；codex/omp/claude 有引擎级兜底。 */
export function engineModelEfforts(engine: EngineId, modelId: string, src: EngineModelSource): string[] {
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, qoderModels } = src;
  if (engine === 'codex') {
    const entry = snap?.codex.catalogModels?.find((m) => m.slug === modelId);
    return entry?.efforts?.length ? entry.efforts : CODEX_FALLBACK_EFFORTS;
  }
  if (engine === 'kimi') {
    // 值域来自 config.toml 的 support_efforts 声明（off + 档位，
    // always_thinking 模型无 off）；无声明的模型禁用控件。
    const entry = (snap?.kimi.providers ?? []).flatMap((p) => p.models).find((m) => m.alias === modelId);
    return entry?.efforts?.length && entry.efforts.length >= 2 ? entry.efforts : [];
  }
  if (engine === OPENCODE_ENGINE) {
    return ocCatalog?.models.find((m) => m.slug === modelId)?.efforts ?? [];
  }
  if (engine === 'dsh') {
    // 值域来自 DshModelEntry.efforts 声明（DeepSeek adapter：off/low/high/max）；
    // 无声明的模型禁用控件。
    return dshCatalog?.models.find((m) => m.slug === modelId)?.efforts ?? [];
  }
  if (engine === 'pi') {
    // 值域来自活会话目录投影（已按 thinkingLevelMap 过滤；非 reasoning 只有 off）。
    return piModels.find((m) => m.slug === modelId)?.efforts ?? [];
  }
  if (engine === 'qoder') {
    // qoder 的 reasoning_effort 是模型级动态配置项（ACP 目录逐模型声明）。
    return qoderModels.find((m) => m.slug === modelId)?.efforts ?? [];
  }
  if (engine === 'omp') {
    // 值域 = off/auto + 目录 thinking[] 精细档；非 reasoning 模型禁用控件。omp 同目录。
    const entry = ompCatalog?.models.find((m) => m.slug === modelId);
    if (entry && entry.reasoning === false) return [];
    return entry?.efforts?.length ? [...OMP_BASE_EFFORTS, ...entry.efforts] : OMP_BASE_EFFORTS;
  }
  if (engine === 'claude') {
    // Claude 思考档是运行时 /effort 斜杠命令（适配器回合间热切），
    // 赛马角色也可预配思考档（首个 prompt 前先发 /effort）。
    return CLAUDE_EFFORTS;
  }
  return [];
}

/** 未选具体模型（跟随引擎默认）时的引擎级兜底档位 —— 桌面 `engineModelEfforts`
 *  与主进程手机目录的 `defaultEfforts` 同口径：codex/omp/claude 有引擎级兜底；
 *  kimi/opencode/dsh 必须由所选模型的声明决定（无声明 = 控件禁用）；pi 的档位
 *  值域是模型相关的且目录只在活会话启动后可得 —— 未就绪时返回空（手机端隐藏
 *  选择器/「跟随引擎」），不展示模型未必支持的七档超集。 */
export function engineDefaultEfforts(engine: EngineId): string[] {
  if (engine === 'pi') return [];
  // qoder 的 ACP 没有 thought_level 选择器（实测只有 mode/model）→ 无档位面，
  // 不列静态表（落到末尾 return []；与 parity 矩阵的 waived 口径一致）。
  if (engine === 'codex') return CODEX_FALLBACK_EFFORTS;
  if (engine === 'claude') return CLAUDE_EFFORTS;
  if (engine === 'omp') return OMP_BASE_EFFORTS;
  return [];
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
  // 各引擎只查自己的目录（同 slug 时不得被 codex 目录抢先命中），目录缺条目时的
  // 去前缀 / 静态表回落由共享 `modelDisplayLabel` 的回落链统一执行。
  if (engine === 'claude') {
    return sharedModelDisplayLabel(id, { claudeAliases: ctx.claudeLabels ?? {}, lang }, opts);
  }
  if (engine === 'omp') {
    return sharedModelDisplayLabel(id, {
      labels: catalogLabelMap(ctx.ompCatalog?.models, (m) => m.slug, (m) => m.displayName),
      lang,
    });
  }
  if (engine === OPENCODE_ENGINE) {
    return sharedModelDisplayLabel(id, {
      labels: catalogLabelMap(ctx.opencodeCatalog?.models, (m) => m.slug, (m) => m.displayName),
      lang,
    });
  }
  if (engine === 'dsh') {
    return sharedModelDisplayLabel(id, {
      labels: catalogLabelMap(ctx.dshCatalog?.models, (m) => m.slug, (m) => m.displayName),
      lang,
    });
  }
  if (engine === 'pi') {
    return sharedModelDisplayLabel(id, {
      labels: catalogLabelMap(ctx.piModels, (m) => m.slug, (m) => m.displayName),
      lang,
    });
  }
  if (engine === 'qoder') {
    return sharedModelDisplayLabel(id, {
      labels: catalogLabelMap(ctx.qoderModels, (m) => m.slug, (m) => m.displayName),
      lang,
    });
  }
  if (engine === 'kimi') {
    // 目录 `display_name` 的语义是 `displayName ?? name ?? id`（引擎 catalog.ts 核实）：
    // 它是**用户自己写的名**，直接用最准（`kimi/k3` → config `display_name = "K3"`）。
    // 唯一要挡的是**回落态**：用户没写 display_name 时引擎回落到上游模型 id
    // （`Kimi K3` → `kimi-k3-1`）—— 此时别名才是用户选定的名字。
    // 不做去 provider 前缀：kimi 的 `kimi/k3` 是真实模型键，去前缀会与别名撞名。
    return sharedModelDisplayLabel(id, {
      labels: catalogLabelMap(ctx.kimiCatalog, (m) => m.model, (m) => m.displayName),
      aliasGuard: kimiAliasGuard(ctx.kimiModels),
      stripPrefix: false,
      lang,
    });
  }
  // codex / 未指定引擎：codex 目录展示名 → 静态品牌表 → 原 slug。
  return sharedModelDisplayLabel(id, {
    labels: catalogLabelMap(ctx.codexCatalog, (c) => c.slug, (c) => c.displayName),
    staticLabels: STATIC_LABELS,
    stripPrefix: false,
    lang,
  });
}

/** 需求约定：思考深度默认取最大档（档位列表按 catalog 声明从低到高）。 */
export const maxEffort = (opts: string[]): string => opts[opts.length - 1] ?? '';
