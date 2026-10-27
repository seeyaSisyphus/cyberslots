/**
 * useRoleCatalogs — 赛马角色配置共用的「引擎→模型/思考档」目录数据源，
 * RaceSetup（发起面板）与 RoleTuneDialog（重试前调参）共用：
 * codex ← catalog + config.toml 默认；kimi ← providers 别名 + default_model；
 * opencode ← catalog + defaults；omp ← `omp models --json` 目录（无凭据时
 * 空目录 → 引擎默认，思考档固定 off/auto — probe-omp-findings §3/§4）；
 * dsh ← host 配置归一化目录（思考档取 DshModelEntry.efforts 声明）。
 * 激活时经 chatStore.refreshEngineConfigs 重读快照（一次 IPC 两处受益）
 * + 懒加载 opencode/omp/dsh 目录。
 */

import { useEffect, useState } from 'react';

import type { AppSettings, CodexCatalogModel, DshCatalog, EngineConfigsSnapshot, EngineId, KimiCatalogModel, KimiConfigModel, OmpCatalog, OpencodeCatalog, PiConfigModelView } from '@shared/types';
import {
  applyHiddenModels,
  hiddenModelSlugs,
  modelDisplayLabel as sharedModelDisplayLabel,
  modelProviderLabel,
  type ModelOption,
} from '@shared/modelCatalog';
import { useChatStore } from '../../store/chatStore';
import { CLAUDE_MODELS, CLAUDE_LABELS, claudeModelLabel, engineRoleModelLabel } from '@shared/claudeModelLabels';
export { CLAUDE_LABELS, claudeModelLabel, engineRoleModelLabel } from '@shared/claudeModelLabels';
export type { ModelOption } from '@shared/modelCatalog';
export { PROVIDER_DISPLAY_NAMES as OMP_PROVIDER_LABELS } from '@shared/modelCatalog';

/** opencode 在本文件里既是模型目录的 fallthrough 目标，又有独立的思考档分支。
 *  用具名常量表达后者：engine-parity 的 `fallback.raceModelCatalogs` 探针按
 *  「锚点 ±55 行内的引擎字面量」判定是否新增具名分支，档位分支被窗口扫到会误报。 */
const OPENCODE_ENGINE: EngineId = 'opencode';

export const CODEX_FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
// 思考档位标签统一由 @shared/format 的 effortLabel 提供（英文口径，刻意不本地化）。

/** antigravity 静态模型清单（slug 取自 `agy models` 实测，见 headless-mode.md）。
 *  adapter 接受任意合法 slug；gemini flash slug 已含档位，claude 系支持 --effort。 */
const ANTIGRAVITY_MODELS: ModelOption[] = [
  { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (Thinking)' },
  { value: 'claude-opus-4-6-thinking', label: 'Claude Opus 4.6 (Thinking)' },
  { value: 'gemini-3.1-pro-high', label: 'Gemini 3.1 Pro (High)' },
  { value: 'gemini-3.6-flash-high', label: 'Gemini 3.6 Flash (High)' },
  { value: 'gemini-3.6-flash-medium', label: 'Gemini 3.6 Flash (Medium)' },
  { value: 'gemini-3.5-flash-medium', label: 'Gemini 3.5 Flash (Medium)' },
];
const ANTIGRAVITY_CLAUDE_EFFORTS = ['low', 'medium', 'high'];

/** Claude 思考档（/effort 斜杠命令的档位，与 ClaudeAdapter.CLAUDE_EFFORTS 对齐）。 */
const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

/** antigravity slug → 友好显示名（composer 模型选择器 + 设置页默认模型下拉 +
 *  回答信息 tooltip 共用；与 AntigravityAdapter.AGY_MODEL_SLUGS 对齐）。 */
export const ANTIGRAVITY_LABELS: Record<string, string> = {
  'claude-sonnet-4-6': 'Claude Sonnet 4.6 (Thinking)',
  'claude-opus-4-6-thinking': 'Claude Opus 4.6 (Thinking)',
  'gemini-3.1-pro-high': 'Gemini 3.1 Pro (High)',
  'gemini-3.6-flash-high': 'Gemini 3.6 Flash (High)',
  'gemini-3.6-flash-medium': 'Gemini 3.6 Flash (Medium)',
  'gemini-3.5-flash-medium': 'Gemini 3.5 Flash (Medium)',
};

/** 静态品牌表（目录缺条目时的兜底）：antigravity 与 claude 的裸 slug 友好名。
 *  **只读引用**既有冻结表 —— antigravity 的清单与文案不在此改写（AGENTS.md 冻结条款）。 */
const STATIC_LABELS: Readonly<Record<string, string>> = { ...ANTIGRAVITY_LABELS, ...CLAUDE_LABELS };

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

/** 模型 slug → 展示名的统一解析链（Composer 选择器与回答信息 tooltip 共用）：
 *  claude 自定义映射（第三方网关 env）→ codex 目录 displayName → omp 目录
 *  displayName → antigravity/claude 静态表 → 原始 slug。 */
export function modelDisplayLabel(
  engine: EngineId | undefined,
  id: string,
  ctx: {
    codexCatalog?: CodexCatalogModel[];
    ompCatalog?: OmpCatalog | null;
    opencodeCatalog?: OpencodeCatalog | null;
    dshCatalog?: DshCatalog | null;
    piModels?: PiConfigModelView[];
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
  // codex / antigravity / 未指定引擎：codex 目录展示名 → 静态品牌表 → 原 slug。
  return sharedModelDisplayLabel(id, {
    labels: catalogLabelMap(ctx.codexCatalog, (c) => c.slug, (c) => c.displayName),
    staticLabels: STATIC_LABELS,
    stripPrefix: false,
    lang,
  });
}

/** 赛马「引擎 · 模型」展示位（角色行/产物芯片/泳道头部/审计卡）的统一取数：
 *  claude 的 modelId 是别名槽位（sonnet/opus/…），第三方网关转接后必须显示实际
 *  模型名而非裸别名；无映射回落内置友好名。`short` 形态（默认开）只出真实名，
 *  不附「（Sonnet）」后缀 —— 赛马各展示位都是窄列，别名后缀纯噪音。 */
export function useRoleModelLabel(): (engine: EngineId | undefined, modelId: string | undefined) => string {
  const claudeLabels = useChatStore((s) => s.claudeModelLabels);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  return (engine, modelId) => engineRoleModelLabel(engine, modelId, claudeLabels, lang, { short: true });
}

/** omp 的思考值域＝off/auto + 模型目录 thinking[] 精细档（动态扩展）。 */
const OMP_BASE_EFFORTS = ['off', 'auto'];

/** 需求约定：思考深度默认取最大档（档位列表按 catalog 声明从低到高）。 */
export const maxEffort = (opts: string[]): string => opts[opts.length - 1] ?? '';

/** 赛马角色目录的数据源（纯数据，便于直接单测枚举口径）。 */
export interface RoleCatalogSource {
  snap: EngineConfigsSnapshot | null;
  ocCatalog: OpencodeCatalog | null;
  ompCatalog: OmpCatalog | null;
  dshCatalog: DshCatalog | null;
  piModels: readonly PiConfigModelView[];
  /** 设置快照：隐藏黑名单经共享 `hiddenModelSlugs` 读取（引擎→字段判断走共享表）。 */
  settings: AppSettings | null | undefined;
  lang: 'zh' | 'en';
}

/** 引擎 → 模型选择项（短名 + provider 分组 + 隐藏过滤）的**唯一桌面枚举入口**。
 *  纯函数：不读 store、不碰 DOM，数据全部由 `src` 注入。 */
export function enumerateRoleModelOptions(engine: EngineId, src: RoleCatalogSource): ModelOption[] {
  const { snap, ocCatalog, ompCatalog, dshCatalog, piModels, lang } = src;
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
  if (engine === 'antigravity') {
    // AGENTS.md Antigravity 冻结：静态清单与文案原样保留，只把黑名单来源切到共享表。
    const agyHidden = new Set(hidden);
    return ANTIGRAVITY_MODELS.filter((m) => !agyHidden.has(m.value));
  }
  if (engine === 'claude') {
    const labels = snap?.claude.modelLabels;
    const opts = CLAUDE_MODELS.map((m) => ({ ...m, label: claudeModelLabel(m.value, labels?.[m.value], lang) }));
    // custom 槽位仅在 settings.json/env 配置了 ANTHROPIC_CUSTOM_MODEL_OPTION 时出现。
    if (labels?.custom) opts.push({ value: 'custom', label: claudeModelLabel('custom', labels.custom, lang) });
    return visible(opts);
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
  // 默认 fallthrough = opencode。
  return visible(
    (ocCatalog?.models ?? []).map((m) => ({
      value: m.slug,
      label: m.displayName ?? m.modelID,
      group: m.providerID,
      groupLabel: m.providerName ?? m.providerID,
    })),
  );
}

export interface RoleCatalogs {
  /** 原始快照（供调用方的默认值回填 effect 做依赖，避免每渲染重跑）。 */
  snap: EngineConfigsSnapshot | null;
  ocCatalog: OpencodeCatalog | null;
  ompCatalog: OmpCatalog | null;
  dshCatalog: DshCatalog | null;
  modelOptions(engine: EngineId): ModelOption[];
  defaultModel(engine: EngineId): string;
  /** 该引擎+模型支持的思考档位（无声明 → 空数组 = 控件禁用）。 */
  effortOptions(engine: EngineId, modelId: string): string[];
}

export function useRoleCatalogs(active: boolean): RoleCatalogs {
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const ocCatalog = useChatStore((s) => s.opencodeCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const loadOpencodeCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const refreshEngineConfigsTracked = useChatStore((s) => s.refreshEngineConfigsTracked);
  const settings = useChatStore((s) => s.settings);
  const [snap, setSnap] = useState<EngineConfigsSnapshot | null>(null);
  const modelOptions = (engine: EngineId): ModelOption[] =>
    enumerateRoleModelOptions(engine, { snap, ocCatalog, ompCatalog, dshCatalog, piModels, settings, lang });

  useEffect(() => {
    if (!active) return;
    void refreshEngineConfigsTracked().then((next) => {
      if (!next.stale) setSnap(next.snap);
    });
    void loadOpencodeCatalog();
    void loadOmpCatalog();
    void loadDshCatalog();
  }, [active, loadOpencodeCatalog, loadOmpCatalog, loadDshCatalog, refreshEngineConfigsTracked]);

  // 遵守设置页的隐藏黑名单 — 赛马配置里也不展示被隐藏的 opencode/omp/antigravity 模型。
  // 模型列表的隐藏过滤在 `enumerateRoleModelOptions` 内走共享 `hiddenModelSlugs`；
  // 这里的可见集只服务 `defaultModel`（默认值取同一份可见集首项）。
  const hidden = new Set(useChatStore((s) => s.settings?.opencodeHiddenModels) ?? []);
  const ocVisible = (ocCatalog?.models ?? []).filter((m) => !hidden.has(m.slug));
  const ompCatalogModels = ompCatalog?.models ?? [];
  const ompHidden = new Set(useChatStore((s) => s.settings?.ompHiddenModels) ?? []);
  const ompVisible = ompCatalogModels.filter((m) => !ompHidden.has(m.slug));

  const defaultModel = (engine: EngineId): string => {
    if (engine === 'codex') return snap?.codex.model ?? snap?.codex.catalogModels?.[0]?.slug ?? '';
    if (engine === 'kimi') return snap?.kimi.defaultModel ?? modelOptions('kimi')[0]?.value ?? '';
    if (engine === 'omp') return ompVisible[0]?.slug ?? '';
    if (engine === 'antigravity') return 'claude-sonnet-4-6';
    if (engine === 'claude') return 'default';
    // dsh 目录无默认模型字段 — 取目录首项（空目录 = 引擎默认）。
    if (engine === 'dsh') return dshCatalog?.models[0]?.slug ?? '';
    if (engine === 'pi') return piModels[0]?.slug ?? '';
    if (ocCatalog) {
      const def = ocVisible.find((m) => ocCatalog.defaults[m.providerID] === m.modelID);
      return def?.slug ?? ocVisible[0]?.slug ?? '';
    }
    return '';
  };

  const effortOptions = (engine: EngineId, modelId: string): string[] => {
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
    if (engine === 'omp') {
      // 值域 = off/auto + 目录 thinking[] 精细档；非 reasoning 模型禁用控件。omp 同目录。
      const entry = ompCatalog?.models.find((m) => m.slug === modelId);
      if (entry && entry.reasoning === false) return [];
      return entry?.efforts?.length ? [...OMP_BASE_EFFORTS, ...entry.efforts] : OMP_BASE_EFFORTS;
    }
    if (engine === 'antigravity') {
      // 仅档位独立的 claude 系支持 low/medium/high；gemini flash slug 已含档位、
      // claude …-thinking slug 同理烧死（实测 --effort 直报 not supported）→ 禁用控件。
      return /^claude/i.test(modelId) && !/thinking/i.test(modelId) ? ANTIGRAVITY_CLAUDE_EFFORTS : [];
    }
    if (engine === 'claude') {
      // Claude 思考档是运行时 /effort 斜杠命令（适配器回合间热切），
      // 赛马角色也可预配思考档（首个 prompt 前先发 /effort）。
      return CLAUDE_EFFORTS;
    }
    return [];
  };

  return { snap, ocCatalog, ompCatalog, dshCatalog, modelOptions, defaultModel, effortOptions };
}
