/**
 * engineTargetDefaults — 跨场景统一的「引擎设置默认 + 目录默认 + 显式覆盖」纯解析（零 React / DOM / 引擎字面量）。
 *
 * 供 XAgent、定时任务（Cron）与赛马（Race）桌面/移动端共用，保证各引擎选择器均直接加载
 * `settings.engineDefaults` 中已配置的默认值并在缺失时回退目录或最大思考档。
 */

import { resolveEffectiveDshPreset, type DshPresetChoice } from './dshPresets';
import type { EngineDefaults } from './types';

const EFFORT_SCALE = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;

function effortRank(effort: string): number {
  return EFFORT_SCALE.indexOf(effort.trim().toLowerCase() as (typeof EFFORT_SCALE)[number]);
}

/** 将请求或配置的思考深度按既定等级序钳位到模型支持的档位集合。 */
export function clampEffortToSupported(requested: string, supported: readonly string[]): string | undefined {
  const exact =
    supported.find((s) => s === requested) ??
    supported.find((s) => s.toLowerCase() === requested.toLowerCase());
  if (exact) return exact;
  const askedRank = effortRank(requested);
  if (askedRank < 0) return undefined;
  const lowerReq = requested.toLowerCase();
  const isOff = lowerReq === 'off' || lowerReq === 'none';
  const pool = isOff
    ? supported
    : (() => {
        const nonOff = supported.filter((s) => {
          const lower = s.toLowerCase();
          return lower !== 'off' && lower !== 'none';
        });
        return nonOff.length > 0 ? nonOff : supported;
      })();
  const ranked = pool
    .map((s, index) => ({ value: s, rank: effortRank(s), index }))
    .filter((item) => item.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.index - b.index);
  if (ranked.length === 0) return undefined;
  for (let i = ranked.length - 1; i >= 0; i -= 1) {
    if (ranked[i]!.rank <= askedRank) return ranked[i]!.value;
  }
  return ranked[0]!.value;
}

export interface CatalogModelMatchLike {
  id: string;
  label?: string;
  alias?: string;
}

/** 按 id / alias / label / 前缀后缀（`/` 或 `:`）大小写不敏感匹配目录模型条目。 */
export function matchCatalogModelEntry<T extends CatalogModelMatchLike>(
  requested: string,
  models: readonly T[] | undefined,
): T | undefined {
  if (!models || models.length === 0) return undefined;
  const q = requested.trim().toLowerCase();
  if (!q) return undefined;
  const exact = models.find((m) => m.id.toLowerCase() === q);
  if (exact) return exact;
  const aliasOrLabel = models.find((m) => m.alias?.toLowerCase() === q || m.label?.toLowerCase() === q);
  if (aliasOrLabel) return aliasOrLabel;
  // Suffix match after '/' or ':' (e.g. "sonnet" or "gpt-5.4" matching provider-prefixed id)
  return models.find((m) => {
    const idLower = m.id.toLowerCase();
    return idLower.endsWith(`/${q}`) || idLower.endsWith(`:${q}`);
  });
}

export type UnknownEffortPolicy =
  | 'keep'
  | 'fallback'
  | 'fallback-when-supported'
  | 'clear-when-no-efforts';

export interface EngineTargetSelectionLike {
  modelId?: string;
  effort?: string;
  agentPreset?: string;
}

export interface EngineTargetDefaultsInput {
  target?: EngineTargetSelectionLike;
  engineDefaults?: Pick<EngineDefaults, 'modelId' | 'effort' | 'agentPreset'>;
  catalogDefaultModelId?: string;
  canonicalizeModelId?: (modelId: string) => string;
  effortsForModel: (modelId: string) => readonly string[] | undefined;
  catalogDefaultEffortForModel?: (modelId: string) => string | undefined;
  dshPresets?: readonly DshPresetChoice[];
  catalogKnown?: boolean;
  /** 模型能力是否已知（区分「命中目录且 `efforts: []`」与「目录未加载或目录外/隐藏模型」）。缺省按 `catalogKnown !== false && effortsForModel(id) !== undefined` 判定。 */
  modelEffortsKnown?: (modelId: string) => boolean;
  /** 模型支持思考档位且未配置/未请求有效档位时，是否回落到最后一个（最高）档位；默认 `true`。XAgent 调度传入 `false`。 */
  fallbackToMaxEffort?: boolean;
  /** 未命中已知档位时的处理策略：`'keep'`（默认，UI 保留）、`'fallback'`（严格回落到默认）、`'fallback-when-supported'`（仅在存在支持列表时回落，无支持列表时保留请求值）、`'clear-when-no-efforts'`（模型能力已知且无思考档位时清除陈旧 effort，有档位或目录外模型时保留原值）。 */
  unknownEffortPolicy?: UnknownEffortPolicy;
}

export interface EngineResolvedTargetFields {
  defaultModelId: string;
  effectiveModelId: string;
  efforts: string[];
  defaultEffort?: string;
  effectiveEffort?: string;
  defaultAgentPreset?: string;
  effectiveAgentPreset?: string;
}

/** 解析目标引擎在「引擎设置默认 + 目录默认 + 显式覆盖」下的有效模型、思考深度与 DSH 模式（唯一纯真源）。 */
export function resolveEngineTargetDefaults(input: EngineTargetDefaultsInput): EngineResolvedTargetFields {
  const canonicalize = input.canonicalizeModelId ?? ((id: string) => id);
  const defaultModelId = canonicalize(input.engineDefaults?.modelId?.trim() || input.catalogDefaultModelId?.trim() || '');
  const effectiveModelId = canonicalize(input.target?.modelId?.trim() || defaultModelId);
  const rawEfforts = input.effortsForModel(effectiveModelId);
  const efforts = [...(rawEfforts ?? [])];
  const modelKnown =
    input.catalogKnown === false
      ? false
      : input.modelEffortsKnown
        ? input.modelEffortsKnown(effectiveModelId)
        : rawEfforts !== undefined;
  const configuredDefaultEffort = input.engineDefaults?.effort?.trim() || undefined;
  const catalogDefaultEffort = input.catalogDefaultEffortForModel?.(effectiveModelId)?.trim() || undefined;
  const fallbackToMax = input.fallbackToMaxEffort !== false;
  const unknownPolicy: UnknownEffortPolicy = input.unknownEffortPolicy ?? 'keep';

  let defaultEffort: string | undefined;
  if (efforts.length > 0) {
    defaultEffort =
      (configuredDefaultEffort ? clampEffortToSupported(configuredDefaultEffort, efforts) : undefined) ??
      (catalogDefaultEffort ? clampEffortToSupported(catalogDefaultEffort, efforts) : undefined) ??
      (fallbackToMax ? efforts[efforts.length - 1] : undefined);
  } else if (
    input.catalogKnown === false ||
    (!modelKnown && (!input.engineDefaults?.modelId?.trim() || effectiveModelId === defaultModelId))
  ) {
    defaultEffort = configuredDefaultEffort ?? catalogDefaultEffort;
  }

  const targetEffort = input.target?.effort?.trim();
  let effectiveEffort: string | undefined;
  if (targetEffort) {
    if (efforts.length > 0) {
      const clamped = clampEffortToSupported(targetEffort, efforts);
      effectiveEffort =
        unknownPolicy === 'keep' || unknownPolicy === 'clear-when-no-efforts'
          ? (clamped ?? targetEffort)
          : (clamped ?? defaultEffort);
    } else {
      effectiveEffort =
        (unknownPolicy === 'fallback' || unknownPolicy === 'clear-when-no-efforts') &&
        modelKnown
          ? defaultEffort
          : targetEffort;
    }
  } else {
    effectiveEffort = defaultEffort;
  }

  let defaultAgentPreset: string | undefined;
  let effectiveAgentPreset: string | undefined;
  if (input.dshPresets && input.dshPresets.length > 0) {
    defaultAgentPreset = resolveEffectiveDshPreset(
      input.dshPresets,
      input.engineDefaults?.agentPreset?.trim() || undefined,
    );
    effectiveAgentPreset = resolveEffectiveDshPreset(
      input.dshPresets,
      input.target?.agentPreset?.trim() || defaultAgentPreset,
    );
  } else {
    defaultAgentPreset = input.engineDefaults?.agentPreset?.trim() || undefined;
    effectiveAgentPreset = input.target?.agentPreset?.trim() || defaultAgentPreset;
  }

  return {
    defaultModelId,
    effectiveModelId,
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(effectiveEffort ? { effectiveEffort } : {}),
    ...(defaultAgentPreset ? { defaultAgentPreset } : {}),
    ...(effectiveAgentPreset ? { effectiveAgentPreset } : {}),
  };
}

export type LinkedOverrideEmptyStyle = 'undefined' | 'empty-string';

/**
 * 归一化联动覆盖字段（切换模型清关联 `effort`，以及单字段清回默认或设值）。
 *
 * - `'undefined'`（XAgent / Dispatch 等缺省即省略的协议）：空值规整为 `undefined`；
 * - `'empty-string'`（Race Settings 等 `mergeRaceSettingsPatch` 语义）：空值规整为 `''`。
 */
export function normalizeLinkedOverride<T extends EngineTargetSelectionLike>(
  current: T,
  patch: EngineTargetSelectionLike,
  emptyStyle: LinkedOverrideEmptyStyle = 'undefined',
): T {
  const emptyVal = emptyStyle === 'empty-string' ? '' : undefined;
  const next: T = { ...current };
  const mutable = next as EngineTargetSelectionLike;
  const norm = (val: string | undefined): string | undefined => {
    const trimmed = val?.trim();
    return trimmed ? trimmed : emptyVal;
  };
  if ('modelId' in patch) {
    mutable.modelId = norm(patch.modelId);
    if (!('effort' in patch)) mutable.effort = emptyVal;
  }
  if ('effort' in patch) mutable.effort = norm(patch.effort);
  if ('agentPreset' in patch) mutable.agentPreset = norm(patch.agentPreset);
  return next;
}

export interface MaterializedTargetOverride {
  modelId?: string;
  effort?: string;
  agentPreset?: string;
}

/** 将 `resolveEngineTargetDefaults` 解析出的有效值物化为可持久化/下发的实体快照（空字段转 `undefined`）。 */
export function materializeTargetOverride(
  resolved: Pick<EngineResolvedTargetFields, 'effectiveModelId' | 'effectiveEffort' | 'effectiveAgentPreset'>,
): MaterializedTargetOverride {
  const modelId = resolved.effectiveModelId.trim() || undefined;
  const effort = resolved.effectiveEffort?.trim() || undefined;
  const agentPreset = resolved.effectiveAgentPreset?.trim() || undefined;
  return { modelId, effort, agentPreset };
}
