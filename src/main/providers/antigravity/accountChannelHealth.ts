import {
  ANTIGRAVITY_QUOTA_CHANNELS,
  antigravityChannelForModel,
  type AntigravityAccountQuotaView,
  type AntigravityAccountSlotId,
  type AntigravityQuotaChannel as KnownQuotaChannel,
  type AntigravityQuotaModelChannel,
} from '@shared/antigravity';

import { ageWithin } from './accountQuotaCache';
import type { AntigravityActiveSessionHint } from './ports';

export const FAILOVER_HEALTHY_TURN_WINDOW_MS = 5 * 60_000;
export const FAILOVER_SUSPECT_SUPPRESS_MS = 60_000;
export const FAILOVER_HEALTH_SKEW_MS = 60_000;
export const FAILOVER_SWITCH_LEASE_MS = 30_000;
export const FAILOVER_SOFT_CAP_ACTIVE_SESSIONS = 2;
export const FAILOVER_SOFT_CAP_LOW_QUOTA_FRACTION = 0.25;

const ALL_CHANNELS: readonly KnownQuotaChannel[] = ANTIGRAVITY_QUOTA_CHANNELS;

interface SwitchLease {
  slot: AntigravityAccountSlotId;
  fromSlot?: AntigravityAccountSlotId;
  channel: AntigravityQuotaModelChannel;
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
  private readonly healthyModels = new Map<string, Map<string, number>>();
  private readonly suspectUntil = new Map<string, number>();
  private readonly preferredByChannel = new Map<
    KnownQuotaChannel,
    { slot: AntigravityAccountSlotId; updatedAt: number }
  >();
  private leases: SwitchLease[] = [];

  private recordHealthyModel(key: string, modelKey: string | undefined, now: number): void {
    if (!modelKey) return;
    let map = this.healthyModels.get(key);
    if (!map) {
      map = new Map();
      this.healthyModels.set(key, map);
    }
    map.set(modelKey, now);
  }

  markHealthy(
    slot: AntigravityAccountSlotId,
    channel: KnownQuotaChannel,
    effective: KnownQuotaChannel,
    now: number,
    modelKey?: string,
  ): void {
    const directKey = healthKey(slot, channel);
    this.healthyAt.set(directKey, now);
    this.recordHealthyModel(directKey, modelKey, now);
    this.suspectUntil.delete(directKey);
    if (this.preferredByChannel.get(channel)?.slot === slot) {
      this.preferredByChannel.set(channel, { slot, updatedAt: now });
    }
    if (effective !== channel) {
      const effKey = healthKey(slot, effective);
      this.healthyAt.set(effKey, now);
      this.recordHealthyModel(effKey, modelKey, now);
      this.suspectUntil.delete(effKey);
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
    this.healthyModels.delete(healthKey(slot, channel));
    this.healthyAt.delete(healthKey(slot, effective));
    this.healthyModels.delete(healthKey(slot, effective));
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
    _knownQuota: AntigravityAccountQuotaView | undefined,
    now: number,
  ): number | undefined {
    const direct = this.healthyAt.get(healthKey(slot, channel));
    if (direct !== undefined && ageWithin(direct, now, FAILOVER_HEALTHY_TURN_WINDOW_MS, FAILOVER_HEALTH_SKEW_MS)) {
      return direct;
    }
    return undefined;
  }

  hasRecentHealthyModel(
    slot: AntigravityAccountSlotId,
    channel: KnownQuotaChannel,
    modelKey: string,
    now: number,
  ): boolean {
    if (!modelKey) return false;
    const key = healthKey(slot, channel);
    const map = this.healthyModels.get(key);
    if (!map) return false;
    const ts = map.get(modelKey);
    if (ts === undefined) return false;
    if (!ageWithin(ts, now, FAILOVER_HEALTHY_TURN_WINDOW_MS, FAILOVER_HEALTH_SKEW_MS)) {
      map.delete(modelKey);
      if (map.size === 0) this.healthyModels.delete(key);
      return false;
    }
    return true;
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
    this.recordLease(slot, effective, sessionId, now, fromSlot);
  }

  /** 记录并发开局分槽短租约（不改写通道热槽偏好，避免影响既有单会话切号汇聚语义；支持未知通道）。 */
  noteOpeningLease(
    slot: AntigravityAccountSlotId,
    channel: AntigravityQuotaModelChannel,
    sessionId: string | undefined,
    now: number,
  ): void {
    this.recordLease(slot, channel, sessionId, now);
  }

  private recordLease(
    slot: AntigravityAccountSlotId,
    channel: AntigravityQuotaModelChannel,
    sessionId: string | undefined,
    now: number,
    fromSlot?: AntigravityAccountSlotId,
  ): void {
    this.pruneLeases(now);
    if (sessionId) {
      this.leases = this.leases.filter((lease) => lease.sessionId !== sessionId);
    }
    this.leases.push({
      slot,
      ...(fromSlot !== undefined ? { fromSlot } : {}),
      channel,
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
      // 未知/默认模型会话保守计入当前通道负载，避免正在跑默认模型的父会话或赛马对已知模型子会话隐身撞槽。
      if (entryCh === 'unknown' || params.resolveEffectiveChannel(params.slot, entryCh) === params.effective) {
        countedSessions.add(entry.sessionId);
      }
    }

    for (const lease of this.leases) {
      if (lease.slot !== params.slot || (lease.channel !== params.effective && lease.channel !== 'unknown')) continue;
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

  /** 统计整槽活跃会话与全部未过期短租约（用于未知/空 `modelId` 开局并发分槽）。 */
  activeSlotLoadFor(params: {
    slot: AntigravityAccountSlotId;
    now: number;
    excludeSessionId?: string;
    activeSessions?: readonly AntigravityActiveSessionHint[];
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
      if (entry.slot === params.slot) countedSessions.add(entry.sessionId);
    }

    for (const lease of this.leases) {
      if (lease.slot !== params.slot) continue;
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
    this.healthyModels.delete(healthKey(slot, channel));
    this.suspectUntil.delete(healthKey(slot, channel));
    this.healthyAt.delete(healthKey(slot, effective));
    this.healthyModels.delete(healthKey(slot, effective));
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
      this.healthyModels.delete(key);
      this.suspectUntil.delete(key);
      if (this.preferredByChannel.get(ch)?.slot === slot) this.preferredByChannel.delete(ch);
    }
    this.leases = this.leases.filter((lease) => lease.slot !== slot);
  }

  clearAll(): void {
    this.healthyAt.clear();
    this.healthyModels.clear();
    this.suspectUntil.clear();
    this.preferredByChannel.clear();
    this.leases = [];
  }
}
