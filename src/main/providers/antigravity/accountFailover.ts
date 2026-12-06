import {
  antigravityModelKey,
  antigravityModelRequiresPro,
  antigravityQuotaHasProChannels,
  antigravityQuotaLacksChannel,
  type AntigravityAccountQuotaView,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
  type AntigravityQuotaChannel as KnownQuotaChannel,
  type AntigravityQuotaModelChannel,
} from '@shared/antigravity';

import { log } from '../../log/logger';
import {
  antigravityCatalogKeyForSlot,
  antigravityCatalogSupportsModel,
  getAntigravityCatalog,
  getAntigravityCatalogTier,
} from '../../engine/antigravity/antigravityCatalog';
import {
  compareAntigravityCapabilityPreference,
  computeAntigravitySlotRankKey,
  evaluateAntigravitySlotChannelHealth,
  isSlotProvenFree,
  type AntigravitySlotRankKey,
} from './accountCapabilityRank';
import {
  FAILOVER_SOFT_CAP_ACTIVE_SESSIONS,
  FAILOVER_SOFT_CAP_LOW_QUOTA_FRACTION,
} from './accountChannelHealth';
import { channelLowWindowsAllReset } from './accountQuotaCache';
import {
  antigravityChannelForModel,
  antigravityQuotaResetAt,
  antigravityQuotaStatus,
  antigravityUsageModelsInclude,
} from './antigravityQuota';
import type {
  AntigravityActiveSessionHint,
  AntigravityBalancedSlotOptions,
  AntigravityFailoverContext,
  AntigravityFailoverResult,
  AntigravityPreTurnContext,
  AntigravityPreTurnDecision,
  AntigravityPreTurnSwitchReason,
} from './ports';

const MAX_TRUSTED_COOLDOWN_REMAINING_MS = 8 * 86_400_000;
const FAILOVER_FAST_SWITCH_MIN_FRACTION = 0.05;

export interface AccountFailoverHost {
  now(): number;
  cliPath(): string | undefined;
  expectedCliVersion?(): string | undefined;
  isDisposed(): boolean;
  activeSlot(): AntigravityAccountSlotId;
  managedSlots(): readonly AntigravityAccountSlotId[];
  hasSlot(slot: AntigravityAccountSlotId): boolean;
  isLoggedOut(slot: AntigravityAccountSlotId): boolean;
  credentialIsolated(slot: AntigravityAccountSlotId): boolean;
  hasStoredCredentials(slot: AntigravityAccountSlotId): boolean;
  restricted(slot: AntigravityAccountSlotId): boolean;
  authBlocked(slot: AntigravityAccountSlotId): boolean;
  credentialsRefreshedSinceAuthRequired(slot: AntigravityAccountSlotId): boolean;
  onCredentialsRefreshed(slot: AntigravityAccountSlotId): void;
  isSlotUsable(slot: AntigravityAccountSlotId): boolean;
  isLoggingIn(slot: AntigravityAccountSlotId): boolean;
  slotCooldownFor(slot: AntigravityAccountSlotId, channel: AntigravityQuotaModelChannel): number;
  channelCooldownFor(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): number;
  setCooldown(
    slot: AntigravityAccountSlotId,
    channel: AntigravityQuotaModelChannel,
    until?: number,
    pin?: { minFraction: number; shortestResetAt?: number },
  ): void;
  knownView(slot: AntigravityAccountSlotId): AntigravityAccountView | undefined;
  knownQuota(slot: AntigravityAccountSlotId): AntigravityAccountQuotaView | undefined;
  candidateCacheFreshAvailable(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): boolean;
  recentHealthyAt(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): number | undefined;
  hasRecentHealthyModel(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel, modelKey: string): boolean;
  isSlotProDowngraded(slot: AntigravityAccountSlotId): boolean;
  usageGroupModelCounts(slot: AntigravityAccountSlotId): Partial<Record<KnownQuotaChannel, number>> | undefined;
  usageGroupModels(slot: AntigravityAccountSlotId): Partial<Record<KnownQuotaChannel, readonly string[]>> | undefined;
  modelDisplayName?(modelId: string): string | undefined;
  isChannelSuspected(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): boolean;
  noteQuotaSuspect(slot: AntigravityAccountSlotId, modelId: string): void;
  preferredSlotFor(channel: KnownQuotaChannel): AntigravityAccountSlotId | undefined;
  activeChannelLoad(
    slot: AntigravityAccountSlotId,
    channel: KnownQuotaChannel,
    context?: { sessionId?: string; activeSessions?: readonly AntigravityActiveSessionHint[] },
  ): number;
  activeSlotLoad(
    slot: AntigravityAccountSlotId,
    context?: { sessionId?: string; activeSessions?: readonly AntigravityActiveSessionHint[] },
  ): number;
  channelWindowMetrics(
    quota: AntigravityAccountQuotaView,
    channel: KnownQuotaChannel,
  ): { minFraction: number; shortestResetAt?: number } | undefined;
  queryAccount(slot: AntigravityAccountSlotId, force: boolean): Promise<AntigravityAccountView>;
  noteModelUnavailable(slot: AntigravityAccountSlotId, modelId: string): void;
  isModelKnownUnavailable(slot: AntigravityAccountSlotId, modelId: string): boolean;
  isSlotModelUnavailable?(slot: AntigravityAccountSlotId, modelId: string): boolean;
  hasRestrictedSlot?(): boolean;
  slotEffortsForModel?(
    slot: AntigravityAccountSlotId,
    modelId: string,
  ): { efforts: string[]; defaultEffort?: string } | undefined;
}

function slotRankKey(
  host: AccountFailoverHost,
  slot: AntigravityAccountSlotId,
  channel: AntigravityQuotaModelChannel,
  knownQuota: AntigravityAccountQuotaView | undefined,
  modelId?: string,
  cliVersion?: string,
): AntigravitySlotRankKey {
  const version = cliVersion ?? host.expectedCliVersion?.();
  const key = antigravityCatalogKeyForSlot(host.cliPath(), slot);
  const catalog = getAntigravityCatalog(key, version);
  const tier = catalog?.tier ?? getAntigravityCatalogTier(key, version);
  let modelConfirmed: boolean | undefined;
  if (modelId) {
    const catalogConfirmed = antigravityCatalogSupportsModel(key, modelId, version) === 'yes';
    if (channel !== 'unknown') {
      const modelKey = antigravityModelKey(modelId);
      modelConfirmed =
        catalogConfirmed ||
        (modelKey !== '' && host.hasRecentHealthyModel(slot, channel, modelKey)) ||
        antigravityUsageModelsInclude(host.usageGroupModels(slot), channel, modelId, host.modelDisplayName?.(modelId));
    } else {
      modelConfirmed = catalogConfirmed;
    }
  }
  return computeAntigravitySlotRankKey({
    channel,
    ...(modelConfirmed !== undefined ? { modelConfirmed } : {}),
    catalogModels: catalog?.models,
    tier,
    quota: knownQuota,
    usageGroupModelCounts: host.usageGroupModelCounts(slot),
  });
}

function slotProvenFree(
  host: AccountFailoverHost,
  slot: AntigravityAccountSlotId,
  knownQuota: AntigravityAccountQuotaView | undefined,
  cliVersion?: string,
): boolean {
  const version = cliVersion ?? host.expectedCliVersion?.();
  const tier = getAntigravityCatalogTier(antigravityCatalogKeyForSlot(host.cliPath(), slot), version);
  return isSlotProvenFree({ tier, quota: knownQuota });
}

function hasAnyRestrictedSlot(host: AccountFailoverHost): boolean {
  return host.hasRestrictedSlot
    ? host.hasRestrictedSlot()
    : host.managedSlots().some((s) => !host.isLoggedOut(s) && host.credentialIsolated(s) && host.restricted(s));
}

function isSlotUnavailableForModel(
  host: AccountFailoverHost,
  slot: AntigravityAccountSlotId,
  modelId: string,
): boolean {
  return host.isModelKnownUnavailable(slot, modelId) || host.isSlotModelUnavailable?.(slot, modelId) === true;
}

export function pickUsableAntigravitySlot(
  host: AccountFailoverHost,
  options?: { excludeSlot?: AntigravityAccountSlotId; modelId?: string; requireCatalogConfirmed?: boolean },
): AntigravityAccountSlotId | undefined {
  if (hasAnyRestrictedSlot(host)) return undefined;
  const now = host.now();
  const modelId = options?.modelId;
  const cliVersion = host.expectedCliVersion?.();
  const channel = modelId ? antigravityChannelForModel(modelId) : 'unknown';
  const candidates: Array<{
    slot: AntigravityAccountSlotId;
    unavailableRank: number;
    catalogRank: number;
    lacksRank: number;
    rankKey: AntigravitySlotRankKey;
    cooldownRank: number;
    exhaustedRank: number;
    suspectedRank: number;
    activeRank: number;
  }> = [];
  for (const slot of host.managedSlots()) {
    if (slot === options?.excludeSlot || !host.isSlotUsable(slot) || host.isLoggingIn(slot)) continue;
    const knownQuota = host.knownQuota(slot);
    const catalogSupport = modelId
      ? antigravityCatalogSupportsModel(antigravityCatalogKeyForSlot(host.cliPath(), slot), modelId, cliVersion)
      : 'unknown';
    if (options?.requireCatalogConfirmed && modelId && catalogSupport !== 'yes') continue;
    const channelHealth = evaluateAntigravitySlotChannelHealth(knownQuota, channel, (ch) =>
      host.isChannelSuspected(slot, ch),
    );
    candidates.push({
      slot,
      unavailableRank:
        modelId && (host.isModelKnownUnavailable(slot, modelId) || host.isSlotModelUnavailable?.(slot, modelId) === true)
          ? 1
          : 0,
      catalogRank: catalogSupport === 'no' ? 1 : 0,
      lacksRank: channel !== 'unknown' && antigravityQuotaLacksChannel(knownQuota, channel) ? 1 : 0,
      rankKey: slotRankKey(host, slot, channel, knownQuota, modelId, cliVersion),
      cooldownRank: host.slotCooldownFor(slot, channel) > now ? 1 : 0,
      exhaustedRank: channelHealth.exhausted ? 1 : 0,
      suspectedRank: channelHealth.suspected ? 1 : 0,
      activeRank: slot === host.activeSlot() ? 0 : 1,
    });
  }
  candidates.sort(
    (a, b) =>
      a.unavailableRank - b.unavailableRank ||
      a.catalogRank - b.catalogRank ||
      a.lacksRank - b.lacksRank ||
      a.rankKey.freeRank - b.rankKey.freeRank ||
      a.cooldownRank - b.cooldownRank ||
      a.exhaustedRank - b.exhaustedRank ||
      a.suspectedRank - b.suspectedRank ||
      compareAntigravityCapabilityPreference(a.rankKey, b.rankKey) ||
      a.activeRank - b.activeRank ||
      a.slot - b.slot,
  );
  return candidates[0]?.slot;
}

/**
 * 并发赛马角色 / XAgent 子代理开局负载均衡选槽：
 * - 遵守 403 受限全池熔断、冷却/耗尽/疑似 429 与实测目录资格排除；
 * - Free 档严格垫底；非 Free 槽按「过载 → 低余量 → 最小足够能力面（Trial 优先、Ultra 优先于 Pro）→ 活跃负载」分散；
 * - 全部负载为 0 且能力面一致时，回落 `preferredSlot` / `activeSlot`，保持单任务默认行为。
 */
export function pickBalancedAntigravitySlot(
  host: AccountFailoverHost,
  options?: AntigravityBalancedSlotOptions,
): AntigravityAccountSlotId | undefined {
  if (host.isDisposed()) return undefined;
  const slots = host.managedSlots();
  if (!slots.some((s) => s !== 1 && host.credentialIsolated(s))) return undefined;
  if (hasAnyRestrictedSlot(host)) return undefined;
  const now = host.now();
  const modelId = options?.modelId;
  const cliVersion = host.expectedCliVersion?.();
  const requestedEffort = options?.effort?.trim() || undefined;
  const channel = modelId ? antigravityChannelForModel(modelId) : 'unknown';
  const activeSlot = host.activeSlot();
  const preferredSlot = options?.preferredSlot ?? activeSlot;
  const activeSessions = options?.activeSessions;

  const candidates: Array<{
    slot: AntigravityAccountSlotId;
    catalogSupport: 'yes' | 'no' | 'unknown';
    effortConfirmed: boolean;
    effortExplicitlyUnsupported: boolean;
    errorRank: number;
    overloadedRank: number;
    lowQuotaRank: number;
    activeLoad: number;
    rankKey: AntigravitySlotRankKey;
    confirmedHealthyRank: number;
    remainingFraction: number;
    preferredRank: number;
    activeRank: number;
  }> = [];

  for (const slot of slots) {
    if (slot === options?.excludeSlot || !host.isSlotUsable(slot) || host.isLoggingIn(slot)) continue;
    if (modelId && (host.isModelKnownUnavailable(slot, modelId) || host.isSlotModelUnavailable?.(slot, modelId) === true)) {
      continue;
    }
    const catalogSupport = modelId
      ? antigravityCatalogSupportsModel(antigravityCatalogKeyForSlot(host.cliPath(), slot), modelId, cliVersion)
      : 'unknown';
    if (catalogSupport === 'no') continue;
    if (options?.requireCatalogConfirmed && modelId && catalogSupport !== 'yes') continue;
    const knownQuota = host.knownQuota(slot);
    if (channel !== 'unknown' && antigravityQuotaLacksChannel(knownQuota, channel)) continue;
    if (host.slotCooldownFor(slot, channel) > now) continue;
    if (evaluateAntigravitySlotChannelHealth(knownQuota, channel, (ch) => host.isChannelSuspected(slot, ch)).blocked) {
      continue;
    }

    const loadContext = {
      ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
      ...(activeSessions ? { activeSessions } : {}),
    };
    const activeLoad =
      channel !== 'unknown'
        ? host.activeChannelLoad(slot, channel, loadContext)
        : host.activeSlotLoad(slot, loadContext);
    const metrics = channel !== 'unknown' && knownQuota ? host.channelWindowMetrics(knownQuota, channel) : undefined;
    const lowQuota = metrics !== undefined && metrics.minFraction < FAILOVER_SOFT_CAP_LOW_QUOTA_FRACTION;
    const softCap = lowQuota ? 1 : FAILOVER_SOFT_CAP_ACTIVE_SESSIONS;
    const viewStatus = host.knownView(slot)?.status;
    const confirmedHealthy =
      channel !== 'unknown' &&
      (host.candidateCacheFreshAvailable(slot, channel) || host.recentHealthyAt(slot, channel) !== undefined);
    const slotEfforts = modelId && requestedEffort ? host.slotEffortsForModel?.(slot, modelId) : undefined;
    const effortConfirmed = Boolean(requestedEffort && slotEfforts && slotEfforts.efforts.includes(requestedEffort));
    const effortExplicitlyUnsupported = Boolean(
      requestedEffort && slotEfforts && slotEfforts.efforts.length > 0 && !effortConfirmed,
    );
    candidates.push({
      slot,
      catalogSupport,
      effortConfirmed,
      effortExplicitlyUnsupported,
      errorRank: viewStatus === 'error' ? 1 : 0,
      overloadedRank: activeLoad >= softCap ? 1 : 0,
      lowQuotaRank: lowQuota ? 1 : 0,
      activeLoad,
      rankKey: slotRankKey(host, slot, channel, knownQuota, modelId),
      confirmedHealthyRank: confirmedHealthy ? 0 : 1,
      remainingFraction: metrics?.minFraction ?? -1,
      preferredRank: slot === preferredSlot ? 0 : 1,
      activeRank: slot === activeSlot ? 0 : 1,
    });
  }

  const hasConfirmedEffortCandidate = Boolean(requestedEffort) && candidates.some((c) => c.effortConfirmed);
  candidates.sort(
    (a, b) =>
      a.rankKey.freeRank - b.rankKey.freeRank ||
      a.errorRank - b.errorRank ||
      a.overloadedRank - b.overloadedRank ||
      a.lowQuotaRank - b.lowQuotaRank ||
      (a.overloadedRank > 0 ? a.activeLoad - b.activeLoad : 0) ||
      (hasConfirmedEffortCandidate
        ? (a.effortExplicitlyUnsupported ? 1 : 0) - (b.effortExplicitlyUnsupported ? 1 : 0)
        : 0) ||
      compareAntigravityCapabilityPreference(a.rankKey, b.rankKey) ||
      a.activeLoad - b.activeLoad ||
      (hasConfirmedEffortCandidate ? (a.effortConfirmed ? 0 : 1) - (b.effortConfirmed ? 0 : 1) : 0) ||
      (modelId ? (a.catalogSupport === 'yes' ? 0 : 1) - (b.catalogSupport === 'yes' ? 0 : 1) : 0) ||
      a.confirmedHealthyRank - b.confirmedHealthyRank ||
      b.remainingFraction - a.remainingFraction ||
      a.preferredRank - b.preferredRank ||
      a.activeRank - b.activeRank ||
      a.slot - b.slot,
  );
  return candidates[0]?.slot;
}

async function verifyFailoverSource(
  host: AccountFailoverHost,
  current: AntigravityAccountSlotId,
  modelId: string,
  channel: AntigravityQuotaModelChannel,
  isModelUnavailable: boolean,
  context?: AntigravityFailoverContext,
): Promise<AntigravityFailoverResult | 'ok' | 'source-model-unavailable'> {
  if (isModelUnavailable) {
    if (
      host.hasSlot(current) &&
      !host.isLoggedOut(current) &&
      host.credentialIsolated(current) &&
      host.hasStoredCredentials(current)
    ) {
      const source = await host.queryAccount(current, true);
      if (source.status === 'restricted' || host.restricted(current)) return { kind: 'restricted' };
    }
    return 'ok';
  }
  const now = host.now();
  const explicitResetMs = context?.quotaResetMs;
  const explicitResetAt = explicitResetMs !== undefined && explicitResetMs > 0 ? now + explicitResetMs : undefined;
  const channelCooldown = channel !== 'unknown' ? host.channelCooldownFor(current, channel) : 0;
  if (
    channel !== 'unknown' &&
    !host.authBlocked(current) &&
    channelCooldown > now &&
    channelCooldown - now <= MAX_TRUSTED_COOLDOWN_REMAINING_MS
  ) {
    return 'ok';
  }
  host.noteQuotaSuspect(current, modelId);

  const source = await host.queryAccount(current, true);
  if (source.status === 'restricted' || host.restricted(current)) return { kind: 'restricted' };
  if (source.status !== 'ready') return { kind: 'unconfirmed' };
  const quotaStatus = antigravityQuotaStatus(source.quota, channel);
  // 若源槽在目标通道确实已耗尽，必须先记冷却并按正常额度切号处理；
  // 绝不能因 `proDowngraded` 抢先误判为 `model-unavailable` 而跳过冷却并污染基础模型黑名单。
  if (quotaStatus === 'exhausted') {
    const reset =
      source.quota && channel !== 'unknown'
        ? (antigravityQuotaResetAt(source.quota, channel) ?? explicitResetAt)
        : explicitResetAt;
    host.setCooldown(current, channel, reset);
    return 'ok';
  }
  const sourceCatalogSupport = antigravityCatalogSupportsModel(
    antigravityCatalogKeyForSlot(host.cliPath(), current),
    modelId,
    host.expectedCliVersion?.(),
  );
  const sourceUsageModels = host.usageGroupModels(current);
  const sourceHasUsageList = channel !== 'unknown' && Boolean(sourceUsageModels?.[channel]?.length);
  const sourceConfirmed =
    sourceCatalogSupport === 'yes' ||
    (sourceHasUsageList &&
      antigravityUsageModelsInclude(sourceUsageModels, channel, modelId, host.modelDisplayName?.(modelId)));
  const downgradedLostModel =
    host.isSlotProDowngraded(current) &&
    !sourceConfirmed &&
    (sourceHasUsageList || antigravityModelRequiresPro(modelId));
  if (
    sourceCatalogSupport === 'no' ||
    host.isModelKnownUnavailable(current, modelId) ||
    downgradedLostModel
  ) {
    log.info('engine.antigravity', 'failover source lost model access; treating as model-unavailable', {
      slot: current,
      modelId,
      channel,
    });
    return 'source-model-unavailable';
  }
  if (quotaStatus === 'unknown') return { kind: 'unconfirmed' };
  if (explicitResetMs === undefined || channel === 'unknown' || !source.quota) return { kind: 'unconfirmed' };
  const afterNow = host.now();
  if (explicitResetAt === undefined || explicitResetAt > afterNow) {
    const until = explicitResetAt ?? afterNow + 30_000;
    const pin = explicitResetAt !== undefined ? host.channelWindowMetrics(source.quota, channel) : undefined;
    host.setCooldown(current, channel, until, pin);
  }
  log.info('engine.antigravity', 'failover confirmed by explicit reset despite /usage available', {
    slot: current,
    channel,
    modelId,
    resetMs: explicitResetMs,
  });
  return 'ok';
}

function fastSwitchCandidateReason(
  host: AccountFailoverHost,
  slot: AntigravityAccountSlotId,
  modelId: string,
  channel: AntigravityQuotaModelChannel,
  catalogSupport: ReturnType<typeof antigravityCatalogSupportsModel>,
  now: number,
): AntigravityPreTurnSwitchReason | undefined {
  if (
    channel === 'unknown' ||
    host.isLoggingIn(slot) ||
    host.isChannelSuspected(slot, channel) ||
    host.slotCooldownFor(slot, channel) > now
  ) {
    return undefined;
  }
  const knownQuota = host.knownQuota(slot);
  const provenFree = slotProvenFree(host, slot, knownQuota);
  if (host.candidateCacheFreshAvailable(slot, channel)) {
    if (isSlotUnavailableForModel(host, slot, modelId)) return undefined;
    return 'cached-quota';
  }
  const viewStatus = host.knownView(slot)?.status;
  if (
    viewStatus === 'error' ||
    viewStatus === 'auth-required' ||
    viewStatus === 'restricted' ||
    viewStatus === 'unverified'
  ) {
    return undefined;
  }
  const healthyAt = host.recentHealthyAt(slot, channel);
  if (healthyAt === undefined) return undefined;
  // 无目录缓存的槽，优先凭同模型成功记录或 `/usage` 模型清单确认支持，避免 Trial Pro / Free 跑过基础模型后被盲切去跑未验证的高阶模型；
  // 仅在既无目录也无 `/usage` 模型清单（旧 CLI / 纯额度视图）时，才对已确认有 Pro 通道的非 Free 槽放行同通道 Signal (b)。
  const modelKey = antigravityModelKey(modelId);
  const usageModels = host.usageGroupModels(slot);
  const hasUsageModelList = Boolean(usageModels?.[channel]?.length);
  const modelHealthy =
    catalogSupport === 'yes' ||
    (modelKey !== '' && host.hasRecentHealthyModel(slot, channel, modelKey)) ||
    (hasUsageModelList
      ? antigravityUsageModelsInclude(usageModels, channel, modelId, host.modelDisplayName?.(modelId))
      : !provenFree && antigravityQuotaHasProChannels(knownQuota));
  if (!modelHealthy) return undefined;
  if (knownQuota) {
    if (antigravityQuotaStatus(knownQuota, channel) === 'exhausted' && knownQuota.queriedAt >= healthyAt) {
      return undefined;
    }
    const metrics = host.channelWindowMetrics(knownQuota, channel);
    if (
      metrics &&
      metrics.minFraction < FAILOVER_FAST_SWITCH_MIN_FRACTION &&
      !channelLowWindowsAllReset(knownQuota, channel, FAILOVER_FAST_SWITCH_MIN_FRACTION, now)
    ) {
      return undefined;
    }
  }
  return 'recent-healthy';
}

function computeSoftCapMetrics(
  host: AccountFailoverHost,
  slot: AntigravityAccountSlotId,
  channel: AntigravityQuotaModelChannel,
  knownQuota: AntigravityAccountQuotaView | undefined,
  context?: { sessionId?: string; activeSessions?: readonly AntigravityActiveSessionHint[] },
): { activeLoad: number; overloadedRank: number } {
  const activeLoad = channel !== 'unknown' ? host.activeChannelLoad(slot, channel, context) : 0;
  const metrics = channel !== 'unknown' && knownQuota ? host.channelWindowMetrics(knownQuota, channel) : undefined;
  const softCap =
    metrics !== undefined && metrics.minFraction < FAILOVER_SOFT_CAP_LOW_QUOTA_FRACTION
      ? 1
      : FAILOVER_SOFT_CAP_ACTIVE_SESSIONS;
  return { activeLoad, overloadedRank: activeLoad >= softCap ? 1 : 0 };
}

interface RankedCandidate {
  slot: AntigravityAccountSlotId;
  rankKey: AntigravitySlotRankKey;
  suspectedRank: number;
  overloadedRank: number;
  activeLoad: number;
  activeRank: number;
  channelPreferredRank: number;
}

function compareRankedCandidates(a: RankedCandidate, b: RankedCandidate): number {
  return (
    a.rankKey.freeRank - b.rankKey.freeRank ||
    a.suspectedRank - b.suspectedRank ||
    a.overloadedRank - b.overloadedRank ||
    (a.overloadedRank > 0 ? a.activeLoad - b.activeLoad : 0) ||
    compareAntigravityCapabilityPreference(a.rankKey, b.rankKey) ||
    a.activeRank - b.activeRank ||
    a.channelPreferredRank - b.channelPreferredRank ||
    a.slot - b.slot
  );
}

export function isAntigravitySlotOverloaded(
  host: AccountFailoverHost,
  slot: AntigravityAccountSlotId,
  modelId: string,
  context?: { sessionId?: string; activeSessions?: readonly AntigravityActiveSessionHint[] },
): boolean {
  const channel = antigravityChannelForModel(modelId);
  if (channel === 'unknown') return false;
  return computeSoftCapMetrics(host, slot, channel, host.knownQuota(slot), context).overloadedRank > 0;
}

function slotPassesCandidateFilter(
  host: AccountFailoverHost,
  slot: AntigravityAccountSlotId,
  modelId: string,
  channel: AntigravityQuotaModelChannel,
  skipProvenFree: boolean,
  now: number,
): { catalogSupport: ReturnType<typeof antigravityCatalogSupportsModel>; knownQuota: AntigravityAccountQuotaView | undefined } | undefined {
  if (host.isLoggedOut(slot) || !host.credentialIsolated(slot)) return undefined;
  if (host.restricted(slot) || !host.hasStoredCredentials(slot) || host.isLoggingIn(slot)) return undefined;
  if (host.authBlocked(slot) && !host.credentialsRefreshedSinceAuthRequired(slot)) return undefined;
  if (isSlotUnavailableForModel(host, slot, modelId)) return undefined;
  const cliVersion = host.expectedCliVersion?.();
  const catalogSupport = antigravityCatalogSupportsModel(antigravityCatalogKeyForSlot(host.cliPath(), slot), modelId, cliVersion);
  if (catalogSupport === 'no') return undefined;
  const knownQuota = host.knownQuota(slot);
  if (antigravityQuotaLacksChannel(knownQuota, channel)) return undefined;
  if (skipProvenFree && catalogSupport !== 'yes' && slotProvenFree(host, slot, knownQuota, cliVersion)) return undefined;
  if (host.slotCooldownFor(slot, channel) > now) return undefined;
  if (antigravityQuotaStatus(knownQuota, channel) === 'exhausted') return undefined;
  return { catalogSupport, knownQuota };
}

/** 判断是否还存在任何可被实时探测唤醒的非 Free 候选槽（不过滤过载、疑似或重置时刻已过的旧耗尽缓存），严守 Free 严格垫底红线。 */
function hasAnyOtherNonFreeCandidate(
  host: AccountFailoverHost,
  excludeSlots: readonly AntigravityAccountSlotId[],
  modelId: string,
  channel: AntigravityQuotaModelChannel,
  now: number,
): boolean {
  if (channel === 'unknown') return false;
  const excluded = new Set(excludeSlots);
  for (const slot of host.managedSlots()) {
    if (excluded.has(slot)) continue;
    if (host.isLoggedOut(slot) || !host.credentialIsolated(slot)) continue;
    if (host.restricted(slot) || !host.hasStoredCredentials(slot) || host.isLoggingIn(slot)) continue;
    if (host.authBlocked(slot) && !host.credentialsRefreshedSinceAuthRequired(slot)) continue;
    if (isSlotUnavailableForModel(host, slot, modelId)) continue;
    const cliVersion = host.expectedCliVersion?.();
    const catalogSupport = antigravityCatalogSupportsModel(antigravityCatalogKeyForSlot(host.cliPath(), slot), modelId, cliVersion);
    if (catalogSupport === 'no') continue;
    const knownQuota = host.knownQuota(slot);
    if (antigravityQuotaLacksChannel(knownQuota, channel)) continue;
    if (slotProvenFree(host, slot, knownQuota, cliVersion)) continue;
    if (host.slotCooldownFor(slot, channel) > now) continue;
    if (antigravityQuotaStatus(knownQuota, channel) === 'exhausted' && knownQuota) {
      const reset = antigravityQuotaResetAt(knownQuota, channel);
      if (reset !== undefined && reset > now) continue;
    }
    return true;
  }
  return false;
}

export function hasOtherNonOverloadedCandidate(
  host: AccountFailoverHost,
  excludeSlots: readonly AntigravityAccountSlotId[],
  modelId: string,
  context?: { sessionId?: string; activeSessions?: readonly AntigravityActiveSessionHint[] },
  requireNonFree = true,
): boolean {
  const channel = antigravityChannelForModel(modelId);
  if (channel === 'unknown') return false;
  const now = host.now();
  const excluded = new Set(excludeSlots);
  for (const slot of host.managedSlots()) {
    if (excluded.has(slot)) continue;
    const filtered = slotPassesCandidateFilter(host, slot, modelId, channel, false, now);
    if (!filtered || host.isChannelSuspected(slot, channel)) continue;
    if (requireNonFree && slotProvenFree(host, slot, filtered.knownQuota)) continue;
    if (computeSoftCapMetrics(host, slot, channel, filtered.knownQuota, context).overloadedRank === 0) return true;
  }
  return false;
}

export type CoalescedWaiterSwitchPlan =
  | { action: 'use'; slot: AntigravityAccountSlotId }
  | { action: 'reprobe'; fallbackSlot?: AntigravityAccountSlotId }
  | { action: 'return'; result: AntigravityFailoverResult };

export function pickSwitchSlotForCoalescedWaiter(
  host: AccountFailoverHost,
  current: AntigravityAccountSlotId,
  sharedSlot: AntigravityAccountSlotId,
  modelId: string,
  context?: AntigravityFailoverContext,
): CoalescedWaiterSwitchPlan {
  if (host.isDisposed()) return { action: 'return', result: { kind: 'unconfirmed' } };
  if (host.restricted(current) || hasAnyRestrictedSlot(host)) {
    return { action: 'return', result: { kind: 'restricted' } };
  }
  const channel = antigravityChannelForModel(modelId);
  const skipProvenFree = (context?.reason ?? 'quota') === 'model-unavailable';
  const now = host.now();
  const activeSlot = host.activeSlot();
  const preferredSlot = channel !== 'unknown' ? host.preferredSlotFor(channel) : undefined;
  const ready: RankedCandidate[] = [];

  for (const slot of host.managedSlots()) {
    if (slot === current) continue;
    const filtered = slotPassesCandidateFilter(host, slot, modelId, channel, skipProvenFree, now);
    if (!filtered) continue;
    if (slot === sharedSlot) {
      if (channel !== 'unknown' && host.isChannelSuspected(slot, channel)) continue;
    } else {
      if (
        channel === 'unknown' ||
        fastSwitchCandidateReason(host, slot, modelId, channel, filtered.catalogSupport, now) === undefined
      ) {
        continue;
      }
    }
    const softCap = computeSoftCapMetrics(host, slot, channel, filtered.knownQuota, context);
    ready.push({
      slot,
      rankKey: slotRankKey(host, slot, channel, filtered.knownQuota, modelId),
      suspectedRank: 0,
      overloadedRank: softCap.overloadedRank,
      activeLoad: softCap.activeLoad,
      activeRank: slot === activeSlot ? 0 : 1,
      channelPreferredRank: preferredSlot !== undefined && slot === preferredSlot ? 0 : 1,
    });
  }

  ready.sort(compareRankedCandidates);
  const best = ready[0];
  if (!best) return { action: 'reprobe' };
  if (channel === 'unknown' || (best.rankKey.freeRank === 0 && best.overloadedRank === 0)) {
    return { action: 'use', slot: best.slot };
  }
  const exclude = [current, ...ready.map((r) => r.slot)];
  if (best.rankKey.freeRank === 1) {
    if (hasAnyOtherNonFreeCandidate(host, exclude, modelId, channel, now)) {
      return { action: 'reprobe', fallbackSlot: best.slot };
    }
    return { action: 'use', slot: best.slot };
  }
  if (hasOtherNonOverloadedCandidate(host, exclude, modelId, context, true)) {
    return { action: 'reprobe', fallbackSlot: best.slot };
  }
  return { action: 'use', slot: best.slot };
}

export function pickPreTurnAntigravityFailover(
  host: AccountFailoverHost,
  current: AntigravityAccountSlotId | undefined,
  modelId: string,
  context?: AntigravityPreTurnContext,
): AntigravityPreTurnDecision {
  if (host.isDisposed() || !host.credentialIsolated(2)) return { kind: 'stay' };
  const channel = antigravityChannelForModel(modelId);
  if (channel === 'unknown') return { kind: 'stay' };
  const now = host.now();
  const fromSlot = current ?? host.activeSlot();
  const cd = host.channelCooldownFor(fromSlot, channel);
  if (cd <= now || cd - now > MAX_TRUSTED_COOLDOWN_REMAINING_MS) return { kind: 'stay' };
  if (host.restricted(fromSlot)) return { kind: 'stay' };
  for (const s of host.managedSlots()) {
    if (!host.isLoggedOut(s) && host.credentialIsolated(s) && host.restricted(s)) return { kind: 'stay' };
  }

  const activeSlot = host.activeSlot();
  const preferredSlot = host.preferredSlotFor(channel);
  const candidates: Array<RankedCandidate & { reason: AntigravityPreTurnSwitchReason }> = [];
  for (const slot of host.managedSlots()) {
    if (slot === fromSlot || host.isLoggedOut(slot) || !host.credentialIsolated(slot)) continue;
    if (!host.hasStoredCredentials(slot) || host.isLoggingIn(slot)) continue;
    if (host.authBlocked(slot)) continue;
    if (isSlotUnavailableForModel(host, slot, modelId)) continue;
    const cliVersion = host.expectedCliVersion?.();
    const catalogSupport = antigravityCatalogSupportsModel(antigravityCatalogKeyForSlot(host.cliPath(), slot), modelId, cliVersion);
    if (catalogSupport === 'no') continue;
    const knownQuota = host.knownQuota(slot);
    if (antigravityQuotaLacksChannel(knownQuota, channel)) continue;
    if (host.slotCooldownFor(slot, channel) > now) continue;
    if (antigravityQuotaStatus(knownQuota, channel) === 'exhausted') continue;
    const reason = fastSwitchCandidateReason(host, slot, modelId, channel, catalogSupport, now);
    if (!reason) continue;
    const softCap = computeSoftCapMetrics(host, slot, channel, knownQuota, context);
    candidates.push({
      slot,
      reason,
      rankKey: slotRankKey(host, slot, channel, knownQuota, modelId, cliVersion),
      suspectedRank: 0,
      overloadedRank: softCap.overloadedRank,
      activeLoad: softCap.activeLoad,
      activeRank: slot === activeSlot ? 0 : 1,
      channelPreferredRank: preferredSlot !== undefined && slot === preferredSlot ? 0 : 1,
    });
  }
  if (candidates.length === 0) return { kind: 'stay' };
  candidates.sort(compareRankedCandidates);
  const best = candidates[0]!;
  // 若唯一命中快切的是 Free 槽，而池里尚有任何可被实时探测唤醒的非 Free 候选槽（哪怕过载/疑似/刚过重置点），
  // 一律返回 stay 交由实时容灾链路唤醒非 Free 槽，绝不抢先切去 Free。
  if (
    best.rankKey.freeRank === 1 &&
    hasAnyOtherNonFreeCandidate(host, [fromSlot, ...candidates.map((c) => c.slot)], modelId, channel, now)
  ) {
    return { kind: 'stay' };
  }
  return { kind: 'switch', fromSlot, toSlot: best.slot, reason: best.reason };
}

export async function evaluateAntigravityFailover(
  host: AccountFailoverHost,
  current: AntigravityAccountSlotId,
  modelId: string,
  context?: AntigravityFailoverContext,
  options?: { skipSourceVerify?: boolean },
): Promise<AntigravityFailoverResult> {
  if (host.isDisposed()) return { kind: 'unconfirmed' };
  if (host.restricted(current)) return { kind: 'restricted' };
  let isModelUnavailable = (context?.reason ?? 'quota') === 'model-unavailable';

  const channel = antigravityChannelForModel(modelId);
  if (!options?.skipSourceVerify) {
    const sourceStatus = await verifyFailoverSource(host, current, modelId, channel, isModelUnavailable, context);
    if (isModelUnavailable) host.noteModelUnavailable(current, modelId);
    if (sourceStatus === 'source-model-unavailable') {
      isModelUnavailable = true;
      host.noteModelUnavailable(current, modelId);
    } else if (sourceStatus !== 'ok') {
      return sourceStatus;
    }
  } else if (isModelUnavailable) {
    host.noteModelUnavailable(current, modelId);
  }
  if (hasAnyRestrictedSlot(host)) return { kind: 'restricted' };
  const skipProvenFree = isModelUnavailable;

  const activeSlot = host.activeSlot();
  const preferredSlot = channel !== 'unknown' ? host.preferredSlotFor(channel) : undefined;
  const candidates: Array<RankedCandidate & { statusBucket: number }> = [];
  let sawModelCapableExhausted = false;
  for (const slot of host.managedSlots()) {
    if (slot === current || host.isLoggedOut(slot) || !host.credentialIsolated(slot)) continue;
    if (host.isDisposed()) return { kind: 'unconfirmed' };
    if (host.restricted(slot)) return { kind: 'restricted' };
    if (!host.hasStoredCredentials(slot) || host.isLoggingIn(slot)) continue;
    if (host.authBlocked(slot)) {
      if (host.credentialsRefreshedSinceAuthRequired(slot)) host.onCredentialsRefreshed(slot);
      else continue;
    }
    if (isSlotUnavailableForModel(host, slot, modelId)) continue;
    const cliVersion = host.expectedCliVersion?.();
    const catalogSupport = antigravityCatalogSupportsModel(antigravityCatalogKeyForSlot(host.cliPath(), slot), modelId, cliVersion);
    if (catalogSupport === 'no') continue;
    const knownQuota = host.knownQuota(slot);
    if (antigravityQuotaLacksChannel(knownQuota, channel)) continue;
    const knownFree = slotProvenFree(host, slot, knownQuota, cliVersion);
    if (skipProvenFree && catalogSupport !== 'yes' && knownFree) {
      continue;
    }
    const modelCapable = !skipProvenFree || catalogSupport === 'yes' || !knownFree;
    if (host.slotCooldownFor(slot, channel) > host.now()) {
      if (modelCapable) sawModelCapableExhausted = true;
      continue;
    }
    const knownStatus = antigravityQuotaStatus(knownQuota, channel);
    if (knownStatus === 'exhausted' && knownQuota && channel !== 'unknown') {
      const reset = antigravityQuotaResetAt(knownQuota, channel);
      if (reset !== undefined && reset > host.now()) {
        host.setCooldown(slot, channel, reset);
        if (modelCapable) sawModelCapableExhausted = true;
        continue;
      }
    }
    const view = host.knownView(slot);
    const softCap = computeSoftCapMetrics(host, slot, channel, knownQuota, context);
    candidates.push({
      slot,
      statusBucket: view?.status === 'error' ? 2 : knownStatus === 'exhausted' ? 1 : 0,
      rankKey: slotRankKey(host, slot, channel, knownQuota, modelId),
      suspectedRank: channel !== 'unknown' && host.isChannelSuspected(slot, channel) ? 1 : 0,
      overloadedRank: softCap.overloadedRank,
      activeLoad: softCap.activeLoad,
      activeRank: slot === activeSlot ? 0 : 1,
      channelPreferredRank: preferredSlot !== undefined && slot === preferredSlot ? 0 : 1,
    });
  }

  candidates.sort(
    (a, b) => a.rankKey.freeRank - b.rankKey.freeRank || a.statusBucket - b.statusBucket || compareRankedCandidates(a, b),
  );

  let sawCandidateUnconfirmed = false;
  const freeFallbacks: RankedCandidate[] = [];
  const pushFreeFallback = (slot: AntigravityAccountSlotId, quotaForRank: AntigravityAccountQuotaView | undefined): void => {
    const softCap = computeSoftCapMetrics(host, slot, channel, quotaForRank, context);
    freeFallbacks.push({
      slot,
      rankKey: slotRankKey(host, slot, channel, quotaForRank, modelId),
      suspectedRank: channel !== 'unknown' && host.isChannelSuspected(slot, channel) ? 1 : 0,
      overloadedRank: softCap.overloadedRank,
      activeLoad: softCap.activeLoad,
      activeRank: slot === activeSlot ? 0 : 1,
      channelPreferredRank: preferredSlot !== undefined && slot === preferredSlot ? 0 : 1,
    });
  };
  for (const { slot } of candidates) {
    if (host.isDisposed()) return { kind: 'unconfirmed' };
    if (hasAnyRestrictedSlot(host)) return { kind: 'restricted' };
    if (!host.isSlotUsable(slot) || host.isLoggingIn(slot) || isSlotUnavailableForModel(host, slot, modelId)) {
      continue;
    }
    const catalogKey = antigravityCatalogKeyForSlot(host.cliPath(), slot);
    const preQuerySupport = antigravityCatalogSupportsModel(catalogKey, modelId, host.expectedCliVersion?.());
    if (preQuerySupport === 'no') continue;
    const cachedQuota = host.knownQuota(slot);
    const cachedFree = slotProvenFree(host, slot, cachedQuota);
    if (
      channel !== 'unknown' &&
      fastSwitchCandidateReason(host, slot, modelId, channel, preQuerySupport, host.now()) !== undefined
    ) {
      if (!cachedFree) return { kind: 'switch', slot };
      if (!skipProvenFree || preQuerySupport === 'yes') pushFreeFallback(slot, cachedQuota);
      continue;
    }
    const candidate = await host.queryAccount(slot, true);
    if (host.isDisposed()) return { kind: 'unconfirmed' };
    if (candidate.status === 'restricted' || hasAnyRestrictedSlot(host)) return { kind: 'restricted' };
    if (!host.isSlotUsable(slot) || host.isLoggingIn(slot)) continue;
    if (candidate.status !== 'ready') {
      if (candidate.status === 'error' || candidate.status === 'unknown') {
        sawCandidateUnconfirmed = true;
      }
      continue;
    }
    const freshSupport = antigravityCatalogSupportsModel(catalogKey, modelId, host.expectedCliVersion?.());
    if (freshSupport === 'no' || isSlotUnavailableForModel(host, slot, modelId)) {
      continue;
    }
    const freshFree = slotProvenFree(host, slot, candidate.quota);
    if (skipProvenFree && freshSupport !== 'yes' && freshFree) {
      continue;
    }
    let candidateStatus = antigravityQuotaStatus(candidate.quota, channel);
    if (isModelUnavailable && channel === 'unknown' && freshSupport === 'yes') {
      const windows = candidate.quota?.windows ?? [];
      const presentChannels = [...new Set(windows.map((w) => w.channel))];
      const allExhausted =
        presentChannels.length > 0 &&
        presentChannels.every((ch) => antigravityQuotaStatus(candidate.quota, ch) === 'exhausted');
      candidateStatus = allExhausted ? 'exhausted' : 'available';
    }
    if (candidateStatus === 'available') {
      if (!freshFree) return { kind: 'switch', slot };
      pushFreeFallback(slot, candidate.quota);
      continue;
    }
    if (candidateStatus === 'exhausted') {
      if (!skipProvenFree || freshSupport === 'yes' || !freshFree) {
        sawModelCapableExhausted = true;
      }
      if (candidate.quota && channel !== 'unknown') {
        host.setCooldown(slot, channel, antigravityQuotaResetAt(candidate.quota, channel));
      }
    } else {
      sawCandidateUnconfirmed = true;
    }
  }
  if (hasAnyRestrictedSlot(host)) return { kind: 'restricted' };
  const afterNow = host.now();
  const afterCliVersion = host.expectedCliVersion?.();
  const usableFreeFallbacks = freeFallbacks.filter((f) => {
    if (!host.isSlotUsable(f.slot) || host.isLoggingIn(f.slot) || isSlotUnavailableForModel(host, f.slot, modelId)) {
      return false;
    }
    if (host.slotCooldownFor(f.slot, channel) > afterNow) return false;
    if (
      evaluateAntigravitySlotChannelHealth(host.knownQuota(f.slot), channel, (ch) =>
        host.isChannelSuspected(f.slot, ch),
      ).blocked
    ) {
      return false;
    }
    if (skipProvenFree) {
      const support = antigravityCatalogSupportsModel(
        antigravityCatalogKeyForSlot(host.cliPath(), f.slot),
        modelId,
        afterCliVersion,
      );
      if (support !== 'yes') return false;
    }
    return true;
  });
  if (usableFreeFallbacks.length > 0) {
    usableFreeFallbacks.sort(compareRankedCandidates);
    return { kind: 'switch', slot: usableFreeFallbacks[0]!.slot };
  }
  if (isModelUnavailable && !sawModelCapableExhausted) {
    return sawCandidateUnconfirmed ? { kind: 'candidates-unconfirmed' } : { kind: 'model-unavailable' };
  }
  return sawCandidateUnconfirmed ? { kind: 'candidates-unconfirmed' } : { kind: 'exhausted' };
}
