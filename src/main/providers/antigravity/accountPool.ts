import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import {
  ANTIGRAVITY_DEFAULT_SLOTS,
  ANTIGRAVITY_MAX_SLOT_ID,
  ANTIGRAVITY_QUOTA_CHANNELS,
  antigravityAccountModelBlockReason,
  antigravityEffectiveQuotaWindows,
  antigravityModelKey,
  isAntigravityAccountSlot,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountQuotaView,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
  type AntigravityLoginView,
  type AntigravityQuotaChannel as KnownQuotaChannel,
  type AntigravityQuotaModelChannel,
} from '@shared/antigravity';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { detectTransientAuthNetworkError, type EmailLogCacheEntry } from './accountCliLog';
import {
  ANTIGRAVITY_QUOTA_CACHE_TTL_MS,
  ANTIGRAVITY_QUOTA_STALE_MAX_MS,
  ageWithin,
  channelWindowMetrics,
  currentQuota,
  loadQuotaCacheFromFile,
  mergeQuotaCacheForFlush,
  quotaIsCurrent,
  quotaIsStaleDisplayable,
  resolveSnapshotQuotas,
  selectCachedAutoView,
  shouldAutoQuerySlot,
  sortProbeSlotsByPriority,
  windowCrossedReset,
  writeQuotaCacheFile,
} from './accountQuotaCache';
import { AntigravityChannelHealth } from './accountChannelHealth';
import {
  antigravityAccountEnvironment,
  antigravityCredentialIsolated,
  type AntigravityAccountEnvironment,
} from './accountEnvironment';
import {
  evaluateAntigravityFailover,
  pickBalancedAntigravitySlot,
  pickPreTurnAntigravityFailover,
  pickSwitchSlotForCoalescedWaiter,
  pickUsableAntigravitySlot,
  type AccountFailoverHost,
} from './accountFailover';
import { startAntigravityLogin, type AntigravityLoginProcess } from './accountLogin';
import { runAntigravityUsageProbe, type AntigravityHeadlessController } from '../../engine/antigravity/antigravityHeadless';
import {
  antigravityChannelForModel,
  antigravityQuotaStatus,
  AntigravityUsageError,
  classifyAntigravityAccountError,
  DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
  extractAntigravityUsageGroupMeta,
  type AntigravityQuotaChannel,
  type AntigravityUsageGroupMeta,
  parseAntigravityUsage,
} from './antigravityQuota';
import {
  antigravityCatalogKeyForSlot,
  antigravityCatalogSupportsModel,
  antigravityEffortViewForModel,
  configureAntigravityCatalogCache,
  findAntigravityCatalogDisplayName,
  forgetAntigravityCatalog,
  getAntigravityCatalog,
  getAntigravityCatalogTier,
  pruneAntigravityCatalogSlots,
} from '../../engine/antigravity/antigravityCatalog';
import { antigravityDiagnostic as diagnostic } from '../../engine/antigravity/antigravityProtocol';
import {
  antigravityCliMissing,
  antigravityCliMissingMessage,
  cachedAntigravityVersion,
  clearAntigravityCliPresenceCache,
  invalidateAntigravityCliPresence,
  normalizeAntigravityCliPath,
} from '../../engine/antigravity/resolveAntigravity';
import type {
  AntigravityBalancedSlotOptions,
  AntigravityCredentialProvider,
  AntigravityCredentialSpec,
  AntigravityFailoverContext,
  AntigravityFailoverResult,
  AntigravityPreTurnContext,
  AntigravityPreTurnDecision,
  AntigravityQuotaClassifier,
  AntigravityRecoveryPoolPort,
} from './ports';
import {
  assignAccountState,
  clearSlotCooldownPins,
  credentialsRefreshedSinceAuthRequired,
  hasSlotStoredCredentials,
  initialPoolState,
  isDefaultSlotList,
  isSlotInitialized,
  loadPoolState,
  persistPoolState,
  pinKey,
  readSlotAccountEmail,
  reconcileProDowngrade,
  reconcileSlotCooldowns,
  setAccountAutoSwitchExcluded,
  slotGeminiHome,
  slotTokenPath,
  type AccountState,
  type DisagreedCooldownPin,
  type PoolState,
} from './accountPoolStore';
import {
  buildAccountSnapshotCatalogExtras,
  hasConfirmedAntigravityModelSlot,
  hasRestrictedAntigravitySlot,
  assertIsolatedMutableSlot,
  poolClosedError,
  poolClosedText,
  resolveSessionAccountSlot,
  sharedCredentialSlotText,
  shouldInvalidateCatalogOnLiveQuota,
  shouldUpdateAutoSwitchExcluded,
  supersededView,
} from './accountPoolSnapshot';

export { ANTIGRAVITY_QUOTA_CACHE_TTL_MS, ANTIGRAVITY_QUOTA_STALE_MAX_MS };

export type {
  AntigravityFailoverContext,
  AntigravityFailoverReason,
  AntigravityFailoverResult,
  AntigravityPreTurnContext,
  AntigravityPreTurnDecision,
  AntigravityRecoveryPoolPort,
} from './ports';

export interface AntigravityAccountPoolOptions {
  rootDir: string;
  cliPath?: string;
  now?: () => number;
  queryUsage?: (account: AntigravityAccountEnvironment, cliPath?: string) => Promise<AntigravityAccountQuotaView>;
  isolatedCredentialsSupported?: boolean;
}

/** `refreshAll` 严格单路串行探测：每槽预算 25s、总截止至少 45s，避免同毫秒并发拉起多个 `agy -p /usage` 进程暴露批量舰队特征。 */
const PER_BATCH_DEADLINE_MS = 25_000;
const MIN_REFRESH_ALL_DEADLINE_MS = 45_000;
const FAILOVER_READY_CACHE_MS = 5 * 60_000;
const FAILOVER_DIRTY_READY_CACHE_MS = 30_000;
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
  private readonly retiringSlots = new Map<AntigravityAccountSlotId, number>();
  private queriedAt = 0;
  private disposed = false;
  private generation = 0;
  private readonly lastAttemptAt = new Map<AntigravityAccountSlotId, number>();
  private readonly queryVersions = new Map<AntigravityAccountSlotId, number>();
  private readonly quotaCache = new Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>();
  /** 冷启动/跨 TTL 但仍在 24h 内的历史额度：仅在后台主动刷新期间先显旧值（Stale-While-Revalidate）。 */
  private readonly staleQuotaCache = new Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>();
  /** 显式 429 与 `/usage` 可用状态冲突时钉住冷却，防周期刷新误清造成切回打乒乓。 */
  private readonly disagreedCooldowns = new Map<string, DisagreedCooldownPin>();
  private pinsDirty = false;
  private readonly emailLogCache = new Map<AntigravityAccountSlotId, EmailLogCacheEntry>();
  private poolId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  private revision = 0;
  private allInFlight: Promise<void> | undefined;
  private allPendingSlots: AntigravityAccountSlotId[] = [];
  private readonly allForcedSlots = new Set<AntigravityAccountSlotId>();
  private readonly allBatchProbedSlots = new Set<AntigravityAccountSlotId>();
  private allBatchForce = false;
  private singleQueuedSlots: AntigravityAccountSlotId[] = [];
  private readonly probeActiveSlots = new Set<AntigravityAccountSlotId>();
  private probeBusy = false;
  private probeWaiters: Array<() => void> = [];
  private readonly failoverByKey = new Map<string, Promise<AntigravityFailoverResult>>();
  private failoverTail: Promise<void> = Promise.resolve();
  private usageCancelVersion = 0;
  private readonly dirtySlots = new Set<AntigravityAccountSlotId>();
  private readonly dirtySeq = new Map<AntigravityAccountSlotId, number>();
  private readonly poolListeners = new Set<(snapshot: AntigravityAccountPoolSnapshot) => void>();
  /** 本进程观测到的账号不可用模型集合与 Pro 降级槽位（不落盘；重登或恢复 Pro 后清除）。 */
  private readonly unavailableModels = new Map<AntigravityAccountSlotId, Set<string>>();
  private readonly proDowngraded = new Set<AntigravityAccountSlotId>();
  /** `/usage` 返回的各通道模型数、模型名与清单指纹（随 `quota-cache.json` 持久化；变化时失效对应槽的旧目录与健康状态）。 */
  private readonly usageMeta = new Map<AntigravityAccountSlotId, AntigravityUsageGroupMeta>();
  private readonly channelHealth = new AntigravityChannelHealth();
  private readonly invalidationListeners = new Set<(slot: AntigravityAccountSlotId, reason: 'removed' | 'logged-out') => void>();
  private readonly credentialsChangedListeners = new Set<(slot: AntigravityAccountSlotId) => void>();
  private readonly quotaListeners = new Set<(slot: AntigravityAccountSlotId, view: AntigravityAccountView) => void>();

  constructor(options: AntigravityAccountPoolOptions) {
    this.options = {
      ...options,
      cliPath: normalizeAntigravityCliPath(options.cliPath),
    };
    configureAntigravityCatalogCache(options.rootDir);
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

  private clearSlotQuotaEntries(slot: AntigravityAccountSlotId, clearModelAvailability = false): boolean {
    const hadUsageMeta = this.usageMeta.has(slot);
    if (clearModelAvailability) this.clearSlotModelAvailability(slot);
    else this.usageMeta.delete(slot);
    const hadQuota = this.quotaCache.delete(slot);
    const hadStale = this.staleQuotaCache.delete(slot);
    const hadPins = clearSlotCooldownPins(this.disagreedCooldowns, slot);
    return hadQuota || hadStale || hadPins || hadUsageMeta;
  }

  private pruneUnconfiguredAccounts(): void {
    const candidates = new Set<AntigravityAccountSlotId>([
      ...this.managedSlots,
      ...this.quotaCache.keys(),
      ...this.staleQuotaCache.keys(),
      ...this.views.keys(),
    ]);
    let pruned = false;
    for (const slot of candidates) {
      if (this.hasStoredCredentials(slot)) continue;
      this.channelHealth.clearSlot(slot);
      if (this.clearSlotQuotaEntries(slot, true)) pruned = true;
      this.views.delete(slot);
      this.emailLogCache.delete(slot);
    }
    if (pruned) this.flushQuotaCache();
    pruneAntigravityCatalogSlots(this.options.cliPath, this.managedSlots);
    this.queriedAt = Math.max(0, ...[...this.quotaCache.values()].map((quota) => quota.queriedAt));
  }

  configure(options: { rootDir: string; cliPath?: string; isolatedCredentialsSupported?: boolean }): void {
    const prevCliPath = this.options.cliPath;
    const nextCliPath = normalizeAntigravityCliPath(options.cliPath);
    if (prevCliPath !== nextCliPath) {
      log.info('engine.antigravity', 'account pool cliPath changed; invalidating CLI presence', {
        hasPrev: prevCliPath !== undefined,
        hasNext: nextCliPath !== undefined,
      });
      invalidateAntigravityCliPresence('pool-cli-path-changed');
    }
    if (this.options.rootDir === options.rootDir) {
      this.options.cliPath = nextCliPath;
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
    this.retiringSlots.clear();
    this.usageChildren.clear();
    this.inFlight.clear();
    this.options = {
      ...options,
      cliPath: nextCliPath,
      isolatedCredentialsSupported: options.isolatedCredentialsSupported ?? this.options.isolatedCredentialsSupported,
      now: this.options.now,
      queryUsage: this.options.queryUsage,
    };
    this.views.clear();
    this.quotaCache.clear();
    this.staleQuotaCache.clear();
    this.disagreedCooldowns.clear();
    this.pinsDirty = false;
    this.emailLogCache.clear();
    this.unavailableModels.clear();
    this.proDowngraded.clear();
    this.usageMeta.clear();
    this.channelHealth.clearAll();
    this.queriedAt = 0;
    this.poolId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    this.revision = 0;
    this.allPendingSlots = [];
    this.allForcedSlots.clear();
    this.allBatchProbedSlots.clear();
    this.allBatchForce = false;
    this.singleQueuedSlots = [];
    this.probeActiveSlots.clear();
    this.probeBusy = false;
    for (const wake of this.probeWaiters.splice(0)) wake();
    this.dirtySlots.clear();
    this.dirtySeq.clear();
    this.state = initialPoolState();
    this.managedSlots = [...ANTIGRAVITY_DEFAULT_SLOTS];
    this.disposed = false;
    configureAntigravityCatalogCache(options.rootDir);
    this.load();
    this.loadQuotaCache();
    this.pruneUnconfiguredAccounts();
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private quotaCacheFile(): string {
    return join(this.options.rootDir, 'quota-cache.json');
  }

  private loadQuotaCache(): void {
    this.staleQuotaCache.clear();
    const loaded = loadQuotaCacheFromFile(
      this.quotaCacheFile(),
      this.now(),
      (slot, channel) => this.state.accounts[slot]?.cooldowns?.[channel],
    );
    if (!loaded) {
      this.pinsDirty = false;
      return;
    }
    this.pinsDirty = loaded.pinsDirty;
    for (const [key, pin] of loaded.pins) this.disagreedCooldowns.set(key, pin);
    for (const [slot, meta] of loaded.usageMeta) this.usageMeta.set(slot, meta);
    for (const [slot, quota] of loaded.stale) this.staleQuotaCache.set(slot, quota);
    let stateDirty = false;
    for (const [slot, quota] of loaded.current) {
      this.quotaCache.set(slot, quota);
      this.views.set(slot, { slot, isolated: slot !== 1, status: 'unknown', quota });
      this.queriedAt = Math.max(this.queriedAt, quota.queriedAt);
      if (this.reconcileCooldowns(slot, quota)) stateDirty = true;
    }
    if (stateDirty) this.persist();
    if (this.pinsDirty) {
      this.pinsDirty = false;
      this.flushQuotaCache();
    }
  }

  private persistQuota(slot: AntigravityAccountSlotId, quota: AntigravityAccountQuotaView): void {
    this.staleQuotaCache.delete(slot);
    this.quotaCache.set(slot, quota);
    this.flushQuotaCache();
  }

  private flushQuotaCache(): void {
    this.pinsDirty = false;
    writeQuotaCacheFile(
      this.quotaCacheFile(),
      this.options.rootDir,
      mergeQuotaCacheForFlush(this.quotaCache, this.staleQuotaCache, this.now()),
      this.disagreedCooldowns,
      this.usageMeta,
    );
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

  private slotMutable(slot: AntigravityAccountSlotId): boolean {
    return !this.disposed && this.hasSlot(slot) && !this.retiringSlots.has(slot);
  }

  private setCooldown(
    slot: AntigravityAccountSlotId,
    channel: AntigravityQuotaChannel,
    resetAt: number | undefined,
    pinBaseline?: { minFraction: number; shortestResetAt?: number },
  ): void {
    if (!this.slotMutable(slot) || channel === 'unknown') return;
    this.channelHealth.clearChannel(slot, channel, channel);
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
      this.disagreedCooldowns.set(pinKey(slot, channel), {
        until: channelUntil,
        ...pinBaseline,
      });
      this.flushQuotaCache();
    }
    this.markSlotDirty(slot);
    this.emitPoolUpdated();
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
    if (this.loggedOut.has(slot) || this.restricted(slot)) return false;
    // CLI 不在（且没有显式配置）：不为它 spawn 无意义的 `/usage` 探测 ——
    // 每轮刷新只会换来一条 ENOENT/EINVAL，白白污染日志与账号错误视图。
    if (antigravityCliMissing(this.options.cliPath)) return false;
    return (
      this.hasStoredCredentials(slot) ||
      isSlotInitialized(this.options.rootDir, slot, this.credentialIsolated(slot))
    );
  }

  private accountEmail(slot: AntigravityAccountSlotId): string | undefined {
    return readSlotAccountEmail(this.options.rootDir, slot, this.emailLogCache);
  }

  /**
   * 账号是否命中 403 / ToS / suspended 受限熔断（永久粘性落盘，不按固定时长自动解封）。
   *
   * 自动解封会让后台探测与切号反复拿已受限账号撞击上游接口，把单号异常放大为关联风控；
   * 仅在用户确认账号恢复并手动完成重新登录（或退出登录/移除槽位）时清除 `restrictedAt`。
   */
  private restricted(slot: AntigravityAccountSlotId): boolean {
    return this.state.accounts[slot]?.restrictedAt !== undefined;
  }

  private authBlocked(slot: AntigravityAccountSlotId): boolean {
    return this.state.accounts[slot]?.authRequiredAt !== undefined;
  }

  private credentialsRefreshedSinceAuthRequired(slot: AntigravityAccountSlotId): boolean {
    return credentialsRefreshedSinceAuthRequired(this.options.rootDir, this.state, slot);
  }

  private markAuthRequired(slot: AntigravityAccountSlotId): void {
    if (!this.slotMutable(slot)) return;
    this.channelHealth.clearSlot(slot);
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
    if (!this.slotMutable(slot)) return;
    this.markAuthRequired(slot);
    this.dirtySlots.delete(slot);
    this.staleQuotaCache.delete(slot);
    const prevQuota = this.views.get(slot)?.quota;
    this.views.set(slot, {
      slot,
      isolated: slot !== 1,
      status: 'auth-required',
      error: L(
        'agy 需要重新登录（后台额度查询已暂停；完成登录或点刷新可立即重试）',
        'agy needs to sign in again (background quota polling paused; sign in or click Refresh to retry)',
      ),
      ...(prevQuota && quotaIsCurrent(prevQuota, this.now()) ? { quota: prevQuota } : {}),
    });
    this.emitPoolUpdated();
  }

  onQuotaUpdated(listener: (slot: AntigravityAccountSlotId, view: AntigravityAccountView) => void): () => void {
    this.quotaListeners.add(listener);
    return () => {
      this.quotaListeners.delete(listener);
    };
  }

  onPoolUpdated(listener: (snapshot: AntigravityAccountPoolSnapshot) => void): () => void {
    this.poolListeners.add(listener);
    return () => {
      this.poolListeners.delete(listener);
    };
  }

  private emitPoolUpdated(existing?: AntigravityAccountPoolSnapshot): void {
    if (this.disposed || this.poolListeners.size === 0) return;
    const snap = existing ?? this.snapshot();
    for (const listener of [...this.poolListeners]) {
      try {
        listener(snap);
      } catch (error) {
        log.warn('engine.antigravity', 'pool update listener failed', { error: diagnostic(error) });
      }
    }
  }

  markSlotDirty(slot: AntigravityAccountSlotId): void {
    if (this.disposed || !isAntigravityAccountSlot(slot)) return;
    this.dirtySeq.set(slot, (this.dirtySeq.get(slot) ?? 0) + 1);
    this.dirtySlots.add(slot);
  }

  onSlotInvalidated(listener: (slot: AntigravityAccountSlotId, reason: 'removed' | 'logged-out') => void): () => void {
    this.invalidationListeners.add(listener);
    return () => {
      this.invalidationListeners.delete(listener);
    };
  }

  onSlotCredentialsChanged(listener: (slot: AntigravityAccountSlotId) => void): () => void {
    this.credentialsChangedListeners.add(listener);
    return () => {
      this.credentialsChangedListeners.delete(listener);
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

  private emitSlotCredentialsChanged(slot: AntigravityAccountSlotId): void {
    for (const listener of [...this.credentialsChangedListeners]) {
      try {
        listener(slot);
      } catch (error) {
        log.warn('engine.antigravity', 'slot credentials-changed listener failed', {
          slot,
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

  private isSlotTransitioning(slot: AntigravityAccountSlotId): boolean {
    return this.logins.has(slot) || this.loginInFlight.has(slot) || this.retiringSlots.has(slot);
  }

  private async withRetiringSlot<T>(slot: AntigravityAccountSlotId, fn: () => Promise<T>): Promise<T> {
    this.retiringSlots.set(slot, (this.retiringSlots.get(slot) ?? 0) + 1);
    this.channelHealth.clearSlot(slot);
    try {
      return await fn();
    } finally {
      const left = (this.retiringSlots.get(slot) ?? 1) - 1;
      if (left <= 0) this.retiringSlots.delete(slot);
      else this.retiringSlots.set(slot, left);
    }
  }

  isAuthBlocked(slot: AntigravityAccountSlotId): boolean {
    return this.authBlocked(slot) && !this.credentialsRefreshedSinceAuthRequired(slot);
  }

  isSlotUsable(slot: AntigravityAccountSlotId): boolean {
    if (!this.slotMutable(slot) || this.loggedOut.has(slot) || this.isSlotTransitioning(slot)) {
      return false;
    }
    if (!this.credentialIsolated(slot) || !this.hasStoredCredentials(slot)) return false;
    if (this.restricted(slot)) return false;
    if (this.isAuthBlocked(slot)) return false;
    return true;
  }

  isAutoSwitchExcluded(slot: AntigravityAccountSlotId): boolean {
    return this.state.accounts[slot]?.skipAutoSwitch === true;
  }

  noteModelUnavailable(slot: AntigravityAccountSlotId, modelId: string): void {
    if (!this.slotMutable(slot)) return;
    const key = antigravityModelKey(modelId);
    if (!key) return;
    const channel = antigravityChannelForModel(modelId);
    if (channel !== 'unknown') {
      this.channelHealth.clearChannel(slot, channel, channel);
    }
    const catalogKey = antigravityCatalogKeyForSlot(this.options.cliPath, slot);
    let changed = false;
    if (antigravityCatalogSupportsModel(catalogKey, modelId) === 'yes') {
      forgetAntigravityCatalog(catalogKey);
      changed = true;
    }
    let set = this.unavailableModels.get(slot);
    if (!set) {
      set = new Set();
      this.unavailableModels.set(slot, set);
    }
    if (!set.has(key)) {
      set.add(key);
      changed = true;
    }
    log.warn('engine.antigravity', 'account model marked unavailable', { slot, modelId: key });
    if (changed) this.emitPoolUpdated();
  }

  private clearSlotModelAvailability(slot: AntigravityAccountSlotId): void {
    this.unavailableModels.delete(slot);
    this.proDowngraded.delete(slot);
    this.usageMeta.delete(slot);
  }

  private onCredentialsRefreshed(slot: AntigravityAccountSlotId): void {
    this.clearAuthRequired(slot);
    this.clearSlotModelAvailability(slot);
    this.channelHealth.clearSlot(slot);
    forgetAntigravityCatalog(antigravityCatalogKeyForSlot(this.options.cliPath, slot));
    this.bumpCredVersion(slot);
    this.emitSlotCredentialsChanged(slot);
  }

  private currentCliVersion(): string | undefined {
    // 绝不在高频热路径（snapshot / failover / isSlotModelUnavailable）同步 spawnSync `agy --version`，
    // 仅读已缓存版本（由 readEngineConfigs / warmAntigravityCatalog 填充）。
    return cachedAntigravityVersion(this.options.cliPath);
  }

  private isModelKnownUnavailable(slot: AntigravityAccountSlotId, modelId: string, cliVersion?: string): boolean {
    const key = antigravityModelKey(modelId);
    if (!key) return false;
    if (this.unavailableModels.get(slot)?.has(key)) return true;
    const catalogSupport = antigravityCatalogSupportsModel(
      antigravityCatalogKeyForSlot(this.options.cliPath, slot),
      modelId,
      cliVersion ?? this.currentCliVersion(),
    );
    if (catalogSupport === 'yes') return false;
    return this.proDowngraded.has(slot) && antigravityChannelForModel(modelId) === 'thirdParty';
  }

  isSlotModelUnavailable(slot: AntigravityAccountSlotId, modelId: string, cliVersion?: string): boolean {
    if (!modelId) return false;
    const version = cliVersion ?? this.currentCliVersion();
    const catalogKey = antigravityCatalogKeyForSlot(this.options.cliPath, slot);
    const catalog = getAntigravityCatalog(catalogKey, version);
    const tier = catalog?.tier ?? getAntigravityCatalogTier(catalogKey, version);
    const cached = currentQuota(this.views.get(slot)?.quota ?? this.quotaCache.get(slot), this.now());
    const unavailable = this.unavailableModels.get(slot);
    return (
      antigravityAccountModelBlockReason({
        modelId,
        modelDisplayName: findAntigravityCatalogDisplayName(this.options.cliPath, modelId, version),
        quota: cached,
        tier,
        catalogModels: catalog?.models.map((m) => m.slug),
        usageModels: this.usageMeta.get(slot)?.groupModels,
        unavailableModels: unavailable && unavailable.size > 0 ? [...unavailable] : undefined,
        proDowngraded: this.proDowngraded.has(slot),
      }) !== undefined
    );
  }

  hasRestrictedSlot(): boolean {
    return hasRestrictedAntigravitySlot(
      this.managedSlots,
      (s) => this.loggedOut.has(s),
      (s) => this.credentialIsolated(s),
      (s) => this.restricted(s),
    );
  }

  catalogSupportForSlot(slot: AntigravityAccountSlotId, modelId: string, cliVersion?: string): 'yes' | 'no' | 'unknown' {
    return antigravityCatalogSupportsModel(
      antigravityCatalogKeyForSlot(this.options.cliPath, slot),
      modelId,
      cliVersion ?? this.currentCliVersion(),
    );
  }

  hasConfirmedModelSlot(modelId: string, excludeSlot?: AntigravityAccountSlotId): boolean {
    const version = this.currentCliVersion();
    return hasConfirmedAntigravityModelSlot(
      this.managedSlots,
      excludeSlot,
      (s) => this.isSlotUsable(s) && !this.isAutoSwitchExcluded(s),
      (s) => this.catalogSupportForSlot(s, modelId, version),
      (s) => this.isSlotModelUnavailable(s, modelId, version),
    );
  }

  slotEffortsForModel(
    slot: AntigravityAccountSlotId,
    modelId: string,
    cliVersion?: string,
  ): { efforts: string[]; defaultEffort?: string } | undefined {
    return antigravityEffortViewForModel(
      modelId,
      antigravityCatalogKeyForSlot(this.options.cliPath, slot),
      cliVersion ?? this.currentCliVersion(),
    );
  }

  slotEmail(slot: AntigravityAccountSlotId): string | undefined {
    return this.hasStoredCredentials(slot) ? this.accountEmail(slot) : undefined;
  }

  private channelCooldownFor(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): number {
    const cooldowns = this.state.accounts[slot]?.cooldowns;
    if (!cooldowns) return 0;
    return cooldowns[channel] ?? 0;
  }

  markSlotChannelHealthy(slot: AntigravityAccountSlotId, modelId: string): void {
    const channel = antigravityChannelForModel(modelId);
    if (
      this.disposed ||
      channel === 'unknown' ||
      !this.hasSlot(slot) ||
      this.loggedOut.has(slot) ||
      this.restricted(slot) ||
      this.authBlocked(slot) ||
      this.isSlotTransitioning(slot)
    ) {
      return;
    }
    const now = this.now();
    if (this.slotCooldownFor(slot, channel) > now) return;
    this.channelHealth.markHealthy(slot, channel, channel, now, antigravityModelKey(modelId));
  }

  noteQuotaSuspect(slot: AntigravityAccountSlotId, modelId: string): void {
    const channel = antigravityChannelForModel(modelId);
    if (this.disposed || channel === 'unknown') return;
    this.channelHealth.noteSuspect(slot, channel, channel, this.now());
  }

  pickPreTurnFailover(
    current: AntigravityAccountSlotId | undefined,
    modelId: string,
    context?: AntigravityPreTurnContext,
  ): AntigravityPreTurnDecision {
    const decision = pickPreTurnAntigravityFailover(this.failoverHost(), current, modelId, context);
    if (decision.kind === 'switch') {
      const channel = antigravityChannelForModel(modelId);
      if (channel !== 'unknown') {
        this.channelHealth.noteSwitchTarget(
          decision.toSlot,
          channel,
          channel,
          context?.sessionId,
          this.now(),
          decision.fromSlot,
        );
      }
    }
    return decision;
  }

  private failoverHost(): AccountFailoverHost {
    const cliVersion = this.currentCliVersion();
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
      onCredentialsRefreshed: (slot) => this.onCredentialsRefreshed(slot),
      isSlotUsable: (slot) => this.isSlotUsable(slot),
      isAutoSwitchExcluded: (slot) => this.isAutoSwitchExcluded(slot),
      isLoggingIn: (slot) => this.isSlotTransitioning(slot),
      slotCooldownFor: (slot, channel) => this.slotCooldownFor(slot, channel),
      channelCooldownFor: (slot, channel) => this.channelCooldownFor(slot, channel),
      setCooldown: (slot, channel, until, pin) => this.setCooldown(slot, channel, until, pin),
      knownView: (slot) => this.views.get(slot),
      knownQuota: (slot) => {
        const cached = this.views.get(slot)?.quota ?? this.quotaCache.get(slot);
        // 过期读数不参与选号/Pro 降级判定：降级为「未知」比拿旧额度当真更安全。
        return currentQuota(cached, this.now());
      },
      candidateCacheFreshAvailable: (slot, channel) => this.candidateCacheFreshAvailable(slot, channel),
      recentHealthyAt: (slot, channel) =>
        this.channelHealth.recentHealthyAt(
          slot,
          channel,
          currentQuota(this.views.get(slot)?.quota ?? this.quotaCache.get(slot), this.now()),
          this.now(),
        ),
      hasRecentHealthyModel: (slot, channel, modelKey) =>
        this.channelHealth.hasRecentHealthyModel(slot, channel, modelKey, this.now()),
      isSlotProDowngraded: (slot) => this.proDowngraded.has(slot),
      usageGroupModelCounts: (slot) => this.usageMeta.get(slot)?.groupModelCounts,
      usageGroupModels: (slot) => this.usageMeta.get(slot)?.groupModels,
      modelDisplayName: (modelId) => findAntigravityCatalogDisplayName(this.options.cliPath, modelId, cliVersion),
      isChannelSuspected: (slot, channel) =>
        this.channelHealth.isSuspected(slot, channel, channel, this.now()),
      noteQuotaSuspect: (slot, modelId) => this.noteQuotaSuspect(slot, modelId),
      preferredSlotFor: (channel) => this.channelHealth.preferredSlotFor(channel, this.now()),
      activeChannelLoad: (slot, channel, context) =>
        this.channelHealth.activeLoadFor({
          slot,
          channel,
          effective: channel,
          now: this.now(),
          excludeSessionId: context?.sessionId,
          activeSessions: context?.activeSessions,
          resolveEffectiveChannel: (_s, ch) => ch,
        }),
      activeSlotLoad: (slot, context) =>
        this.channelHealth.activeSlotLoadFor({
          slot,
          now: this.now(),
          excludeSessionId: context?.sessionId,
          activeSessions: context?.activeSessions,
        }),
      channelWindowMetrics: (quota, channel) => channelWindowMetrics(quota, channel),
      queryAccount: (slot, force) => this.queryAccount(slot, force),
      expectedCliVersion: () => cliVersion,
      noteModelUnavailable: (slot, modelId) => this.noteModelUnavailable(slot, modelId),
      isModelKnownUnavailable: (slot, modelId) => this.isModelKnownUnavailable(slot, modelId, cliVersion),
      isSlotModelUnavailable: (slot, modelId) => this.isSlotModelUnavailable(slot, modelId, cliVersion),
      hasRestrictedSlot: () => this.hasRestrictedSlot(),
      slotEffortsForModel: (slot, modelId) => this.slotEffortsForModel(slot, modelId, cliVersion),
    };
  }

  pickUsableSlot(options?: {
    excludeSlot?: AntigravityAccountSlotId;
    modelId?: string;
    requireCatalogConfirmed?: boolean;
  }): AntigravityAccountSlotId | undefined {
    return pickUsableAntigravitySlot(this.failoverHost(), options);
  }

  pickBalancedSlot(options?: AntigravityBalancedSlotOptions): AntigravityAccountSlotId | undefined {
    const chosen = pickBalancedAntigravitySlot(this.failoverHost(), options);
    if (chosen !== undefined && options?.recordLease !== false) {
      const channel = options?.modelId ? antigravityChannelForModel(options.modelId) : 'unknown';
      this.channelHealth.noteOpeningLease(chosen, channel, options?.sessionId, this.now());
    }
    return chosen;
  }

  /** 账号行状态口径（`snapshot()` 专用）：CLI 缺失且无可投影读数时落 `error`，
   *  让用量页/设置卡显示可读的未安装原因，而不是「查询中」或静默空白。 */
  private accountStatus(
    slot: AntigravityAccountSlotId,
    configured: boolean,
    view: AntigravityAccountView | undefined,
    missingCliError: string | undefined,
  ): AntigravityAccountView['status'] {
    if (!this.credentialIsolated(slot)) return 'unverified';
    if (this.loggedOut.has(slot)) return 'auth-required';
    if (this.restricted(slot)) return 'restricted';
    if (missingCliError) return 'error';
    if (view?.status && view.status !== 'unknown') return view.status;
    if (this.authBlocked(slot) && !this.credentialsRefreshedSinceAuthRequired(slot)) return 'auth-required';
    return view?.status ?? (configured ? 'unknown' : 'auth-required');
  }

  private activeAndQueuedProbeSlots(): AntigravityAccountSlotId[] {
    const out: AntigravityAccountSlotId[] = [];
    const seen = new Set<AntigravityAccountSlotId>();
    for (const s of [...this.probeActiveSlots, ...this.allPendingSlots, ...this.singleQueuedSlots]) {
      if (!seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    }
    return out;
  }

  snapshot(): AntigravityAccountPoolSnapshot {
    const now = this.now();
    // CLI 不在（且没有显式路径）：已配置但还没查过额度的槽不得画成「查询中」——
    // `shouldQuery` 已不再为它发查询，那样会永久 loading。给可读的未安装原因。
    const cliMissing = antigravityCliMissing(this.options.cliPath);
    const cliMissingError = cliMissing ? antigravityCliMissingMessage(this.options.cliPath) : undefined;
    const cliVersion = cliMissing ? undefined : this.currentCliVersion();
    const activeAndQueued = this.activeAndQueuedProbeSlots();
    const refreshing = activeAndQueued.length > 0;
    const refreshingScope: 'all' | 'single' | undefined = refreshing
      ? this.allInFlight
        ? 'all'
        : 'single'
      : undefined;
    return {
      poolId: this.poolId,
      revision: ++this.revision,
      activeSlot: this.state.activeSlot,
      multiAccountSupported: this.credentialIsolated(2),
      accounts: this.managedSlots.map((slot) => {
        const persisted = this.state.accounts[slot];
        const configured = this.hasStoredCredentials(slot);
        const view = this.views.get(slot);
        const email = configured ? this.accountEmail(slot) : undefined;
        const { quota, staleQuota } = resolveSnapshotQuotas({
          view,
          cachedQuota: this.quotaCache.get(slot),
          staleQuota: this.staleQuotaCache.get(slot),
          now,
          cliMissing,
          configured,
          loggedOut: this.loggedOut.has(slot),
          restricted: this.restricted(slot),
          loggingIn: this.logins.has(slot),
          authBlocked: this.isAuthBlocked(slot),
        });
        // 有账号但没有可投影的读数、且 CLI 不在：给可读的「未找到 agy」，而不是永久 pending 卡
        // （`shouldQuery` 已不再为它发查询，靠 view.status 永远等不到 ready）。
        // 未配置的隔离槽不受影响（保持 `auth-required`，登录入口才不会被这条错误顶掉）。
        const missingCliError = configured && quota === undefined && staleQuota === undefined ? cliMissingError : undefined;
        const blockedAccount =
          !configured ||
          this.loggedOut.has(slot) ||
          this.restricted(slot) ||
          this.isAuthBlocked(slot);
        const catalogKey = antigravityCatalogKeyForSlot(this.options.cliPath, slot);
        const extras = buildAccountSnapshotCatalogExtras({
          blockedAccount,
          catalog: !blockedAccount ? getAntigravityCatalog(catalogKey, cliVersion) : undefined,
          standaloneTier: !blockedAccount ? getAntigravityCatalogTier(catalogKey, cliVersion) : undefined,
          quota,
          rawUsageModels: this.usageMeta.get(slot)?.groupModels,
          rawUnavailable: this.unavailableModels.get(slot),
          viewError: view?.error,
          suppressUnconfiguredError: slot > 1 && !configured && this.loggedOut.has(slot),
          missingCliError,
          cooldownUntil: persisted?.cooldownUntil,
          cooldowns: persisted?.cooldowns,
          login: this.logins.get(slot)?.state ?? view?.login,
        });
        return {
          slot,
          isolated: slot !== 1,
          configured,
          ...(email ? { email } : {}),
          status: this.accountStatus(slot, configured, view, missingCliError),
          ...(quota ? { quota: { ...quota, windows: quota.windows.map((window) => ({ ...window })) } } : {}),
          ...(staleQuota ? { staleQuota: { ...staleQuota, windows: staleQuota.windows.map((window) => ({ ...window })) } } : {}),
          ...(persisted?.skipAutoSwitch === true ? { skipAutoSwitch: true } : {}),
          ...extras,
        };
      }),
      queriedAt: this.queriedAt,
      refreshing,
      ...(cliMissing ? { cliMissing: true } : {}),
      ...(refreshingScope ? { refreshingScope } : {}),
      ...(activeAndQueued.length > 0 ? { refreshingSlots: activeAndQueued } : {}),
    };
  }

  getSlots(): AntigravityAccountSlotId[] {
    return [...this.managedSlots];
  }

  addSlot(): AntigravityAccountPoolSnapshot {
    if (this.disposed) throw poolClosedError();
    if (!this.credentialIsolated(2)) {
      throw new Error(sharedCredentialSlotText('add'));
    }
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
      if (gap === undefined) throw new Error(L('账号槽位数量已达上限', 'Maximum number of account slots reached'));
      next = gap;
    }
    this.setManagedSlots([...this.managedSlots, next]);
    this.persist();
    log.info('engine.antigravity', 'account slot added', { slot: next, total: this.managedSlots.length });
    const snap = this.snapshot();
    this.emitPoolUpdated(snap);
    return snap;
  }

  async removeSlot(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot> {
    if (this.disposed) throw poolClosedError();
    if (slot === 1) throw new Error(L('默认账号槽 1 不支持移除', 'Default account slot 1 cannot be removed'));
    if (!this.credentialIsolated(slot)) {
      throw new Error(sharedCredentialSlotText('remove'));
    }
    if (!this.managedSlots.includes(slot)) return this.snapshot();
    return this.withRetiringSlot(slot, async () => {
      await this.cancelLogin(slot);
      this.bumpCredVersion(slot);
      await this.cancelSlotUsage(slot);
      if (this.disposed || !this.hasSlot(slot)) return this.snapshot();
      this.queryVersions.set(slot, (this.queryVersions.get(slot) ?? 0) + 1);
      rmSync(join(this.options.rootDir, 'accounts', `slot-${slot}`), { recursive: true, force: true });
      this.loggedOut.delete(slot);
      this.dirtySlots.delete(slot);
      this.dirtySeq.delete(slot);
      this.allPendingSlots = this.allPendingSlots.filter((s) => s !== slot);
      this.allForcedSlots.delete(slot);
      this.singleQueuedSlots = this.singleQueuedSlots.filter((s) => s !== slot);
      const flushQuota = this.clearSlotQuotaEntries(slot, true);
      this.channelHealth.clearSlot(slot);
      forgetAntigravityCatalog(antigravityCatalogKeyForSlot(this.options.cliPath, slot));
      this.inFlight.delete(slot);
      this.lastAttemptAt.delete(slot);
      this.emailLogCache.delete(slot);
      this.views.delete(slot);
      if (flushQuota) {
        this.flushQuotaCache();
      }
      delete this.state.accounts[slot];
      if (this.state.activeSlot === slot) this.state.activeSlot = 1;
      this.setManagedSlots(this.managedSlots.filter((item) => item !== slot));
      this.queriedAt = Math.max(0, ...[...this.quotaCache.values()].map((quota) => quota.queriedAt));
      this.persist();
      log.info('engine.antigravity', 'account slot removed', { slot, total: this.managedSlots.length });
      this.emitSlotInvalidated(slot, 'removed');
      const snap = this.snapshot();
      this.emitPoolUpdated(snap);
      return snap;
    });
  }

  setActiveSlot(slot: AntigravityAccountSlotId): AntigravityAccountPoolSnapshot {
    if (this.disposed) throw poolClosedError();
    if (!this.credentialIsolated(slot)) {
      throw new Error(sharedCredentialSlotText('select'));
    }
    if (this.retiringSlots.has(slot) || this.loggedOut.has(slot) || !this.hasStoredCredentials(slot)) {
      throw new Error(L('该账号槽尚未登录，请先完成登录再选择', 'This account slot is not signed in yet; sign in first'));
    }
    if (this.restricted(slot)) {
      throw new Error(
        L(
          '该账号已受限（403 / ToS），请确认账号恢复并重新登录后再选择',
          'This account is restricted (403 / ToS); verify account status and sign in again before selecting',
        ),
      );
    }
    this.ensureSlot(slot);
    this.state.activeSlot = slot;
    this.markSlotDirty(slot);
    this.persist();
    const snap = this.snapshot();
    this.emitPoolUpdated(snap);
    return snap;
  }

  setAutoSwitchExcluded(slot: AntigravityAccountSlotId, skip: boolean): AntigravityAccountPoolSnapshot {
    const changed = shouldUpdateAutoSwitchExcluded({
      disposed: this.disposed,
      multiAccountIsolated: this.credentialIsolated(2),
      mutable: this.slotMutable(slot),
      usable: this.isSlotUsable(slot),
      current: this.isAutoSwitchExcluded(slot),
      skip,
    });
    if (!changed) return this.snapshot();
    const prev = this.state.accounts[slot];
    setAccountAutoSwitchExcluded(this.state, slot, skip);
    try {
      this.persist();
    } catch (error) {
      assignAccountState(this.state, slot, prev ?? {});
      throw error;
    }
    log.info('engine.antigravity', 'account auto-switch skip updated', { slot, skipAutoSwitch: skip });
    const snap = this.snapshot();
    this.emitPoolUpdated(snap);
    return snap;
  }

  markRestricted(slot: AntigravityAccountSlotId): void {
    if (!this.slotMutable(slot)) return;
    this.channelHealth.clearSlot(slot);
    this.state.accounts[slot] = { ...this.state.accounts[slot], restrictedAt: this.now() };
    this.dirtySlots.delete(slot);
    this.staleQuotaCache.delete(slot);
    this.views.set(slot, { slot, isolated: slot !== 1, status: 'restricted' });
    this.persist();
    this.emitPoolUpdated();
  }

  private isSlotDirtyOrReset(slot: AntigravityAccountSlotId, quota: AntigravityAccountQuotaView | undefined, now: number): boolean {
    return this.dirtySlots.has(slot) || windowCrossedReset(quota, now);
  }

  private cachedAutoView(slot: AntigravityAccountSlotId, now: number): AntigravityAccountView | undefined {
    return selectCachedAutoView({
      cached: this.views.get(slot),
      lastAttempt: this.lastAttemptAt.get(slot) ?? 0,
      dirty: this.dirtySlots.has(slot),
      now,
    });
  }

  private slotNeedsAutoQuery(slot: AntigravityAccountSlotId, now: number): boolean {
    return shouldAutoQuerySlot({
      shouldQuery: !this.disposed && this.shouldQuery(slot),
      loggingIn: this.logins.has(slot),
      inFlight: this.inFlight.has(slot),
      authBlocked: this.authBlocked(slot),
      credentialsRefreshed: this.credentialsRefreshedSinceAuthRequired(slot),
      cached: this.views.get(slot),
      fallbackQuota: this.quotaCache.get(slot),
      lastAttempt: this.lastAttemptAt.get(slot) ?? 0,
      dirty: this.dirtySlots.has(slot),
      now,
    });
  }

  private prioritizeProbeSlots(
    slots: readonly AntigravityAccountSlotId[],
    prioritySlot?: AntigravityAccountSlotId,
  ): AntigravityAccountSlotId[] {
    const now = this.now();
    return sortProbeSlotsByPriority({
      slots,
      prioritySlot: prioritySlot ?? this.state.activeSlot,
      isCoolingDown: (slot) => (this.state.accounts[slot]?.cooldownUntil ?? 0) > now,
      isDirtyOrReset: (slot) => this.isSlotDirtyOrReset(slot, this.views.get(slot)?.quota ?? this.quotaCache.get(slot), now),
    });
  }

  async queryAccount(slot: AntigravityAccountSlotId, force = false): Promise<AntigravityAccountView> {
    if (this.disposed) return { slot, isolated: slot !== 1, status: 'error', error: poolClosedText() };
    if (!this.slotMutable(slot)) {
      return { slot, isolated: slot !== 1, status: 'auth-required' };
    }
    if (this.loggedOut.has(slot)) return { slot, isolated: true, status: 'auth-required' };
    if (!this.credentialIsolated(slot)) {
      const view: AntigravityAccountView = {
        slot,
        isolated: true,
        status: 'unverified',
        error: sharedCredentialSlotText('query'),
      };
      this.views.set(slot, view);
      return view;
    }
    const cached = this.views.get(slot);
    if (this.logins.has(slot)) return cached ?? { slot, isolated: slot !== 1, status: 'unknown', login: { ...this.logins.get(slot)!.state } };
    if (this.restricted(slot)) {
      const blocked: AntigravityAccountView = {
        slot,
        isolated: slot !== 1,
        status: 'restricted',
        ...(cached?.error ? { error: cached.error } : {}),
      };
      this.views.set(slot, blocked);
      return blocked;
    }
    // 已知需要登录：后台探测不 spawn（agy 会拉浏览器弹 OAuth 并等 60s）。
    // force（用户点刷新/登录）可立即绕过，以便登录后立刻恢复额度。
    let fresh = force;
    if (!fresh && this.authBlocked(slot)) {
      if (this.credentialsRefreshedSinceAuthRequired(slot)) {
        this.onCredentialsRefreshed(slot);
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
          error: L(
            'agy 需要重新登录（后台额度查询已暂停；完成登录或点刷新可立即重试）',
            'agy needs to sign in again (background quota polling paused; sign in or click Refresh to retry)',
          ),
          ...(cachedQuota && quotaIsCurrent(cachedQuota, this.now()) ? { quota: cachedQuota } : {}),
        };
        this.views.set(slot, blocked);
        return blocked;
      }
    }
    if (!fresh) {
      const reused = this.cachedAutoView(slot, this.now());
      if (reused) return reused;
    }
    const shared = this.reusableInFlight(slot, fresh);
    if (shared) return shared;
    const generation = this.generation;
    const credVersion = this.credVersions.get(slot) ?? 0;
    const pending = this.inFlight.get(slot);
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
        return { slot, isolated: slot !== 1, status: 'error', error: poolClosedText() };
      }
      if (!this.slotMutable(slot)) {
        return { slot, isolated: slot !== 1, status: 'auth-required' };
      }
      if ((this.queryVersions.get(slot) ?? 0) !== version) {
        return supersededView(slot);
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
    const startedDirtySeq = this.dirtySeq.get(slot) ?? 0;
    const current = (): boolean =>
      generation === this.generation &&
      version === this.queryVersions.get(slot) &&
      this.slotMutable(slot);
    try {
      const fetched = this.options.queryUsage
        ? { quota: await this.options.queryUsage(this.account(slot), this.options.cliPath) }
        : await this.fetchUsage(slot);
      if (!current()) {
        return supersededView(slot);
      }
      const { quota, groupMeta } = fetched;
      if (groupMeta) {
        const prevSig = this.usageMeta.get(slot)?.signature;
        this.usageMeta.set(slot, groupMeta);
        if (prevSig !== undefined && prevSig !== groupMeta.signature) {
          log.info('engine.antigravity', 'usage model signature changed; invalidating cached catalog', { slot });
          forgetAntigravityCatalog(antigravityCatalogKeyForSlot(this.options.cliPath, slot));
          this.unavailableModels.delete(slot);
          this.channelHealth.clearSlot(slot);
        }
      }
      const previousQuota =
        this.views.get(slot)?.quota ?? this.quotaCache.get(slot) ?? this.staleQuotaCache.get(slot);
      if ((this.dirtySeq.get(slot) ?? 0) === startedDirtySeq) this.dirtySlots.delete(slot);
      const view: AntigravityAccountView = {
        slot,
        isolated: slot !== 1,
        status: this.restricted(slot) ? 'restricted' : 'ready',
        quota,
      };
      this.views.set(slot, view);
      this.queriedAt = this.now();
      this.clearAuthRequired(slot);
      const wasProDowngraded = this.proDowngraded.has(slot);
      reconcileProDowngrade({
        slot,
        previousQuota,
        quota,
        proDowngraded: this.proDowngraded,
        unavailableModels: this.unavailableModels,
      });
      if (this.reconcileCooldowns(slot, quota)) this.persist();
      const catalogKey = antigravityCatalogKeyForSlot(this.options.cliPath, slot);
      const cliVersion = this.currentCliVersion();
      const staleProCatalog = shouldInvalidateCatalogOnLiveQuota(
        getAntigravityCatalog(catalogKey, cliVersion),
        quota,
        getAntigravityCatalogTier(catalogKey, cliVersion),
      );
      if ((!wasProDowngraded && this.proDowngraded.has(slot)) || staleProCatalog) {
        this.channelHealth.clearSlot(slot);
        forgetAntigravityCatalog(catalogKey);
      } else {
        for (const ch of ANTIGRAVITY_QUOTA_CHANNELS) {
          const m = channelWindowMetrics(quota, ch);
          if (
            antigravityQuotaStatus(quota, ch) !== 'available' ||
            (m && m.minFraction < FAILOVER_FAST_SWITCH_MIN_FRACTION)
          ) {
            this.channelHealth.clearChannel(slot, ch, ch);
          }
        }
      }
      // 只缓存额度比例/重置时刻：下次冷启动先画旧值，再由后台刷新覆盖。
      this.persistQuota(slot, {
        queriedAt: quota.queriedAt,
        windows: quota.windows.map((window) => ({ ...window })),
      });
      log.info('engine.antigravity', 'account quota checked', { slot, windows: quota.windows.length });
      for (const listener of this.quotaListeners) listener(slot, view);
      if (!this.probeActiveSlots.has(slot)) this.emitPoolUpdated();
      return view;
    } catch (error) {
      if (!current()) {
        return supersededView(slot);
      }
      const kind = error instanceof AntigravityUsageError
        ? error.kind
        : classifyAntigravityAccountError(diagnostic(error));
      if (kind === 'restricted') {
        this.state.accounts[slot] = { ...this.state.accounts[slot], restrictedAt: this.now() };
        this.persist();
        log.warn('engine.antigravity', 'account restricted', { slot });
      }
      const unconfiguredIsolatedAuth = kind === 'auth-required' && slot > 1 && !this.hasStoredCredentials(slot);
      if (kind === 'auth-required') {
        if (unconfiguredIsolatedAuth) {
          this.loggedOut.add(slot);
          const now = this.now();
          this.state.accounts[slot] = { ...this.state.accounts[slot], authRequiredAt: now, loggedOutAt: now };
          this.persist();
          log.warn('engine.antigravity', 'unconfigured slot failed auth; marked logged-out', { slot });
        } else {
          this.markAuthRequired(slot);
        }
      }
      const previous = this.views.get(slot);
      const now = this.now();
      if (kind === 'restricted' || kind === 'auth-required') {
        this.channelHealth.clearSlot(slot);
        this.staleQuotaCache.delete(slot);
        this.dirtySlots.delete(slot);
      } else {
        const prevQuota = previous?.quota ?? this.quotaCache.get(slot);
        if (prevQuota && !currentQuota(prevQuota, now) && quotaIsStaleDisplayable(prevQuota, now)) {
          this.staleQuotaCache.set(slot, prevQuota);
        }
      }
      // 刷新失败沿用旧额度只为「不闪空」：超过实时 TTL 就剥离 `quota`（保底进 `staleQuota` 仅作展示），
      // 否则一次失败就等于把旧额度冻结成参与自动切号的当前值。
      const retainedQuota = currentQuota(previous?.quota, now);
      const view: AntigravityAccountView = {
        slot,
        isolated: slot !== 1,
        status: kind === 'restricted' || kind === 'auth-required' ? kind : 'error',
        ...(!unconfiguredIsolatedAuth ? { error: diagnostic(error) } : {}),
        ...(retainedQuota ? { quota: retainedQuota } : {}),
      };
      this.views.set(slot, view);
      if (!this.probeActiveSlots.has(slot)) this.emitPoolUpdated();
      return view;
    }
  }

  private async fetchUsage(
    slot: AntigravityAccountSlotId,
  ): Promise<{ quota: AntigravityAccountQuotaView; groupMeta?: AntigravityUsageGroupMeta }> {
    if (this.disposed) throw poolClosedError();
    mkdirSync(this.options.rootDir, { recursive: true, mode: 0o700 });
    const account = this.account(slot);
    const probeStartedAtMs = Date.now();
    const controller = runAntigravityUsageProbe({
      cwd: this.options.rootDir,
      cliPath: this.options.cliPath,
      env: account.env,
    });
    this.usageChildren.set(slot, controller);
    const result = await withDeadline(controller.result, 20_000, () => {
      void controller.cancel();
      return new Error(L('agy /usage 查询超时', 'agy /usage query timed out'));
    });
    try {
      const quota = parseAntigravityUsage(result, this.now());
      const groupMeta = extractAntigravityUsageGroupMeta(result);
      return { quota, ...(groupMeta ? { groupMeta } : {}) };
    } catch (error) {
      if (error instanceof AntigravityUsageError && error.kind === 'auth-required' && this.hasStoredCredentials(slot)) {
        const logDir = join(slotGeminiHome(this.options.rootDir, slot), 'antigravity-cli', 'log');
        const networkDetail = detectTransientAuthNetworkError(logDir, probeStartedAtMs);
        if (networkDetail) {
          log.warn('engine.antigravity', 'usage probe hit network timeout during token refresh; preserving credentials', {
            slot,
            detail: networkDetail,
          });
          throw new AntigravityUsageError(
            'unavailable',
            L(
              `刷新登录态网络超时（凭据可能仍有效），请稍后刷新重试：${networkDetail}`,
              `Network timeout refreshing sign-in state (credentials may still be valid); retry shortly: ${networkDetail}`,
            ),
          );
        }
      }
      throw error;
    }
  }

  private promotePendingSlot(slot: AntigravityAccountSlotId, forceSlot: boolean): void {
    if (forceSlot) this.allForcedSlots.add(slot);
    const idx = this.allPendingSlots.indexOf(slot);
    if (idx <= 0) return;
    this.allPendingSlots = [slot, ...this.allPendingSlots.filter((s) => s !== slot)];
    this.emitPoolUpdated();
  }

  private canRunProbeSlot(slot: AntigravityAccountSlotId): boolean {
    return !this.disposed && this.managedSlots.includes(slot) && this.shouldQuery(slot) && !this.logins.has(slot);
  }

  private async runSerialProbe(
    slot: AntigravityAccountSlotId,
    fn: () => Promise<void>,
    onDequeue?: () => void,
    shouldRun?: () => boolean,
  ): Promise<void> {
    if (this.probeBusy) {
      await new Promise<void>((resolve) => {
        this.probeWaiters.push(resolve);
      });
    }
    this.probeBusy = true;
    try {
      onDequeue?.();
      if (this.disposed || (shouldRun && !shouldRun())) return;
      this.probeActiveSlots.add(slot);
      this.emitPoolUpdated();
      try {
        await fn();
      } finally {
        this.probeActiveSlots.delete(slot);
        this.emitPoolUpdated();
      }
    } finally {
      const next = this.probeWaiters.shift();
      if (next) {
        next();
      } else {
        this.probeBusy = false;
      }
    }
  }

  /** 单槽显式刷新：立返当前快照并把该槽插队到唯一串行通道前沿（或追加到尾部），绝不并发多起 `agy /usage`。 */
  async refreshSlot(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot> {
    if (this.disposed || !isAntigravityAccountSlot(slot) || !this.managedSlots.includes(slot)) {
      return this.snapshot();
    }
    clearAntigravityCliPresenceCache();
    if (!this.shouldQuery(slot) || this.logins.has(slot)) {
      return this.snapshot();
    }
    if (this.probeActiveSlots.has(slot) || this.singleQueuedSlots.includes(slot)) {
      return this.snapshot();
    }
    if (this.allPendingSlots.includes(slot)) {
      this.promotePendingSlot(slot, true);
      return this.snapshot();
    }
    this.singleQueuedSlots.push(slot);
    const snap = this.snapshot();
    this.emitPoolUpdated(snap);
    void this.runSerialProbe(
      slot,
      async () => {
        await this.queryAccount(slot, true);
      },
      () => {
        this.singleQueuedSlots = this.singleQueuedSlots.filter((s) => s !== slot);
      },
      () => this.canRunProbeSlot(slot),
    );
    return snap;
  }

  /** 账号池快照。`wait=false`（默认非强制）立即返回当前快照并在后台串行按优先级刷新；
   *  只有显式 `wait=true` 时才等待整轮 `/usage` 查完。 */
  async queryAll(
    force = false,
    wait = force,
    options?: { prioritySlot?: AntigravityAccountSlotId },
  ): Promise<AntigravityAccountPoolSnapshot> {
    if (force) clearAntigravityCliPresenceCache();
    const prioritySlot = options?.prioritySlot;
    if (!force && this.allInFlight) {
      if (prioritySlot !== undefined) this.promotePendingSlot(prioritySlot, false);
      if (wait) await this.allInFlight;
      return this.snapshot();
    }
    if (force && this.allInFlight) {
      if (!wait) {
        if (!this.allBatchForce) {
          this.allBatchForce = true;
          const extra = this.managedSlots.filter(
            (s) =>
              this.canRunProbeSlot(s) &&
              !this.probeActiveSlots.has(s) &&
              !this.singleQueuedSlots.includes(s) &&
              !this.allBatchProbedSlots.has(s) &&
              !this.allPendingSlots.includes(s),
          );
          const merged = [...this.allPendingSlots, ...extra];
          for (const s of merged) this.allForcedSlots.add(s);
          this.allPendingSlots = this.prioritizeProbeSlots(merged, prioritySlot);
          this.emitPoolUpdated();
        } else if (prioritySlot !== undefined) {
          this.promotePendingSlot(prioritySlot, true);
        }
        return this.snapshot();
      }
      while (this.allInFlight) await this.allInFlight;
    }
    const now = this.now();
    const targetSlots = this.prioritizeProbeSlots(
      force
        ? this.managedSlots.filter(
            (slot) =>
              this.shouldQuery(slot) &&
              !this.logins.has(slot) &&
              !this.probeActiveSlots.has(slot) &&
              !this.singleQueuedSlots.includes(slot),
          )
        : this.managedSlots.filter((slot) => this.slotNeedsAutoQuery(slot, now)),
      prioritySlot,
    );
    if (targetSlots.length === 0) return this.snapshot();
    this.allBatchForce = force;
    this.allBatchProbedSlots.clear();
    this.allPendingSlots = [...targetSlots];
    let resolveBatch!: () => void;
    const batchPromise = new Promise<void>((resolve) => {
      resolveBatch = resolve;
    });
    this.allInFlight = batchPromise;
    void this.refreshAll(targetSlots, force).finally(() => {
      if (this.allInFlight === batchPromise) this.allInFlight = undefined;
      resolveBatch();
      this.emitPoolUpdated();
    });
    if (!wait) return this.snapshot();
    await batchPromise;
    return this.snapshot();
  }

  private slotCooldownFor(slot: AntigravityAccountSlotId, channel: AntigravityQuotaModelChannel): number {
    const state = this.state.accounts[slot];
    if (!state) return 0;
    if (channel === 'unknown') return state.cooldownUntil ?? 0;
    if (!state.cooldowns) return state.cooldownUntil ?? 0;
    return state.cooldowns[channel] ?? 0;
  }

  private candidateCacheFreshAvailable(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): boolean {
    const view = this.views.get(slot);
    if (!view || view.status !== 'ready' || !view.quota) return false;
    const now = this.now();
    if (this.isSlotTransitioning(slot) || this.channelHealth.isSuspected(slot, channel, channel, now)) return false;
    const maxAge = this.dirtySlots.has(slot) ? FAILOVER_DIRTY_READY_CACHE_MS : FAILOVER_READY_CACHE_MS;
    if (!ageWithin(view.quota.queriedAt, now, maxAge)) return false;
    if (antigravityQuotaStatus(view.quota, channel) !== 'available') return false;
    const required = antigravityEffectiveQuotaWindows(view.quota, channel);
    return required.every((window) => {
      const item = view.quota!.windows.find((w) => w.channel === channel && w.window === window);
      return item !== undefined && item.remainingFraction >= FAILOVER_FAST_SWITCH_MIN_FRACTION;
    });
  }

  private reusableInFlight(slot: AntigravityAccountSlotId, fresh: boolean): Promise<AntigravityAccountView> | undefined {
    const pending = this.inFlight.get(slot);
    if (!pending) return undefined;
    const sameContext = pending.generation === this.generation && pending.credVersion === (this.credVersions.get(slot) ?? 0);
    return sameContext && (!fresh || pending.fresh) ? pending.promise : undefined;
  }

  private async refreshAll(initialSlots: AntigravityAccountSlotId[], initialForce: boolean): Promise<void> {
    this.allBatchForce = initialForce;
    this.allBatchProbedSlots.clear();
    this.allPendingSlots = [...initialSlots];
    // 先锁定启动瞬间已在途的兼容查询（如 findFailover 正在跑的 fresh 探测），避免串行排在后面的槽位在对方刚收尾后重复拉起第二次 `/usage`。
    const reused = new Map(initialSlots.map((slot) => [slot, this.reusableInFlight(slot, initialForce)] as const));
    let timedOut = false;
    const task = (async (): Promise<void> => {
      while (this.allPendingSlots.length > 0) {
        if (this.disposed || timedOut) return;
        const slot = this.allPendingSlots[0]!;
        let dequeued = false;
        let slotForce = false;
        await this.runSerialProbe(
          slot,
          async () => {
            this.allBatchProbedSlots.add(slot);
            const existing = !slotForce || initialForce ? reused.get(slot) : undefined;
            await (existing ?? this.queryAccount(slot, slotForce));
          },
          () => {
            dequeued = true;
            const idx = this.allPendingSlots.indexOf(slot);
            if (idx >= 0) this.allPendingSlots.splice(idx, 1);
            slotForce = this.allBatchForce || this.allForcedSlots.delete(slot);
          },
          () => !timedOut && this.canRunProbeSlot(slot),
        );
        if (!dequeued) {
          const idx = this.allPendingSlots.indexOf(slot);
          if (idx >= 0) this.allPendingSlots.splice(idx, 1);
        }
      }
    })();
    const deadlineMs = Math.max(
      MIN_REFRESH_ALL_DEADLINE_MS,
      Math.max(initialSlots.length, this.managedSlots.length) * PER_BATCH_DEADLINE_MS,
    );
    try {
      await withDeadline(task, deadlineMs, () => {
        timedOut = true;
        this.allPendingSlots = [];
        this.allForcedSlots.clear();
        for (const child of this.usageChildren.values()) void child.cancel();
        return new Error(L('账号额度查询整体超时', 'Account quota query timed out'));
      });
    } catch (error) {
      log.warn('engine.antigravity', 'account quota query deadline', { error: diagnostic(error) });
    } finally {
      this.allPendingSlots = [];
      this.allForcedSlots.clear();
      this.allBatchProbedSlots.clear();
      this.allBatchForce = false;
    }
  }

  async findFailover(
    current: AntigravityAccountSlotId,
    modelId: string,
    context?: AntigravityFailoverContext,
  ): Promise<AntigravityFailoverResult> {
    const reason = context?.reason ?? 'quota';
    const channel = antigravityChannelForModel(modelId);
    const modelKey = antigravityModelKey(modelId) || modelId.trim().toLowerCase() || 'default';
    const key =
      reason === 'model-unavailable'
        ? `${current}:model-unavailable:${modelKey}`
        : `${current}:${channel}:${modelKey}:${context?.quotaResetMs !== undefined ? 'explicit' : 'probe'}`;
    const reprobedFrom = new Set<AntigravityAccountSlotId>();
    let sourceConfirmed = false;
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
        if (shared.kind === 'switch') {
          sourceConfirmed = true;
          const plan = pickSwitchSlotForCoalescedWaiter(this.failoverHost(), current, shared.slot, modelId, context);
          if (plan.action === 'return') return plan.result;
          if (plan.action === 'reprobe') {
            if (!reprobedFrom.has(shared.slot)) {
              reprobedFrom.add(shared.slot);
              continue;
            }
            if (plan.fallbackSlot === undefined) return { kind: 'unconfirmed' };
          }
          const targetSlot = plan.action === 'use' ? plan.slot : plan.fallbackSlot!;
          if (channel !== 'unknown') {
            this.channelHealth.noteSwitchTarget(
              targetSlot,
              channel,
              channel,
              context?.sessionId,
              this.now(),
              current,
            );
          }
          return { kind: 'switch', slot: targetSlot };
        }
        return shared;
      }
      const prior = this.failoverTail;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.failoverTail = gate;
      const skipSourceVerify = sourceConfirmed;
      let task!: Promise<AntigravityFailoverResult>;
      task = (async (): Promise<AntigravityFailoverResult> => {
        try {
          await prior;
          if (this.disposed || (reason !== 'model-unavailable' && this.loggedOut.has(current))) {
            return { kind: 'unconfirmed' };
          }
          const res = await evaluateAntigravityFailover(this.failoverHost(), current, modelId, context, {
            skipSourceVerify,
          });
          if (!this.disposed && res.kind === 'switch' && channel !== 'unknown') {
            this.channelHealth.noteSwitchTarget(
              res.slot,
              channel,
              channel,
              context?.sessionId,
              this.now(),
              current,
            );
          }
          return res;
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
    assertIsolatedMutableSlot({
      disposed: this.disposed,
      credentialIsolated: this.credentialIsolated(slot),
      mutable: this.slotMutable(slot),
      action: 'login',
      unavailableMessage: L(
        '该账号槽不可用或正在移除，请先新增槽位后再登录',
        'This account slot is unavailable or being removed; add a slot before signing in',
      ),
    });
    const pending = this.loginInFlight.get(slot);
    if (pending) return pending;
    this.channelHealth.clearSlot(slot);
    const task = this.startLogin(slot).finally(() => {
      if (this.loginInFlight.get(slot) === task) this.loginInFlight.delete(slot);
    });
    this.loginInFlight.set(slot, task);
    return task;
  }

  private async startLogin(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot> {
    const generation = this.generation;
    this.channelHealth.clearSlot(slot);
    const existing = this.logins.get(slot);
    if (existing) {
      if (existing.state.status !== 'error') {
        await existing.ready;
        return this.snapshot();
      }
      await this.cancelLogin(slot);
    }
    const token = {};
    this.loginTokens.set(slot, token);
    const isCurrent = (): boolean => this.loginTokens.get(slot) === token;
    const loginAlive = (): boolean => generation === this.generation && isCurrent() && this.slotMutable(slot);
    this.bumpCredVersion(slot);
    await this.cancelSlotUsage(slot);
    this.channelHealth.clearSlot(slot);
    if (this.disposed) throw poolClosedError();
    if (generation !== this.generation) throw new Error(L('账号池已重置，请重新发起登录', 'Account pool was reset; please start login again'));
    if (!loginAlive()) {
      if (isCurrent()) this.loginTokens.delete(slot);
      return this.snapshot();
    }
    const account = this.account(slot);
    // 换号登录时旧账号的额度缓存必须作废，避免新号首屏闪出上一号的数据；
    // 登录尚未完成前不得把状态置成 unknown（否则 UI 会在旧邮箱仍在时误显「已登录，额度查询中…」）。
    // `quota-cache.json` 中不再残留未绑定槽的旧元数据
    if (this.clearSlotQuotaEntries(slot, false)) this.flushQuotaCache();
    const prevView = this.views.get(slot);
    const currentStatus = this.accountStatus(slot, this.hasStoredCredentials(slot), prevView, undefined);
    const preLoginStatus: AntigravityAccountView['status'] =
      currentStatus === 'ready' || currentStatus === 'unknown' ? 'auth-required' : currentStatus;
    this.views.set(slot, {
      slot,
      isolated: slot !== 1,
      status: preLoginStatus,
      ...(prevView?.error && preLoginStatus === 'error' ? { error: prevView.error } : {}),
      login: { status: 'starting' },
    });
    let process: AntigravityLoginProcess;
    try {
      process = startAntigravityLogin({
        account,
        cliPath: this.options.cliPath,
        onState: (state: AntigravityLoginView) => {
          if (!loginAlive()) return;
          if (state.status === 'error') this.logins.delete(slot);
          this.views.set(slot, {
            ...this.views.get(slot),
            slot,
            isolated: slot !== 1,
            status: this.views.get(slot)?.status ?? preLoginStatus,
            login: state,
          });
          this.emitPoolUpdated();
        },
        onSuccess: async () => {
          if (!loginAlive()) return;
          this.logins.delete(slot);
          this.loggedOut.delete(slot);
          this.dirtySlots.delete(slot);
          this.clearAuthRequired(slot);
          this.clearSlotModelAvailability(slot);
          this.channelHealth.clearSlot(slot);
          forgetAntigravityCatalog(antigravityCatalogKeyForSlot(this.options.cliPath, slot));
          this.views.set(slot, { slot, isolated: slot !== 1, status: 'unknown' });
          const prevState = this.state.accounts[slot];
          if (prevState) {
            const nextState: AccountState = { ...prevState };
            delete nextState.restrictedAt;
            delete nextState.cooldownUntil;
            delete nextState.cooldowns;
            delete nextState.loggedOutAt;
            delete nextState.skipAutoSwitch;
            assignAccountState(this.state, slot, nextState);
          }
          this.persist();
          this.bumpCredVersion(slot);
          // 换号重新登录成功必须立刻作废该槽位温备与回收代际，防止旧账号 PID 被新账号会话领取串号。
          this.emitSlotCredentialsChanged(slot);
          await this.queryAccount(slot, true);
          this.emitPoolUpdated();
        },
      });
    } catch (error) {
      this.loginTokens.delete(slot);
      this.views.set(slot, {
        slot,
        isolated: slot !== 1,
        status: preLoginStatus,
        ...(prevView?.error && preLoginStatus === 'error' ? { error: prevView.error } : {}),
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
    if (!process) throw new Error(L('请先从账号槽位发起登录', 'Please initiate login from an account slot first'));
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
    const snap = this.snapshot();
    this.emitPoolUpdated(snap);
    return snap;
  }

  async logout(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot> {
    if (this.disposed) throw poolClosedError();
    if (slot === 1) throw new Error(L('默认配置由 agy 自行管理，不提供应用内退出', 'Default profile is managed by agy directly; in-app logout is not supported'));
    if (!this.credentialIsolated(slot)) throw new Error(L('当前平台未验证独立凭据，不能执行退出', 'Isolated credentials are not verified on this platform; logout is disabled'));
    if (!this.hasSlot(slot)) return this.snapshot();
    return this.withRetiringSlot(slot, async () => {
      await this.cancelLogin(slot);
      this.bumpCredVersion(slot);
      await this.cancelSlotUsage(slot);
      if (this.disposed || !this.hasSlot(slot)) return this.snapshot();
      rmSync(slotTokenPath(this.options.rootDir, slot), { force: true });
      this.queryVersions.set(slot, (this.queryVersions.get(slot) ?? 0) + 1);
      this.loggedOut.add(slot);
      this.dirtySlots.delete(slot);
      this.dirtySeq.delete(slot);
      this.allPendingSlots = this.allPendingSlots.filter((s) => s !== slot);
      this.allForcedSlots.delete(slot);
      this.singleQueuedSlots = this.singleQueuedSlots.filter((s) => s !== slot);
      const flushQuota = this.clearSlotQuotaEntries(slot, true);
      this.channelHealth.clearSlot(slot);
      forgetAntigravityCatalog(antigravityCatalogKeyForSlot(this.options.cliPath, slot));
      this.inFlight.delete(slot);
      this.emailLogCache.delete(slot);
      if (flushQuota) this.flushQuotaCache();
      assignAccountState(this.state, slot, { loggedOutAt: this.now() });
      if (this.state.activeSlot === slot) this.state.activeSlot = 1;
      this.views.set(slot, { slot, isolated: true, status: 'auth-required' });
      this.persist();
      log.info('engine.antigravity', 'account logged out', { slot });
      this.emitSlotInvalidated(slot, 'logged-out');
      const snap = this.snapshot();
      this.emitPoolUpdated(snap);
      return snap;
    });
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
    this.retiringSlots.clear();
    this.inFlight.clear();
    this.lastAttemptAt.clear();
    await Promise.allSettled(logins.map((login) => login.cancel()));
    await Promise.allSettled([...this.usageChildren.values()].map((child) => child.cancel()));
    this.usageChildren.clear();
    this.views.clear();
    this.staleQuotaCache.clear();
    this.allPendingSlots = [];
    this.allForcedSlots.clear();
    this.allBatchProbedSlots.clear();
    this.allBatchForce = false;
    this.singleQueuedSlots = [];
    this.probeActiveSlots.clear();
    this.probeBusy = false;
    for (const wake of this.probeWaiters.splice(0)) wake();
    this.dirtySlots.clear();
    this.dirtySeq.clear();
    this.unavailableModels.clear();
    this.proDowngraded.clear();
    this.usageMeta.clear();
    this.channelHealth.clearAll();
    this.quotaListeners.clear();
    this.poolListeners.clear();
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
    pickPreTurnFailover: (current, modelId, context) => pool().pickPreTurnFailover(current, modelId, context),
    markSlotChannelHealthy: (slot, modelId) => pool().markSlotChannelHealthy(slot, modelId),
    noteQuotaSuspect: (slot, modelId) => pool().noteQuotaSuspect(slot, modelId),
    hasSlot: (slot) => pool().hasSlot(slot),
    isLoggedOut: (slot) => pool().isLoggedOut(slot),
    isAuthBlocked: (slot) => pool().isAuthBlocked(slot),
    isSlotUsable: (slot) => pool().isSlotUsable(slot),
    isAutoSwitchExcluded: (slot) => pool().isAutoSwitchExcluded(slot),
    hasRestrictedSlot: () => pool().hasRestrictedSlot(),
    pickUsableSlot: (options) => pool().pickUsableSlot(options),
    pickBalancedSlot: (options) => pool().pickBalancedSlot(options),
    noteModelUnavailable: (slot, modelId) => pool().noteModelUnavailable(slot, modelId),
    isSlotModelUnavailable: (slot, modelId) => pool().isSlotModelUnavailable(slot, modelId),
    catalogSupportForSlot: (slot, modelId) => pool().catalogSupportForSlot(slot, modelId),
    hasConfirmedModelSlot: (modelId, excludeSlot) => pool().hasConfirmedModelSlot(modelId, excludeSlot),
    slotEffortsForModel: (slot, modelId) => pool().slotEffortsForModel(slot, modelId),
    slotEmail: (slot) => pool().slotEmail(slot),
    onSlotInvalidated: (listener) => pool().onSlotInvalidated(listener),
    onSlotCredentialsChanged: (listener) => pool().onSlotCredentialsChanged(listener),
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
  isolatedCredentialsSupported?: boolean;
}): { account: AntigravityCredentialSpec; quota: AntigravityQuotaClassifier } {
  const pool = antigravityAccountPool({
    rootDir: options.rootDir,
    cliPath: options.cliPath,
    ...(options.isolatedCredentialsSupported !== undefined
      ? { isolatedCredentialsSupported: options.isolatedCredentialsSupported }
      : {}),
  });
  const chosen = resolveSessionAccountSlot(pool, options.slot, options.modelId);
  const account = pool.account(chosen);
  if (!account.credentialIsolated) {
    throw new Error(sharedCredentialSlotText('start'));
  }
  return { account, quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER };
}
