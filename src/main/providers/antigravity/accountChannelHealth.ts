import {
  antigravityChannelForModel,
  antigravityQuotaMergesArgonIntoGemini,
  type AntigravityAccountQuotaView,
  type AntigravityAccountSlotId,
  type AntigravityQuotaChannel as KnownQuotaChannel,
} from '@shared/antigravity';

import { ageWithin } from './accountQuotaCache';
import type { AntigravityActiveSessionHint } from './ports';

export const FAILOVER_HEALTHY_TURN_WINDOW_MS = 5 * 60_000;
export const FAILOVER_SUSPECT_SUPPRESS_MS = 60_000;
export const FAILOVER_HEALTH_SKEW_MS = 60_000;
export const FAILOVER_SWITCH_LEASE_MS = 30_000;
export const FAILOVER_SOFT_CAP_ACTIVE_SESSIONS = 2;
export const FAILOVER_SOFT_CAP_LOW_QUOTA_FRACTION = 0.25;

const ALL_CHANNELS: readonly KnownQuotaChannel[] = ['argon', 'gemini', 'thirdParty'];

interface SwitchLease {
  slot: AntigravityAccountSlotId;
  fromSlot?: AntigravityAccountSlotId;
  channel: KnownQuotaChannel;
  sessionId?: string;
  expiresAt: number;
}

function healthKey(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): string {
  return `${slot}:${channel}`;
}

/**
 * 纯内存账号通道健康与并发租约账本（不落盘）：
 * - 记录各 `(slot, channel)` 最近真实成功回合时刻（Signal (b) 快切信号）；
 * - 记录 429 疑似拦截窗，阻断 `/usage` 探测或滞后期间其他对话继续盲切入坏槽；
 * - 维护通道级优先热槽与 30 秒切入短租约，支撑策略 C（轻并发汇聚 + 高并发/低余量分流）。
 */
export class AntigravityChannelHealth {
  private readonly healthyAt = new Map<string, number>();
  private readonly suspectUntil = new Map<string, number>();
  private readonly preferredByChannel = new Map<
    KnownQuotaChannel,
    { slot: AntigravityAccountSlotId; updatedAt: number }
  >();
  private leases: SwitchLease[] = [];

  markHealthy(
    slot: AntigravityAccountSlotId,
    channel: KnownQuotaChannel,
    effective: KnownQuotaChannel,
    now: number,
  ): void {
    this.healthyAt.set(healthKey(slot, channel), now);
    this.suspectUntil.delete(healthKey(slot, channel));
    if (this.preferredByChannel.get(channel)?.slot === slot) {
      this.preferredByChannel.set(channel, { slot, updatedAt: now });
    }
    if (effective !== channel) {
      this.healthyAt.set(healthKey(slot, effective), now);
      this.suspectUntil.delete(healthKey(slot, effective));
      if (this.preferredByChannel.get(effective)?.slot === slot) {
        this.preferredByChannel.set(effective, { slot, updatedAt: now });
      }
    }
  }

  noteSuspect(
    slot: AntigravityAccountSlotId,
    channel: KnownQuotaChannel,
    effective: KnownQuotaChannel,
    now: number,
  ): void {
    this.healthyAt.delete(healthKey(slot, channel));
    this.healthyAt.delete(healthKey(slot, effective));
    const until = now + FAILOVER_SUSPECT_SUPPRESS_MS;
    this.suspectUntil.set(healthKey(slot, effective), until);
    if (channel !== effective) {
      this.suspectUntil.set(healthKey(slot, channel), until);
    }
    if (this.preferredByChannel.get(channel)?.slot === slot) this.preferredByChannel.delete(channel);
    if (this.preferredByChannel.get(effective)?.slot === slot) this.preferredByChannel.delete(effective);
  }

  private checkSuspectKey(key: string, now: number): boolean {
    const until = this.suspectUntil.get(key);
    if (until === undefined) return false;
    if (until <= now || until - now > FAILOVER_SUSPECT_SUPPRESS_MS + FAILOVER_HEALTH_SKEW_MS) {
      this.suspectUntil.delete(key);
      return false;
    }
    return true;
  }

  isSuspected(
    slot: AntigravityAccountSlotId,
    channel: KnownQuotaChannel,
    effective: KnownQuotaChannel,
    now: number,
  ): boolean {
    const direct = this.checkSuspectKey(healthKey(slot, channel), now);
    const eff = effective !== channel ? this.checkSuspectKey(healthKey(slot, effective), now) : false;
    return direct || eff;
  }

  recentHealthyAt(
    slot: AntigravityAccountSlotId,
    channel: KnownQuotaChannel,
    knownQuota: AntigravityAccountQuotaView | undefined,
    now: number,
  ): number | undefined {
    const candidates: number[] = [];
    const direct = this.healthyAt.get(healthKey(slot, channel));
    if (direct !== undefined && ageWithin(direct, now, FAILOVER_HEALTHY_TURN_WINDOW_MS, FAILOVER_HEALTH_SKEW_MS)) {
      candidates.push(direct);
    }
    if (channel === 'argon' && antigravityQuotaMergesArgonIntoGemini(knownQuota)) {
      const merged = this.healthyAt.get(healthKey(slot, 'gemini'));
      if (merged !== undefined && ageWithin(merged, now, FAILOVER_HEALTHY_TURN_WINDOW_MS, FAILOVER_HEALTH_SKEW_MS)) {
        candidates.push(merged);
      }
    }
    return candidates.length > 0 ? Math.max(...candidates) : undefined;
  }

  private pruneLeases(now: number): void {
    if (this.leases.length === 0) return;
    const maxFuture = FAILOVER_SWITCH_LEASE_MS + FAILOVER_HEALTH_SKEW_MS;
    this.leases = this.leases.filter(
      (lease) => lease.expiresAt > now && lease.expiresAt - now <= maxFuture,
    );
  }

  noteSwitchTarget(
    slot: AntigravityAccountSlotId,
    channel: KnownQuotaChannel,
    effective: KnownQuotaChannel,
    sessionId: string | undefined,
    now: number,
    fromSlot?: AntigravityAccountSlotId,
  ): void {
    this.preferredByChannel.set(channel, { slot, updatedAt: now });
    this.pruneLeases(now);
    if (sessionId) {
      this.leases = this.leases.filter((lease) => lease.sessionId !== sessionId);
    }
    this.leases.push({
      slot,
      ...(fromSlot !== undefined ? { fromSlot } : {}),
      channel: effective,
      ...(sessionId ? { sessionId } : {}),
      expiresAt: now + FAILOVER_SWITCH_LEASE_MS,
    });
  }

  preferredSlotFor(channel: KnownQuotaChannel, now: number): AntigravityAccountSlotId | undefined {
    const entry = this.preferredByChannel.get(channel);
    if (!entry) return undefined;
    if (!ageWithin(entry.updatedAt, now, FAILOVER_HEALTHY_TURN_WINDOW_MS, FAILOVER_HEALTH_SKEW_MS)) {
      this.preferredByChannel.delete(channel);
      return undefined;
    }
    return entry.slot;
  }

  activeLoadFor(params: {
    slot: AntigravityAccountSlotId;
    channel: KnownQuotaChannel;
    effective: KnownQuotaChannel;
    now: number;
    excludeSessionId?: string;
    activeSessions?: readonly AntigravityActiveSessionHint[];
    resolveEffectiveChannel: (slot: AntigravityAccountSlotId, ch: KnownQuotaChannel) => KnownQuotaChannel;
  }): number {
    this.pruneLeases(params.now);
    const liveSessionSlot = new Map<string, AntigravityAccountSlotId>();
    const countedSessions = new Set<string>();
    const normalizedSessions = new Map<string, AntigravityActiveSessionHint>();
    let anonCount = 0;

    for (const entry of params.activeSessions ?? []) {
      normalizedSessions.set(entry.sessionId, entry);
    }

    for (const entry of normalizedSessions.values()) {
      liveSessionSlot.set(entry.sessionId, entry.slot);
      if (entry.sessionId === params.excludeSessionId) continue;
      if (entry.slot !== params.slot) continue;
      const entryCh = antigravityChannelForModel(entry.modelId);
      if (entryCh === 'unknown') continue;
      if (params.resolveEffectiveChannel(params.slot, entryCh) === params.effective) {
        countedSessions.add(entry.sessionId);
      }
    }

    for (const lease of this.leases) {
      if (lease.slot !== params.slot || lease.channel !== params.effective) continue;
      if (lease.sessionId) {
        if (lease.sessionId === params.excludeSessionId) continue;
        const liveSlot = liveSessionSlot.get(lease.sessionId);
        if (liveSlot !== undefined && liveSlot !== params.slot && liveSlot !== lease.fromSlot) continue;
        countedSessions.add(lease.sessionId);
      } else {
        anonCount += 1;
      }
    }

    return countedSessions.size + anonCount;
  }

  clearChannel(
    slot: AntigravityAccountSlotId,
    channel: KnownQuotaChannel,
    effective: KnownQuotaChannel,
  ): void {
    this.healthyAt.delete(healthKey(slot, channel));
    this.suspectUntil.delete(healthKey(slot, channel));
    this.healthyAt.delete(healthKey(slot, effective));
    this.suspectUntil.delete(healthKey(slot, effective));
    if (this.preferredByChannel.get(channel)?.slot === slot) this.preferredByChannel.delete(channel);
    if (this.preferredByChannel.get(effective)?.slot === slot) this.preferredByChannel.delete(effective);
    this.leases = this.leases.filter(
      (lease) => !(lease.slot === slot && (lease.channel === channel || lease.channel === effective)),
    );
  }

  clearSlot(slot: AntigravityAccountSlotId): void {
    for (const ch of ALL_CHANNELS) {
      const key = healthKey(slot, ch);
      this.healthyAt.delete(key);
      this.suspectUntil.delete(key);
      if (this.preferredByChannel.get(ch)?.slot === slot) this.preferredByChannel.delete(ch);
    }
    this.leases = this.leases.filter((lease) => lease.slot !== slot);
  }

  clearAll(): void {
    this.healthyAt.clear();
    this.suspectUntil.clear();
    this.preferredByChannel.clear();
    this.leases = [];
  }
}
