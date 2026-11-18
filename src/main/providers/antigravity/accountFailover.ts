import {
  antigravityModelKey,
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
import { getAntigravityCatalog } from '../../engine/antigravity/antigravityCatalog';
import { antigravityCliIdentity } from '../../engine/antigravity/resolveAntigravity';
import {
  antigravityChannelForModel,
  antigravityQuotaResetAt,
  antigravityQuotaStatus,
} from './antigravityQuota';
import type { AntigravityFailoverContext, AntigravityFailoverResult } from './ports';

const FAILOVER_SOURCE_EXHAUSTED_CACHE_MS = 15_000;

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
  slotCooldownFor(slot: AntigravityAccountSlotId, channel: AntigravityQuotaModelChannel): number;
  setCooldown(
    slot: AntigravityAccountSlotId,
    channel: AntigravityQuotaModelChannel,
    until?: number,
    pin?: { minFraction: number; shortestResetAt?: number },
  ): void;
  knownView(slot: AntigravityAccountSlotId): AntigravityAccountView | undefined;
  knownQuota(slot: AntigravityAccountSlotId): AntigravityAccountQuotaView | undefined;
  candidateCacheFreshAvailable(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): boolean;
  channelWindowMetrics(
    quota: AntigravityAccountQuotaView,
    channel: KnownQuotaChannel,
  ): { minFraction: number; shortestResetAt?: number } | undefined;
  queryAccount(slot: AntigravityAccountSlotId, force: boolean): Promise<AntigravityAccountView>;
  noteModelUnavailable(slot: AntigravityAccountSlotId, modelId: string): void;
  isModelKnownUnavailable(slot: AntigravityAccountSlotId, modelId: string): boolean;
}

function catalogSupportsModel(
  cliPath: string | undefined,
  slot: AntigravityAccountSlotId,
  modelId: string,
): 'yes' | 'no' | 'unknown' {
  const key = `${antigravityCliIdentity(cliPath)}#account-${slot}`;
  const models = getAntigravityCatalog(key)?.models;
  if (!models || models.length === 0) return 'unknown';
  const targetKey = antigravityModelKey(modelId);
  if (!targetKey) return 'unknown';
  return models.some((m) => antigravityModelKey(m.slug) === targetKey) ? 'yes' : 'no';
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
    const catalogSupport = modelId ? catalogSupportsModel(host.cliPath(), slot, modelId) : 'unknown';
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
  const currentView = host.knownView(current);
  const sourceFreshExhausted =
    channel !== 'unknown' &&
    host.slotCooldownFor(current, channel) > now &&
    currentView?.status === 'ready' &&
    currentView.quota !== undefined &&
    now - currentView.quota.queriedAt < FAILOVER_SOURCE_EXHAUSTED_CACHE_MS &&
    antigravityQuotaStatus(currentView.quota, channel) === 'exhausted';
  if (sourceFreshExhausted) return 'ok';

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

export async function evaluateAntigravityFailover(
  host: AccountFailoverHost,
  current: AntigravityAccountSlotId,
  modelId: string,
  context?: AntigravityFailoverContext,
): Promise<AntigravityFailoverResult> {
  if (host.isDisposed()) return { kind: 'unconfirmed' };
  if (host.restricted(current)) return { kind: 'restricted' };
  let isModelUnavailable = (context?.reason ?? 'quota') === 'model-unavailable';

  const channel = antigravityChannelForModel(modelId);
  const requiresPro = antigravityModelRequiresPro(modelId);
  const sourceStatus = await verifyFailoverSource(host, current, modelId, channel, isModelUnavailable, context);
  if (isModelUnavailable) host.noteModelUnavailable(current, modelId);
  if (sourceStatus !== 'ok') return sourceStatus;
  // 额度类失败在 /usage 复检时坐实 Pro 掉级（免费 Gemini 仍有余额）：改按模型不可用选号，避免切到免费号后再失败。
  if (
    !isModelUnavailable &&
    requiresPro &&
    (host.isModelKnownUnavailable(current, modelId) || quotaProvesFreeTier(host.knownQuota(current)))
  ) {
    isModelUnavailable = true;
    host.noteModelUnavailable(current, modelId);
  }

  const candidates: Array<{ slot: AntigravityAccountSlotId; statusBucket: number; tierPenalty: number }> = [];
  let sawModelCapableExhausted = false;
  for (const slot of host.managedSlots()) {
    if (slot === current || host.isLoggedOut(slot) || !host.credentialIsolated(slot)) continue;
    if (host.isDisposed()) return { kind: 'unconfirmed' };
    if (host.restricted(slot)) return { kind: 'restricted' };
    if (!host.hasStoredCredentials(slot)) continue;
    if (host.authBlocked(slot)) {
      if (host.credentialsRefreshedSinceAuthRequired(slot)) host.clearAuthRequired(slot);
      else continue;
    }
    if (host.isModelKnownUnavailable(slot, modelId)) continue;
    const catalogSupport = catalogSupportsModel(host.cliPath(), slot, modelId);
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
    candidates.push({
      slot,
      statusBucket: view?.status === 'error' ? 2 : knownStatus === 'exhausted' ? 1 : 0,
      tierPenalty: antigravityQuotaCandidatePenalty(knownQuota, modelId),
    });
  }

  candidates.sort((a, b) => a.statusBucket - b.statusBucket || a.tierPenalty - b.tierPenalty || a.slot - b.slot);

  let sawCandidateUnconfirmed = false;
  for (const { slot } of candidates) {
    if (host.isDisposed()) return { kind: 'unconfirmed' };
    if (host.restricted(slot)) return { kind: 'restricted' };
    const catalogSupport = catalogSupportsModel(host.cliPath(), slot, modelId);
    const cacheSupportsModel =
      !requiresPro ||
      catalogSupport === 'yes' ||
      antigravityQuotaHasProChannels(host.knownView(slot)?.quota);
    if (channel !== 'unknown' && cacheSupportsModel && host.candidateCacheFreshAvailable(slot, channel)) {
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
