import { describe, expect, it } from 'vitest';

import {
  classifyAntigravityTier,
  type AntigravityAccountQuotaView,
  type AntigravityCatalogModelView,
} from '@shared/antigravity';
import {
  classifySlotFreeStatus,
  compareAntigravityCapabilityPreference,
  compareAntigravitySlotRankKeys,
  computeAntigravitySlotRankKey,
  isSlotProvenFree,
  quotaProvesFreeTier,
} from './accountCapabilityRank';

function models(...slugs: string[]): AntigravityCatalogModelView[] {
  return slugs.map((slug) => ({ slug, efforts: ['high'] }));
}

const PAID_OR_TRIAL_QUOTA: AntigravityAccountQuotaView = {
  queriedAt: 1000,
  windows: [
    { channel: 'gemini', window: '5h', remainingFraction: 0.9 },
    { channel: 'gemini', window: 'weekly', remainingFraction: 0.9 },
    { channel: 'thirdParty', window: '5h', remainingFraction: 1 },
    { channel: 'thirdParty', window: 'weekly', remainingFraction: 1 },
  ],
};

const FREE_COMPLETE_GEMINI_QUOTA: AntigravityAccountQuotaView = {
  queriedAt: 1000,
  windows: [
    { channel: 'gemini', window: '5h', remainingFraction: 0.9 },
    { channel: 'gemini', window: 'weekly', remainingFraction: 0.9 },
  ],
};

const FREE_WEEKLY_ONLY_QUOTA: AntigravityAccountQuotaView = {
  queriedAt: 1000,
  windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 0.8 }],
};

describe('accountCapabilityRank', () => {
  it('classifyAntigravityTier 准确归一 Ultra / Pro / Trial / Enterprise / Free 且不把 Pro Free Trial 误判为 Free', () => {
    expect(classifyAntigravityTier({ id: 'g1-ultra-tier', name: 'Google AI Ultra' })).toBe('ultra');
    expect(classifyAntigravityTier({ id: 'g1-pro-tier', name: 'Google AI Pro' })).toBe('pro');
    expect(classifyAntigravityTier({ id: 'g1-pro-trial', name: 'Google AI Pro Free Trial' })).toBe('pro');
    expect(classifyAntigravityTier({ id: 'pro-tier-free-trial' })).toBe('pro');
    expect(classifyAntigravityTier({ id: 'free-trial-pro' })).toBe('pro');
    expect(classifyAntigravityTier({ id: 'enterprise-tier', name: 'Gemini Enterprise' })).toBe('enterprise');
    expect(classifyAntigravityTier({ id: 'free-tier', name: 'Google AI Free' })).toBe('free');
    expect(classifyAntigravityTier({ id: 'g1-plus-tier', name: 'Google AI Plus' })).toBe('free');
    expect(classifyAntigravityTier({ id: 'legacy-tier', name: 'Starter' })).toBe('free');
    expect(classifyAntigravityTier(undefined)).toBe('unknown');
    expect(classifyAntigravityTier({})).toBe('unknown');
  });

  it('Free 判定：实时 /usage 含 thirdParty Pro 通道优先于滞后/误标 free-tier；无 Pro 通道时按 tier 与 /usage 坐实 Free', () => {
    // 实时 /usage 已含 thirdParty Pro 通道时，绝不被滞后/误标的 free-tier 反客为主降成 Free
    expect(classifySlotFreeStatus({ tier: { id: 'free-tier' }, quota: PAID_OR_TRIAL_QUOTA })).toBe('paid-or-trial');
    expect(isSlotProvenFree({ tier: { id: 'free-tier' }, quota: PAID_OR_TRIAL_QUOTA })).toBe(false);
    expect(
      computeAntigravitySlotRankKey({
        channel: 'gemini',
        tier: { id: 'free-tier' },
        quota: PAID_OR_TRIAL_QUOTA,
      }),
    ).toMatchObject({ freeRank: 0, tierRank: 1 });
    // 无实时 Pro 通道（或纯 Gemini 免费额度）时，官方 free-tier 坐实为 Free
    expect(classifySlotFreeStatus({ tier: { id: 'free-tier' }, quota: FREE_COMPLETE_GEMINI_QUOTA })).toBe('free');
    expect(classifySlotFreeStatus({ tier: { id: 'free-tier' }, quota: undefined })).toBe('free');
    expect(isSlotProvenFree({ tier: { id: 'free-tier' }, quota: FREE_COMPLETE_GEMINI_QUOTA })).toBe(true);
    // 官方 g1-pro-tier（Paid Pro 与 Trial Pro）在非周窗 Free 额度下判定为 paid-or-trial；
    // 但若实时 /usage 已退化为纯 Gemini 周窗 Free 特征，实时额度压过滞后 g1-pro-tier
    expect(classifySlotFreeStatus({ tier: { id: 'g1-pro-tier' }, quota: FREE_COMPLETE_GEMINI_QUOTA })).toBe('paid-or-trial');
    expect(classifySlotFreeStatus({ tier: { id: 'g1-pro-tier' }, quota: FREE_WEEKLY_ONLY_QUOTA })).toBe('free');
    expect(classifySlotFreeStatus({ tier: { id: 'g1-ultra-tier' }, quota: PAID_OR_TRIAL_QUOTA })).toBe('paid-or-trial');

    // 无 tier 时回落 /usage
    expect(quotaProvesFreeTier(FREE_COMPLETE_GEMINI_QUOTA)).toBe(true);
    expect(quotaProvesFreeTier(FREE_WEEKLY_ONLY_QUOTA)).toBe(true);
    expect(quotaProvesFreeTier(PAID_OR_TRIAL_QUOTA)).toBe(false);
    // 仅含 gemini 5h（缺少 weekly）属瞬时残缺响应，不得误判为 Free
    expect(
      quotaProvesFreeTier({
        queriedAt: 1000,
        windows: [{ channel: 'gemini', window: '5h', remainingFraction: 0.9 }],
      }),
    ).toBe(false);
  });

  it('核心策略（零模型名硬编码）：跑基础 Gemini 时 Trial Pro → Ultra → Paid Pro → Free（Free 严格垫底）', () => {
    const trialPro = computeAntigravitySlotRankKey({
      channel: 'gemini',
      tier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      catalogModels: models(
        'gemini-4-hydrogen',
        'gemini-3.8-flash',
        'claude-sonnet-4-6',
        'claude-opus-4-6-thinking',
        'gpt-oss-120b-medium',
      ),
      quota: PAID_OR_TRIAL_QUOTA,
    });
    const paidPro = computeAntigravitySlotRankKey({
      channel: 'gemini',
      tier: { id: 'g1-pro-tier', name: 'Google AI Pro' },
      catalogModels: models(
        'gemini-4-neon',
        'gemini-4-carbon',
        'gemini-4-argon',
        'gemini-4-hydrogen',
        'gemini-pro-orchestrator-neon',
        'gemini-pro-orchestrator',
        'gemini-pro-orchestrator-argon',
        'gemini-3.8-flash',
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'gpt-oss-120b-medium',
      ),
      quota: PAID_OR_TRIAL_QUOTA,
    });
    const ultra = computeAntigravitySlotRankKey({
      channel: 'gemini',
      tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
      catalogModels: models(
        'gemini-4-neon',
        'gemini-4-carbon',
        'gemini-4-argon',
        'gemini-4-hydrogen',
        'gemini-pro-orchestrator-neon',
        'gemini-pro-orchestrator',
        'gemini-pro-orchestrator-argon',
        'gemini-3.8-flash',
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'gpt-oss-120b-medium',
      ),
      quota: PAID_OR_TRIAL_QUOTA,
    });
    const free = computeAntigravitySlotRankKey({
      channel: 'gemini',
      tier: { id: 'free-tier', name: 'Google AI Free' },
      catalogModels: models('gemini-4-hydrogen', 'gemini-3.8-flash'),
      quota: FREE_WEEKLY_ONLY_QUOTA,
    });

    const ordered = [
      { label: 'free', key: free },
      { label: 'paidPro', key: paidPro },
      { label: 'ultra', key: ultra },
      { label: 'trialPro', key: trialPro },
    ].sort((a, b) => compareAntigravitySlotRankKeys(a.key, b.key));

    expect(ordered.map((x) => x.label)).toEqual(['trialPro', 'ultra', 'paidPro', 'free']);
    expect(free.freeRank).toBe(1);
    expect(trialPro.freeRank).toBe(0);
    expect(ultra.freeRank).toBe(0);
    expect(paidPro.freeRank).toBe(0);
  });

  it('同模型集下 Ultra 优先于 Paid Pro；跨通道能力更窄的设备赠品 Trial Pro 优先于全能账号', () => {
    const deviceTrial = computeAntigravitySlotRankKey({
      channel: 'gemini',
      tier: { id: 'g1-pro-tier' },
      catalogModels: models('gemini-5-alpha', 'gemini-5-beta', 'gemini-5-base'),
      quota: PAID_OR_TRIAL_QUOTA,
    });
    const paidPro = computeAntigravitySlotRankKey({
      channel: 'gemini',
      tier: { id: 'g1-pro-tier' },
      catalogModels: models('gemini-5-alpha', 'gemini-5-beta', 'gemini-5-base', 'claude-sonnet-6', 'claude-opus-6'),
      quota: PAID_OR_TRIAL_QUOTA,
    });
    const ultra = computeAntigravitySlotRankKey({
      channel: 'gemini',
      tier: { id: 'g1-ultra-tier' },
      catalogModels: models('gemini-5-alpha', 'gemini-5-beta', 'gemini-5-base', 'claude-sonnet-6', 'claude-opus-6'),
      quota: PAID_OR_TRIAL_QUOTA,
    });

    expect(compareAntigravityCapabilityPreference(deviceTrial, ultra)).toBeLessThan(0);
    expect(compareAntigravityCapabilityPreference(ultra, paidPro)).toBeLessThan(0);
  });

  it('未探过 ACP 目录的冷槽可借助 /usage 的 groupModelCounts 识别 Trial Pro（2 模型）vs Paid Pro（8 模型）', () => {
    const trialViaUsage = computeAntigravitySlotRankKey({
      channel: 'gemini',
      quota: PAID_OR_TRIAL_QUOTA,
      usageGroupModelCounts: { gemini: 2, thirdParty: 3 },
    });
    const proViaUsage = computeAntigravitySlotRankKey({
      channel: 'gemini',
      quota: PAID_OR_TRIAL_QUOTA,
      usageGroupModelCounts: { gemini: 8, thirdParty: 3 },
    });
    const unknownCold = computeAntigravitySlotRankKey({
      channel: 'gemini',
      quota: PAID_OR_TRIAL_QUOTA,
    });

    expect(compareAntigravitySlotRankKeys(trialViaUsage, proViaUsage)).toBeLessThan(0);
    expect(compareAntigravitySlotRankKeys(proViaUsage, unknownCold)).toBeLessThan(0);
  });

  it('审核回归：confirmedModelRank 防未探 Trial Pro 压过已确认 Ultra；残缺 /usage 不反超完备 Ultra；0 模型通道不伪造最高优先级', () => {
    // 1) 未确认支持目标模型的 Trial Pro（modelConfirmed=false）排在已确认 Ultra（modelConfirmed=true）之后
    const unconfirmedTrial = computeAntigravitySlotRankKey({
      channel: 'gemini',
      modelConfirmed: false,
      quota: PAID_OR_TRIAL_QUOTA,
      usageGroupModelCounts: { gemini: 2, thirdParty: 3 },
    });
    const confirmedUltra = computeAntigravitySlotRankKey({
      channel: 'gemini',
      modelConfirmed: true,
      tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' },
      catalogModels: models(
        'gemini-4-neon',
        'gemini-4-carbon',
        'gemini-4-argon',
        'gemini-4-hydrogen',
        'gemini-pro-orchestrator-neon',
        'gemini-pro-orchestrator',
        'gemini-pro-orchestrator-argon',
        'gemini-3.8-flash',
        'claude-opus-5-5',
        'claude-sonnet-5-5',
        'gpt-oss-120b-medium',
      ),
      quota: PAID_OR_TRIAL_QUOTA,
    });
    expect(compareAntigravitySlotRankKeys(confirmedUltra, unconfirmedTrial)).toBeLessThan(0);

    // 2) REAL_USAGE（有 thirdParty 桶但缺 thirdParty description → 只有 { gemini: 8 }）：
    //    残缺 totalModels 记作 MAX_SAFE_INTEGER，绝不反超 11 模型的完备 Ultra
    const partialUsagePaidPro = computeAntigravitySlotRankKey({
      channel: 'gemini',
      modelConfirmed: true,
      quota: PAID_OR_TRIAL_QUOTA,
      usageGroupModelCounts: { gemini: 8 },
    });
    expect(partialUsagePaidPro.sameChannelModels).toBe(8);
    expect(partialUsagePaidPro.totalModels).toBe(Number.MAX_SAFE_INTEGER);
    expect(compareAntigravitySlotRankKeys(confirmedUltra, partialUsagePaidPro)).toBeLessThan(0);

    // 3) 目录中目标通道模型数为 0 时视为该通道范围未知，不输出 sameChannelModels=0 冒充最窄能力槽
    const thirdPartyOnlyCatalog = computeAntigravitySlotRankKey({
      channel: 'gemini',
      catalogModels: models('claude-opus-5-5', 'claude-sonnet-5-5'),
      quota: PAID_OR_TRIAL_QUOTA,
    });
    expect(thirdPartyOnlyCatalog.unknownScopeRank).toBe(1);
    expect(thirdPartyOnlyCatalog.sameChannelModels).toBe(Number.MAX_SAFE_INTEGER);
  });
});
