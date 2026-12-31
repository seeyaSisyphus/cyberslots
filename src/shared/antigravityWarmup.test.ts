import { describe, expect, it } from 'vitest';

import {
  antigravityAccountAvailableChannels,
  antigravityChannelForModel,
  antigravityRequiredQuotaWindows,
  clampAntigravityEffort,
  mergeAntigravityCatalogModels,
} from './antigravity';
import {
  areAllEnabledWarmupChannelsRolling,
  planAntigravityChannelWake,
  type AntigravityWarmupChannelLedger,
  antigravityModelsForChannel,
  antigravityWarmupCatalogFromWire,
  antigravityWarmupConfiguredAccounts,
  antigravityWarmupOutcomeMeta,
  antigravityWarmupTargetSlots,
  computeWarmupSlotAutoWakeAt,
  defaultAntigravityWarmupSettings,
  effectiveWarmupPrompt,
  evaluateChannelWarmupNeed,
  hasDueWarmupChannelReset,
  isWarmedInObservedCycle,
  mergeAntigravityWarmupPatch,
  normalizeWarmupChannelEffort,
  normalizeWarmupChannelModelId,
  resolveWarmupChannelSelection,
  resolveWarmupChannelUiState,
  sanitizeAntigravityWarmup,
} from './antigravityWarmup';

const NOW = 1_800_000_000_000;

describe('antigravityWarmup shared helpers', () => {
  it('按模型通道拆分并保留跨账号目录去重并集', () => {
    expect(antigravityChannelForModel('claude-opus-4-6-thinking')).toBe('thirdParty');
    expect(antigravityChannelForModel('gemini-3.1-pro-high')).toBe('gemini');
    expect(antigravityChannelForModel('gemini-4-argon-high')).toBe('gemini');
    expect(antigravityRequiredQuotaWindows('gemini')).toEqual(['5h', 'weekly']);

    const freeCatalog = [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low', 'high'], defaultEffort: 'low' }];
    const paidCatalog = [
      { slug: 'gemini-3-flash', efforts: ['medium', 'xhigh'] },
      { slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', efforts: ['low', 'high'], defaultEffort: 'high' },
      { slug: 'gemini-4-argon', displayName: 'Gemini 4 Argon', efforts: ['medium', 'high'] },
    ];
    const merged = mergeAntigravityCatalogModels(freeCatalog, paidCatalog);
    expect(merged.map((m) => m.slug)).toEqual(['gemini-3-flash', 'claude-sonnet-4-6', 'gemini-4-argon']);
    expect(merged[0]?.efforts).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(antigravityModelsForChannel(merged, 'thirdParty').map((m) => m.slug)).toEqual(['claude-sonnet-4-6']);
    expect(antigravityModelsForChannel(merged, 'gemini').map((m) => m.slug)).toEqual(['gemini-3-flash', 'gemini-4-argon']);

    // 跨槽归一去重：vendor 前缀与 effort-variant 折叠为同一逻辑模型，优先保留 canonical 基名
    const deduped = mergeAntigravityCatalogModels(
      [{ slug: 'google/gemini-4-argon-high', efforts: ['high'] }],
      [{ slug: 'gemini-4-argon', displayName: 'Gemini 4 Argon', efforts: ['low', 'medium'] }],
    );
    expect(deduped).toHaveLength(1);
    expect(deduped[0]).toMatchObject({
      slug: 'gemini-4-argon',
      displayName: 'Gemini 4 Argon',
      efforts: ['low', 'medium', 'high'],
    });

    // 目标槽思考档夹紧
    expect(clampAntigravityEffort('xhigh', ['low', 'medium', 'high'])).toBe('high');
    expect(clampAntigravityEffort('low', ['medium', 'high'], 'medium')).toBe('medium');
    expect(clampAntigravityEffort('high', ['low', 'high'])).toBe('high');
  });

  it('账号分级检测：缺省 quota 返回 undefined，有 windows 只暴露真实通道交集', () => {
    expect(antigravityAccountAvailableChannels(undefined)).toBeUndefined();
    expect(antigravityAccountAvailableChannels({ quota: undefined })).toBeUndefined();
    const freeChannels = antigravityAccountAvailableChannels({
      quota: {
        queriedAt: NOW,
        windows: [
          { channel: 'gemini', window: '5h', remainingFraction: 1 },
          { channel: 'gemini', window: 'weekly', remainingFraction: 1 },
        ],
      },
    });
    expect([...(freeChannels ?? [])]).toEqual(['gemini']);
  });

  it('sanitize 与 mergePatch 正确处理空值清除与跨端局部合并', () => {
    const def = defaultAntigravityWarmupSettings();
    expect(def.prompt).toBe('hi');
    expect(sanitizeAntigravityWarmup({ slots: [], prompt: '  ' }).slots).toEqual([]);
    expect(effectiveWarmupPrompt(sanitizeAntigravityWarmup({ prompt: '  ' }))).toBe('hi');

    const step1 = mergeAntigravityWarmupPatch(def, {
      enabled: true,
      slots: [5, 2, 1, -1, 0, 1.5, 2],
      prompt: 'ping',
      channels: {
        thirdParty: { modelId: 'claude-sonnet-4-6', effort: 'high' },
      },
    });
    expect(step1.slots).toEqual([1, 2, 5]);
    expect(step1.prompt).toBe('ping');
    expect(step1.channels.thirdParty).toEqual({ enabled: true, modelId: 'claude-sonnet-4-6', effort: 'high' });
    expect(step1.channels.gemini).toEqual({ enabled: true });

    const step2 = mergeAntigravityWarmupPatch(step1, {
      channels: {
        thirdParty: { modelId: null, effort: '' },
        gemini: { enabled: false },
      },
    });
    expect(step2.channels.thirdParty).toEqual({ enabled: true });
    expect(step2.channels.gemini).toEqual({ enabled: false });
    expect(step2.slots).toEqual([1, 2, 5]);
  });

  it('模型与思考深度解析：按通道过滤且旧 variant id 归一化', () => {
    const models = [
      { slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low', 'medium'], defaultEffort: 'low' },
      { slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', efforts: ['low', 'high'], defaultEffort: 'low' },
    ];
    expect(resolveWarmupChannelSelection({ enabled: true }, models, 'thirdParty')).toEqual({
      modelId: 'claude-sonnet-4-6',
      effort: 'low',
      efforts: ['low', 'high'],
      explicitModel: false,
    });
    expect(resolveWarmupChannelSelection({ enabled: true, modelId: 'claude-sonnet-4-6-high', effort: 'high' }, models, 'thirdParty')).toEqual({
      modelId: 'claude-sonnet-4-6',
      effort: 'high',
      efforts: ['low', 'high'],
      explicitModel: true,
    });
    expect(resolveWarmupChannelSelection({ enabled: true, modelId: 'claude-sonnet-4-6' }, models, 'gemini')).toEqual({
      modelId: 'gemini-3-flash',
      effort: 'low',
      efforts: ['low', 'medium'],
      explicitModel: false,
    });
    expect(resolveWarmupChannelSelection({ enabled: true, modelId: 'claude-sonnet-4-6' }, [models[1]!], 'gemini')).toBeUndefined();
  });

  it('自动预热跳过隐藏模型，显式旧 variant 当前模型仍保留 canonical 与档位', () => {
    const models = [
      { slug: 'gemini-hidden', efforts: ['low'], defaultEffort: 'low' },
      { slug: 'gemini-visible', efforts: ['low', 'high'], defaultEffort: 'high' },
      { slug: 'gemini-4-argon', displayName: 'Gemini Argon', efforts: ['low', 'high'], defaultEffort: 'low' },
    ];
    expect(resolveWarmupChannelSelection({ enabled: true }, models, 'gemini', ['gemini-hidden'])).toMatchObject({
      modelId: 'gemini-visible', effort: 'high', explicitModel: false,
    });
    expect(resolveWarmupChannelSelection(
      { enabled: true, modelId: 'gemini-4-argon-high', effort: 'high' },
      models,
      'gemini',
      ['gemini-4-argon'],
    )).toMatchObject({ modelId: 'gemini-4-argon', effort: 'high', efforts: ['low', 'high'], explicitModel: true });
  });

  it('resolveWarmupChannelUiState 严格对齐运行时解析：陈旧不支持档位回落默认，默认归一化为空串', () => {
    const models = [
      { slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', efforts: ['low', 'high'], defaultEffort: 'low' },
      { slug: 'claude-opus-4-6', displayName: 'Claude Opus 4.6', efforts: ['low', 'medium'] },
    ];
    // 陈旧不支持档位 max → 回落默认 low，且候选不包含 max
    const stale = resolveWarmupChannelUiState({ enabled: true, effort: 'max' }, models, 'thirdParty');
    expect(stale.defaultModelId).toBe('claude-sonnet-4-6');
    expect(stale.modelKnownInCatalog).toBe(true);
    expect(stale.modelDefaultEffort).toBe('low');
    expect(stale.effortChoices).toEqual(['low', 'high']);
    expect(stale.effectiveEffort).toBe('low');

    // 目录内无 defaultEffort 的模型 → effectiveEffort 为 ''
    const noDefEffort = resolveWarmupChannelUiState(
      { enabled: true, modelId: 'claude-opus-4-6' },
      models,
      'thirdParty',
    );
    expect(noDefEffort.modelDefaultEffort).toBeUndefined();
    expect(noDefEffort.effectiveEffort).toBe('');

    // 空桶/全隐藏 → resolved 为 undefined，defaultModelId 与 effectiveEffort 为 ''
    const hiddenAll = resolveWarmupChannelUiState(
      { enabled: true },
      models,
      'thirdParty',
      ['claude-sonnet-4-6', 'claude-opus-4-6'],
    );
    expect(hiddenAll.resolved).toBeUndefined();
    expect(hiddenAll.defaultModelId).toBe('');
    expect(hiddenAll.effectiveEffort).toBe('');

    // Option 2 归一化：选回首模型 / 默认档位 → ''
    expect(normalizeWarmupChannelModelId('claude-sonnet-4-6', 'claude-sonnet-4-6')).toBe('');
    expect(normalizeWarmupChannelModelId('claude-opus-4-6', 'claude-sonnet-4-6')).toBe('claude-opus-4-6');
    expect(normalizeWarmupChannelEffort('low', 'low')).toBe('');
    expect(normalizeWarmupChannelEffort('high', 'low')).toBe('high');
  });

  it('周限额刷新判定：处理账号缺桶、5h 耗尽、已滚动及同周期幂等去重', () => {
    const freeQuota = {
      queriedAt: NOW,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: 1 },
      ],
    };
    expect(evaluateChannelWarmupNeed('thirdParty', freeQuota, undefined, NOW)).toEqual({
      action: 'skip',
      outcome: 'skipped-tier',
    });
    expect(evaluateChannelWarmupNeed('gemini', freeQuota, undefined, NOW)).toEqual({
      action: 'warm',
    });

    const resetAt = NOW + 6 * 86_400_000;
    const activeQuota = {
      queriedAt: NOW,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 0.8 },
        { channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: 0.9, resetsAt: resetAt },
      ],
    };
    expect(evaluateChannelWarmupNeed('gemini', activeQuota, undefined, NOW)).toEqual({
      action: 'skip',
      outcome: 'skipped-cooldown',
      nextWakeAt: resetAt,
    });

    const staleQuota = {
      queriedAt: NOW,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: 1, resetsAt: NOW - 1_000 },
      ],
    };
    expect(evaluateChannelWarmupNeed('gemini', staleQuota, { lastWarmedResetsAt: NOW - 1_000 }, NOW)).toEqual({
      action: 'warm',
    });

    // 若重置发生在预热之前（lastWarmedAt >= weekly.resetsAt）且上游滞留旧 resetsAt<=now，应进入 12h 休眠冷却避免每 5 分钟重刷
    const lingeringExpiredQuota = {
      queriedAt: NOW,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: 1, resetsAt: NOW - 10 * 60_000 },
      ],
    };
    expect(
      evaluateChannelWarmupNeed(
        'gemini',
        lingeringExpiredQuota,
        { lastWarmedAt: NOW - 5 * 60_000 },
        NOW + 1_000,
      ),
    ).toEqual({
      action: 'skip',
      outcome: 'skipped-cooldown',
      nextWakeAt: NOW - 5 * 60_000 + 12 * 3_600_000,
    });

    // 清洗与合并丢弃跨通道错配 modelId（如 gemini 槽误写 claude 模型），未知 slug 保留
    const sanitizedCross = sanitizeAntigravityWarmup({
      channels: {
        gemini: { enabled: true, modelId: 'claude-sonnet-4-6' },
        thirdParty: { enabled: true, modelId: 'custom-experimental-model' },
      },
    });
    expect(sanitizedCross.channels.gemini?.modelId).toBeUndefined();
    expect(sanitizedCross.channels.thirdParty?.modelId).toBe('custom-experimental-model');

    const mergedCross = mergeAntigravityWarmupPatch(
      defaultAntigravityWarmupSettings(),
      { channels: { thirdParty: { modelId: 'gemini-3-flash' } } },
    );
    expect(mergedCross.channels.thirdParty?.modelId).toBeUndefined();

    const justWarmedQuota = {
      queriedAt: NOW,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: 1, resetsAt: resetAt },
      ],
    };
    expect(evaluateChannelWarmupNeed('gemini', justWarmedQuota, { lastWarmedResetsAt: resetAt, lastWarmedAt: NOW - 10_000 }, NOW)).toEqual({
      action: 'skip',
      outcome: 'skipped-cooldown',
      nextWakeAt: resetAt,
    });

    const exhausted5h = {
      queriedAt: NOW,
      windows: [
        { channel: 'thirdParty' as const, window: '5h' as const, remainingFraction: 0, resetsAt: NOW + 3_600_000 },
        { channel: 'thirdParty' as const, window: 'weekly' as const, remainingFraction: 1 },
      ],
    };
    expect(evaluateChannelWarmupNeed('thirdParty', exhausted5h, undefined, NOW)).toEqual({
      action: 'skip',
      outcome: 'skipped-cooldown',
      nextWakeAt: NOW + 3_600_000,
    });

    const floatNoiseExhausted5h = {
      queriedAt: NOW,
      windows: [
        { channel: 'thirdParty' as const, window: '5h' as const, remainingFraction: 0.0005, resetsAt: NOW + 3_600_000 },
        { channel: 'thirdParty' as const, window: 'weekly' as const, remainingFraction: 1 },
      ],
    };
    expect(evaluateChannelWarmupNeed('thirdParty', floatNoiseExhausted5h, undefined, NOW)).toEqual({
      action: 'skip',
      outcome: 'skipped-cooldown',
      nextWakeAt: NOW + 3_600_000,
    });

    // 无立即回查场景：休眠预热只记 lastWarmedAt，随后 7d 窗口内首次观测到 resetsAt 归属本周期并跳过重复预热
    const full7dReset = NOW + 7 * 86_400_000;
    const delayedCheckQuota = {
      queriedAt: NOW + 3_600_000,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: 1, resetsAt: full7dReset },
      ],
    };
    expect(isWarmedInObservedCycle({ lastWarmedAt: NOW }, full7dReset)).toBe(true);
    expect(evaluateChannelWarmupNeed('gemini', delayedCheckQuota, { lastWarmedAt: NOW }, NOW + 3_600_000)).toEqual({
      action: 'skip',
      outcome: 'skipped-cooldown',
      nextWakeAt: full7dReset,
    });
    // 若跨过 7d+1h 到了下一周的新周期，则不再归属旧次预热
    const nextCycleReset = NOW + 14 * 86_400_000;
    expect(isWarmedInObservedCycle({ lastWarmedAt: NOW }, nextCycleReset)).toBe(false);
    expect(isWarmedInObservedCycle({ lastWarmedAt: NOW, lastWarmedResetsAt: full7dReset }, nextCycleReset)).toBe(false);

    // 7d+1h 精确边界、服务端 ±5m 动态抖动容差与已绑定不同周期（lastWarmedResetsAt > lastWarmedAt）隔离
    const exactWindowEdge = NOW + 7 * 86_400_000 + 3_600_000;
    expect(isWarmedInObservedCycle({ lastWarmedAt: NOW }, exactWindowEdge)).toBe(true);
    expect(isWarmedInObservedCycle({ lastWarmedAt: NOW }, exactWindowEdge + 1)).toBe(false);
    expect(isWarmedInObservedCycle({ lastWarmedAt: NOW, lastWarmedResetsAt: NOW - 1_000 }, full7dReset)).toBe(true);
    expect(isWarmedInObservedCycle({ lastWarmedAt: NOW, lastWarmedResetsAt: full7dReset }, NOW + 5 * 86_400_000)).toBe(false);
    expect(isWarmedInObservedCycle({ lastWarmedAt: NOW, lastWarmedResetsAt: full7dReset }, full7dReset + 60_000)).toBe(true);

    // 跨周期边缘：旧周期结束前 2 分钟刚用过（命中 5m JUST_WARMED_GUARD_MS），新周期 resetsAt 已推进到 7d 后时，
    // nextWakeAt 只能延迟到 5m 保护窗结束，绝不能直接推到 7d 后跳过整个新周期
    const newCycleQuota = {
      queriedAt: NOW,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: 1, resetsAt: full7dReset },
      ],
    };
    expect(
      evaluateChannelWarmupNeed(
        'gemini',
        newCycleQuota,
        { lastWarmedAt: NOW - 2 * 60_000, lastWarmedResetsAt: NOW - 60_000 },
        NOW,
      ),
    ).toEqual({
      action: 'skip',
      outcome: 'skipped-cooldown',
      nextWakeAt: NOW - 2 * 60_000 + 5 * 60_000,
    });

    // hasDueWarmupChannelReset：若过 resetAt 后查到的 weekly 仍 < 99.9%（上游未翻新），不阻塞重刷；满额则 6h 内免强刷
    const defSettings = defaultAntigravityWarmupSettings();
    expect(
      hasDueWarmupChannelReset(
        { gemini: { lastObservedResetsAt: NOW - 60_000 } },
        { queriedAt: NOW - 10_000, windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 0.5, resetsAt: NOW - 60_000 }] },
        defSettings,
        NOW,
      ),
    ).toBe(true);
    expect(
      hasDueWarmupChannelReset(
        { gemini: { lastObservedResetsAt: NOW - 60_000 } },
        { queriedAt: NOW - 10_000, windows: [{ channel: 'gemini', window: 'weekly', remainingFraction: 1, resetsAt: NOW - 60_000 }] },
        defSettings,
        NOW,
      ),
    ).toBe(false);

    // computeWarmupSlotAutoWakeAt：离线 >24h 的陈旧 plannedWakeAt 让位于新掷的 nextAutoAt
    expect(
      computeWarmupSlotAutoWakeAt(
        { gemini: { plannedWakeAt: NOW - 30 * 3_600_000 } },
        NOW + 45 * 60_000,
        { slot: 1, isolated: false, status: 'unknown' },
        defSettings,
        NOW,
        undefined,
        6 * 3_600_000,
      ),
    ).toBe(NOW + 45 * 60_000);
  });

  it('派生 wire 目录、目标账号交集与结果标签口径在双端一致', () => {
    const wireCatalog = antigravityWarmupCatalogFromWire([
      { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', efforts: ['low', 'high'] },
      { value: 'gemini-3-flash', label: 'Gemini 3 Flash' },
    ]);
    expect(wireCatalog).toEqual([
      { slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', efforts: ['low', 'high'] },
      { slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: [] },
    ]);

    const multiPool = {
      activeSlot: 1 as const,
      queriedAt: NOW,
      multiAccountSupported: true,
      accounts: [
        { slot: 1 as const, isolated: false, configured: true, status: 'ready' as const },
        { slot: 2 as const, isolated: true, configured: true, status: 'auth-required' as const },
        { slot: 3 as const, isolated: true, configured: false, status: 'auth-required' as const },
        { slot: 4 as const, isolated: true, configured: true, status: 'unverified' as const },
      ],
    };
    expect(antigravityWarmupConfiguredAccounts(multiPool).map((a) => a.slot)).toEqual([1, 2]);
    expect(antigravityWarmupTargetSlots(multiPool, [1, 2, 3])).toEqual([1]);

    const singlePool = {
      activeSlot: 1 as const,
      queriedAt: NOW,
      multiAccountSupported: false,
      accounts: [
        { slot: 1 as const, isolated: false, configured: true, status: 'ready' as const },
        { slot: 2 as const, isolated: true, configured: true, status: 'ready' as const },
      ],
    };
    expect(antigravityWarmupTargetSlots(singlePool, [2])).toEqual([1]);

    expect(
      antigravityWarmupOutcomeMeta({
        channel: 'thirdParty',
        outcome: 'ok',
        modelId: 'claude-sonnet-4-6',
        at: NOW,
      }),
    ).toEqual({
      key: 'antigravityWarmupOutcomeOk',
      className: 'text-ok',
      suffix: 'claude-sonnet-4-6',
    });
    expect(
      antigravityWarmupOutcomeMeta({
        channel: 'gemini',
        outcome: 'error',
        error: 'acp crashed',
        at: NOW,
      }),
    ).toEqual({
      key: 'antigravityWarmupOutcomeError',
      className: 'text-err',
      rawError: 'acp crashed',
    });
  });
});

describe('antigravityWarmup · 唤醒计划与滚动判定', () => {
  const stagger = (): number => 60_000;
  const resetAt = NOW + 6 * 86_400_000;

  it('planAntigravityChannelWake：tier 跳过、冷却预约、休眠计划与重置计划复用', () => {
    const tierLedger: AntigravityWarmupChannelLedger = {};
    expect(planAntigravityChannelWake(tierLedger, { action: 'skip', outcome: 'skipped-tier' }, undefined, NOW, stagger)).toBe(false);
    const tierCleared: AntigravityWarmupChannelLedger = { plannedResetAt: 1, plannedWakeAt: 2 };
    expect(
      planAntigravityChannelWake(tierCleared, { action: 'skip', outcome: 'skipped-tier' }, undefined, NOW, stagger),
    ).toBe(true);
    expect(tierCleared.plannedResetAt).toBeUndefined();
    expect(tierCleared.plannedWakeAt).toBeUndefined();

    const cooldownValid: AntigravityWarmupChannelLedger = { plannedResetAt: resetAt, plannedWakeAt: resetAt + 1 };
    expect(
      planAntigravityChannelWake(
        cooldownValid,
        { action: 'skip', outcome: 'skipped-cooldown', nextWakeAt: resetAt },
        undefined,
        NOW,
        stagger,
      ),
    ).toBe(false);

    const cooldownNew: AntigravityWarmupChannelLedger = {};
    expect(
      planAntigravityChannelWake(
        cooldownNew,
        { action: 'skip', outcome: 'skipped-cooldown', nextWakeAt: resetAt },
        undefined,
        NOW,
        stagger,
      ),
    ).toBe(true);
    expect(cooldownNew.plannedResetAt).toBe(resetAt);
    expect(cooldownNew.plannedWakeAt).toBe(resetAt + 60_000);

    const futureWake: AntigravityWarmupChannelLedger = { plannedWakeAt: NOW + 5_000 };
    expect(
      planAntigravityChannelWake(
        futureWake,
        { action: 'skip', outcome: 'skipped-cooldown' },
        undefined,
        NOW,
        stagger,
      ),
    ).toBe(false);

    const staleWake: AntigravityWarmupChannelLedger = { plannedWakeAt: NOW - 5_000 };
    expect(
      planAntigravityChannelWake(
        staleWake,
        { action: 'skip', outcome: 'skipped-cooldown' },
        undefined,
        NOW,
        stagger,
      ),
    ).toBe(true);
    expect(staleWake.plannedWakeAt).toBe(NOW + 60_000);
    expect(staleWake.plannedResetAt).toBeUndefined();

    const matchingReset: AntigravityWarmupChannelLedger = { plannedResetAt: resetAt, plannedWakeAt: resetAt + 1 };
    expect(planAntigravityChannelWake(matchingReset, { action: 'warm' }, resetAt, NOW, stagger)).toBe(false);

    const matchingDormant: AntigravityWarmupChannelLedger = { plannedWakeAt: NOW + 1_000 };
    expect(planAntigravityChannelWake(matchingDormant, { action: 'warm' }, undefined, NOW, stagger)).toBe(false);

    const newReset: AntigravityWarmupChannelLedger = { plannedResetAt: 1, plannedWakeAt: 2 };
    expect(planAntigravityChannelWake(newReset, { action: 'warm' }, resetAt, NOW, stagger)).toBe(true);
    expect(newReset.plannedResetAt).toBe(resetAt);
    expect(newReset.plannedWakeAt).toBe(NOW + 60_000);

    const dormant: AntigravityWarmupChannelLedger = { plannedResetAt: 1 };
    expect(planAntigravityChannelWake(dormant, { action: 'warm' }, undefined, NOW, stagger)).toBe(true);
    expect(dormant.plannedResetAt).toBeUndefined();
    expect(dormant.plannedWakeAt).toBe(NOW + 60_000);

    // 休眠（resetsAt 缺失或已过期 <= NOW 且本周期内已预热）刚预热后必须沿用 12h 休眠冷却，不被 5m JUST_WARMED_GUARD_MS 覆盖
    const expiredQuota = {
      queriedAt: NOW,
      windows: [
        { channel: 'gemini' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'gemini' as const, window: 'weekly' as const, remainingFraction: 1, resetsAt: NOW - 120_000 },
      ],
    };
    const justWarmedAt = NOW - 60_000;
    expect(evaluateChannelWarmupNeed('gemini', expiredQuota, { lastWarmedAt: justWarmedAt }, NOW)).toEqual({
      action: 'skip',
      outcome: 'skipped-cooldown',
      nextWakeAt: justWarmedAt + 12 * 3_600_000,
    });
    const dormantOkLedger: AntigravityWarmupChannelLedger = {
      lastWarmedAt: justWarmedAt,
      plannedWakeAt: justWarmedAt + 12 * 3_600_000 + 60_000,
    };
    expect(
      planAntigravityChannelWake(
        dormantOkLedger,
        { action: 'skip', outcome: 'skipped-cooldown', nextWakeAt: justWarmedAt + 12 * 3_600_000 },
        NOW - 120_000,
        NOW,
        stagger,
      ),
    ).toBe(false);
    expect(dormantOkLedger.plannedResetAt).toBeUndefined();
    expect(dormantOkLedger.plannedWakeAt).toBe(justWarmedAt + 12 * 3_600_000 + 60_000);

    // 过期 weekly.resetsAt <= NOW 且已有到点休眠计划时，不得被重复推迟
    const dueExpiredLedger: AntigravityWarmupChannelLedger = { plannedWakeAt: NOW - 1_000 };
    expect(planAntigravityChannelWake(dueExpiredLedger, { action: 'warm' }, NOW - 10_000, NOW, stagger)).toBe(false);
    expect(dueExpiredLedger.plannedWakeAt).toBe(NOW - 1_000);

    // 错误显式冷却期（含刚刚到期）不得被新一轮 weekly reset plan 推回 now + stagger
    const activeErrorCooldown: AntigravityWarmupChannelLedger = {
      plannedResetAt: NOW + 4 * 3_600_000,
      plannedWakeAt: NOW + 5 * 3_600_000,
      lastResult: { channel: 'thirdParty', outcome: 'error', error: '5h limit', at: NOW },
    };
    expect(planAntigravityChannelWake(activeErrorCooldown, { action: 'warm' }, resetAt, NOW, stagger)).toBe(false);
    expect(activeErrorCooldown.plannedWakeAt).toBe(NOW + 5 * 3_600_000);

    // 刚到期的周期回落到 dormant(undefined) 时，清除已过期 plannedResetAt 并保留既有唤醒时间，不得二次叠加 stagger
    const expiredCycleToDormant: AntigravityWarmupChannelLedger = {
      plannedResetAt: NOW - 10_000,
      plannedWakeAt: NOW,
    };
    expect(planAntigravityChannelWake(expiredCycleToDormant, { action: 'warm' }, undefined, NOW, stagger)).toBe(true);
    expect(expiredCycleToDormant.plannedResetAt).toBeUndefined();
    expect(expiredCycleToDormant.plannedWakeAt).toBe(NOW);

    // 未来 resetsAt 被清空回 dormant 时，仍立即清除并重排 stagger，不死等原未来周期
    const futureCycleDropped: AntigravityWarmupChannelLedger = {
      plannedResetAt: NOW + 86_400_000,
      plannedWakeAt: NOW + 86_460_000,
    };
    expect(planAntigravityChannelWake(futureCycleDropped, { action: 'warm' }, undefined, NOW, stagger)).toBe(true);
    expect(futureCycleDropped.plannedResetAt).toBeUndefined();
    expect(futureCycleDropped.plannedWakeAt).toBe(NOW + 60_000);
  });

  it('areAllEnabledWarmupChannelsRolling：全禁用、quota 窗口、台账与观测滚动', () => {
    const settings = defaultAntigravityWarmupSettings();
    const disabled = {
      ...settings,
      channels: { thirdParty: { enabled: false }, gemini: { enabled: false } },
    };
    expect(areAllEnabledWarmupChannelsRolling(undefined, undefined, disabled, NOW)).toBe(true);
    expect(areAllEnabledWarmupChannelsRolling(undefined, undefined, settings, NOW)).toBe(false);

    const rollingQuota = {
      queriedAt: NOW,
      windows: [
        { channel: 'thirdParty' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'thirdParty' as const, window: 'weekly' as const, remainingFraction: 0.5, resetsAt: resetAt },
      ],
    };
    expect(areAllEnabledWarmupChannelsRolling(undefined, rollingQuota, settings, NOW)).toBe(true);

    const warmQuota = {
      queriedAt: NOW,
      windows: [
        { channel: 'thirdParty' as const, window: '5h' as const, remainingFraction: 1 },
        { channel: 'thirdParty' as const, window: 'weekly' as const, remainingFraction: 1 },
      ],
    };
    expect(areAllEnabledWarmupChannelsRolling(undefined, warmQuota, settings, NOW)).toBe(false);

    const tierLedger = {
      thirdParty: { lastResult: { channel: 'thirdParty' as const, outcome: 'skipped-tier' as const, at: NOW } },
      gemini: { lastResult: { channel: 'gemini' as const, outcome: 'skipped-tier' as const, at: NOW } },
    };
    expect(areAllEnabledWarmupChannelsRolling(tierLedger, undefined, settings, NOW)).toBe(true);
    expect(areAllEnabledWarmupChannelsRolling({ thirdParty: {} }, undefined, settings, NOW)).toBe(false);

    const exactLedger = {
      thirdParty: { lastWarmedResetsAt: resetAt },
      gemini: { lastWarmedResetsAt: resetAt },
    };
    expect(areAllEnabledWarmupChannelsRolling(exactLedger, undefined, settings, NOW)).toBe(true);

    const observedLedger = {
      thirdParty: { lastObservedResetsAt: resetAt, lastObservedRemaining: 0.5 },
      gemini: { lastObservedResetsAt: resetAt, lastObservedRemaining: 0.5 },
    };
    expect(areAllEnabledWarmupChannelsRolling(observedLedger, undefined, settings, NOW)).toBe(true);

    const fullObserved = {
      thirdParty: { lastObservedResetsAt: resetAt, lastObservedRemaining: 1 },
      gemini: { lastObservedResetsAt: resetAt, lastObservedRemaining: 1 },
    };
    expect(areAllEnabledWarmupChannelsRolling(fullObserved, undefined, settings, NOW)).toBe(false);

    const expired = {
      thirdParty: { lastObservedResetsAt: NOW - 1 },
      gemini: { lastObservedResetsAt: NOW - 1 },
    };
    expect(areAllEnabledWarmupChannelsRolling(expired, undefined, settings, NOW)).toBe(false);
  });
});
