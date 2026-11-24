import {
  antigravityModelRequiresPro,
  antigravityQuotaCandidatePenalty,
  antigravityQuotaHasProChannels,
  antigravityQuotaLacksChannel,
  antigravityQuotaLacksProChannels,
  antigravityRequiredQuotaWindows,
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
} from '../../engine/antigravity/antigravityCatalog';
import {
  FAILOVER_SOFT_CAP_ACTIVE_SESSIONS,
  FAILOVER_SOFT_CAP_LOW_QUOTA_FRACTION,
} from './accountChannelHealth';
import { channelLowWindowsAllReset } from './accountQuotaCache';
import {
  antigravityChannelForModel,
  antigravityQuotaResetAt,
  antigravityQuotaStatus,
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

/** `/usage` 完整返回免费 Gemini 两窗且完全不含 Pro 通道，才坐实账号已降级为免费号；残缺响应不作数。 */
function quotaProvesFreeTier(quota: AntigravityAccountQuotaView | undefined): boolean {
  if (!quota || quota.windows.length === 0 || !antigravityQuotaLacksProChannels(quota)) return false;
  return antigravityRequiredQuotaWindows('gemini').every((window) =>
    quota.windows.some((item) => item.channel === 'gemini' && item.window === window),
  );
}

export interface AccountFailoverHost {
  now(): number;
  cliPath(): string | undefined;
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
  clearAuthRequired(slot: AntigravityAccountSlotId): void;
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
}

export function pickUsableAntigravitySlot(
  host: AccountFailoverHost,
  options?: { excludeSlot?: AntigravityAccountSlotId; modelId?: string },
): AntigravityAccountSlotId | undefined {
  const now = host.now();
  const modelId = options?.modelId;
  const channel = modelId ? antigravityChannelForModel(modelId) : 'unknown';
  const candidates: Array<{
    slot: AntigravityAccountSlotId;
    unavailableRank: number;
    catalogRank: number;
    lacksRank: number;
    tierPenalty: number;
    cooldownRank: number;
    activeRank: number;
  }> = [];
  for (const slot of host.managedSlots()) {
    if (slot === options?.excludeSlot || !host.isSlotUsable(slot)) continue;
    const knownQuota = host.knownQuota(slot);
    const catalogSupport = modelId
      ? antigravityCatalogSupportsModel(antigravityCatalogKeyForSlot(host.cliPath(), slot), modelId)
      : 'unknown';
    candidates.push({
      slot,
      unavailableRank: modelId && host.isModelKnownUnavailable(slot, modelId) ? 1 : 0,
      catalogRank: catalogSupport === 'no' ? 1 : 0,
      lacksRank: channel !== 'unknown' && antigravityQuotaLacksChannel(knownQuota, channel) ? 1 : 0,
      tierPenalty: modelId ? antigravityQuotaCandidatePenalty(knownQuota, modelId) : 0,
      cooldownRank: channel !== 'unknown' && host.slotCooldownFor(slot, channel) > now ? 1 : 0,
      activeRank: slot === host.activeSlot() ? 0 : 1,
    });
  }
  candidates.sort(
    (a, b) =>
      a.unavailableRank - b.unavailableRank ||
      a.catalogRank - b.catalogRank ||
      a.lacksRank - b.lacksRank ||
      a.tierPenalty - b.tierPenalty ||
      a.cooldownRank - b.cooldownRank ||
      a.activeRank - b.activeRank ||
      a.slot - b.slot,
  );
  return candidates[0]?.slot;
}

/**
 * 并发赛马角色 / XAgent 子代理开局负载均衡选槽：
 * - 遵守 403 受限全池熔断、冷却/耗尽/疑似 429 排除与 Pro 通道门槛；
 * - 按当前活跃并发负载从低到高分散（先避开低余量/异常槽，再选负载最低、余量更充足的槽）；
 * - 全部负载为 0 且额度未知时，回落 `preferredSlot` / `activeSlot`，保持单任务默认行为。
 */
export function pickBalancedAntigravitySlot(
  host: AccountFailoverHost,
  options?: AntigravityBalancedSlotOptions,
): AntigravityAccountSlotId | undefined {
  if (host.isDisposed()) return undefined;
  const slots = host.managedSlots();
  if (!slots.some((s) => s !== 1 && host.credentialIsolated(s))) return undefined;
  for (const s of slots) {
    if (!host.isLoggedOut(s) && host.credentialIsolated(s) && host.restricted(s)) return undefined;
  }
  const now = host.now();
  const modelId = options?.modelId;
  const channel = modelId ? antigravityChannelForModel(modelId) : 'unknown';
  const requiresPro = modelId ? antigravityModelRequiresPro(modelId) : false;
  const activeSlot = host.activeSlot();
  const preferredSlot = options?.preferredSlot ?? activeSlot;
  const activeSessions = options?.activeSessions;

  const candidates: Array<{
    slot: AntigravityAccountSlotId;
    errorRank: number;
    overloadedRank: number;
    lowQuotaRank: number;
    activeLoad: number;
    tierPenalty: number;
    confirmedHealthyRank: number;
    remainingFraction: number;
    preferredRank: number;
    activeRank: number;
  }> = [];

  for (const slot of slots) {
    if (!host.isSlotUsable(slot) || host.isLoggingIn(slot)) continue;
    if (modelId && host.isModelKnownUnavailable(slot, modelId)) continue;
    const catalogSupport = modelId
      ? antigravityCatalogSupportsModel(antigravityCatalogKeyForSlot(host.cliPath(), slot), modelId)
      : 'unknown';
    if (catalogSupport === 'no') continue;
    const knownQuota = host.knownQuota(slot);
    if (channel !== 'unknown' && antigravityQuotaLacksChannel(knownQuota, channel)) continue;
    if (requiresPro && catalogSupport !== 'yes' && quotaProvesFreeTier(knownQuota)) continue;
    if (host.slotCooldownFor(slot, channel) > now) continue;
    if (channel !== 'unknown') {
      if (antigravityQuotaStatus(knownQuota, channel) === 'exhausted') continue;
      if (host.isChannelSuspected(slot, channel)) continue;
    } else if (knownQuota && knownQuota.windows.length > 0) {
      const presentChannels = [...new Set(knownQuota.windows.map((w) => w.channel))];
      const allBlocked =
        presentChannels.length > 0 &&
        presentChannels.every(
          (ch) => antigravityQuotaStatus(knownQuota, ch) === 'exhausted' || host.isChannelSuspected(slot, ch),
        );
      if (allBlocked) continue;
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
    candidates.push({
      slot,
      errorRank: viewStatus === 'error' ? 1 : 0,
      overloadedRank: activeLoad >= softCap ? 1 : 0,
      lowQuotaRank: lowQuota ? 1 : 0,
      activeLoad,
      tierPenalty: modelId ? antigravityQuotaCandidatePenalty(knownQuota, modelId) : 0,
      confirmedHealthyRank: confirmedHealthy ? 0 : 1,
      remainingFraction: metrics?.minFraction ?? -1,
      preferredRank: slot === preferredSlot ? 0 : 1,
      activeRank: slot === activeSlot ? 0 : 1,
    });
  }

  candidates.sort(
    (a, b) =>
      a.errorRank - b.errorRank ||
      a.overloadedRank - b.overloadedRank ||
      a.lowQuotaRank - b.lowQuotaRank ||
      a.activeLoad - b.activeLoad ||
      a.tierPenalty - b.tierPenalty ||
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
): Promise<AntigravityFailoverResult | 'ok'> {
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
  if (
    antigravityModelRequiresPro(modelId) &&
    (host.isModelKnownUnavailable(current, modelId) || quotaProvesFreeTier(source.quota))
  ) {
    log.info('engine.antigravity', 'failover source lost model access; treating as model-unavailable', {
      slot: current,
      modelId,
      channel,
    });
    return 'ok';
  }
  const quotaStatus = antigravityQuotaStatus(source.quota, channel);
  if (quotaStatus === 'unknown') return { kind: 'unconfirmed' };
  if (quotaStatus !== 'exhausted') {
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
  } else {
    const reset =
      source.quota && channel !== 'unknown'
        ? (antigravityQuotaResetAt(source.quota, channel) ?? explicitResetAt)
        : explicitResetAt;
    host.setCooldown(current, channel, reset);
  }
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
  const requiresPro = antigravityModelRequiresPro(modelId);
  const cacheSupportsModel =
    !requiresPro || catalogSupport === 'yes' || antigravityQuotaHasProChannels(knownQuota);
  if (!cacheSupportsModel) return undefined;
  if (host.candidateCacheFreshAvailable(slot, channel)) return 'cached-quota';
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
  tierPenalty: number;
  overloadedRank: number;
  activeLoad: number;
  activeRank: number;
  channelPreferredRank: number;
}

function compareRankedCandidates(a: RankedCandidate, b: RankedCandidate): number {
  return (
    a.overloadedRank - b.overloadedRank ||
    a.tierPenalty - b.tierPenalty ||
    (a.overloadedRank > 0 ? a.activeLoad - b.activeLoad : 0) ||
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
  requiresPro: boolean,
  now: number,
): { catalogSupport: ReturnType<typeof antigravityCatalogSupportsModel>; knownQuota: AntigravityAccountQuotaView | undefined } | undefined {
  if (host.isLoggedOut(slot) || !host.credentialIsolated(slot)) return undefined;
  if (host.restricted(slot) || !host.hasStoredCredentials(slot) || host.isLoggingIn(slot)) return undefined;
  if (host.authBlocked(slot) && !host.credentialsRefreshedSinceAuthRequired(slot)) return undefined;
  if (host.isModelKnownUnavailable(slot, modelId)) return undefined;
  const catalogSupport = antigravityCatalogSupportsModel(antigravityCatalogKeyForSlot(host.cliPath(), slot), modelId);
  if (catalogSupport === 'no') return undefined;
  const knownQuota = host.knownQuota(slot);
  if (antigravityQuotaLacksChannel(knownQuota, channel)) return undefined;
  if (requiresPro && catalogSupport !== 'yes' && quotaProvesFreeTier(knownQuota)) return undefined;
  if (host.slotCooldownFor(slot, channel) > now) return undefined;
  if (antigravityQuotaStatus(knownQuota, channel) === 'exhausted') return undefined;
  return { catalogSupport, knownQuota };
}

export function hasOtherNonOverloadedCandidate(
  host: AccountFailoverHost,
  excludeSlots: readonly AntigravityAccountSlotId[],
  modelId: string,
  context?: { sessionId?: string; activeSessions?: readonly AntigravityActiveSessionHint[] },
): boolean {
  const channel = antigravityChannelForModel(modelId);
  if (channel === 'unknown') return false;
  const now = host.now();
  const excluded = new Set(excludeSlots);
  const requiresPro = antigravityModelRequiresPro(modelId);
  for (const slot of host.managedSlots()) {
    if (excluded.has(slot)) continue;
    const filtered = slotPassesCandidateFilter(host, slot, modelId, channel, requiresPro, now);
    if (!filtered || host.isChannelSuspected(slot, channel)) continue;
    if (computeSoftCapMetrics(host, slot, channel, filtered.knownQuota, context).overloadedRank === 0) return true;
  }
  return false;
}

export type CoalescedWaiterSwitchPlan =
  | { action: 'use'; slot: AntigravityAccountSlotId }
  | { action: 'reprobe' }
  | { action: 'return'; result: AntigravityFailoverResult };

export function pickSwitchSlotForCoalescedWaiter(
  host: AccountFailoverHost,
  current: AntigravityAccountSlotId,
  sharedSlot: AntigravityAccountSlotId,
  modelId: string,
  context?: AntigravityFailoverContext,
): CoalescedWaiterSwitchPlan {
  if (host.isDisposed()) return { action: 'return', result: { kind: 'unconfirmed' } };
  if (host.restricted(current)) return { action: 'return', result: { kind: 'restricted' } };
  const channel = antigravityChannelForModel(modelId);
  const requiresPro = antigravityModelRequiresPro(modelId);
  const now = host.now();
  const activeSlot = host.activeSlot();
  const preferredSlot = channel !== 'unknown' ? host.preferredSlotFor(channel) : undefined;
  const ready: RankedCandidate[] = [];

  for (const slot of host.managedSlots()) {
    if (slot === current) continue;
    const filtered = slotPassesCandidateFilter(host, slot, modelId, channel, requiresPro, now);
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
      tierPenalty: antigravityQuotaCandidatePenalty(filtered.knownQuota, modelId),
      overloadedRank: softCap.overloadedRank,
      activeLoad: softCap.activeLoad,
      activeRank: slot === activeSlot ? 0 : 1,
      channelPreferredRank: preferredSlot !== undefined && slot === preferredSlot ? 0 : 1,
    });
  }

  ready.sort(compareRankedCandidates);
  const best = ready[0];
  if (!best) return { action: 'reprobe' };
  if (channel === 'unknown' || best.overloadedRank === 0) return { action: 'use', slot: best.slot };
  if (hasOtherNonOverloadedCandidate(host, [current, ...ready.map((r) => r.slot)], modelId, context)) {
    return { action: 'reprobe' };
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

  const requiresPro = antigravityModelRequiresPro(modelId);
  const activeSlot = host.activeSlot();
  const preferredSlot = host.preferredSlotFor(channel);
  const candidates: Array<RankedCandidate & { reason: AntigravityPreTurnSwitchReason }> = [];
  for (const slot of host.managedSlots()) {
    if (slot === fromSlot || host.isLoggedOut(slot) || !host.credentialIsolated(slot)) continue;
    if (!host.hasStoredCredentials(slot) || host.isLoggingIn(slot)) continue;
    if (host.authBlocked(slot)) continue;
    if (host.isModelKnownUnavailable(slot, modelId)) continue;
    const catalogSupport = antigravityCatalogSupportsModel(antigravityCatalogKeyForSlot(host.cliPath(), slot), modelId);
    if (catalogSupport === 'no') continue;
    const knownQuota = host.knownQuota(slot);
    if (antigravityQuotaLacksChannel(knownQuota, channel)) continue;
    if (requiresPro && catalogSupport !== 'yes' && quotaProvesFreeTier(knownQuota)) continue;
    if (host.slotCooldownFor(slot, channel) > now) continue;
    if (antigravityQuotaStatus(knownQuota, channel) === 'exhausted') continue;
    const reason = fastSwitchCandidateReason(host, slot, modelId, channel, catalogSupport, now);
    if (!reason) continue;
    const softCap = computeSoftCapMetrics(host, slot, channel, knownQuota, context);
    candidates.push({
      slot,
      reason,
      tierPenalty: antigravityQuotaCandidatePenalty(knownQuota, modelId),
      overloadedRank: softCap.overloadedRank,
      activeLoad: softCap.activeLoad,
      activeRank: slot === activeSlot ? 0 : 1,
      channelPreferredRank: preferredSlot !== undefined && slot === preferredSlot ? 0 : 1,
    });
  }
  if (candidates.length === 0) return { kind: 'stay' };
  candidates.sort(compareRankedCandidates);
  const best = candidates[0]!;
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
  const requiresPro = antigravityModelRequiresPro(modelId);
  if (!options?.skipSourceVerify) {
    const sourceStatus = await verifyFailoverSource(host, current, modelId, channel, isModelUnavailable, context);
    if (isModelUnavailable) host.noteModelUnavailable(current, modelId);
    if (sourceStatus !== 'ok') return sourceStatus;
  } else if (isModelUnavailable) {
    host.noteModelUnavailable(current, modelId);
  }
  // 额度类失败在 /usage 复检时坐实 Pro 掉级（免费 Gemini 仍有余额）：改按模型不可用选号，避免切到免费号后再失败。
  if (
    !isModelUnavailable &&
    requiresPro &&
    (host.isModelKnownUnavailable(current, modelId) || quotaProvesFreeTier(host.knownQuota(current)))
  ) {
    isModelUnavailable = true;
    host.noteModelUnavailable(current, modelId);
  }

  const activeSlot = host.activeSlot();
  const preferredSlot = channel !== 'unknown' ? host.preferredSlotFor(channel) : undefined;
  const candidates: Array<
    RankedCandidate & { statusBucket: number; catalogSupport: ReturnType<typeof antigravityCatalogSupportsModel> }
  > = [];
  let sawModelCapableExhausted = false;
  for (const slot of host.managedSlots()) {
    if (slot === current || host.isLoggedOut(slot) || !host.credentialIsolated(slot)) continue;
    if (host.isDisposed()) return { kind: 'unconfirmed' };
    if (host.restricted(slot)) return { kind: 'restricted' };
    if (!host.hasStoredCredentials(slot) || host.isLoggingIn(slot)) continue;
    if (host.authBlocked(slot)) {
      if (host.credentialsRefreshedSinceAuthRequired(slot)) host.clearAuthRequired(slot);
      else continue;
    }
    if (host.isModelKnownUnavailable(slot, modelId)) continue;
    const catalogSupport = antigravityCatalogSupportsModel(antigravityCatalogKeyForSlot(host.cliPath(), slot), modelId);
    if (catalogSupport === 'no') continue;
    const knownQuota = host.knownQuota(slot);
    if (antigravityQuotaLacksChannel(knownQuota, channel)) continue;
    if (requiresPro && catalogSupport !== 'yes' && quotaProvesFreeTier(knownQuota)) {
      continue;
    }
    const proOrCatalogReady = !requiresPro || catalogSupport === 'yes' || antigravityQuotaHasProChannels(knownQuota);
    if (host.slotCooldownFor(slot, channel) > host.now()) {
      if (proOrCatalogReady) sawModelCapableExhausted = true;
      continue;
    }
    const knownStatus = antigravityQuotaStatus(knownQuota, channel);
    if (knownStatus === 'exhausted' && knownQuota && channel !== 'unknown') {
      const reset = antigravityQuotaResetAt(knownQuota, channel);
      if (reset !== undefined && reset > host.now()) {
        host.setCooldown(slot, channel, reset);
        if (proOrCatalogReady) sawModelCapableExhausted = true;
        continue;
      }
    }
    const view = host.knownView(slot);
    const softCap = computeSoftCapMetrics(host, slot, channel, knownQuota, context);
    candidates.push({
      slot,
      catalogSupport,
      statusBucket: view?.status === 'error' ? 2 : knownStatus === 'exhausted' ? 1 : 0,
      tierPenalty: antigravityQuotaCandidatePenalty(knownQuota, modelId),
      overloadedRank: softCap.overloadedRank,
      activeLoad: softCap.activeLoad,
      activeRank: slot === activeSlot ? 0 : 1,
      channelPreferredRank: preferredSlot !== undefined && slot === preferredSlot ? 0 : 1,
    });
  }

  candidates.sort((a, b) => a.statusBucket - b.statusBucket || compareRankedCandidates(a, b));

  let sawCandidateUnconfirmed = false;
  for (const { slot, catalogSupport } of candidates) {
    if (host.isDisposed()) return { kind: 'unconfirmed' };
    if (host.restricted(slot)) return { kind: 'restricted' };
    if (
      channel !== 'unknown' &&
      fastSwitchCandidateReason(host, slot, modelId, channel, catalogSupport, host.now()) !== undefined
    ) {
      return { kind: 'switch', slot };
    }
    const candidate = await host.queryAccount(slot, true);
    if (candidate.status === 'restricted') return { kind: 'restricted' };
    if (candidate.status !== 'ready') {
      if (candidate.status === 'error' || candidate.status === 'unknown') {
        sawCandidateUnconfirmed = true;
      }
      continue;
    }
    if (requiresPro && catalogSupport !== 'yes' && quotaProvesFreeTier(candidate.quota)) {
      continue;
    }
    const candidateStatus = antigravityQuotaStatus(candidate.quota, channel);
    if (candidateStatus === 'available') return { kind: 'switch', slot };
    if (candidateStatus === 'exhausted') {
      sawModelCapableExhausted = true;
      if (candidate.quota && channel !== 'unknown') {
        host.setCooldown(slot, channel, antigravityQuotaResetAt(candidate.quota, channel));
      }
    } else {
      sawCandidateUnconfirmed = true;
    }
  }
  if (isModelUnavailable && !sawModelCapableExhausted) {
    return sawCandidateUnconfirmed ? { kind: 'candidates-unconfirmed' } : { kind: 'model-unavailable' };
  }
  return sawCandidateUnconfirmed ? { kind: 'candidates-unconfirmed' } : { kind: 'exhausted' };
}
