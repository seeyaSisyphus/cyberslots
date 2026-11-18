import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import {
  ANTIGRAVITY_DEFAULT_SLOTS,
  ANTIGRAVITY_MAX_SLOT_ID,
  antigravityModelKey,
  antigravityModelRequiresPro,
  antigravityQuotaLacksModelAccess,
  antigravityRequiredQuotaWindows,
  isAntigravityAccountSlot,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountQuotaView,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
  type AntigravityLoginView,
  type AntigravityQuotaChannel as KnownQuotaChannel,
  type AntigravityQuotaModelChannel,
} from '@shared/antigravity';

import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import {
  antigravityAccountEnvironment,
  antigravityCredentialIsolated,
  type AntigravityAccountEnvironment,
} from './accountEnvironment';
import { evaluateAntigravityFailover, pickUsableAntigravitySlot, type AccountFailoverHost } from './accountFailover';
import { startAntigravityLogin, type AntigravityLoginProcess } from './accountLogin';
import { runAntigravityHeadless, type AntigravityHeadlessController } from '../../engine/antigravity/antigravityHeadless';
import {
  antigravityChannelForModel,
  antigravityQuotaStatus,
  DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
  type AntigravityQuotaChannel,
  parseAntigravityUsage,
} from './antigravityQuota';
import { antigravityDiagnostic as diagnostic } from '../../engine/antigravity/antigravityProtocol';
import { antigravityCliMissing, invalidateAntigravityCliPresence } from '../../engine/antigravity/resolveAntigravity';
import type {
  AntigravityCredentialProvider,
  AntigravityCredentialSpec,
  AntigravityFailoverContext,
  AntigravityFailoverResult,
  AntigravityQuotaClassifier,
  AntigravityRecoveryPoolPort,
} from './ports';
import { buildAccountPoolSnapshot, buildFailedAccountView } from './accountPoolSnapshot';
import {
  ANTIGRAVITY_QUOTA_CACHE_TTL_MS,
  assignAccountState,
  channelWindowMetrics,
  clearSlotCooldownPins,
  credentialsRefreshedSinceAuthRequired,
  flushQuotaCache,
  hasSlotStoredCredentials,
  initialPoolState,
  isDefaultSlotList,
  isSlotInitialized,
  loadPoolState,
  loadQuotaCache,
  persistPoolState,
  pinKey,
  quotaIsCurrent,
  readSlotAccountEmail,
  reconcileProDowngrade,
  reconcileSlotCooldowns,
  slotTokenPath,
  type AccountState,
  type DisagreedCooldownPin,
  type EmailLogCacheEntry,
  type PoolState,
} from './accountPoolStore';

export type {
  AntigravityFailoverContext,
  AntigravityFailoverReason,
  AntigravityFailoverResult,
  AntigravityRecoveryPoolPort,
} from './ports';

export { ANTIGRAVITY_QUOTA_CACHE_TTL_MS };

export interface AntigravityAccountPoolOptions {
  rootDir: string;
  cliPath?: string;
  now?: () => number;
  queryUsage?: (account: AntigravityAccountEnvironment, cliPath?: string) => Promise<AntigravityAccountQuotaView>;
  isolatedCredentialsSupported?: boolean;
}

/** 自动（非 force）整轮刷新的最小间隔，防轮询永不停。 */
const AUTO_REFRESH_FLOOR_MS = 60_000;
/** `refreshAll` 最大并发 CLI `/usage` 探测数。 */
const MAX_CONCURRENT_USAGE_QUERIES = 4;
const PER_BATCH_DEADLINE_MS = 25_000;
const MIN_REFRESH_ALL_DEADLINE_MS = 45_000;
const FAILOVER_READY_CACHE_MS = 30_000;
const FAILOVER_FAST_SWITCH_MIN_FRACTION = 0.05;

type InFlightAccountQuery = {
  promise: Promise<AntigravityAccountView>;
  fresh: boolean;
  generation: number;
  credVersion: number;
};

export class AntigravityAccountPool {
  private options: AntigravityAccountPoolOptions;
  private state: PoolState = initialPoolState();
  private managedSlots: AntigravityAccountSlotId[] = [...ANTIGRAVITY_DEFAULT_SLOTS];
  private readonly views = new Map<AntigravityAccountSlotId, AntigravityAccountView>();
  private readonly inFlight = new Map<AntigravityAccountSlotId, InFlightAccountQuery>();
  private readonly credVersions = new Map<AntigravityAccountSlotId, number>();
  private readonly loginInFlight = new Map<AntigravityAccountSlotId, Promise<AntigravityAccountPoolSnapshot>>();
  private readonly usageChildren = new Map<AntigravityAccountSlotId, AntigravityHeadlessController>();
  private readonly logins = new Map<AntigravityAccountSlotId, AntigravityLoginProcess>();
  private readonly loginTokens = new Map<AntigravityAccountSlotId, object>();
  private readonly loggedOut = new Set<AntigravityAccountSlotId>();
  private queriedAt = 0;
  private disposed = false;
  private generation = 0;
  private readonly lastAttemptAt = new Map<AntigravityAccountSlotId, number>();
  private readonly queryVersions = new Map<AntigravityAccountSlotId, number>();
  private readonly quotaCache = new Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>();
  private readonly disagreedCooldowns = new Map<string, DisagreedCooldownPin>();
  private pinsDirty = false;
  private readonly emailLogCache = new Map<AntigravityAccountSlotId, EmailLogCacheEntry>();
  private allInFlight: Promise<void> | undefined;
  private readonly failoverByKey = new Map<string, Promise<AntigravityFailoverResult>>();
  private failoverTail: Promise<void> = Promise.resolve();
  private usageCancelVersion = 0;
  private lastAutoRefreshAt = 0;
  private readonly unavailableModels = new Map<AntigravityAccountSlotId, Set<string>>();
  private readonly proDowngraded = new Set<AntigravityAccountSlotId>();
  private readonly invalidationListeners = new Set<(slot: AntigravityAccountSlotId, reason: 'removed' | 'logged-out') => void>();
  private readonly quotaListeners = new Set<(slot: AntigravityAccountSlotId, view: AntigravityAccountView) => void>();

  constructor(options: AntigravityAccountPoolOptions) {
    this.options = options;
    this.load();
    this.loadQuotaCache();
    this.pruneUnconfiguredAccounts();
  }

  private setManagedSlots(slots: Iterable<AntigravityAccountSlotId>): void {
    const unique = new Set<AntigravityAccountSlotId>([1]);
    for (const slot of slots) {
      if (isAntigravityAccountSlot(slot)) unique.add(slot);
    }
    this.managedSlots = [...unique].sort((a, b) => a - b);
    if (isDefaultSlotList(this.managedSlots)) {
      delete this.state.slots;
    } else {
      this.state.slots = [...this.managedSlots];
    }
  }

  private ensureSlot(slot: AntigravityAccountSlotId): boolean {
    if (this.managedSlots.includes(slot)) return false;
    this.setManagedSlots([...this.managedSlots, slot]);
    return true;
  }

  private pruneUnconfiguredAccounts(): void {
    const candidates = new Set<AntigravityAccountSlotId>([
      ...this.managedSlots,
      ...this.quotaCache.keys(),
      ...this.views.keys(),
    ]);
    let pruned = false;
    for (const slot of candidates) {
      if (this.hasStoredCredentials(slot)) continue;
      const hadQuota = this.quotaCache.delete(slot);
      const hadPins = clearSlotCooldownPins(this.disagreedCooldowns, slot);
      this.views.delete(slot);
      this.emailLogCache.delete(slot);
      if (hadQuota || hadPins) pruned = true;
    }
    if (pruned) this.flushQuotaCache();
    this.queriedAt = Math.max(0, ...[...this.quotaCache.values()].map((quota) => quota.queriedAt));
  }

  configure(options: { rootDir: string; cliPath?: string; isolatedCredentialsSupported?: boolean }): void {
    if (this.options.cliPath !== options.cliPath) invalidateAntigravityCliPresence();
    if (this.options.rootDir === options.rootDir) {
      this.options.cliPath = options.cliPath;
      if (options.isolatedCredentialsSupported !== undefined) {
        this.options.isolatedCredentialsSupported = options.isolatedCredentialsSupported;
      }
      this.disposed = false;
      return;
    }
    this.generation++;
    for (const login of this.logins.values()) void login.cancel();
    for (const child of this.usageChildren.values()) void child.cancel();
    this.logins.clear();
    this.loginInFlight.clear();
    this.loginTokens.clear();
    this.loggedOut.clear();
    this.usageChildren.clear();
    this.inFlight.clear();
    this.options = {
      ...options,
      isolatedCredentialsSupported: options.isolatedCredentialsSupported ?? this.options.isolatedCredentialsSupported,
      now: this.options.now,
      queryUsage: this.options.queryUsage,
    };
    this.views.clear();
    this.quotaCache.clear();
    this.disagreedCooldowns.clear();
    this.pinsDirty = false;
    this.emailLogCache.clear();
    this.unavailableModels.clear();
    this.proDowngraded.clear();
    this.queriedAt = 0;
    this.lastAutoRefreshAt = 0;
    this.state = initialPoolState();
    this.managedSlots = [...ANTIGRAVITY_DEFAULT_SLOTS];
    this.disposed = false;
    this.load();
    this.loadQuotaCache();
    this.pruneUnconfiguredAccounts();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private loadQuotaCache(): void {
    this.pinsDirty = loadQuotaCache({
      rootDir: this.options.rootDir,
      now: this.now(),
      state: this.state,
      quotaCache: this.quotaCache,
      views: this.views,
      disagreedCooldowns: this.disagreedCooldowns,
      getQueriedAt: () => this.queriedAt,
      setQueriedAt: (ts) => {
        this.queriedAt = ts;
      },
      persist: () => this.persist(),
    });
  }

  private persistQuota(slot: AntigravityAccountSlotId, quota: AntigravityAccountQuotaView): void {
    this.quotaCache.set(slot, quota);
    this.flushQuotaCache();
  }

  private flushQuotaCache(): void {
    this.pinsDirty = false;
    flushQuotaCache({
      rootDir: this.options.rootDir,
      quotaCache: this.quotaCache,
      disagreedCooldowns: this.disagreedCooldowns,
    });
  }

  private load(): void {
    loadPoolState({
      rootDir: this.options.rootDir,
      state: this.state,
      loggedOut: this.loggedOut,
      credentialIsolated: (slot) => this.credentialIsolated(slot),
      hasStoredCredentials: (slot) => this.hasStoredCredentials(slot),
      setManagedSlots: (slots) => this.setManagedSlots(slots),
    });
  }

  private persist(): void {
    persistPoolState(this.options.rootDir, this.state);
  }

  private setCooldown(
    slot: AntigravityAccountSlotId,
    channel: AntigravityQuotaChannel,
    resetAt: number | undefined,
    pinBaseline?: { minFraction: number; shortestResetAt?: number },
  ): void {
    if (channel === 'unknown') return;
    const current = this.state.accounts[slot] ?? {};
    const channelUntil = Math.max(current.cooldowns?.[channel] ?? 0, resetAt ?? this.now() + 5 * 60_000);
    const cooldowns = { ...current.cooldowns, [channel]: channelUntil };
    this.state.accounts[slot] = {
      ...current,
      cooldowns,
      cooldownUntil: Math.max(...Object.values(cooldowns)),
    };
    this.persist();
    if (pinBaseline) {
      this.disagreedCooldowns.set(pinKey(slot, channel), { until: channelUntil, ...pinBaseline });
      this.flushQuotaCache();
    }
  }

  private reconcileCooldowns(slot: AntigravityAccountSlotId, quota: AntigravityAccountQuotaView): boolean {
    const res = reconcileSlotCooldowns({
      state: this.state,
      disagreedCooldowns: this.disagreedCooldowns,
      slot,
      quota,
      now: this.now(),
    });
    if (res.pinsDirty) this.pinsDirty = true;
    return res.changed;
  }

  get activeSlot(): AntigravityAccountSlotId {
    return this.state.activeSlot;
  }

  account(slot: AntigravityAccountSlotId): AntigravityAccountEnvironment {
    return antigravityAccountEnvironment(slot, this.options);
  }

  credentialIsolated(slot: AntigravityAccountSlotId): boolean {
    return antigravityCredentialIsolated(slot, this.options);
  }

  private hasStoredCredentials(slot: AntigravityAccountSlotId): boolean {
    return hasSlotStoredCredentials(this.options.rootDir, slot, this.credentialIsolated(slot));
  }

  private shouldQuery(slot: AntigravityAccountSlotId): boolean {
    if (this.loggedOut.has(slot)) return false;
    if (antigravityCliMissing(this.options.cliPath)) return false;
    return (
      this.hasStoredCredentials(slot) ||
      isSlotInitialized(this.options.rootDir, slot, this.credentialIsolated(slot))
    );
  }

  private accountEmail(slot: AntigravityAccountSlotId): string | undefined {
    return readSlotAccountEmail(this.options.rootDir, slot, this.emailLogCache);
  }

  private restricted(slot: AntigravityAccountSlotId): boolean {
    const at = this.state.accounts[slot]?.restrictedAt;
    return at !== undefined && this.now() - at < 10 * 60_000;
  }

  private authBlocked(slot: AntigravityAccountSlotId): boolean {
    return this.state.accounts[slot]?.authRequiredAt !== undefined;
  }

  private credentialsRefreshedSinceAuthRequired(slot: AntigravityAccountSlotId): boolean {
    return credentialsRefreshedSinceAuthRequired(this.options.rootDir, this.state, slot);
  }

  private markAuthRequired(slot: AntigravityAccountSlotId): void {
    this.state.accounts[slot] = { ...this.state.accounts[slot], authRequiredAt: this.now() };
    this.persist();
    log.warn('engine.antigravity', 'account requires sign-in; background /usage probes paused', { slot });
  }

  private clearAuthRequired(slot: AntigravityAccountSlotId): void {
    if (this.state.accounts[slot]?.authRequiredAt === undefined) return;
    const next: AccountState = { ...this.state.accounts[slot] };
    delete next.authRequiredAt;
    assignAccountState(this.state, slot, next);
    this.persist();
  }

  noteAuthRequired(slot: AntigravityAccountSlotId): void {
    this.markAuthRequired(slot);
    const prevQuota = this.views.get(slot)?.quota;
    this.views.set(slot, {
      slot,
      isolated: slot !== 1,
      status: 'auth-required',
      error: 'agy 需要重新登录（后台额度查询已暂停；完成登录或点刷新可立即重试）',
      ...(prevQuota && quotaIsCurrent(prevQuota, this.now()) ? { quota: prevQuota } : {}),
    });
  }

  onQuotaUpdated(listener: (slot: AntigravityAccountSlotId, view: AntigravityAccountView) => void): () => void {
    this.quotaListeners.add(listener);
    return () => {
      this.quotaListeners.delete(listener);
    };
  }

  onSlotInvalidated(
    listener: (slot: AntigravityAccountSlotId, reason: 'removed' | 'logged-out') => void,
  ): () => void {
    this.invalidationListeners.add(listener);
    return () => {
      this.invalidationListeners.delete(listener);
    };
  }

  private emitSlotInvalidated(slot: AntigravityAccountSlotId, reason: 'removed' | 'logged-out'): void {
    for (const listener of [...this.invalidationListeners]) {
      try {
        listener(slot, reason);
      } catch (error) {
        log.warn('engine.antigravity', 'slot invalidation listener failed', {
          slot,
          reason,
          error: diagnostic(error),
        });
      }
    }
  }

  hasSlot(slot: AntigravityAccountSlotId): boolean {
    return this.managedSlots.includes(slot);
  }

  isLoggedOut(slot: AntigravityAccountSlotId): boolean {
    return this.loggedOut.has(slot);
  }

  isSlotUsable(slot: AntigravityAccountSlotId): boolean {
    if (this.disposed || !this.managedSlots.includes(slot) || this.loggedOut.has(slot)) return false;
    if (!this.credentialIsolated(slot) || !this.hasStoredCredentials(slot)) return false;
    if (this.restricted(slot)) return false;
    if (this.authBlocked(slot) && !this.credentialsRefreshedSinceAuthRequired(slot)) return false;
    return true;
  }

  noteModelUnavailable(slot: AntigravityAccountSlotId, modelId: string): void {
    const key = antigravityModelKey(modelId);
    if (!key) return;
    let set = this.unavailableModels.get(slot);
    if (!set) {
      set = new Set();
      this.unavailableModels.set(slot, set);
    }
    set.add(key);
    log.warn('engine.antigravity', 'account model marked unavailable', { slot, modelId: key });
  }

  private clearSlotModelAvailability(slot: AntigravityAccountSlotId): void {
    this.unavailableModels.delete(slot);
    this.proDowngraded.delete(slot);
  }

  private isModelKnownUnavailable(slot: AntigravityAccountSlotId, modelId: string): boolean {
    const key = antigravityModelKey(modelId);
    if (!key) return false;
    if (this.unavailableModels.get(slot)?.has(key)) return true;
    return antigravityModelRequiresPro(modelId) && this.proDowngraded.has(slot);
  }

  isSlotModelUnavailable(slot: AntigravityAccountSlotId, modelId: string): boolean {
    if (this.isModelKnownUnavailable(slot, modelId)) return true;
    if (!modelId) return false;
    const cached = this.views.get(slot)?.quota ?? this.quotaCache.get(slot);
    return antigravityQuotaLacksModelAccess(
      cached && quotaIsCurrent(cached, this.now()) ? cached : undefined,
      modelId,
    );
  }

  slotEmail(slot: AntigravityAccountSlotId): string | undefined {
    return this.hasStoredCredentials(slot) ? this.accountEmail(slot) : undefined;
  }

  private failoverHost(): AccountFailoverHost {
    return {
      now: () => this.now(),
      cliPath: () => this.options.cliPath,
      isDisposed: () => this.disposed,
      activeSlot: () => this.state.activeSlot,
      managedSlots: () => this.managedSlots,
      hasSlot: (slot) => this.hasSlot(slot),
      isLoggedOut: (slot) => this.isLoggedOut(slot),
      credentialIsolated: (slot) => this.credentialIsolated(slot),
      hasStoredCredentials: (slot) => this.hasStoredCredentials(slot),
      restricted: (slot) => this.restricted(slot),
      authBlocked: (slot) => this.authBlocked(slot),
      credentialsRefreshedSinceAuthRequired: (slot) => this.credentialsRefreshedSinceAuthRequired(slot),
      clearAuthRequired: (slot) => this.clearAuthRequired(slot),
      isSlotUsable: (slot) => this.isSlotUsable(slot),
      slotCooldownFor: (slot, channel) => this.slotCooldownFor(slot, channel),
      setCooldown: (slot, channel, until, pin) => this.setCooldown(slot, channel, until, pin),
      knownView: (slot) => this.views.get(slot),
      knownQuota: (slot) => {
        const cached = this.views.get(slot)?.quota ?? this.quotaCache.get(slot);
        return cached && quotaIsCurrent(cached, this.now()) ? cached : undefined;
      },
      candidateCacheFreshAvailable: (slot, channel) => this.candidateCacheFreshAvailable(slot, channel),
      channelWindowMetrics: (quota, channel) => channelWindowMetrics(quota, channel),
      queryAccount: (slot, force) => this.queryAccount(slot, force),
      noteModelUnavailable: (slot, modelId) => this.noteModelUnavailable(slot, modelId),
      isModelKnownUnavailable: (slot, modelId) => this.isModelKnownUnavailable(slot, modelId),
    };
  }

  pickUsableSlot(options?: {
    excludeSlot?: AntigravityAccountSlotId;
    modelId?: string;
  }): AntigravityAccountSlotId | undefined {
    return pickUsableAntigravitySlot(this.failoverHost(), options);
  }

  snapshot(): AntigravityAccountPoolSnapshot {
    return buildAccountPoolSnapshot({
      now: this.now(),
      cliPath: this.options.cliPath,
      state: this.state,
      managedSlots: this.managedSlots,
      views: this.views,
      loggedOut: this.loggedOut,
      logins: this.logins,
      queriedAt: this.queriedAt,
      refreshing: this.allInFlight !== undefined,
      credentialIsolated: (slot) => this.credentialIsolated(slot),
      hasStoredCredentials: (slot) => this.hasStoredCredentials(slot),
      restricted: (slot) => this.restricted(slot),
      accountEmail: (slot) => this.accountEmail(slot),
    });
  }

  getSlots(): AntigravityAccountSlotId[] {
    return [...this.managedSlots];
  }

  addSlot(): AntigravityAccountPoolSnapshot {
    if (this.disposed) throw new Error('账号池已关闭');
    if (!this.credentialIsolated(2)) throw new Error('当前 agy 使用系统共享凭据，不支持新增独立账号槽位');
    const max = Math.max(0, ...this.managedSlots);
    let next = max + 1;
    if (next > ANTIGRAVITY_MAX_SLOT_ID) {
      const existing = new Set(this.managedSlots);
      let gap: number | undefined;
      for (let candidate = 2; candidate <= ANTIGRAVITY_MAX_SLOT_ID; candidate += 1) {
        if (!existing.has(candidate)) {
          gap = candidate;
          break;
        }
      }
      if (gap === undefined) throw new Error('账号槽位数量已达上限');
      next = gap;
    }
    this.setManagedSlots([...this.managedSlots, next]);
    this.persist();
    log.info('engine.antigravity', 'account slot added', { slot: next, total: this.managedSlots.length });
    return this.snapshot();
  }

  async removeSlot(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot> {
    if (this.disposed) throw new Error('账号池已关闭');
    if (slot === 1) throw new Error('默认账号槽 1 不支持移除');
    if (!this.credentialIsolated(slot)) throw new Error('当前 agy 使用系统共享凭据，不支持移除备用槽');
    if (!this.managedSlots.includes(slot)) return this.snapshot();
    await this.cancelLogin(slot);
    this.bumpCredVersion(slot);
    await this.cancelSlotUsage(slot);
    this.queryVersions.set(slot, (this.queryVersions.get(slot) ?? 0) + 1);
    rmSync(join(this.options.rootDir, 'accounts', `slot-${slot}`), { recursive: true, force: true });
    this.loggedOut.delete(slot);
    this.clearSlotModelAvailability(slot);
    this.inFlight.delete(slot);
    this.lastAttemptAt.delete(slot);
    this.emailLogCache.delete(slot);
    this.views.delete(slot);
    if (this.quotaCache.delete(slot) || clearSlotCooldownPins(this.disagreedCooldowns, slot)) {
      this.flushQuotaCache();
    }
    delete this.state.accounts[slot];
    if (this.state.activeSlot === slot) this.state.activeSlot = 1;
    this.setManagedSlots(this.managedSlots.filter((item) => item !== slot));
    this.queriedAt = Math.max(0, ...[...this.quotaCache.values()].map((quota) => quota.queriedAt));
    this.persist();
    log.info('engine.antigravity', 'account slot removed', { slot, total: this.managedSlots.length });
    this.emitSlotInvalidated(slot, 'removed');
    return this.snapshot();
  }

  setActiveSlot(slot: AntigravityAccountSlotId): AntigravityAccountPoolSnapshot {
    if (!this.credentialIsolated(slot)) {
      throw new Error('当前 agy 使用系统共享凭据，备用槽不是已验证的独立账号，已阻止选择');
    }
    if (!this.hasStoredCredentials(slot)) throw new Error('该账号槽尚未登录，请先完成登录再选择');
    this.ensureSlot(slot);
    this.state.activeSlot = slot;
    this.persist();
    return this.snapshot();
  }

  markRestricted(slot: AntigravityAccountSlotId): void {
    this.state.accounts[slot] = { ...this.state.accounts[slot], restrictedAt: this.now() };
    this.views.set(slot, { slot, isolated: slot !== 1, status: 'restricted' });
    this.persist();
  }

  async queryAccount(slot: AntigravityAccountSlotId, force = false): Promise<AntigravityAccountView> {
    if (this.disposed) return { slot, isolated: slot !== 1, status: 'error', error: '账号池已关闭' };
    if (this.loggedOut.has(slot)) return { slot, isolated: true, status: 'auth-required' };
    if (!this.credentialIsolated(slot)) {
      const view: AntigravityAccountView = {
        slot,
        isolated: true,
        status: 'unverified',
        error: '当前 agy 使用系统共享凭据，此槽不是已验证的独立账号',
      };
      this.views.set(slot, view);
      return view;
    }
    const cached = this.views.get(slot);
    if (this.logins.has(slot)) {
      return cached ?? { slot, isolated: slot !== 1, status: 'unknown', login: { ...this.logins.get(slot)!.state } };
    }
    let fresh = force;
    if (!fresh && this.authBlocked(slot)) {
      if (this.credentialsRefreshedSinceAuthRequired(slot)) {
        this.clearAuthRequired(slot);
        fresh = true;
      } else if (slot > 1 && !this.hasStoredCredentials(slot)) {
        const blocked: AntigravityAccountView = { slot, isolated: true, status: 'auth-required' };
        this.views.set(slot, blocked);
        return blocked;
      } else {
        const cachedQuota = cached?.quota;
        const blocked: AntigravityAccountView = {
          slot,
          isolated: slot !== 1,
          status: 'auth-required',
          error: 'agy 需要重新登录（后台额度查询已暂停；完成登录或点刷新可立即重试）',
          ...(cachedQuota && quotaIsCurrent(cachedQuota, this.now()) ? { quota: cachedQuota } : {}),
        };
        this.views.set(slot, blocked);
        return blocked;
      }
    }
    if (!fresh && cached?.quota && this.now() - cached.quota.queriedAt < 60_000) return cached;
    if (!fresh && cached && cached.status !== 'unknown' && this.now() - (this.lastAttemptAt.get(slot) ?? 0) < 30_000) {
      return cached;
    }
    const generation = this.generation;
    const credVersion = this.credVersions.get(slot) ?? 0;
    const pending = this.inFlight.get(slot);
    if (
      pending &&
      pending.generation === generation &&
      pending.credVersion === credVersion &&
      (!fresh || pending.fresh)
    ) {
      return pending.promise;
    }
    const version = (this.queryVersions.get(slot) ?? 0) + 1;
    this.queryVersions.set(slot, version);
    this.lastAttemptAt.set(slot, this.now());
    const entry: InFlightAccountQuery = {
      promise: undefined as unknown as Promise<AntigravityAccountView>,
      fresh,
      generation,
      credVersion,
    };
    entry.promise = (async (): Promise<AntigravityAccountView> => {
      if (fresh && pending) await this.cancelSlotUsage(slot);
      if (this.disposed || generation !== this.generation) {
        return { slot, isolated: slot !== 1, status: 'error', error: '账号池已关闭' };
      }
      if ((this.queryVersions.get(slot) ?? 0) !== version) {
        return { slot, isolated: slot !== 1, status: 'error', error: '额度查询已被更新请求取代' };
      }
      return await this.fetchAccount(slot, version);
    })().finally(() => {
      if (this.inFlight.get(slot) === entry) {
        this.inFlight.delete(slot);
        this.usageChildren.delete(slot);
      }
    });
    this.inFlight.set(slot, entry);
    return entry.promise;
  }

  private bumpCredVersion(slot: AntigravityAccountSlotId): void {
    this.credVersions.set(slot, (this.credVersions.get(slot) ?? 0) + 1);
  }

  private async fetchAccount(slot: AntigravityAccountSlotId, version: number): Promise<AntigravityAccountView> {
    const generation = this.generation;
    const current = (): boolean => generation === this.generation && version === this.queryVersions.get(slot);
    try {
      const quota = this.options.queryUsage
        ? await this.options.queryUsage(this.account(slot), this.options.cliPath)
        : await this.fetchUsage(slot);
      if (!current()) return { slot, isolated: slot !== 1, status: 'error', error: '额度查询已被更新请求取代' };
      const previousQuota = this.views.get(slot)?.quota ?? this.quotaCache.get(slot);
      const view: AntigravityAccountView = {
        slot,
        isolated: slot !== 1,
        status: this.restricted(slot) ? 'restricted' : 'ready',
        quota,
      };
      this.views.set(slot, view);
      this.queriedAt = this.now();
      this.clearAuthRequired(slot);
      reconcileProDowngrade({
        slot,
        previousQuota,
        quota,
        proDowngraded: this.proDowngraded,
        unavailableModels: this.unavailableModels,
      });
      if (this.reconcileCooldowns(slot, quota)) this.persist();
      this.persistQuota(slot, {
        queriedAt: quota.queriedAt,
        windows: quota.windows.map((window) => ({ ...window })),
      });
      log.info('engine.antigravity', 'account quota checked', { slot, windows: quota.windows.length });
      for (const listener of this.quotaListeners) listener(slot, view);
      return view;
    } catch (error) {
      if (!current()) return { slot, isolated: slot !== 1, status: 'error', error: '额度查询已被更新请求取代' };
      return buildFailedAccountView({
        slot,
        error,
        now: this.now(),
        state: this.state,
        views: this.views,
        loggedOut: this.loggedOut,
        hasStoredCredentials: (s) => this.hasStoredCredentials(s),
        markAuthRequired: (s) => this.markAuthRequired(s),
        persist: () => this.persist(),
      });
    }
  }

  private async fetchUsage(slot: AntigravityAccountSlotId): Promise<AntigravityAccountQuotaView> {
    if (this.disposed) throw new Error('账号池已关闭');
    mkdirSync(this.options.rootDir, { recursive: true, mode: 0o700 });
    const account = this.account(slot);
    const controller = runAntigravityHeadless({
      cwd: this.options.rootDir,
      prompt: '/usage',
      cliPath: this.options.cliPath,
      env: account.env,
      printTimeout: '15s',
    });
    this.usageChildren.set(slot, controller);
    const result = await withDeadline(controller.result, 20_000, () => {
      void controller.cancel();
      return new Error('agy /usage 查询超时');
    });
    return parseAntigravityUsage(result, this.now());
  }

  async queryAll(force = false, wait = force): Promise<AntigravityAccountPoolSnapshot> {
    if (!force && this.allInFlight) return this.snapshot();
    if (!force && this.lastAutoRefreshAt > 0 && this.now() - this.lastAutoRefreshAt < AUTO_REFRESH_FLOOR_MS) {
      return this.snapshot();
    }
    while (this.allInFlight) await this.allInFlight;
    this.lastAutoRefreshAt = this.now();
    const task = this.refreshAll(force);
    this.allInFlight = task;
    void task.then(
      () => {
        if (this.allInFlight === task) this.allInFlight = undefined;
      },
      () => {
        if (this.allInFlight === task) this.allInFlight = undefined;
      },
    );
    if (!wait) return this.snapshot();
    await task;
    if (this.allInFlight === task) this.allInFlight = undefined;
    return this.snapshot();
  }

  private slotCooldownFor(slot: AntigravityAccountSlotId, channel: AntigravityQuotaModelChannel): number {
    const state = this.state.accounts[slot];
    if (!state) return 0;
    if (channel === 'unknown') return state.cooldownUntil ?? 0;
    return state.cooldowns?.[channel] ?? (state.cooldowns ? 0 : state.cooldownUntil ?? 0);
  }

  private candidateCacheFreshAvailable(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): boolean {
    const view = this.views.get(slot);
    if (!view || view.status !== 'ready' || !view.quota) return false;
    if (this.now() - view.quota.queriedAt >= FAILOVER_READY_CACHE_MS) return false;
    if (antigravityQuotaStatus(view.quota, channel) !== 'available') return false;
    const required = antigravityRequiredQuotaWindows(channel);
    return required.every((window) => {
      const item = view.quota!.windows.find((w) => w.channel === channel && w.window === window);
      return item !== undefined && item.remainingFraction >= FAILOVER_FAST_SWITCH_MIN_FRACTION;
    });
  }

  private async refreshAll(force: boolean): Promise<void> {
    const slots = this.managedSlots.filter((slot) => this.shouldQuery(slot));
    if (slots.length === 0) return;
    let timedOut = false;
    let cursor = 0;
    const workerCount = Math.min(MAX_CONCURRENT_USAGE_QUERIES, slots.length);
    const worker = async (): Promise<void> => {
      while (!this.disposed && !timedOut) {
        const slot = slots[cursor++];
        if (slot === undefined) return;
        await this.queryAccount(slot, force);
      }
    };
    const task = Promise.all(Array.from({ length: workerCount }, () => worker()));
    const deadlineMs = Math.max(
      MIN_REFRESH_ALL_DEADLINE_MS,
      Math.ceil(slots.length / workerCount) * PER_BATCH_DEADLINE_MS,
    );
    try {
      await withDeadline(task, deadlineMs, () => {
        timedOut = true;
        for (const child of this.usageChildren.values()) void child.cancel();
        return new Error('账号额度查询整体超时');
      });
    } catch (error) {
      log.warn('engine.antigravity', 'account quota query deadline', { error: diagnostic(error) });
    }
  }

  async findFailover(
    current: AntigravityAccountSlotId,
    modelId: string,
    context?: AntigravityFailoverContext,
  ): Promise<AntigravityFailoverResult> {
    const reason = context?.reason ?? 'quota';
    const key =
      reason === 'model-unavailable'
        ? `${current}:model-unavailable:${antigravityModelKey(modelId)}`
        : `${current}:${antigravityChannelForModel(modelId)}:${context?.quotaResetMs !== undefined ? 'explicit' : 'probe'}`;
    for (let retried = false; ; ) {
      if (this.disposed || (reason !== 'model-unavailable' && this.loggedOut.has(current))) {
        return { kind: 'unconfirmed' };
      }
      const existing = this.failoverByKey.get(key);
      if (existing) {
        const cancelBefore = this.usageCancelVersion;
        const shared = await existing;
        if (
          !retried &&
          (shared.kind === 'unconfirmed' || shared.kind === 'candidates-unconfirmed') &&
          this.usageCancelVersion !== cancelBefore &&
          !this.disposed
        ) {
          retried = true;
          continue;
        }
        return shared;
      }
      const prior = this.failoverTail;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.failoverTail = gate;
      let task!: Promise<AntigravityFailoverResult>;
      task = (async (): Promise<AntigravityFailoverResult> => {
        try {
          await prior;
          if (this.disposed || (reason !== 'model-unavailable' && this.loggedOut.has(current))) {
            return { kind: 'unconfirmed' };
          }
          return await evaluateAntigravityFailover(this.failoverHost(), current, modelId, context);
        } finally {
          if (this.failoverByKey.get(key) === task) this.failoverByKey.delete(key);
          release();
        }
      })();
      this.failoverByKey.set(key, task);
      return await task;
    }
  }

  async login(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot> {
    if (this.disposed) throw new Error('账号池已关闭');
    if (!this.credentialIsolated(slot)) {
      throw new Error('当前 agy 使用系统共享凭据，备用槽登录会覆盖默认账号，已阻止以避免串号');
    }
    const pending = this.loginInFlight.get(slot);
    if (pending) return pending;
    const task = this.startLogin(slot).finally(() => {
      if (this.loginInFlight.get(slot) === task) this.loginInFlight.delete(slot);
    });
    this.loginInFlight.set(slot, task);
    return task;
  }

  private async startLogin(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot> {
    const generation = this.generation;
    const existing = this.logins.get(slot);
    if (existing) {
      if (existing.state.status !== 'error') {
        await existing.ready;
        return this.snapshot();
      }
      await this.cancelLogin(slot);
    }
    this.bumpCredVersion(slot);
    await this.cancelSlotUsage(slot);
    if (this.disposed) throw new Error('账号池已关闭');
    if (generation !== this.generation) throw new Error('账号池已重置，请重新发起登录');
    this.ensureSlot(slot);
    const account = this.account(slot);
    if (this.quotaCache.delete(slot) || clearSlotCooldownPins(this.disagreedCooldowns, slot)) {
      this.flushQuotaCache();
    }
    this.views.set(slot, { slot, isolated: slot !== 1, status: 'unknown', login: { status: 'starting' } });
    const token = {};
    this.loginTokens.set(slot, token);
    const isCurrent = (): boolean => this.loginTokens.get(slot) === token;
    let process: AntigravityLoginProcess;
    try {
      process = startAntigravityLogin({
        account,
        cliPath: this.options.cliPath,
        onState: (state: AntigravityLoginView) => {
          if (generation !== this.generation || !isCurrent()) return;
          if (state.status === 'error') this.logins.delete(slot);
          this.views.set(slot, {
            ...this.views.get(slot),
            slot,
            isolated: slot !== 1,
            status: this.views.get(slot)?.status ?? 'unknown',
            login: state,
          });
        },
        onSuccess: async () => {
          if (generation !== this.generation || !isCurrent()) return;
          this.logins.delete(slot);
          this.loggedOut.delete(slot);
          this.clearAuthRequired(slot);
          this.clearSlotModelAvailability(slot);
          this.views.set(slot, { slot, isolated: slot !== 1, status: 'unknown' });
          const prevState = this.state.accounts[slot];
          if (prevState) {
            const nextState: AccountState = { ...prevState };
            delete nextState.restrictedAt;
            delete nextState.cooldownUntil;
            delete nextState.cooldowns;
            delete nextState.loggedOutAt;
            assignAccountState(this.state, slot, nextState);
          }
          this.persist();
          this.bumpCredVersion(slot);
          await this.queryAccount(slot, true);
        },
      });
    } catch (error) {
      this.loginTokens.delete(slot);
      this.views.set(slot, {
        slot,
        isolated: slot !== 1,
        status: 'unknown',
        login: { status: 'error', error: diagnostic(error) },
      });
      log.warn('engine.antigravity', 'login process failed to start', { slot, error: diagnostic(error) });
      throw error;
    }
    this.logins.set(slot, process);
    await process.ready;
    return this.snapshot();
  }

  async submitLogin(slot: AntigravityAccountSlotId, input: string): Promise<AntigravityAccountPoolSnapshot> {
    const process = this.logins.get(slot);
    if (!process) throw new Error('请先从账号槽位发起登录');
    await process.submit(input);
    return this.snapshot();
  }

  async cancelLogin(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot> {
    const process = this.logins.get(slot);
    this.logins.delete(slot);
    this.loginTokens.delete(slot);
    await process?.cancel();
    const view = this.views.get(slot);
    if (view) this.views.set(slot, { ...view, login: undefined });
    return this.snapshot();
  }

  async logout(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot> {
    if (slot === 1) throw new Error('默认配置由 agy 自行管理，不提供应用内退出');
    if (!this.credentialIsolated(slot)) throw new Error('当前平台未验证独立凭据，不能执行退出');
    await this.cancelLogin(slot);
    this.bumpCredVersion(slot);
    await this.cancelSlotUsage(slot);
    rmSync(slotTokenPath(this.options.rootDir, slot), { force: true });
    this.queryVersions.set(slot, (this.queryVersions.get(slot) ?? 0) + 1);
    this.loggedOut.add(slot);
    this.clearSlotModelAvailability(slot);
    this.inFlight.delete(slot);
    this.emailLogCache.delete(slot);
    if (this.quotaCache.delete(slot) || clearSlotCooldownPins(this.disagreedCooldowns, slot)) {
      this.flushQuotaCache();
    }
    assignAccountState(this.state, slot, { loggedOutAt: this.now() });
    if (this.state.activeSlot === slot) this.state.activeSlot = 1;
    this.views.set(slot, { slot, isolated: true, status: 'auth-required' });
    this.persist();
    log.info('engine.antigravity', 'account logged out', { slot });
    this.emitSlotInvalidated(slot, 'logged-out');
    return this.snapshot();
  }

  private async cancelSlotUsage(slot: AntigravityAccountSlotId): Promise<void> {
    await this.usageChildren.get(slot)?.cancel();
  }

  async cancelUsage(_slot: AntigravityAccountSlotId): Promise<void> {
    this.usageCancelVersion += 1;
    await Promise.allSettled([...this.usageChildren.values()].map((child) => child.cancel()));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.generation++;
    this.failoverByKey.clear();
    const logins = [...this.logins.values()];
    this.logins.clear();
    this.loginInFlight.clear();
    this.loginTokens.clear();
    this.loggedOut.clear();
    this.inFlight.clear();
    this.lastAttemptAt.clear();
    await Promise.allSettled(logins.map((login) => login.cancel()));
    await Promise.allSettled([...this.usageChildren.values()].map((child) => child.cancel()));
    this.usageChildren.clear();
    this.views.clear();
    this.unavailableModels.clear();
    this.proDowngraded.clear();
    this.quotaListeners.clear();
    this.invalidationListeners.clear();
  }
}

let singleton: AntigravityAccountPool | undefined;
export function antigravityAccountPool(options: {
  rootDir: string;
  cliPath?: string;
  isolatedCredentialsSupported?: boolean;
}): AntigravityAccountPool {
  singleton ??= new AntigravityAccountPool(options);
  singleton.configure(options);
  return singleton;
}

export async function disposeAntigravityAccountPool(): Promise<void> {
  await singleton?.dispose();
  singleton = undefined;
}

export function antigravityCredentialProvider(
  pool: Pick<AntigravityAccountPool, 'activeSlot' | 'account'>,
): AntigravityCredentialProvider {
  return {
    activeSlot: () => pool.activeSlot,
    credential: (slot) => pool.account(slot ?? pool.activeSlot),
  };
}

export function createAntigravityRecoveryPoolPort(deps: {
  rootDir: () => string;
  cliPath: () => string | undefined;
}): AntigravityRecoveryPoolPort {
  const pool = () => antigravityAccountPool({ rootDir: deps.rootDir(), cliPath: deps.cliPath() });
  return {
    multiAccountSupported: () => pool().snapshot().multiAccountSupported === true,
    findFailover: (slot, modelId, context) => pool().findFailover(slot, modelId, context),
    hasSlot: (slot) => pool().hasSlot(slot),
    isLoggedOut: (slot) => pool().isLoggedOut(slot),
    isSlotUsable: (slot) => pool().isSlotUsable(slot),
    pickUsableSlot: (options) => pool().pickUsableSlot(options),
    noteModelUnavailable: (slot, modelId) => pool().noteModelUnavailable(slot, modelId),
    isSlotModelUnavailable: (slot, modelId) => pool().isSlotModelUnavailable(slot, modelId),
    slotEmail: (slot) => pool().slotEmail(slot),
    onSlotInvalidated: (listener) => pool().onSlotInvalidated(listener),
    cancelUsage: (slot) => pool().cancelUsage(slot),
    markRestricted: (slot) => pool().markRestricted(slot),
    activateSlot: (slot) => {
      pool().setActiveSlot(slot);
    },
  };
}

export function resolveAntigravitySessionAccount(options: {
  rootDir: string;
  cliPath?: string;
  slot?: AntigravityAccountSlotId;
  modelId?: string;
}): { account: AntigravityCredentialSpec; quota: AntigravityQuotaClassifier } {
  const pool = antigravityAccountPool({ rootDir: options.rootDir, cliPath: options.cliPath });
  const requested = options.slot;
  if (requested !== undefined && requested > 1 && !pool.credentialIsolated(requested)) {
    throw new Error('当前 agy 使用系统共享凭据，备用槽不是已验证的独立账号，已阻止启动以避免串号');
  }
  let chosen: AntigravityAccountSlotId | undefined;
  if (requested !== undefined) {
    if (pool.isSlotUsable(requested)) {
      chosen = requested;
    } else {
      chosen = pool.pickUsableSlot({ excludeSlot: requested, modelId: options.modelId });
      if (chosen === undefined) {
        throw new Error(`Antigravity 账号槽 ${requested} 不可用或已被移除，且没有其他可用账号`);
      }
    }
  } else {
    const active = pool.activeSlot;
    chosen = pool.isSlotUsable(active) ? active : (pool.pickUsableSlot({ modelId: options.modelId }) ?? active);
  }
  const account = pool.account(chosen);
  if (!account.credentialIsolated) {
    throw new Error('当前 agy 使用系统共享凭据，备用槽不是已验证的独立账号，已阻止启动以避免串号');
  }
  return { account, quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER };
}
