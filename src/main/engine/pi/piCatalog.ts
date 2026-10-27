/**
 * piCatalog — Pi 模型目录的**进程级只读缓存**（适配器写入，主进程各处读取）。
 *
 * 为什么需要单独一层：Pi 的模型目录（含 `contextWindow` / `cost` / `reasoning` /
 * `thinkingLevelMap`）只能从**活着的会话**经 `get_available_models` 读到（RPC 命令），
 * 而主进程有几处在**没有会话**时也需要它：
 *   · `SessionManager.engineEffortsFor`（手机端档位值域水合）；
 *   · `rpcHandler` 的模型展示名 / 列表兜底投影；
 *   · `modelContextWindow`（换引擎/压缩的历史预算）。
 * 本模块不 spawn、不读用户 `~/.pi` 配置 —— 缓存为空就返回空（调用方如实回落静态值，
 * 不编造目录）。适配器每次 `start()` / `set_model` 后刷新一次。
 *
 * 注意：这里是**派生投影**，不是第二份真源 —— 字段全部来自 `PiModel`，
 * 思考档值域的计算只调 `piProtocol.piThinkingLevels`（单一实现）。
 */

import { piDefaultThinkingLevel, piModelSlug, piThinkingLevels, type PiModel } from './piProtocol';

export interface PiCatalogModel {
  /** `provider/modelId`（本端模型标识）。 */
  slug: string;
  provider: string;
  modelID: string;
  displayName?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  /** 该模型支持的思考档（已按 `thinkingLevelMap` 过滤；非 reasoning 模型 = ['off']）。 */
  thinkingLevels: string[];
  /** 本端默认档（用户口径「默认 max」，不可用时向下收敛）。 */
  defaultEffort: string;
  /** 是否接受图片输入（`input` 含 `image`）。 */
  imageInput?: boolean;
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
}

export interface PiCatalog {
  models: PiCatalogModel[];
  /** CLI 身份键（解析后的实际入口；活会话/探针/快照共用同一键）。 */
  cliIdentity: string;
}

let cached: PiCatalog | undefined;

/** 把一次 `get_available_models` 的结果归一进缓存（适配器/探针调用）。
 *  `cliIdentity` 必须是 resolver 产出的**实际入口**（不是原始请求路径）——
 *  所有写入/读取/作废/in-flight 共用它，防旧路径目录冒充新路径。 */
export function rememberPiCatalog(models: PiModel[], cliIdentity: string): PiCatalog {
  const out: PiCatalogModel[] = [];
  for (const m of models) {
    const slug = piModelSlug(m);
    if (!slug) continue;
    out.push({
      slug,
      provider: typeof m.provider === 'string' ? m.provider : '',
      modelID: typeof m.id === 'string' ? m.id : '',
      displayName: typeof m.name === 'string' && m.name.trim() ? m.name.trim() : undefined,
      contextWindow: typeof m.contextWindow === 'number' && m.contextWindow > 0 ? m.contextWindow : undefined,
      maxTokens: typeof m.maxTokens === 'number' && m.maxTokens > 0 ? m.maxTokens : undefined,
      reasoning: m.reasoning === true,
      thinkingLevels: piThinkingLevels(m),
      defaultEffort: piDefaultThinkingLevel(m),
      imageInput: Array.isArray(m.input) ? m.input.includes('image') : undefined,
      cost: m.cost,
    });
  }
  cached = { models: out, cliIdentity };
  return cached;
}

/** 只读缓存（undefined = 尚无会话拉过目录 / 传入 identity 不匹配 —— 调用方必须
 *  如实回落，不得编造）。不传 identity = 读当前缓存（无路径上下文的消费方）。 */
export function getPiCatalog(cliIdentity?: string): PiCatalog | undefined {
  if (!cached) return undefined;
  if (cliIdentity !== undefined && cached.cliIdentity !== cliIdentity) return undefined;
  return cached;
}

/** 某模型的档位值域（供 `SessionManager.engineEffortsFor`）。 */
export function piEffortsForModel(
  slug: string,
  cliIdentity?: string,
): { efforts: string[]; defaultEffort?: string } | undefined {
  const entry = getPiCatalog(cliIdentity)?.models.find((m) => m.slug === slug);
  if (!entry || entry.thinkingLevels.length === 0) return undefined;
  if (entry.thinkingLevels.length === 1 && entry.thinkingLevels[0] === 'off' && entry.reasoning !== true) {
    // 非思考模型：无档位面（UI 隐藏选择器，与 dsh/omp 的 reasoning=false 同口径）。
    return undefined;
  }
  return { efforts: [...entry.thinkingLevels], defaultEffort: entry.defaultEffort };
}

/** 清空缓存（测试 / CLI 换代自愈）。传 identity 只清匹配项；不传清全部。 */
export function clearPiCatalog(cliIdentity?: string): void {
  if (cliIdentity === undefined || cached?.cliIdentity === cliIdentity) cached = undefined;
}
