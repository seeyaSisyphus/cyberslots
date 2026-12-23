/**
 * 思考深度生效档 — 单一真源。
 *
 * EffortPicker 的显示值与 sendPromptTo 的下发值共用本模块的解析结果，
 * 保证「界面显示哪个档，引擎就跑哪个档」（所见即所得）：用户没有主动
 * 选档时，展示的默认档（config 默认/目录默认/末档）同样是用户意图 ——
 * 引擎会话档是引擎侧持久状态（kimi KAP 服务端会话 / claude /effort /
 * omp 运行时 config），程序重启后 override 内存态清空，若不把展示档显式
 * 下发，引擎会静默沿用残留档，界面与实际运行脱节（显示 High 实跑 Low）。
 *
 * 返回 undefined = 该引擎/模型无档位面（控件隐藏、不下发）：
 * omp / opencode 目录懒加载未就绪；模型无思考档
 * 声明（kimi 无可选档 / omp 非 reasoning / opencode 无 variants）。
 */

import { OMP_BASE_EFFORTS, type CodexCatalogModel, type DshCatalog, type EngineId, type KimiCatalogModel, type KimiConfigModel, type OmpCatalog, type OpencodeCatalog, type PiConfigModelView } from '@shared/types';
import { CLAUDE_EFFORTS, CODEX_FALLBACK_EFFORTS } from '@shared/engineModelCatalog';
import { resolveEngineTargetDefaults } from '@shared/engineTargetDefaults';
import { engineEffortStrategy, type EffortSelectionStrategy } from '@shared/engines';
import type { AntigravityCatalogModelView } from '@shared/antigravity';
import { acpEffortModels, resolveAcpEffortSelection } from './components/antigravityEffort';

/** codex 系通用四档（无 catalog 声明时的兜底值域）—— 与共享
 *  `CODEX_FALLBACK_EFFORTS` 同源（主进程目录水合 / 远端兜底 / 渲染层解析）。 */
export const EFFORTS = CODEX_FALLBACK_EFFORTS;
/** claude 思考档（/effort 斜杠命令值域）—— 真源在 @shared/engineModelCatalog
 *  （主进程目录水合 / 渲染层设置与赛马共用），此处 re-export 保持既有 import 路径。 */
export { CLAUDE_EFFORTS };
/** omp 档位面基础两档（精细档由目录 thinking[] 扩展；下发时适配器原值直发，
 *  超出模型值域的档由引擎按 ceiling 静默 clamp）
 *  —— 定义在 @shared/types 单一真源（主进程目录水合 / 远端兜底 / 渲染层解析
 *  同源），此处 re-export 保持既有 import 路径（Composer 等）。 */
export { OMP_BASE_EFFORTS };

export interface EffectiveEffort {
  /** 生效档（显示值 = 下发值）。 */
  value: string;
  /** 可选档位列表（滑轨）。 */
  options: string[];
  /** value 在 options 中的下标。 */
  index: number;
  /** 是否可显式下发：override 生效，或引擎/配置提供了可靠默认档。
   *  false = 展示值仅作预览（opencode 目录无默认档字段且未显选），
   *  发送时不下发，跟随引擎当前档。 */
  explicit: boolean;
}

export interface EffortResolveContext {
  engine: EngineId | undefined;
  /** 用户显式选择（store.efforts[sessionId]）；不在值域内按未选处理。 */
  override: string | undefined;
  /** 当前模型：models.current || available[0] || meta.modelId（引擎未运行时
   *  三者皆可空 → undefined；解析器按无匹配处理）。 */
  activeModel: string | undefined;
  kimiModels: KimiConfigModel[];
  /** kimi KAP 目录（会话 ui 的 `models.catalog`）：引擎权威档位面，含未在
   *  config.toml 声明过的模型。与 `kimiModels` 按各自 id 命中，缺省即回落。 */
  kimiCatalog?: KimiCatalogModel[];
  codexCatalog: CodexCatalogModel[];
  codexDefaultEffort: string | undefined;
  /** 当前会话 Provider 目录是否已就绪；false 时不下发未经证实的档位。 */
  codexCatalogReady?: boolean;
  opencodeCatalog: OpencodeCatalog | null | undefined;
  ompCatalog: OmpCatalog | null | undefined;
  dshCatalog: DshCatalog | null | undefined;
  /** Pi 模型目录投影（活会话写入主进程缓存后经 engineConfigs 下发；空 = 未知）。 */
  piModels?: PiConfigModelView[];
  antigravityModels?: readonly AntigravityCatalogModelView[];
  /** omp 运行时推送的 thinking 配置选项值域（优先于静态目录）。
   *  model = 该值域所属模型；与 activeModel 不符即整份作废（见 omp 分支）。 */
  ompThinking?: { current: string; available: string[]; model?: string };
}

function finalize(override: string | undefined, options: string[], fallback: string, explicit = true): EffectiveEffort {
  const value = override && options.includes(override) ? override : fallback;
  return { value, options, index: Math.max(0, options.indexOf(value)), explicit };
}

function resolveAcpEffort(ctx: EffortResolveContext): EffectiveEffort | undefined {
  if (!ctx.engine) return undefined;
  const models = acpEffortModels(ctx.engine, { antigravity: ctx.antigravityModels ?? [] });
  const selection = resolveAcpEffortSelection(ctx.ompThinking, ctx.activeModel ?? '', models);
  if (selection.newOptions.length < 2) return undefined;
  return finalize(ctx.override, selection.newOptions, selection.defaultEffort ?? selection.newOptions[selection.newOptions.length - 1]!);
}

function resolveCatalogVariantEffort(
  entry: { efforts?: string[]; defaultEffort?: string } | undefined,
  override: string | undefined,
): EffectiveEffort | undefined {
  const options = entry?.efforts ?? [];
  if (!options.length) return undefined;
  if (override && options.includes(override)) return finalize(override, options, override);
  if (entry?.defaultEffort && options.includes(entry.defaultEffort)) {
    return finalize(undefined, options, entry.defaultEffort);
  }
  return finalize(undefined, options, options[0]!, false);
}

const EFFORT_RESOLVERS: Record<EffortSelectionStrategy, (ctx: EffortResolveContext) => EffectiveEffort | undefined> = {
  'kimi-catalog': (ctx) => {
    // 值域优先取 KAP 目录（引擎权威面，含未在 config.toml 声明过的模型；off 行
    // 规则两侧共用 @shared/kimiEfforts，不会分叉）；目录无该 id 时回落 config
    // 别名表，兜住用户自建别名。
    const entry =
      ctx.kimiCatalog?.find((m) => m.model === ctx.activeModel) ??
      ctx.kimiModels.find((m) => m.alias === ctx.activeModel);
    const options = entry?.efforts ?? [];
    if (options.length < 2) return undefined; // 无可选 → 控件隐藏，不下发
    return finalize(ctx.override, options, entry?.defaultEffort ?? options[options.length - 1]!);
  },
  // omp（RPC 协议的 oh-my-pi）档位面 = off/auto + 目录 thinking[] 精细档；
  // 非 reasoning 模型无档位面。
  'omp-runtime-or-catalog': (ctx) => {
    // 运行时推送的 thinking configOptions 优先（精细档 = off/auto/high/max 等）
    // —— 但该值域是「模型相关」的：thinking[] 随模型变化，而切模型后引擎不保证
    // 回推 config_option_update。快照带 model 归属时必须与当前模型一致才可用。
    if (
      ctx.ompThinking?.available.length &&
      (!ctx.ompThinking.model || !ctx.activeModel || ctx.ompThinking.model === ctx.activeModel)
    ) {
      const options = ctx.ompThinking.available;
      return finalize(ctx.override, options, ctx.ompThinking.current || options[0]!);
    }
    if (!ctx.ompCatalog) return undefined;
    const entry = ctx.ompCatalog.models?.find((m) => m.slug === ctx.activeModel);
    if (entry && entry.reasoning === false) return undefined; // 非思考模型无档位面
    const options = entry?.efforts?.length ? [...OMP_BASE_EFFORTS, ...entry.efforts] : OMP_BASE_EFFORTS;
    return finalize(ctx.override, options, options[options.length - 1]!);
  },
  'claude-static': (ctx) =>
    // 固定五档；未显选时跟随 Claude Code CLI 自身默认（explicit=false，预览展示 high），
    // 避免官方 Pro/Max 订阅开局强拉 max 烧额度或在非 Opus 模型上触发 /effort 降级提示；
    // 用户显式点选档位或设置 engineDefaults.claude.effort 后（ctx.override 非空）则精确下发。
    ctx.override && CLAUDE_EFFORTS.includes(ctx.override)
      ? finalize(ctx.override, CLAUDE_EFFORTS, ctx.override, true)
      : finalize(undefined, CLAUDE_EFFORTS, 'high', false),
  'opencode-catalog': (ctx) =>
    // 目录没有默认档字段：未显选时展示首个 variant 仅作预览，explicit=false。
    resolveCatalogVariantEffort(ctx.opencodeCatalog?.models?.find((m) => m.slug === ctx.activeModel), ctx.override),
  'pi-runtime-or-catalog': (ctx) => {
    // 运行时 `thinking.update`（带 model 归属）优先。
    if (
      ctx.ompThinking?.available.length &&
      (!ctx.ompThinking.model || !ctx.activeModel || ctx.ompThinking.model === ctx.activeModel)
    ) {
      const options = ctx.ompThinking.available;
      return finalize(ctx.override, options, ctx.ompThinking.current || options[options.length - 1]!);
    }
    const entry = ctx.piModels?.find((m) => m.slug === ctx.activeModel);
    const options = entry?.efforts ?? [];
    if (options.length < 2) return undefined;
    return finalize(ctx.override, options, entry?.defaultEffort ?? options[options.length - 1]!);
  },
  'dsh-catalog': (ctx) => {
    const thinking = ctx.ompThinking;
    if (ctx.activeModel && thinking?.model === ctx.activeModel && thinking.available.length) {
      return finalize(ctx.override, thinking.available, thinking.current || thinking.available[thinking.available.length - 1]!);
    }
    return resolveCatalogVariantEffort(ctx.dshCatalog?.models?.find((m) => m.slug === ctx.activeModel), ctx.override);
  },
  'codex-config': (ctx) => {
    if (ctx.codexCatalogReady === false) return undefined;
    // 与 codex 自身优先级一致：override → 配置 model_reasoning_effort → catalog 模型默认 → medium → 值域末档。
    const entry = ctx.codexCatalog.find((m) => m.slug === ctx.activeModel);
    const options = entry?.efforts ?? EFFORTS;
    for (const c of [ctx.override, ctx.codexDefaultEffort, entry?.defaultEffort, 'medium']) {
      if (c && options.includes(c)) return finalize(undefined, options, c);
    }
    return finalize(undefined, options, options[options.length - 1]!);
  },
  'acp-runtime-or-catalog': resolveAcpEffort,
};

export function resolveEffectiveEffort(ctx: EffortResolveContext): EffectiveEffort | undefined {
  const strategy = engineEffortStrategy(ctx.engine);
  return strategy ? EFFORT_RESOLVERS[strategy](ctx) : undefined;
}

export interface PickedModelEffortContext {
  engine: EngineId | undefined;
  modelId: string;
  codexCatalog: readonly CodexCatalogModel[];
  codexDefaultEffort?: string;
  /** 非默认 Provider 的专属目录是否已加载；false 时返回 domainKnown=false 避免误钳制既有思考档。 */
  codexCatalogReady?: boolean;
  ompCatalog?: OmpCatalog | null;
  opencodeCatalog?: OpencodeCatalog | null;
  dshCatalog?: DshCatalog | null;
  dshDefaultEffort: string | undefined;
  piModels: readonly PiConfigModelView[];
  antigravityModels: readonly AntigravityCatalogModelView[];
  kimiCatalog?: ReadonlyArray<KimiCatalogModel>;
  kimiModels: ReadonlyArray<KimiConfigModel>;
  ompThinking?: { model?: string; available: string[]; current?: string };
}

export interface PickedModelEffortResult {
  newOptions: string[];
  defaultEffort?: string;
  restoreDefaultWhenEmpty?: boolean;
  domainKnown: boolean;
}

const PICKED_MODEL_EFFORT_RESOLVERS: Record<
  EffortSelectionStrategy,
  (ctx: PickedModelEffortContext) => PickedModelEffortResult
> = {
  'omp-runtime-or-catalog': (ctx) => {
    const oEntry = ctx.ompCatalog?.models?.find((c) => c.slug === ctx.modelId);
    const rtOptions =
      ctx.ompThinking?.model === ctx.modelId && ctx.ompThinking.available.length
        ? ctx.ompThinking.available
        : undefined;
    if (rtOptions) {
      return { newOptions: [...rtOptions], defaultEffort: rtOptions[rtOptions.length - 1], domainKnown: true };
    }
    if (oEntry) {
      if (oEntry.reasoning !== false) {
        const newOptions = oEntry.efforts?.length ? [...OMP_BASE_EFFORTS, ...oEntry.efforts] : [...OMP_BASE_EFFORTS];
        return { newOptions, defaultEffort: newOptions[newOptions.length - 1], domainKnown: true };
      }
      return { newOptions: [], domainKnown: true };
    }
    return { newOptions: [], domainKnown: false };
  },
  'opencode-catalog': (ctx) => {
    const ocEntry = ctx.opencodeCatalog?.models?.find((c) => c.slug === ctx.modelId);
    const newOptions = ocEntry?.efforts ? [...ocEntry.efforts] : [];
    return {
      newOptions,
      defaultEffort: ocEntry?.defaultEffort ?? newOptions[0],
      domainKnown: !!ocEntry,
    };
  },
  'dsh-catalog': (ctx) => {
    const dEntry = ctx.dshCatalog?.models?.find((m) => m.slug === ctx.modelId);
    const resolved = resolveEngineTargetDefaults({
      target: { modelId: ctx.modelId },
      engineDefaults: { effort: ctx.dshDefaultEffort },
      effortsForModel: () => dEntry?.efforts,
      catalogDefaultEffortForModel: () => dEntry?.defaultEffort,
      catalogKnown: !!dEntry,
      fallbackToMaxEffort: false,
    });
    return {
      newOptions: resolved.efforts,
      defaultEffort: resolved.defaultEffort,
      restoreDefaultWhenEmpty: resolved.defaultEffort !== undefined,
      domainKnown: !!dEntry,
    };
  },
  'acp-runtime-or-catalog': (ctx) => {
    const models = acpEffortModels(ctx.engine, { antigravity: ctx.antigravityModels });
    return resolveAcpEffortSelection(ctx.ompThinking, ctx.modelId, models);
  },
  'pi-runtime-or-catalog': (ctx) => {
    const rtOptions =
      ctx.ompThinking?.model === ctx.modelId && ctx.ompThinking.available.length
        ? ctx.ompThinking.available
        : undefined;
    if (rtOptions) {
      return {
        newOptions: [...rtOptions],
        defaultEffort: ctx.ompThinking?.current ?? rtOptions[rtOptions.length - 1],
        domainKnown: true,
      };
    }
    const entry = ctx.piModels.find((m) => m.slug === ctx.modelId);
    if (entry) {
      return { newOptions: [...entry.efforts], defaultEffort: entry.defaultEffort, domainKnown: true };
    }
    return { newOptions: [], domainKnown: false };
  },
  'kimi-catalog': (ctx) => {
    const kEntry =
      ctx.kimiCatalog?.find((m) => m.model === ctx.modelId) ?? ctx.kimiModels.find((m) => m.alias === ctx.modelId);
    return {
      newOptions: kEntry?.efforts ? [...kEntry.efforts] : [],
      defaultEffort: kEntry?.defaultEffort,
      domainKnown: !!kEntry,
    };
  },
  'claude-static': () => ({
    newOptions: [...CLAUDE_EFFORTS],
    defaultEffort: 'high',
    domainKnown: true,
  }),
  'codex-config': (ctx) => {
    if (ctx.codexCatalogReady === false) {
      return { newOptions: [], defaultEffort: undefined, domainKnown: false };
    }
    const entry = ctx.codexCatalog.find((c) => c.slug === ctx.modelId);
    const newOptions = entry?.efforts ? [...entry.efforts] : [...EFFORTS];
    return {
      newOptions,
      defaultEffort: [ctx.codexDefaultEffort, entry?.defaultEffort, 'medium'].find(
        (effort): effort is string => typeof effort === 'string' && newOptions.includes(effort),
      ) ?? newOptions[newOptions.length - 1],
      domainKnown: true,
    };
  },
};

export function resolvePickedModelEfforts(ctx: PickedModelEffortContext): PickedModelEffortResult {
  const strategy = engineEffortStrategy(ctx.engine);
  return strategy ? PICKED_MODEL_EFFORT_RESOLVERS[strategy](ctx) : { newOptions: [], domainKnown: false };
}
