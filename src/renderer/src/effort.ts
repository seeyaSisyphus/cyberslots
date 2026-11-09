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

import { OMP_BASE_EFFORTS, type CodexCatalogModel, type DshCatalog, type EngineId, type KimiCatalogModel, type KimiConfigModel, type OmpCatalog, type OpencodeCatalog, type PiConfigModelView, type QoderCatalogModelView } from '@shared/types';
import { CLAUDE_EFFORTS, CODEX_FALLBACK_EFFORTS } from '@shared/engineModelCatalog';
import type { AntigravityCatalogModelView } from '@shared/antigravity';
import { acpEffortModels, acpEffortSelectionSupported, resolveAcpEffortSelection } from './components/antigravityEffort';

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
  opencodeCatalog: OpencodeCatalog | null | undefined;
  ompCatalog: OmpCatalog | null | undefined;
  dshCatalog: DshCatalog | null | undefined;
  /** Pi 模型目录投影（活会话写入主进程缓存后经 engineConfigs 下发；空 = 未知）。 */
  piModels?: PiConfigModelView[];
  antigravityModels?: readonly AntigravityCatalogModelView[];
  qoderModels?: readonly QoderCatalogModelView[];
  /** omp 运行时推送的 thinking 配置选项值域（优先于静态目录）。
   *  model = 该值域所属模型；与 activeModel 不符即整份作废（见 omp 分支）。 */
  ompThinking?: { current: string; available: string[]; model?: string };
}

function finalize(override: string | undefined, options: string[], fallback: string, explicit = true): EffectiveEffort {
  const value = override && options.includes(override) ? override : fallback;
  return { value, options, index: Math.max(0, options.indexOf(value)), explicit };
}

export function resolveEffectiveEffort(ctx: EffortResolveContext): EffectiveEffort | undefined {
  if (acpEffortSelectionSupported(ctx.engine)) {
    const models = acpEffortModels(ctx.engine, { antigravity: ctx.antigravityModels ?? [], qoder: ctx.qoderModels ?? [] });
    const selection = resolveAcpEffortSelection(ctx.ompThinking, ctx.activeModel ?? '', models);
    if (selection.newOptions.length < 2) return undefined;
    return finalize(ctx.override, selection.newOptions, selection.defaultEffort ?? selection.newOptions[selection.newOptions.length - 1]!);
  }
  switch (ctx.engine) {
    case 'kimi': {
      // 值域优先取 KAP 目录（引擎权威面，含未在 config.toml 声明过的模型；off 行
      // 规则两侧共用 @shared/kimiEfforts，不会分叉）；目录无该 id 时回落 config
      // 别名表，兜住用户自建别名。
      const entry =
        ctx.kimiCatalog?.find((m) => m.model === ctx.activeModel) ??
        ctx.kimiModels.find((m) => m.alias === ctx.activeModel);
      const options = entry?.efforts ?? [];
      if (options.length < 2) return undefined; // 无可选 → 控件隐藏，不下发
      return finalize(ctx.override, options, entry?.defaultEffort ?? options[options.length - 1]!);
    }
    // omp（RPC 协议的 oh-my-pi）档位面 = off/auto + 目录 thinking[] 精细档；
    // 非 reasoning 模型无档位面。
    case 'omp': {
      // 运行时推送的 thinking configOptions 优先（精细档 = off/auto/high/max 等）
      // —— 但该值域是「模型相关」的：thinking[] 随模型变化，而切模型后引擎不保证
      // 回推 config_option_update。快照带 model 归属时必须与当前模型一致才可用，
      // 否则旧模型的档位会一直挂在界面与下发值上；无归属（旧事件）按兼容继续信任。
      if (
        ctx.ompThinking?.available.length &&
        (!ctx.ompThinking.model || !ctx.activeModel || ctx.ompThinking.model === ctx.activeModel)
      ) {
        const options = ctx.ompThinking.available;
        return finalize(ctx.override, options, ctx.ompThinking.current || options[0]!);
      }
      // 未推送时回退到静态目录（omp models --json）。
      if (!ctx.ompCatalog) return undefined;
      const entry = ctx.ompCatalog.models.find((m) => m.slug === ctx.activeModel);
      if (entry && entry.reasoning === false) return undefined; // 非思考模型无档位面
      const options = entry?.efforts?.length ? [...OMP_BASE_EFFORTS, ...entry.efforts] : OMP_BASE_EFFORTS;
      // 需求约定「默认取最大档」：目录兜底默认取末档（auto 或精细档最高档）。
      return finalize(ctx.override, options, options[options.length - 1]!);
    }
    case 'claude':
      // 固定五档；未显选时展示默认 max —— 下发即 /effort 显式设置。
      return finalize(ctx.override, CLAUDE_EFFORTS, 'max');
    case 'opencode': {
      const entry = ctx.opencodeCatalog?.models.find((m) => m.slug === ctx.activeModel);
      const options = entry?.efforts ?? [];
      if (!options.length) return undefined; // 无 reasoning variants → 无档位面
      if (ctx.override && options.includes(ctx.override)) return finalize(ctx.override, options, ctx.override);
      if (entry?.defaultEffort && options.includes(entry.defaultEffort)) {
        return finalize(undefined, options, entry.defaultEffort);
      }
      // 目录没有默认档字段（v2 的 /api/model 只给 variants 值域，无默认档声明）：
      // 未显选时展示首个 variant 仅作预览；explicit=false → 发送不下发，跟随服务端默认。
      return finalize(undefined, options, options[0]!, false);
    }
    case 'pi': {
      // 运行时 `thinking.update`（带 model 归属）优先：它由引擎的
      // get_available_thinking_levels 归一，值域与当前模型严格同源。
      if (
        ctx.ompThinking?.available.length &&
        (!ctx.ompThinking.model || !ctx.activeModel || ctx.ompThinking.model === ctx.activeModel)
      ) {
        const options = ctx.ompThinking.available;
        // 默认档 = 当前生效档（引擎已按模型 clamp）；用户显选优先。
        return finalize(ctx.override, options, ctx.ompThinking.current || options[options.length - 1]!);
      }
      // 目录兜底（切换模型后、新 thinking.update 到达前）：目录条目带 efforts/defaultEffort。
      const entry = ctx.piModels?.find((m) => m.slug === ctx.activeModel);
      const options = entry?.efforts ?? [];
      if (options.length < 2) return undefined; // 非思考模型/目录未知 → 控件隐藏，不猜
      return finalize(ctx.override, options, entry?.defaultEffort ?? options[options.length - 1]!);
    }
    case 'dsh': {
      // 值域 = session/modelCatalog 目录 reasoning.efforts（my-gateway 组无声明 → 无档位面）。
      const entry = ctx.dshCatalog?.models.find((m) => m.slug === ctx.activeModel);
      const options = entry?.efforts ?? [];
      if (!options.length) return undefined; // 无思考档声明 → 控件隐藏，不下发
      if (ctx.override && options.includes(ctx.override)) return finalize(ctx.override, options, ctx.override);
      if (entry?.defaultEffort && options.includes(entry.defaultEffort)) {
        return finalize(undefined, options, entry.defaultEffort);
      }
      // 目录无默认档声明：展示首档仅作预览，不下发，跟随引擎侧当前档。
      return finalize(undefined, options, options[0]!, false);
    }
    case 'codex': {
      // 与 codex 自身优先级一致：override → 配置 model_reasoning_effort →
      // catalog 模型默认 → medium → 值域末档。
      const entry = ctx.codexCatalog.find((m) => m.slug === ctx.activeModel);
      const options = entry?.efforts ?? EFFORTS;
      for (const c of [ctx.override, ctx.codexDefaultEffort, entry?.defaultEffort, 'medium']) {
        if (c && options.includes(c)) return finalize(undefined, options, c);
      }
      return finalize(undefined, options, options[options.length - 1]!);
    }
    default:
      return undefined; // 未知/无档位面：不下发
  }
}
