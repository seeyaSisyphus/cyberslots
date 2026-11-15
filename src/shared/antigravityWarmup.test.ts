import { describe, expect, it } from 'vitest';

import {
  antigravityAccountAvailableChannels,
  antigravityChannelForModel,
  antigravityRequiredQuotaWindows,
  mergeAntigravityCatalogModels,
} from './antigravity';
import {
  antigravityModelsForChannel,
  antigravityWarmupCatalogFromWire,
  antigravityWarmupConfiguredAccounts,
  antigravityWarmupOutcomeMeta,
  antigravityWarmupTargetSlots,
  defaultAntigravityWarmupSettings,
  effectiveWarmupPrompt,
  evaluateChannelWarmupNeed,
  mergeAntigravityWarmupPatch,
  resolveWarmupChannelSelection,
  sanitizeAntigravityWarmup,
} from './antigravityWarmup';

const NOW = 1_800_000_000_000;

describe('antigravityWarmup shared helpers', () => {
  it('按模型通道拆分并保留跨账号目录去重并集', () => {
    expect(antigravityChannelForModel('claude-opus-4-6-thinking')).toBe('thirdParty');
    expect(antigravityChannelForModel('gemini-3.1-pro-high')).toBe('gemini');
    expect(antigravityChannelForModel('gemini-4-argon-high')).toBe('argon');
    expect(antigravityRequiredQuotaWindows('argon')).toEqual(['weekly']);

    const freeCatalog = [{ slug: 'gemini-3-flash', displayName: 'Gemini 3 Flash', efforts: ['low', 'medium'], defaultEffort: 'low' }];
    const paidCatalog = [
      { slug: 'gemini-3-flash', efforts: ['low', 'high'] },
      { slug: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', efforts: ['low', 'high'], defaultEffort: 'high' },
      { slug: 'gemini-4-argon', displayName: 'Gemini 4 Argon', efforts: ['medium', 'high'] },
    ];
    const merged = mergeAntigravityCatalogModels(freeCatalog, paidCatalog);
    expect(merged.map((m) => m.slug)).toEqual(['gemini-3-flash', 'claude-sonnet-4-6', 'gemini-4-argon']);
    expect(merged[0]?.efforts).toEqual(['low', 'medium', 'high']);
    expect(antigravityModelsForChannel(merged, 'thirdParty').map((m) => m.slug)).toEqual(['claude-sonnet-4-6']);
    expect(antigravityModelsForChannel(merged, 'argon').map((m) => m.slug)).toEqual(['gemini-4-argon']);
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
        argon: { enabled: false },
      },
    });
    expect(step2.channels.thirdParty).toEqual({ enabled: true });
    expect(step2.channels.argon).toEqual({ enabled: false });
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
    expect(resolveWarmupChannelSelection({ enabled: true, modelId: 'claude-sonnet-4-6' }, models, 'argon')).toBeUndefined();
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
        argon: { enabled: true, modelId: 'custom-experimental-model' },
      },
    });
    expect(sanitizedCross.channels.gemini?.modelId).toBeUndefined();
    expect(sanitizedCross.channels.argon?.modelId).toBe('custom-experimental-model');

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
