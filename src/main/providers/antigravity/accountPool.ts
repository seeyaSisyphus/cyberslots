import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  ANTIGRAVITY_DEFAULT_SLOTS,
  ANTIGRAVITY_MAX_SLOT_ID,
  antigravityEffectiveQuotaChannel,
  antigravityModelKey,
  antigravityModelRequiresPro,
  antigravityQuotaHasProChannels,
  antigravityQuotaLacksModelAccess,
  antigravityQuotaLacksProChannels,
  antigravityQuotaMergesArgonIntoGemini,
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
import { retainCorruptCopy, writeJsonAtomicSync } from '../../util/atomicFile';
import { antigravityAccountEnvironment, antigravityCredentialIsolated, type AntigravityAccountEnvironment } from './accountEnvironment';
import { evaluateAntigravityFailover, pickUsableAntigravitySlot, type AccountFailoverHost } from './accountFailover';
import { startAntigravityLogin, type AntigravityLoginProcess } from './accountLogin';
import { runAntigravityHeadless, type AntigravityHeadlessController } from '../../engine/antigravity/antigravityHeadless';
import {
  antigravityChannelForModel,
  antigravityQuotaResetAt,
  antigravityQuotaStatus,
  DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER,
  type AntigravityQuotaChannel,
  classifyAntigravityAccountError,
  parseAntigravityUsage,
} from './antigravityQuota';
import { configureAntigravityCatalogCache } from '../../engine/antigravity/antigravityCatalog';
import { antigravityDiagnostic as diagnostic, isRecord, num, str } from '../../engine/antigravity/antigravityProtocol';
import { antigravityCliMissing, antigravityCliMissingMessage, invalidateAntigravityCliPresence } from '../../engine/antigravity/resolveAntigravity';
import type {
  AntigravityCredentialProvider,
  AntigravityCredentialSpec,
  AntigravityFailoverContext,
  AntigravityFailoverResult,
  AntigravityQuotaClassifier,
  AntigravityRecoveryPoolPort,
} from './ports';

export type {
  AntigravityFailoverContext,
  AntigravityFailoverReason,
  AntigravityFailoverResult,
  AntigravityRecoveryPoolPort,
} from './ports';

interface AccountState {
  restrictedAt?: number;
  cooldownUntil?: number;
  cooldowns?: Partial<Record<AntigravityQuotaChannel, number>>;
  /** 最近一次「agy 需要登录」的时刻（落盘：重启也不该再弹一次登录页）。 */
  authRequiredAt?: number;
  /** 用户显式退出登录或未配置凭据槽鉴权失败的时刻（落盘：重启后不复查已退出的隔离槽）。 */
  loggedOutAt?: number;
}

interface PoolState {
  version: 1;
  activeSlot: AntigravityAccountSlotId;
  /** 动态账号槽位列表（与默认 `[1, 2, 3, 4]` 一致时省略落盘，保持旧格式兼容）。 */
  slots?: AntigravityAccountSlotId[];
  accounts: Partial<Record<AntigravityAccountSlotId, AccountState>>;
}

export interface AntigravityAccountPoolOptions {
  rootDir: string;
  cliPath?: string;
  now?: () => number;
  queryUsage?: (account: AntigravityAccountEnvironment, cliPath?: string) => Promise<AntigravityAccountQuotaView>;
  isolatedCredentialsSupported?: boolean;
}

function initialState(): PoolState {
  return { version: 1, activeSlot: 1, accounts: {} };
}

/**
 * 自动（非 force）整轮刷新的最小间隔。
 *
 * 端上「refreshing 期间每 1.5s 轮询」的写法会让 `queryAll(false)` 在一轮
 * 刷新收尾后立刻续上下一轮：`refreshing` 永远是 true，轮询永不停止。叠加
 * `queryAccount` 里 30s 的失败节流，就变成每 30 秒 spawn 一次 `agy /usage`。
 * 这里给自动刷新加地板，轮询拿到 refreshing=false 后自然收尾。
 */
const AUTO_REFRESH_FLOOR_MS = 60_000;

/** `refreshAll` 严格单路串行探测：每槽预算 25s、总截止至少 45s，避免同毫秒并发拉起多个 `agy -p /usage` 进程暴露批量舰队特征。 */
const PER_BATCH_DEADLINE_MS = 25_000;
const MIN_REFRESH_ALL_DEADLINE_MS = 45_000;
/** 候选槽近期已取得可用状态且余量高于阈值时，直接命中内存视图实现 0ms 秒切。 */
const FAILOVER_READY_CACHE_MS = 30_000;
const FAILOVER_FAST_SWITCH_MIN_FRACTION = 0.05;

function isDefaultSlotList(slots: readonly AntigravityAccountSlotId[]): boolean {
  return slots.length === ANTIGRAVITY_DEFAULT_SLOTS.length && slots.every((slot, index) => slot === ANTIGRAVITY_DEFAULT_SLOTS[index]);
}

/** 邮箱兜底只读日志尾部：agy 日志会随会话增长，整读会在每次快照同步打满 I/O。 */
const EMAIL_LOG_TAIL_BYTES = 256 * 1024;

interface EmailLogCacheEntry {
  file: string;
  mtimeMs: number;
  size: number;
  email?: string;
}

/** 读已打开文件尾部（最多 EMAIL_LOG_TAIL_BYTES），丢弃可能被截断的首行。 */
function readFdTail(fd: number, size: number): string {
  const start = Math.max(0, size - EMAIL_LOG_TAIL_BYTES);
  const length = size - start;
  const buffer = Buffer.alloc(length);
  if (length > 0) readSync(fd, buffer, 0, length, start);
  let text = buffer.toString('utf8');
  if (start > 0) {
    const newline = text.indexOf('\n');
    if (newline >= 0) text = text.slice(newline + 1);
  }
  return text;
}

/** 恢复落盘额度：只接受结构完整的窗口（比例 0–1、已知通道/窗口）。
 *  新鲜度（`queriedAt` 年龄）由 `loadQuotaCache` 按 TTL 另判 —— 结构合法不等于「还是当前额度」。 */
function restoreQuota(value: unknown): AntigravityAccountQuotaView | undefined {
  if (!isRecord(value) || !Array.isArray(value.windows)) return undefined;
  const queriedAt = num(value.queriedAt);
  if (queriedAt === undefined) return undefined;
  const windows: AntigravityAccountQuotaView['windows'] = [];
  for (const item of value.windows) {
    if (!isRecord(item)) continue;
    const channel = item.channel;
    const window = item.window;
    const remainingFraction = num(item.remainingFraction);
    if (channel !== 'argon' && channel !== 'gemini' && channel !== 'thirdParty') continue;
    if (window !== '5h' && window !== 'weekly') continue;
    if (remainingFraction === undefined || remainingFraction < 0 || remainingFraction > 1) continue;
    const resetsAt = num(item.resetsAt);
    windows.push({ channel, window, remainingFraction, ...(resetsAt !== undefined ? { resetsAt } : {}) });
  }
  if (windows.length === 0) return undefined;
  const restored: AntigravityAccountQuotaView = { queriedAt, windows };
  if (antigravityQuotaMergesArgonIntoGemini({ queriedAt, windows, argonInGemini: value.argonInGemini === true })) {
    restored.argonInGemini = true;
  }
  return restored;
}

/**
 * 落盘/沿用的旧额度还能不能当「当前额度」用（投影百分比与倒计时、参与冷却对账）。
 *
 * 只按 `queriedAt` 年龄判定，不逐窗看 `resetsAt`：逐窗丢弃会让「通道缺窗口」被
 * `antigravityQuotaLacksChannel` 误读成账号根本没有该通道。
 * TTL = 10 分钟 ≈ 自动刷新地板（`AUTO_REFRESH_FLOOR_MS` = 60s）与预热周期（5min）
 * 的两轮：偶发失败不至于闪空，而「几天前的额度」绝不会被当成当前额度渲染
 * （2026-11-12 事故：未装 agy 的机器把 5 天前的 5h 窗 100% 当成实时额度）。
 */
export const ANTIGRAVITY_QUOTA_CACHE_TTL_MS = 10 * 60_000;

/** `queriedAt` 允许领先本机时钟的容差（超过即视为不可信、不投影）。 */
const QUOTA_CLOCK_SKEW_MS = 5 * 60_000;

function quotaIsCurrent(quota: AntigravityAccountQuotaView | undefined, now: number): boolean {
  if (!quota) return false;
  // 上界挡住「未来时间戳」：`now - queriedAt` 为负会永远判新鲜（NTP 回拨 / 拷贝了
  // 时钟超前的数据目录）。5 分钟足以容纳正常抖动。
  const age = now - quota.queriedAt;
  return age <= ANTIGRAVITY_QUOTA_CACHE_TTL_MS && age >= -QUOTA_CLOCK_SKEW_MS;
}

function currentQuota(quota: AntigravityAccountQuotaView | undefined, now: number): AntigravityAccountQuotaView | undefined {
  return quota && quotaIsCurrent(quota, now) ? quota : undefined;
}

interface DisagreedCooldownPin {
  until: number;
  minFraction: number;
  shortestResetAt?: number;
}

type InFlightAccountQuery = {
  promise: Promise<AntigravityAccountView>;
  fresh: boolean;
  generation: number;
  credVersion: number;
};

export class AntigravityAccountPool {
  private options: AntigravityAccountPoolOptions;
  private state: PoolState = initialState();
  private managedSlots: AntigravityAccountSlotId[] = [...ANTIGRAVITY_DEFAULT_SLOTS];
  private readonly views = new Map<AntigravityAccountSlotId, AntigravityAccountView>();
  private readonly inFlight = new Map<AntigravityAccountSlotId, InFlightAccountQuery>();
  private readonly credVersions = new Map<AntigravityAccountSlotId, number>();
  private readonly loginInFlight = new Map<AntigravityAccountSlotId, Promise<AntigravityAccountPoolSnapshot>>();
  private readonly usageChildren = new Map<AntigravityAccountSlotId, AntigravityHeadlessController>();
  private readonly logins = new Map<AntigravityAccountSlotId, AntigravityLoginProcess>();
  /** 每次 spawn 的登录会话令牌：取消/新一轮登录会让旧进程的迟到回调失效。 */
  private readonly loginTokens = new Map<AntigravityAccountSlotId, object>();
  /** 用户显式退出的槽位：不查额度、不显示旧额度，重新登录后才恢复。 */
  private readonly loggedOut = new Set<AntigravityAccountSlotId>();
  private queriedAt = 0;
  private disposed = false;
  private generation = 0;
  private readonly lastAttemptAt = new Map<AntigravityAccountSlotId, number>();
  private readonly queryVersions = new Map<AntigravityAccountSlotId, number>();
  private readonly quotaCache = new Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>();
  /** 显式 429 与 `/usage` 可用状态冲突时钉住冷却，防周期刷新误清造成切回打乒乓。 */
  private readonly disagreedCooldowns = new Map<string, DisagreedCooldownPin>();
  private pinsDirty = false;
  private readonly emailLogCache = new Map<AntigravityAccountSlotId, EmailLogCacheEntry>();
  private allInFlight: Promise<void> | undefined;
  private readonly failoverByKey = new Map<string, Promise<AntigravityFailoverResult>>();
  private failoverTail: Promise<void> = Promise.resolve();
  private usageCancelVersion = 0;
  /** 最近一次自动（非 force）整轮刷新的开始时刻，见 AUTO_REFRESH_FLOOR_MS。 */
  private lastAutoRefreshAt = 0;
  /** 本进程观测到的账号不可用模型集合与 Pro 降级槽位（不落盘；重登或恢复 Pro 后清除）。 */
  private readonly unavailableModels = new Map<AntigravityAccountSlotId, Set<string>>();
  private readonly proDowngraded = new Set<AntigravityAccountSlotId>();
  private readonly invalidationListeners = new Set<(slot: AntigravityAccountSlotId, reason: 'removed' | 'logged-out') => void>();

  constructor(options: AntigravityAccountPoolOptions) {
    this.options = options;
    configureAntigravityCatalogCache(options.rootDir);
    this.load();
    this.loadQuotaCache();
    this.pruneUnconfiguredAccounts();
  }

  private discoverDiskSlots(): AntigravityAccountSlotId[] {
    const dir = join(this.options.rootDir, 'accounts');
    if (!existsSync(dir)) return [];
    const found: AntigravityAccountSlotId[] = [];
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const match = /^slot-(\d+)$/.exec(entry.name);
        if (!match) continue;
        const slot = Number(match[1]);
        if (slot !== 1 && isAntigravityAccountSlot(slot)) found.push(slot);
      }
    } catch {
      // 忽略目录不可读异常
    }
    return found;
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

  private pinKey(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): string {
    return `${slot}:${channel}`;
  }

  private clearSlotCooldownPins(slot: AntigravityAccountSlotId): boolean {
    let removed = false;
    for (const channel of ['argon', 'gemini', 'thirdParty'] as const) {
      if (this.disagreedCooldowns.delete(this.pinKey(slot, channel))) removed = true;
    }
    return removed;
  }

  private channelWindowMetrics(
    quota: AntigravityAccountQuotaView,
    channel: KnownQuotaChannel,
  ): { minFraction: number; shortestResetAt?: number } | undefined {
    const effective = antigravityEffectiveQuotaChannel(quota, channel);
    const required = antigravityRequiredQuotaWindows(effective);
    const matching = quota.windows.filter((item) => item.channel === effective && required.includes(item.window));
    if (matching.length < required.length) return undefined;
    const minFraction = Math.min(...matching.map((item) => item.remainingFraction));
    const resets = matching.map((item) => item.resetsAt).filter((value): value is number => value !== undefined);
    return {
      minFraction,
      ...(resets.length > 0 ? { shortestResetAt: Math.min(...resets) } : {}),
    };
  }

  private isPinReleasedByRecovery(pin: DisagreedCooldownPin, quota: AntigravityAccountQuotaView, channel: KnownQuotaChannel): boolean {
    const metrics = this.channelWindowMetrics(quota, channel);
    if (!metrics) return false;
    if (pin.minFraction < 0.9 && metrics.minFraction >= 0.99) return true;
    if (pin.shortestResetAt !== undefined && metrics.shortestResetAt !== undefined && metrics.shortestResetAt > pin.until + 60_000) {
      return true;
    }
    return false;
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
      const hadPins = this.clearSlotCooldownPins(slot);
      this.views.delete(slot);
      this.emailLogCache.delete(slot);
      if (hadQuota || hadPins) pruned = true;
    }
    // 磁盘也要对齐：否则每次启动都把无凭据槽的旧额度重新读进来、再当场丢掉（残留永远清不掉）。
    if (pruned) this.flushQuotaCache();
    this.queriedAt = Math.max(0, ...[...this.quotaCache.values()].map((quota) => quota.queriedAt));
  }

  configure(options: { rootDir: string; cliPath?: string; isolatedCredentialsSupported?: boolean }): void {
    // 只有 cliPath 真变了才重算「本机有没有 agy」：本 accessor 每次 IPC/RPC 都会调用，
    // 无条件作废会把 15s 定位缓存打废（每次快照重扫 PATH × 候选名）。
    if (this.options.cliPath !== options.cliPath) invalidateAntigravityCliPresence();
    if (this.options.rootDir === options.rootDir) {
      this.options.cliPath = options.cliPath;
      if (options.isolatedCredentialsSupported !== undefined) this.options.isolatedCredentialsSupported = options.isolatedCredentialsSupported;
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
    this.options = { ...options, isolatedCredentialsSupported: options.isolatedCredentialsSupported ?? this.options.isolatedCredentialsSupported, now: this.options.now, queryUsage: this.options.queryUsage };
    this.views.clear();
    this.quotaCache.clear();
    this.disagreedCooldowns.clear();
    this.pinsDirty = false;
    this.emailLogCache.clear();
    this.unavailableModels.clear();
    this.proDowngraded.clear();
    this.queriedAt = 0;
    this.lastAutoRefreshAt = 0;
    this.state = initialState();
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

  private stateFile(): string {
    return join(this.options.rootDir, 'accounts.json');
  }

  /** 额度缓存与账号池状态分文件：accounts.json 仍只承载 activeSlot/冷却/受限，
   *  quota-cache.json 只存最近一次成功额度（无凭据、无 token）。 */
  private quotaCacheFile(): string {
    return join(this.options.rootDir, 'quota-cache.json');
  }

  private loadQuotaCache(): void {
    const file = this.quotaCacheFile();
    if (!existsSync(file)) return;
    let stateDirty = false;
    this.pinsDirty = false;
    try {
      const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.accounts)) throw new Error('unsupported quota cache');
      if (isRecord(raw.pins)) {
        const now = this.now();
        for (const [key, value] of Object.entries(raw.pins)) {
          const [rawSlot, channel] = key.split(':');
          const slot = Number(rawSlot);
          if (!isAntigravityAccountSlot(slot) || (channel !== 'argon' && channel !== 'gemini' && channel !== 'thirdParty') || !isRecord(value)) {
            this.pinsDirty = true;
            continue;
          }
          const until = num(value.until);
          const minFraction = num(value.minFraction);
          if (until === undefined || minFraction === undefined || until <= now || this.state.accounts[slot]?.cooldowns?.[channel] !== until) {
            this.pinsDirty = true;
            continue;
          }
          const shortestResetAt = num(value.shortestResetAt);
          this.disagreedCooldowns.set(key, {
            until,
            minFraction,
            ...(shortestResetAt !== undefined ? { shortestResetAt } : {}),
          });
        }
      }
      for (const [key, value] of Object.entries(raw.accounts)) {
        const slot = Number(key);
        if (!isAntigravityAccountSlot(slot)) continue;
        const quota = restoreQuota(value);
        if (!quota) continue;
        if (!quotaIsCurrent(quota, this.now())) {
          // 陈旧读数：既不投影额度（百分比/倒计时），也不参与冷却对账 ——
          // 几天前的 5h 窗早就滚过了，重放它等于把「很久以前的读数」冻结成当前额度。
          log.info('engine.antigravity', 'stale quota cache ignored', { slot, ageMs: this.now() - quota.queriedAt });
          continue;
        }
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
    } catch (error) {
      retainCorruptCopy(file);
      log.warn('engine.antigravity', 'quota cache ignored', { error: diagnostic(error) });
    }
  }

  private persistQuota(slot: AntigravityAccountSlotId, quota: AntigravityAccountQuotaView): void {
    this.quotaCache.set(slot, quota);
    this.flushQuotaCache();
  }

  private flushQuotaCache(): void {
    this.pinsDirty = false;
    const accounts: Record<string, AntigravityAccountQuotaView> = {};
    for (const [key, value] of this.quotaCache) accounts[String(key)] = value;
    const pins: Record<string, DisagreedCooldownPin> = {};
    for (const [key, value] of this.disagreedCooldowns) pins[key] = value;
    try {
      mkdirSync(this.options.rootDir, { recursive: true, mode: 0o700 });
      writeJsonAtomicSync(this.quotaCacheFile(), {
        version: 1,
        accounts,
        ...(Object.keys(pins).length > 0 ? { pins } : {}),
      });
    } catch (error) {
      log.warn('engine.antigravity', 'quota cache write failed', { error: diagnostic(error) });
    }
  }

  private assignAccountState(slot: AntigravityAccountSlotId, next: AccountState): void {
    if (
      next.restrictedAt === undefined &&
      next.cooldownUntil === undefined &&
      next.cooldowns === undefined &&
      next.authRequiredAt === undefined &&
      next.loggedOutAt === undefined
    ) {
      delete this.state.accounts[slot];
    } else {
      this.state.accounts[slot] = next;
    }
  }

  private load(): void {
    const file = this.stateFile();
    let baseSlots: AntigravityAccountSlotId[] = [...ANTIGRAVITY_DEFAULT_SLOTS];
    if (existsSync(file)) {
      try {
        const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
        if (!isRecord(raw) || raw.version !== 1 || !isAntigravityAccountSlot(raw.activeSlot) || !isRecord(raw.accounts)) throw new Error('unsupported account pool state');
        if (Array.isArray(raw.slots)) {
          baseSlots = raw.slots.filter((item): item is AntigravityAccountSlotId => isAntigravityAccountSlot(item));
        }
        this.state.activeSlot = raw.activeSlot;
        if (!this.credentialIsolated(raw.activeSlot) || !this.hasStoredCredentials(raw.activeSlot)) this.state.activeSlot = 1;
        for (const [key, value] of Object.entries(raw.accounts)) {
          const slot = Number(key);
          if (!isAntigravityAccountSlot(slot) || !isRecord(value)) continue;
          const rawCooldowns = isRecord(value.cooldowns) ? value.cooldowns : {};
          const cooldowns: AccountState['cooldowns'] = {};
          for (const ch of ['argon', 'gemini', 'thirdParty'] as const) {
            if (num(rawCooldowns[ch]) !== undefined) cooldowns[ch] = num(rawCooldowns[ch]);
          }
          const loggedOutAt = num(value.loggedOutAt);
          // 退出登录状态跨重启保留：目录仍在但无凭据时不重探，直到用户重新登录（凭据重现后自动解除）。
          const stillLoggedOut = loggedOutAt !== undefined && slot > 1 && !this.hasStoredCredentials(slot);
          if (stillLoggedOut) this.loggedOut.add(slot);
          this.assignAccountState(slot, {
            ...(num(value.restrictedAt) !== undefined ? { restrictedAt: num(value.restrictedAt) } : {}),
            ...(num(value.cooldownUntil) !== undefined ? { cooldownUntil: num(value.cooldownUntil) } : {}),
            ...(num(value.authRequiredAt) !== undefined ? { authRequiredAt: num(value.authRequiredAt) } : {}),
            ...(stillLoggedOut ? { loggedOutAt } : {}),
            ...(Object.keys(cooldowns).length ? { cooldowns } : {}),
          });
        }
      } catch (error) {
        retainCorruptCopy(file);
        log.warn('engine.antigravity', 'account pool state ignored', { error: diagnostic(error) });
      }
    }
    const accountKeys = Object.keys(this.state.accounts)
      .map((key) => Number(key))
      .filter((slot): slot is AntigravityAccountSlotId => isAntigravityAccountSlot(slot));
    this.setManagedSlots([...baseSlots, this.state.activeSlot, ...accountKeys, ...this.discoverDiskSlots()]);
  }

  private persist(): void {
    mkdirSync(this.options.rootDir, { recursive: true, mode: 0o700 });
    writeJsonAtomicSync(this.stateFile(), this.state);
  }

  private effectiveAccountChannel(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): KnownQuotaChannel;
  private effectiveAccountChannel(slot: AntigravityAccountSlotId, channel: AntigravityQuotaChannel): AntigravityQuotaChannel;
  private effectiveAccountChannel(slot: AntigravityAccountSlotId, channel: AntigravityQuotaChannel): AntigravityQuotaChannel {
    const known = this.views.get(slot)?.quota ?? this.quotaCache.get(slot);
    return antigravityEffectiveQuotaChannel(known, channel);
  }

  private setCooldown(
    slot: AntigravityAccountSlotId,
    channel: AntigravityQuotaChannel,
    resetAt: number | undefined,
    pinBaseline?: { minFraction: number; shortestResetAt?: number },
  ): void {
    if (channel === 'unknown') return;
    const effective = this.effectiveAccountChannel(slot, channel);
    const current = this.state.accounts[slot] ?? {};
    const channelUntil = Math.max(current.cooldowns?.[effective] ?? 0, resetAt ?? this.now() + 5 * 60_000);
    const cooldowns = { ...current.cooldowns, [effective]: channelUntil };
    this.state.accounts[slot] = {
      ...current,
      cooldowns,
      cooldownUntil: Math.max(...Object.values(cooldowns)),
    };
    this.persist();
    if (pinBaseline) {
      this.disagreedCooldowns.set(this.pinKey(slot, effective), {
        until: channelUntil,
        ...pinBaseline,
      });
      this.flushQuotaCache();
    }
  }

  /** 按已知额度清除「已恢复可用」或「旧版误将 weekly 重置写成冷却」的陈旧冷却记录。 */
  private reconcileCooldowns(slot: AntigravityAccountSlotId, quota: AntigravityAccountQuotaView): boolean {
    const current = this.state.accounts[slot];
    if (!current || (!current.cooldowns && current.cooldownUntil === undefined)) return false;
    const now = this.now();
    let changed = false;
    const next: AccountState = { ...current };

    if (current.cooldowns) {
      const nextCooldowns: Partial<Record<AntigravityQuotaChannel, number>> = { ...current.cooldowns };
      for (const channel of ['argon', 'gemini', 'thirdParty'] as const) {
        const until = nextCooldowns[channel];
        if (until === undefined) continue;
        const key = this.pinKey(slot, channel);
        const pin = this.disagreedCooldowns.get(key);
        const status = antigravityQuotaStatus(quota, channel);
        if (until <= now) {
          delete nextCooldowns[channel];
          if (pin && this.disagreedCooldowns.delete(key)) this.pinsDirty = true;
          changed = true;
          continue;
        }
        if (status === 'available') {
          if (pin && pin.until === until && !this.isPinReleasedByRecovery(pin, quota, channel)) {
            continue;
          }
          delete nextCooldowns[channel];
          if (pin && this.disagreedCooldowns.delete(key)) this.pinsDirty = true;
          changed = true;
          continue;
        }
        if (status === 'exhausted') {
          if (pin && this.disagreedCooldowns.delete(key)) this.pinsDirty = true;
          const resetAt = antigravityQuotaResetAt(quota, channel);
          if (resetAt !== undefined && until > resetAt) {
            if (resetAt <= now) delete nextCooldowns[channel];
            else nextCooldowns[channel] = resetAt;
            changed = true;
          }
        }
      }
      const remaining = Object.values(nextCooldowns).filter((value): value is number => value !== undefined && value > now);
      if (remaining.length > 0) {
        const nextUntil = Math.max(...remaining);
        if (next.cooldownUntil !== nextUntil) changed = true;
        next.cooldowns = nextCooldowns;
        next.cooldownUntil = nextUntil;
      } else {
        if (next.cooldowns !== undefined || next.cooldownUntil !== undefined) changed = true;
        delete next.cooldowns;
        delete next.cooldownUntil;
      }
    } else if (next.cooldownUntil !== undefined) {
      const statuses = (['argon', 'gemini', 'thirdParty'] as const).map((channel) => antigravityQuotaStatus(quota, channel));
      const allKnownAvailable = statuses.some((status) => status === 'available') && !statuses.some((status) => status === 'exhausted');
      if (next.cooldownUntil <= now || allKnownAvailable) {
        delete next.cooldownUntil;
        changed = true;
      }
    }

    if (!changed) return false;
    this.assignAccountState(slot, next);
    return true;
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
    // 槽 1 走系统共享凭据，恒为「已配置」：这里判的是**账号可用性**
    //（`isSlotUsable` / `setActiveSlot` / 会话启动前的槽位迁移 / 预热目标），
    // 不能把「本机装没装 CLI」混进来 —— 否则未安装 agy 的机器会先把槽 1 判成
    // 「不可用或已被移除」并自动迁移账号，用户看不到「agy 未安装」这句话。
    // 陈旧额度由 `quotaIsCurrent` 的新鲜度门槛兜住，不依赖这里。
    if (slot === 1) return true;
    return this.credentialIsolated(slot) && existsSync(join(this.options.rootDir, 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
  }

  /** 槽位是否已初始化（发起过登录 / 查询，隔离 HOME 已存在）。未初始化且无凭据的槽
   *  既不该查额度，也不该被 `account()` 物化成空目录。 */
  private slotInitialized(slot: AntigravityAccountSlotId): boolean {
    if (slot === 1) return true;
    if (!this.credentialIsolated(slot)) return false;
    return existsSync(join(this.options.rootDir, 'accounts', `slot-${slot}`));
  }

  private shouldQuery(slot: AntigravityAccountSlotId): boolean {
    if (this.loggedOut.has(slot) || this.restricted(slot)) return false;
    // CLI 不在（且没有显式配置）：不为它 spawn 无意义的 `/usage` 探测 ——
    // 每轮刷新只会换来一条 ENOENT/EINVAL，白白污染日志与账号错误视图。
    if (antigravityCliMissing(this.options.cliPath)) return false;
    return this.hasStoredCredentials(slot) || this.slotInitialized(slot);
  }

  /** 槽位自己的 GEMINI_HOME：槽 2-4 的隔离 HOME 由登录/查询时注入，
   *  邮箱回退必须读该槽自己的日志，不能固定 `homedir()`。 */
  private slotGeminiHome(slot: AntigravityAccountSlotId): string {
    return slot === 1
      ? join(homedir(), '.gemini')
      : join(this.options.rootDir, 'accounts', `slot-${slot}`, 'home', '.gemini');
  }

  /** 已登录账号邮箱：agy token JSON 里有 `id_token_email`（不读取/不回传 token 本身）。
   *  token 缺该字段时回退读该槽自己 HOME 下 agy 的 `authenticated successfully as …`
   *  日志（仅用于展示邮箱，不碰凭据）。 */
  private accountEmail(slot: AntigravityAccountSlotId): string | undefined {
    const geminiHome = this.slotGeminiHome(slot);
    const file = join(geminiHome, 'antigravity-cli', 'antigravity-oauth-token');
    try {
      if (existsSync(file)) {
        const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
        const email = isRecord(raw) ? str(raw.id_token_email)?.trim() : undefined;
        if (email) return email;
      }
    } catch {
      // token 不可读时继续尝试日志回退。
    }
    return this.profileEmailFromLog(slot, join(geminiHome, 'antigravity-cli', 'log'));
  }

  /** agy 启动日志兜底：`OAuth: authenticated successfully as <email>`。
   *  只读最新日志尾部，并按 (文件, mtime, 大小) 缓存结果 —— 快照轮询不应整读大日志。 */
  private profileEmailFromLog(slot: AntigravityAccountSlotId, logDir: string): string | undefined {
    let latest: { file: string; mtimeMs: number } | undefined;
    try {
      for (const name of readdirSync(logDir)) {
        if (!/^cli-.*\.log$/.test(name)) continue;
        const file = join(logDir, name);
        const mtimeMs = statSync(file).mtimeMs;
        if (!latest || mtimeMs > latest.mtimeMs) latest = { file, mtimeMs };
      }
    } catch {
      return undefined;
    }
    if (!latest) return undefined;
    try {
      const fd = openSync(latest.file, 'r');
      try {
        const stat = fstatSync(fd);
        const cached = this.emailLogCache.get(slot);
        if (cached && cached.file === latest.file && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          return cached.email;
        }
        const text = readFdTail(fd, stat.size);
        const match = /authenticated successfully as ([^\s,]+)/i.exec(text) ?? /email=([^\s,]+)/i.exec(text);
        const email = match?.[1]?.trim();
        this.emailLogCache.set(slot, { file: latest.file, mtimeMs: stat.mtimeMs, size: stat.size, ...(email ? { email } : {}) });
        return email || undefined;
      } finally {
        closeSync(fd);
      }
    } catch {
      return undefined;
    }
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

  /**
   * 当前是否处于「agy 需要登录」的后台探测暂停期（粘性，直到登录/凭据更新/force）。
   *
   * 实测（2026-11-12）：登录态失效时 `agy -p /usage` 会**直接拉起系统浏览器**打开
   * Google OAuth，然后干等 60s 授权。额度探测只该是只读后台动作，绝不能变成周期性
   * 弹登录页；因此一旦探测到 auth-required 就不再自动探测，直到：
   *   1) 用户在本应用里完成登录（onSuccess 清除）；
   *   2) 隔离槽自己的凭据文件比标记新（用户用 CLI 在应用外登录）；
   *   3) 用户显式刷新 / 点登录（force=true）。
   * 换成「固定冷却时长」会把弹窗变成定时任务（等得越久弹得越多次），故用粘性标记。
   */
  private authBlocked(slot: AntigravityAccountSlotId): boolean {
    return this.state.accounts[slot]?.authRequiredAt !== undefined;
  }

  /** 隔离槽的凭据文件是否比「需要登录」标记新（CLI 在应用外登录过）。 */
  private credentialsRefreshedSinceAuthRequired(slot: AntigravityAccountSlotId): boolean {
    const markedAt = this.state.accounts[slot]?.authRequiredAt;
    if (markedAt === undefined || slot === 1) return false;
    try {
      const token = join(this.options.rootDir, 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      // **精度对齐**：`mtimeMs` 带小数（同毫秒内也有亚毫秒位），而 `markedAt` 是
      // `Date.now()` 截断后的整数毫秒 —— 直接比大小会把「与标记同一毫秒写入的凭据」
      // 误判成「用户刚重新登录」，于是第一次自动探测就重开浏览器（正是本段要防的
      // 周期性弹窗）。先各自落到整毫秒再比：同毫秒视为未更新，真·更晚的文件照旧命中。
      return Math.floor(statSync(token).mtimeMs) > Math.floor(markedAt);
    } catch {
      return false;
    }
  }

  /** 记下「需要登录」：暂停后台探测（继续探测会反复弹 Google 登录页）。 */
  private markAuthRequired(slot: AntigravityAccountSlotId): void {
    this.state.accounts[slot] = { ...this.state.accounts[slot], authRequiredAt: this.now() };
    this.persist();
    log.warn('engine.antigravity', 'account requires sign-in; background /usage probes paused', { slot });
  }

  private clearAuthRequired(slot: AntigravityAccountSlotId): void {
    if (this.state.accounts[slot]?.authRequiredAt === undefined) return;
    const next = { ...this.state.accounts[slot] };
    delete next.authRequiredAt;
    this.assignAccountState(slot, next);
    this.persist();
  }

  /** 由预热等后台执行器上报登录失效：复用粘性暂停并刷新缓存视图，避免后续自动探测继续弹登录页。 */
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

  private readonly quotaListeners = new Set<(slot: AntigravityAccountSlotId, view: AntigravityAccountView) => void>();

  onQuotaUpdated(listener: (slot: AntigravityAccountSlotId, view: AntigravityAccountView) => void): () => void {
    this.quotaListeners.add(listener);
    return () => {
      this.quotaListeners.delete(listener);
    };
  }

  onSlotInvalidated(listener: (slot: AntigravityAccountSlotId, reason: 'removed' | 'logged-out') => void): () => void {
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
        log.warn('engine.antigravity', 'slot invalidation listener failed', { slot, reason, error: diagnostic(error) });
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

  /** 对话手动切号与运行前预检复用：既判模型已知失败/Pro 失格，也判缓存 `/usage` 已坐实缺对应通道或 Pro 通道。 */
  isSlotModelUnavailable(slot: AntigravityAccountSlotId, modelId: string): boolean {
    if (this.isModelKnownUnavailable(slot, modelId)) return true;
    if (!modelId) return false;
    const cached = this.views.get(slot)?.quota ?? this.quotaCache.get(slot);
    return antigravityQuotaLacksModelAccess(currentQuota(cached, this.now()), modelId);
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
        // 过期读数不参与选号/Pro 降级判定：降级为「未知」比拿旧额度当真更安全。
        return currentQuota(cached, this.now());
      },
      candidateCacheFreshAvailable: (slot, channel) => this.candidateCacheFreshAvailable(slot, channel),
      channelWindowMetrics: (quota, channel) => this.channelWindowMetrics(quota, channel),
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
    return view?.status ?? (configured ? 'unknown' : 'auth-required');
  }

  snapshot(): AntigravityAccountPoolSnapshot {
    const now = this.now();
    // CLI 不在（且没有显式路径）：已配置但还没查过额度的槽不得画成「查询中」——
    // `shouldQuery` 已不再为它发查询，那样会永久 loading。给可读的未安装原因。
    const cliMissing = antigravityCliMissing(this.options.cliPath);
    const cliMissingError = cliMissing ? antigravityCliMissingMessage(this.options.cliPath) : undefined;
    return {
      activeSlot: this.state.activeSlot,
      multiAccountSupported: this.credentialIsolated(2),
      accounts: this.managedSlots.map((slot) => {
        const persisted = this.state.accounts[slot];
        const configured = this.hasStoredCredentials(slot);
        const view = this.views.get(slot);
        const email = configured ? this.accountEmail(slot) : undefined;
        // 只投影仍在新鲜度内的读数：过期额度降级为「未知」，绝不画成当前额度。
        const quota = currentQuota(view?.quota, now);
        // 有账号但没有可投影的读数、且 CLI 不在：给可读的「未找到 agy」，而不是永久 pending 卡
        // （`shouldQuery` 已不再为它发查询，靠 view.status 永远等不到 ready）。
        // 未配置的隔离槽不受影响（保持 `auth-required`，登录入口才不会被这条错误顶掉）。
        const missingCliError = configured && quota === undefined ? cliMissingError : undefined;
        return {
          slot,
          isolated: slot !== 1,
          configured,
          ...(email ? { email } : {}),
          status: this.accountStatus(slot, configured, view, missingCliError),
          ...(quota ? { quota: { ...quota, windows: quota.windows.map((window) => ({ ...window })) } } : {}),
          ...(view?.error && !(slot > 1 && !configured && this.loggedOut.has(slot))
            ? { error: view.error }
            : missingCliError
              ? { error: missingCliError }
              : {}),
          ...(persisted?.cooldownUntil ? { cooldownUntil: persisted.cooldownUntil } : {}),
          ...(persisted?.cooldowns ? { cooldowns: { ...persisted.cooldowns } } : {}),
          ...((this.logins.get(slot)?.state ?? view?.login) ? { login: { ...(this.logins.get(slot)?.state ?? view?.login)! } } : {}),
        };
      }),
      queriedAt: this.queriedAt,
      refreshing: this.allInFlight !== undefined,
    };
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
    if (this.quotaCache.delete(slot) || this.clearSlotCooldownPins(slot)) this.flushQuotaCache();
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
    if (!this.credentialIsolated(slot)) throw new Error('当前 agy 使用系统共享凭据，备用槽不是已验证的独立账号，已阻止选择');
    if (!this.hasStoredCredentials(slot)) throw new Error('该账号槽尚未登录，请先完成登录再选择');
    if (this.restricted(slot)) throw new Error('该账号已受限（403 / ToS），请确认账号恢复并重新登录后再选择');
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
      const view: AntigravityAccountView = { slot, isolated: true, status: 'unverified', error: '当前 agy 使用系统共享凭据，此槽不是已验证的独立账号' };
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
        // 凭据文件变新 = 用户在应用外重新登录了：这一次必须真查，
        // 不能又被 30s 失败节流 / 旧缓存挡住。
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
    if (!fresh && cached && cached.status !== 'unknown' && this.now() - (this.lastAttemptAt.get(slot) ?? 0) < 30_000) return cached;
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
      const completeGeminiFree = antigravityRequiredQuotaWindows('gemini').every((win) =>
        quota.windows.some((item) => item.channel === 'gemini' && item.window === win),
      );
      if (antigravityQuotaHasProChannels(previousQuota) && antigravityQuotaLacksProChannels(quota) && completeGeminiFree) {
        this.proDowngraded.add(slot);
        log.warn('engine.antigravity', 'account Pro channels disappeared; Pro models unavailable', { slot });
      } else if (antigravityQuotaHasProChannels(quota)) {
        this.proDowngraded.delete(slot);
        const blocked = this.unavailableModels.get(slot);
        if (blocked) {
          for (const key of blocked) {
            if (antigravityModelRequiresPro(key)) blocked.delete(key);
          }
          if (blocked.size === 0) this.unavailableModels.delete(slot);
        }
      }
      if (this.reconcileCooldowns(slot, quota)) this.persist();
      // 只缓存额度比例/重置时刻：下次冷启动先画旧值，再由后台刷新覆盖。
      this.persistQuota(slot, {
        queriedAt: quota.queriedAt,
        windows: quota.windows.map((window) => ({ ...window })),
        ...(quota.argonInGemini ? { argonInGemini: true } : {}),
      });
      log.info('engine.antigravity', 'account quota checked', { slot, windows: quota.windows.length });
      for (const listener of this.quotaListeners) listener(slot, view);
      return view;
    } catch (error) {
      if (!current()) return { slot, isolated: slot !== 1, status: 'error', error: '额度查询已被更新请求取代' };
      const kind = classifyAntigravityAccountError(diagnostic(error));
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
      // 刷新失败沿用旧额度只为「不闪空」：读数已过 TTL 就降级为「额度未知」，
      // 否则一次失败就等于把这份旧额度冻结成永久的「当前额度」。
      const retainedQuota = currentQuota(previous?.quota, this.now());
      const view: AntigravityAccountView = {
        slot,
        isolated: slot !== 1,
        status: kind === 'restricted' || kind === 'auth-required' ? kind : 'error',
        ...(!unconfiguredIsolatedAuth ? { error: diagnostic(error) } : {}),
        ...(retainedQuota ? { quota: retainedQuota } : {}),
      };
      this.views.set(slot, view);
      return view;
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

  /** 账号池快照。`wait=false`（默认非强制）立即返回当前快照并在后台刷新；
   *  显式刷新（force=true）才等待整轮 `/usage` 查完。首屏因此不再被
   *  每个账号 6–8 秒的 CLI 查询串行阻塞。 */
  async queryAll(force = false, wait = force): Promise<AntigravityAccountPoolSnapshot> {
    // 非强制调用永远立即返回；已有后台任务时直接复用，不叠加查询。
    if (!force && this.allInFlight) return this.snapshot();
    // 自动刷新的地板：端上「refreshing 轮询」不能在收尾后立刻续命，
    // 否则就是一只永不停的 /usage 循环（见 AUTO_REFRESH_FLOOR_MS）。
    if (!force && this.lastAutoRefreshAt > 0 && this.now() - this.lastAutoRefreshAt < AUTO_REFRESH_FLOOR_MS) return this.snapshot();
    // 强制刷新若撞上在途任务，先等它收尾再开新一轮（避免取消/重启互相踩）。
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
    if (!state.cooldowns) return state.cooldownUntil ?? 0;
    const effective = this.effectiveAccountChannel(slot, channel);
    return Math.max(state.cooldowns[channel] ?? 0, state.cooldowns[effective] ?? 0);
  }

  private candidateCacheFreshAvailable(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): boolean {
    const view = this.views.get(slot);
    if (!view || view.status !== 'ready' || !view.quota) return false;
    if (this.now() - view.quota.queriedAt >= FAILOVER_READY_CACHE_MS) return false;
    const effective = antigravityEffectiveQuotaChannel(view.quota, channel);
    if (antigravityQuotaStatus(view.quota, effective) !== 'available') return false;
    const required = antigravityRequiredQuotaWindows(effective);
    return required.every((window) => {
      const item = view.quota!.windows.find((w) => w.channel === effective && w.window === window);
      return item !== undefined && item.remainingFraction >= FAILOVER_FAST_SWITCH_MIN_FRACTION;
    });
  }

  private reusableInFlight(slot: AntigravityAccountSlotId, fresh: boolean): Promise<AntigravityAccountView> | undefined {
    const pending = this.inFlight.get(slot);
    if (!pending) return undefined;
    const sameContext = pending.generation === this.generation && pending.credVersion === (this.credVersions.get(slot) ?? 0);
    return sameContext && (!fresh || pending.fresh) ? pending.promise : undefined;
  }

  private async refreshAll(force: boolean): Promise<void> {
    // 无凭据且从未初始化的槽直接跳过：force 也不为它 mkdir / spawn CLI，
    // 否则显式刷新会被空槽拖到截止。
    const slots = this.managedSlots.filter((slot) => this.shouldQuery(slot));
    if (slots.length === 0) return;
    // 先锁定启动瞬间已在途的兼容查询（如 findFailover 正在跑的 fresh 探测），避免串行排在后面的槽位在对方刚收尾后重复拉起第二次 `/usage`。
    const reused = new Map(slots.map((slot) => [slot, this.reusableInFlight(slot, force)] as const));
    let timedOut = false;
    const task = (async (): Promise<void> => {
      for (const slot of slots) {
        if (this.disposed || timedOut) return;
        await (reused.get(slot) ?? this.queryAccount(slot, force));
      }
    })();
    const deadlineMs = Math.max(MIN_REFRESH_ALL_DEADLINE_MS, slots.length * PER_BATCH_DEADLINE_MS);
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
      if (this.disposed || (reason !== 'model-unavailable' && this.loggedOut.has(current))) return { kind: 'unconfirmed' };
      const existing = this.failoverByKey.get(key);
      if (existing) {
        const cancelBefore = this.usageCancelVersion;
        const shared = await existing;
        // 若共享探测因其他会话取消而被中断，仍在等待的会话自己补一次实查，避免连坐误报。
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
      const gate = new Promise<void>((resolve) => { release = resolve; });
      this.failoverTail = gate;
      let task!: Promise<AntigravityFailoverResult>;
      task = (async (): Promise<AntigravityFailoverResult> => {
        try {
          await prior;
          if (this.disposed || (reason !== 'model-unavailable' && this.loggedOut.has(current))) return { kind: 'unconfirmed' };
          return await this.evaluateFailover(current, modelId, context);
        } finally {
          if (this.failoverByKey.get(key) === task) this.failoverByKey.delete(key);
          release();
        }
      })();
      this.failoverByKey.set(key, task);
      return await task;
    }
  }

  private evaluateFailover(
    current: AntigravityAccountSlotId,
    modelId: string,
    context?: AntigravityFailoverContext,
  ): Promise<AntigravityFailoverResult> {
    return evaluateAntigravityFailover(this.failoverHost(), current, modelId, context);
  }

  async login(slot: AntigravityAccountSlotId): Promise<AntigravityAccountPoolSnapshot> {
    if (this.disposed) throw new Error('账号池已关闭');
    if (!this.credentialIsolated(slot)) throw new Error('当前 agy 使用系统共享凭据，备用槽登录会覆盖默认账号，已阻止以避免串号');
    // 同一槽并发发起登录时复用同一个在途任务：只有第一个调用能走到 spawn，
    // 后到调用直接拿同一份登录视图，避免各起一个 CLI 抢写同一 HOME。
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
    // 换号登录时旧账号的额度缓存必须作废，避免新号首屏闪出上一号的数据。
    if (this.quotaCache.delete(slot) || this.clearSlotCooldownPins(slot)) this.flushQuotaCache();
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
          // 终态失败必须释放槽位：logins 条目残留会让 queryAccount 永久短路。
          if (state.status === 'error') this.logins.delete(slot);
          this.views.set(slot, { ...this.views.get(slot), slot, isolated: slot !== 1, status: this.views.get(slot)?.status ?? 'unknown', login: state });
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
            const nextState = { ...prevState };
            delete nextState.restrictedAt;
            delete nextState.cooldownUntil;
            delete nextState.cooldowns;
            delete nextState.loggedOutAt;
            this.assignAccountState(slot, nextState);
          }
          this.persist();
          this.bumpCredVersion(slot);
          await this.queryAccount(slot, true);
        },
      });
    } catch (error) {
      // 起不来登录进程（agy 不在、路径无效、.cmd 形态解析不出 JS 入口）：把刚置的
      // 「starting」收口成可读错误 —— 否则设置卡会一直转圈，且 `logins` 里没有条目可取消。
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
    // 先删凭据再改内存/台账：删除失败必须保留已登录状态，不能 UI 假装退出。
    rmSync(join(this.options.rootDir, 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), { force: true });
    this.queryVersions.set(slot, (this.queryVersions.get(slot) ?? 0) + 1);
    this.loggedOut.add(slot);
    this.clearSlotModelAvailability(slot);
    this.inFlight.delete(slot);
    this.emailLogCache.delete(slot);
    if (this.quotaCache.delete(slot) || this.clearSlotCooldownPins(slot)) this.flushQuotaCache();
    this.assignAccountState(slot, { loggedOutAt: this.now() });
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
export function antigravityAccountPool(options: { rootDir: string; cliPath?: string; isolatedCredentialsSupported?: boolean }): AntigravityAccountPool {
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
