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

import type { CodexCatalogModel, DshCatalog, EngineConfigsSnapshot, EngineId, OmpCatalog, OpencodeCatalog } from '@shared/types';
import { useChatStore } from '../../store/chatStore';

export interface ModelOption {
  value: string;
  label: string;
}

export const CODEX_FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
// 思考深度档位刻意不本地化 —— 各处一律英文显示（产品决定，勿“规范化”回来）。
const EFFORT_LABELS_EN: Record<string, string> = { minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', none: 'Off', off: 'Off', auto: 'Auto', thinking: 'Thinking' };
/** Effort label (English-only by design); falls back to the raw effort id. */
export const effortLabel = (ef: string): string => EFFORT_LABELS_EN[ef] ?? ef;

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

/** Claude Code 模型别名（`claude --model` 接受别名或全名；与
 *  ClaudeAdapter.CLAUDE_MODEL_SLUGS 对齐；custom 槽位由 env 配置后动态追加）。 */
const CLAUDE_MODELS: ModelOption[] = [
  { value: 'default', label: 'Default（跟随登录）' },
  { value: 'sonnet', label: 'Claude Sonnet' },
  { value: 'opus', label: 'Claude Opus' },
  { value: 'haiku', label: 'Claude Haiku' },
  { value: 'fable', label: 'Claude Fable' },
];

/** Claude 别名短名（自定义模型覆盖时作后缀，标注实际映射的档位）。 */
const CLAUDE_ALIAS_SHORT: Record<string, string> = {
  default: 'Default',
  sonnet: 'Sonnet',
  opus: 'Opus',
  haiku: 'Haiku',
  fable: 'Fable',
  custom: 'Custom',
};

/** Claude 模型展示名：第三方网关 env 映射了自定义模型 → 「自定义名（别名）」，
 *  否则回落内置别名友好名（Composer 选择器与赛马配置共用）。 */
export function claudeModelLabel(alias: string, custom: string | undefined, lang: 'zh' | 'en'): string {
  if (custom) return `${custom}（${CLAUDE_ALIAS_SHORT[alias] ?? alias}）`;
  if (alias === 'default') return lang === 'en' ? 'Default (follows login)' : 'Default（跟随登录）';
  return CLAUDE_MODELS.find((m) => m.value === alias)?.label ?? alias;
}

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

/** Claude Code 模型别名 → 友好显示名（与 ClaudeAdapter.CLAUDE_MODEL_SLUGS 对齐）。 */
export const CLAUDE_LABELS: Record<string, string> = {
  default: 'Default（默认）',
  sonnet: 'Claude Sonnet',
  opus: 'Claude Opus',
  haiku: 'Claude Haiku',
  fable: 'Claude Fable',
  custom: 'Custom',
};

/** omp provider id → 选择器分组标题友好名（normalizeCatalog 的 providerName 在
 *  omp 实测数据里恒为空，provider 是技术 id 如 'google-antigravity'/'ai-server'）。
 *  未命中回落 providerName ?? provider（新增 provider 无需改这里）。同时被
 *  Composer（分组标题）与 useRoleCatalogs（omp 选择器行 label 前缀）共用
 *  ——「同一 provider 同一展示名」是全局一致约束。 */
export const OMP_PROVIDER_LABELS: Record<string, string> = {
  'google-antigravity': 'Antigravity',
  trae: 'Trae',
  minimax: 'MiniMax',
  'ai-server': 'AI Server',
  deepseek: 'DeepSeek',
  kimi: 'Kimi',
  codebuddy: 'CodeBuddy',
};

/** omp 模型选择器行 label — provider 友好名 / 展示名。
 *  选器是平铺列表（无 grouping），重名模型必须靠前缀区分；与 Composer
 *  ompGroupLabel 的 provider 名解析保持一致。 */
const ompModelLabel = (m: { provider: string; providerName?: string; displayName?: string; modelID: string }): string => {
  const provider = OMP_PROVIDER_LABELS[m.provider] ?? m.providerName ?? m.provider;
  const name = m.displayName ?? m.modelID;
  return `${provider} / ${name}`;
};

/** opencode 选择器行 label — provider 展示名 / 展示名。同样是平铺 <select>，
 *  与 omp 同问题：重名模型无前缀不可区分。opencode catalog providerName
 *  始终存在（与 omp 不同），直接用；缺失时退回 providerID（技术 id）。 */
const opencodeModelLabel = (m: { providerName?: string; providerID: string; displayName?: string; modelID: string }): string => {
  const provider = m.providerName ?? m.providerID;
  const name = m.displayName ?? m.modelID;
  return `${provider} / ${name}`;
};

/** dsh 选择器行 label — provider / 展示名（同 opencode 平铺防重名前缀）。 */
const dshModelLabel = (m: { provider: string; displayName?: string; model: string }): string => {
  return `${m.provider} / ${m.displayName ?? m.model}`;
};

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
    claudeLabels?: Record<string, string> | null;
    lang: 'zh' | 'en';
  },
): string {
	if (!id) return '';
	if (engine === 'claude') return claudeModelLabel(id, ctx.claudeLabels?.[id], ctx.lang);
	const codexName = ctx.codexCatalog?.find((c) => c.slug === id)?.displayName;
	if (codexName) return codexName;
	if (engine === 'omp') {
		const ompName = ctx.ompCatalog?.models.find((m) => m.slug === id)?.displayName;
		if (ompName) return ompName;
		// 目录缺条目（如扩展模型超时未拉全）→ 去掉 provider/ 前缀显示裸模型 id，
		// 避免选择器里出现 codebuddy/glm-5.2 这种「假 provider」前缀。
		const slash = id.indexOf('/');
		if (slash > 0 && slash < id.length - 1) return id.slice(slash + 1);
	}
	if (engine === 'opencode') {
		const ocName = ctx.opencodeCatalog?.models.find((m) => m.slug === id)?.displayName;
		if (ocName) return ocName;
		// 目录缺条目 → 去掉 provider/ 前缀显示裸模型 id（omp 同款兜底）。
		const slash = id.indexOf('/');
		if (slash > 0 && slash < id.length - 1) return id.slice(slash + 1);
	}
	if (engine === 'dsh') {
		const dshName = ctx.dshCatalog?.models.find((m) => m.slug === id)?.displayName;
		if (dshName) return dshName;
		// 目录缺条目 → 去 provider/ 前缀显示裸模型 id（omp 同款兜底）。
		const slash = id.indexOf('/');
		if (slash > 0 && slash < id.length - 1) return id.slice(slash + 1);
	}
	return ANTIGRAVITY_LABELS[id] ?? CLAUDE_LABELS[id] ?? id;
}

/** omp 的 ACP 思考值域＝off/auto + 模型目录 thinking[] 精细档（动态扩展）。 */
const OMP_BASE_EFFORTS = ['off', 'auto'];

/** 需求约定：思考深度默认取最大档（档位列表按 catalog 声明从低到高）。 */
export const maxEffort = (opts: string[]): string => opts[opts.length - 1] ?? '';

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
  const loadOpencodeCatalog = useChatStore((s) => s.loadOpencodeCatalog);
  const loadOmpCatalog = useChatStore((s) => s.loadOmpCatalog);
  const loadDshCatalog = useChatStore((s) => s.loadDshCatalog);
  const refreshEngineConfigs = useChatStore((s) => s.refreshEngineConfigs);
  const hiddenList = useChatStore((s) => s.settings?.opencodeHiddenModels);
  const ompHiddenList = useChatStore((s) => s.settings?.ompHiddenModels);
  const agyHiddenList = useChatStore((s) => s.settings?.antigravityHiddenModels);
  const [snap, setSnap] = useState<EngineConfigsSnapshot | null>(null);

  useEffect(() => {
    if (!active) return;
    void refreshEngineConfigs().then(setSnap);
    void loadOpencodeCatalog();
    void loadOmpCatalog();
    void loadDshCatalog();
  }, [active, loadOpencodeCatalog, loadOmpCatalog, loadDshCatalog, refreshEngineConfigs]);

  // 遵守设置页的隐藏黑名单 — 赛马配置里也不展示被隐藏的 opencode/omp/antigravity 模型。
  const hidden = new Set(hiddenList ?? []);
  const ocVisible = (ocCatalog?.models ?? []).filter((m) => !hidden.has(m.slug));
  const ompHidden = new Set(ompHiddenList ?? []);
  const ompVisible = (ompCatalog?.models ?? []).filter((m) => !ompHidden.has(m.slug));
  const agyHidden = new Set(agyHiddenList ?? []);

  const modelOptions = (engine: EngineId): ModelOption[] => {
    if (engine === 'codex') {
      return (snap?.codex.catalogModels ?? []).map((m) => ({ value: m.slug, label: m.displayName ?? m.slug }));
    }
    if (engine === 'kimi') {
      const aliases = (snap?.kimi.providers ?? []).flatMap((p) => p.models.map((m) => m.alias));
      return [...new Set(aliases)].map((a) => ({ value: a, label: a }));
    }
    if (engine === 'omp') {
      // 平铺 <select> 无 grouping，重名模型必须靠前缀区分；与 Composer ompGroupLabel 同解析链。
      return ompVisible.map((m) => ({ value: m.slug, label: ompModelLabel(m) }));
    }
    if (engine === 'antigravity') {
      return ANTIGRAVITY_MODELS.filter((m) => !agyHidden.has(m.value));
    }
    if (engine === 'claude') {
      const labels = snap?.claude.modelLabels;
      const opts = CLAUDE_MODELS.map((m) => ({ ...m, label: claudeModelLabel(m.value, labels?.[m.value], lang) }));
      // custom 槽位仅在 settings.json/env 配置了 ANTHROPIC_CUSTOM_MODEL_OPTION 时出现。
      if (labels?.custom) opts.push({ value: 'custom', label: claudeModelLabel('custom', labels.custom, lang) });
      return opts;
    }
    if (engine === 'dsh') {
      // 同 opencode/omp 平铺 <select>：provider 前缀防重名混淆。
      return (dshCatalog?.models ?? []).map((m) => ({ value: m.slug, label: dshModelLabel(m) }));
    }
    // 默认 fallthrough = opencode：同上，加 provider 前缀防重名混淆。
    return ocVisible.map((m) => ({ value: m.slug, label: opencodeModelLabel(m) }));
  };

  const defaultModel = (engine: EngineId): string => {
    if (engine === 'codex') return snap?.codex.model ?? snap?.codex.catalogModels?.[0]?.slug ?? '';
    if (engine === 'kimi') return snap?.kimi.defaultModel ?? modelOptions('kimi')[0]?.value ?? '';
    if (engine === 'omp') return ompVisible[0]?.slug ?? '';
    if (engine === 'antigravity') return 'claude-sonnet-4-6';
    if (engine === 'claude') return 'default';
    // dsh 目录无默认模型字段 — 取目录首项（空目录 = 引擎默认）。
    if (engine === 'dsh') return dshCatalog?.models[0]?.slug ?? '';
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
    if (engine === 'opencode') {
      return ocCatalog?.models.find((m) => m.slug === modelId)?.efforts ?? [];
    }
    if (engine === 'dsh') {
      // 值域来自 DshModelEntry.efforts 声明（DeepSeek adapter：off/low/high/max）；
      // 无声明的模型禁用控件。
      return dshCatalog?.models.find((m) => m.slug === modelId)?.efforts ?? [];
    }
    if (engine === 'omp') {
      // 值域 = off/auto + 目录 thinking[] 精细档；非 reasoning 模型禁用控件。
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
