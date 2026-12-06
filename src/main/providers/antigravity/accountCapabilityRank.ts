/**
 * accountCapabilityRank —— Antigravity 自动调度候选槽能力排序（零模型名硬编码）。
 *
 * 设计原则（由实测 ACP `_meta.antigravity.tier` + 逐槽模型目录 + `/usage` 共同驱动）：
 * 1. **Free 严格垫底（`freeRank`）**：Free 额度过少（常不足以跑完单个任务），排在所有非 Free 槽
 *    （甚至并发过载的非 Free 槽）之后，仅作全池兜底；
 * 2. **最小足够能力优先（Best-Fit）**：在非 Free 槽内，优先消耗目标计费通道内可跑模型数更少、
 *    全账号总模型数更窄的槽（例如跑基础 Gemini 模型时先烧只有 2 个 Gemini 模型的 Trial Pro，
 *    保护能跑 8 个 Gemini 高阶模型的 Paid Pro / Ultra）；不写死任何具体模型名，上游上新/下线自动适配；
 * 3. **同能力面下 Ultra 优先于 Pro（`tierRank`）**：Ultra 与 Paid Pro 模型集合一致时，优先使用额度更大的 Ultra。
 */
import {
  antigravityChannelForModel,
  antigravityModelKey,
  antigravityQuotaExtraHigherChannels,
  antigravityQuotaHasProChannels,
  antigravityQuotaLacksProChannels,
  antigravityRequiredQuotaWindows,
  classifyAntigravityTier,
  isAntigravityWeeklyOnlyFreeQuota,
  type AntigravityAccountQuotaView,
  type AntigravityAccountTierInfo,
  type AntigravityCatalogModelView,
  type AntigravityQuotaChannel as KnownQuotaChannel,
  type AntigravityQuotaModelChannel,
  type AntigravityTierKind,
} from '@shared/antigravity';

import { antigravityQuotaStatus } from './antigravityQuota';

export type AntigravitySlotFreeStatus = 'free' | 'paid-or-trial' | 'unknown';

/** 评估目标计费通道（或未知通道下全部现存窗口）的耗尽/疑似受阻状态，供选槽与容灾复用。 */
export function evaluateAntigravitySlotChannelHealth(
  knownQuota: AntigravityAccountQuotaView | undefined,
  channel: AntigravityQuotaModelChannel,
  isSuspected: (ch: KnownQuotaChannel) => boolean,
): { exhausted: boolean; suspected: boolean; blocked: boolean } {
  if (channel !== 'unknown') {
    const exhausted = antigravityQuotaStatus(knownQuota, channel) === 'exhausted';
    const suspected = isSuspected(channel);
    return { exhausted, suspected, blocked: exhausted || suspected };
  }
  if (!knownQuota || knownQuota.windows.length === 0) {
    return { exhausted: false, suspected: false, blocked: false };
  }
  const presentChannels = [...new Set(knownQuota.windows.map((w) => w.channel))];
  if (presentChannels.length === 0) {
    return { exhausted: false, suspected: false, blocked: false };
  }
  const exhausted = presentChannels.every((ch) => antigravityQuotaStatus(knownQuota, ch) === 'exhausted');
  const blocked = presentChannels.every(
    (ch) => antigravityQuotaStatus(knownQuota, ch) === 'exhausted' || isSuspected(ch),
  );
  return { exhausted, suspected: blocked && !exhausted, blocked };
}

export interface AntigravitySlotCapabilityInput {
  channel: AntigravityQuotaModelChannel;
  /** 该槽是否已确认支持当前目标模型（来自 ACP 目录命中、`/usage` 清单匹配或近期同模型成功）；无目标模型时不传（默认不区分）。 */
  modelConfirmed?: boolean;
  /** 该槽缓存的模型列表（来自 ACP `session/new`）。未探测时为 undefined。 */
  catalogModels?: readonly Pick<AntigravityCatalogModelView, 'slug'>[];
  /** 该槽缓存的官方档位（来自 ACP `session/new` 的 `_meta.antigravity.tier`）。 */
  tier?: AntigravityAccountTierInfo;
  /** 该槽实时 `/usage` 额度（<=30m）；无实时读数时为 undefined。 */
  quota?: AntigravityAccountQuotaView;
  /** `/usage` 响应里各通道 `description` 解析出的模型数（未探测 ACP 目录时的兜底能力面信号）。 */
  usageGroupModelCounts?: Partial<Record<KnownQuotaChannel, number>>;
}

export interface AntigravitySlotRankKey {
  /** 0 = 非 Free（Trial Pro / Paid Pro / Ultra / Enterprise / 未知）；1 = 已坐实 Free（严格垫底）。 */
  freeRank: 0 | 1;
  /** 0 = 已确认支持目标模型（或无目标模型）；1 = 尚未确认支持目标模型（防未探 Trial Pro 排到已确认 Ultra 之前撞墙）。 */
  confirmedModelRank: 0 | 1;
  /** 0 = 已知该槽在目标通道的模型覆盖面（来自 ACP 目录或 `/usage` 分组）；1 = 未知冷槽。 */
  unknownScopeRank: 0 | 1;
  /** 目标计费通道内可跑模型总数（越小 = 机会成本越低 = 越优先消耗）。 */
  sameChannelModels: number;
  /** 全账号跨通道可跑模型总数（仅全通道完备时填有限值，残缺 `/usage` 记为 `MAX_SAFE_INTEGER` 防止反超 Ultra）。 */
  totalModels: number;
  /** 官方档位优先序（模型集合一致时生效）：ultra(0) < pro/enterprise(1) < unknown(2) < free(3)。 */
  tierRank: number;
  /** 无模型覆盖面信息时的跨通道兜底（仅在同 `freeRank` 且 `unknownScopeRank=1` 时破平局）。 */
  extraChannels: number;
}

/** `/usage` 坐实 Free 档：完整返回免费 Gemini（5h+weekly）且无 thirdParty 桶，或仅含 Gemini weekly（无 5h 滚动刷新且无 thirdParty）。 */
export function quotaProvesFreeTier(quota: AntigravityAccountQuotaView | undefined): boolean {
  if (!quota || quota.windows.length === 0 || !antigravityQuotaLacksProChannels(quota)) return false;
  const completeGemini = antigravityRequiredQuotaWindows('gemini').every((window) =>
    quota.windows.some((item) => item.channel === 'gemini' && item.window === window),
  );
  return completeGemini || isAntigravityWeeklyOnlyFreeQuota(quota);
}

/** 综合实时 `/usage` 与官方 ACP `tier` 判定槽位是否属 Free 档（实时 `thirdParty` Pro 通道与周窗 Free 特征优先于滞后/误标档位名）。 */
export function classifySlotFreeStatus(
  input: Pick<AntigravitySlotCapabilityInput, 'tier' | 'quota'>,
): AntigravitySlotFreeStatus {
  if (antigravityQuotaHasProChannels(input.quota)) return 'paid-or-trial';
  if (isAntigravityWeeklyOnlyFreeQuota(input.quota)) return 'free';
  const tierKind = classifyAntigravityTier(input.tier);
  if (tierKind === 'free') return 'free';
  if (tierKind === 'ultra' || tierKind === 'pro' || tierKind === 'enterprise') return 'paid-or-trial';
  if (quotaProvesFreeTier(input.quota)) return 'free';
  return 'unknown';
}

export function isSlotProvenFree(
  input: Pick<AntigravitySlotCapabilityInput, 'tier' | 'quota'>,
): boolean {
  return classifySlotFreeStatus(input) === 'free';
}

function tierPreferenceRank(tierKind: AntigravityTierKind, freeStatus: AntigravitySlotFreeStatus): number {
  if (freeStatus === 'paid-or-trial' && tierKind === 'free') return 1;
  switch (tierKind) {
    case 'ultra':
      return 0;
    case 'pro':
    case 'enterprise':
      return 1;
    case 'free':
      return 3;
    case 'unknown':
      if (freeStatus === 'paid-or-trial') return 1;
      if (freeStatus === 'free') return 3;
      return 2;
  }
}

function catalogModelCounts(
  catalogModels: readonly Pick<AntigravityCatalogModelView, 'slug'>[] | undefined,
  channel: AntigravityQuotaModelChannel,
): { sameChannelModels: number; totalModels: number } | undefined {
  if (!catalogModels || catalogModels.length === 0) return undefined;
  const uniqueKeys = new Set<string>();
  let sameChannel = 0;
  for (const model of catalogModels) {
    const key = antigravityModelKey(model.slug);
    if (!key || uniqueKeys.has(key)) continue;
    uniqueKeys.add(key);
    if (channel !== 'unknown' && antigravityChannelForModel(key) === channel) {
      sameChannel += 1;
    }
  }
  if (uniqueKeys.size === 0) return undefined;
  if (channel !== 'unknown' && sameChannel <= 0) return undefined;
  return {
    sameChannelModels: channel === 'unknown' ? uniqueKeys.size : sameChannel,
    totalModels: uniqueKeys.size,
  };
}

function usageModelCounts(
  counts: Partial<Record<KnownQuotaChannel, number>> | undefined,
  channel: AntigravityQuotaModelChannel,
  quota: AntigravityAccountQuotaView | undefined,
): { sameChannelModels: number; totalModels: number } | undefined {
  if (!counts) return undefined;
  const gemini = typeof counts.gemini === 'number' && counts.gemini > 0 ? counts.gemini : 0;
  const thirdParty = typeof counts.thirdParty === 'number' && counts.thirdParty > 0 ? counts.thirdParty : 0;
  const total = gemini + thirdParty;
  if (total <= 0) return undefined;
  // 真实 `/usage` 有时省略某一通道的 `description`（例如只有 Gemini 描述而缺 Claude/GPT 描述）；
  // 此时不能把残缺总和（8）当作全账号总模型数去和完备 ACP 目录（11）比，否则未探 Paid Pro 会反超 Ultra。
  const quotaHasGemini = quota?.windows.some((w) => w.channel === 'gemini') ?? false;
  const quotaHasThirdParty = quota?.windows.some((w) => w.channel === 'thirdParty') ?? false;
  const totalComplete = (!quotaHasGemini || gemini > 0) && (!quotaHasThirdParty || thirdParty > 0);
  const resolvedTotal = totalComplete ? total : Number.MAX_SAFE_INTEGER;
  if (channel === 'unknown') {
    return totalComplete ? { sameChannelModels: total, totalModels: total } : undefined;
  }
  const same = channel === 'gemini' ? gemini : thirdParty;
  if (same <= 0) return undefined;
  return { sameChannelModels: same, totalModels: resolvedTotal };
}

export function computeAntigravitySlotRankKey(
  input: AntigravitySlotCapabilityInput,
): AntigravitySlotRankKey {
  const tierKind = classifyAntigravityTier(input.tier);
  const freeStatus = classifySlotFreeStatus(input);
  const freeRank: 0 | 1 = freeStatus === 'free' ? 1 : 0;
  const confirmedModelRank: 0 | 1 = input.modelConfirmed === false ? 1 : 0;
  const scope =
    catalogModelCounts(input.catalogModels, input.channel) ??
    usageModelCounts(input.usageGroupModelCounts, input.channel, input.quota);
  return {
    freeRank,
    confirmedModelRank,
    unknownScopeRank: scope ? 0 : 1,
    sameChannelModels: scope ? scope.sameChannelModels : Number.MAX_SAFE_INTEGER,
    totalModels: scope ? scope.totalModels : Number.MAX_SAFE_INTEGER,
    tierRank: tierPreferenceRank(tierKind, freeStatus),
    extraChannels: antigravityQuotaExtraHigherChannels(input.quota, input.channel),
  };
}

/** 比较同 `freeRank` 内的能力机会成本与档位优先序（未过载时排在 `activeLoad` 之前）。 */
export function compareAntigravityCapabilityPreference(
  a: AntigravitySlotRankKey,
  b: AntigravitySlotRankKey,
): number {
  return (
    a.confirmedModelRank - b.confirmedModelRank ||
    a.unknownScopeRank - b.unknownScopeRank ||
    a.sameChannelModels - b.sameChannelModels ||
    a.totalModels - b.totalModels ||
    a.tierRank - b.tierRank ||
    a.extraChannels - b.extraChannels
  );
}

/** 完整比较两个候选槽的档位与能力优先序（`freeRank` 最优先，其次能力机会成本）。 */
export function compareAntigravitySlotRankKeys(
  a: AntigravitySlotRankKey,
  b: AntigravitySlotRankKey,
): number {
  return a.freeRank - b.freeRank || compareAntigravityCapabilityPreference(a, b);
}
