import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  ANTIGRAVITY_ACCOUNT_SLOTS,
  isAntigravityAccountSlot,
  type AntigravityAccountPoolSnapshot,
  type AntigravityAccountQuotaView,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
  type AntigravityLoginView,
} from '@shared/antigravity';

import { log } from '../../log/logger';
import { withDeadline } from '../../util/async';
import { retainCorruptCopy, writeJsonAtomicSync } from '../../util/atomicFile';
import { antigravityAccountEnvironment, antigravityCredentialIsolated, type AntigravityAccountEnvironment } from './accountEnvironment';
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
import { antigravityDiagnostic as diagnostic, isRecord, num, str } from '../../engine/antigravity/antigravityProtocol';
import type {
  AntigravityCredentialProvider,
  AntigravityCredentialSpec,
  AntigravityFailoverResult,
  AntigravityQuotaClassifier,
  AntigravityRecoveryPoolPort,
} from './ports';

export type { AntigravityFailoverResult, AntigravityRecoveryPoolPort } from './ports';

interface AccountState {
  restrictedAt?: number;
  cooldownUntil?: number;
  cooldowns?: Partial<Record<AntigravityQuotaChannel, number>>;
  /** 最近一次「agy 需要登录」的时刻（落盘：重启也不该再弹一次登录页）。 */
  authRequiredAt?: number;
}

interface PoolState {
  version: 1;
  activeSlot: AntigravityAccountSlotId;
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

/** 恢复落盘额度：只接受结构完整的窗口（比例 0–1、已知通道/窗口）。 */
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
  return windows.length ? { queriedAt, windows } : undefined;
}

export class AntigravityAccountPool {
  private options: AntigravityAccountPoolOptions;
  private state: PoolState = initialState();
  private readonly views = new Map<AntigravityAccountSlotId, AntigravityAccountView>();
  private readonly inFlight = new Map<AntigravityAccountSlotId, Promise<AntigravityAccountView>>();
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
  private readonly emailLogCache = new Map<AntigravityAccountSlotId, EmailLogCacheEntry>();
  private allInFlight: Promise<void> | undefined;
  private failoverInFlight: Promise<AntigravityFailoverResult> | undefined;
  /** 最近一次自动（非 force）整轮刷新的开始时刻，见 AUTO_REFRESH_FLOOR_MS。 */
  private lastAutoRefreshAt = 0;

  constructor(options: AntigravityAccountPoolOptions) {
    this.options = options;
    this.load();
    this.loadQuotaCache();
    this.pruneUnconfiguredAccounts();
  }

  private pruneUnconfiguredAccounts(): void {
    for (const slot of ANTIGRAVITY_ACCOUNT_SLOTS) {
      if (this.hasStoredCredentials(slot)) continue;
      this.quotaCache.delete(slot);
      this.views.delete(slot);
      this.emailLogCache.delete(slot);
    }
    this.queriedAt = Math.max(0, ...[...this.quotaCache.values()].map((quota) => quota.queriedAt));
  }

  configure(options: { rootDir: string; cliPath?: string; isolatedCredentialsSupported?: boolean }): void {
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
    this.emailLogCache.clear();
    this.queriedAt = 0;
    this.lastAutoRefreshAt = 0;
    this.state = initialState();
    this.disposed = false;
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
    try {
      const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.accounts)) throw new Error('unsupported quota cache');
      for (const [key, value] of Object.entries(raw.accounts)) {
        const slot = Number(key);
        if (!isAntigravityAccountSlot(slot)) continue;
        const quota = restoreQuota(value);
        if (!quota) continue;
        this.quotaCache.set(slot, quota);
        this.views.set(slot, { slot, isolated: slot !== 1, status: 'unknown', quota });
        this.queriedAt = Math.max(this.queriedAt, quota.queriedAt);
        if (this.reconcileCooldowns(slot, quota)) stateDirty = true;
      }
      if (stateDirty) this.persist();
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
    const accounts: Record<string, AntigravityAccountQuotaView> = {};
    for (const [key, value] of this.quotaCache) accounts[String(key)] = value;
    try {
      mkdirSync(this.options.rootDir, { recursive: true, mode: 0o700 });
      writeJsonAtomicSync(this.quotaCacheFile(), { version: 1, accounts });
    } catch (error) {
      log.warn('engine.antigravity', 'quota cache write failed', { error: diagnostic(error) });
    }
  }

  private load(): void {
    const file = this.stateFile();
    if (!existsSync(file)) return;
    try {
      const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (!isRecord(raw) || raw.version !== 1 || !isAntigravityAccountSlot(raw.activeSlot) || !isRecord(raw.accounts)) throw new Error('unsupported account pool state');
      this.state.activeSlot = raw.activeSlot;
      if (!this.credentialIsolated(raw.activeSlot) || !this.hasStoredCredentials(raw.activeSlot)) this.state.activeSlot = 1;
      for (const [key, value] of Object.entries(raw.accounts)) {
        const slot = Number(key);
        if (!isAntigravityAccountSlot(slot) || !isRecord(value)) continue;
        const rawCooldowns = isRecord(value.cooldowns) ? value.cooldowns : {};
        const cooldowns: AccountState['cooldowns'] = {};
        for (const key of ['argon', 'gemini', 'thirdParty'] as const) {
          if (num(rawCooldowns[key]) !== undefined) cooldowns[key] = num(rawCooldowns[key]);
        }
        this.state.accounts[slot] = {
          ...(num(value.restrictedAt) !== undefined ? { restrictedAt: num(value.restrictedAt) } : {}),
          ...(num(value.cooldownUntil) !== undefined ? { cooldownUntil: num(value.cooldownUntil) } : {}),
          ...(num(value.authRequiredAt) !== undefined ? { authRequiredAt: num(value.authRequiredAt) } : {}),
          ...(Object.keys(cooldowns).length ? { cooldowns } : {}),
        };
      }
    } catch (error) {
      retainCorruptCopy(file);
      log.warn('engine.antigravity', 'account pool state ignored', { error: diagnostic(error) });
    }
  }

  private persist(): void {
    mkdirSync(this.options.rootDir, { recursive: true, mode: 0o700 });
    writeJsonAtomicSync(this.stateFile(), this.state);
  }

  private setCooldown(slot: AntigravityAccountSlotId, channel: AntigravityQuotaChannel, resetAt: number | undefined): void {
    if (channel === 'unknown') return;
    const current = this.state.accounts[slot] ?? {};
    const cooldowns = { ...current.cooldowns, [channel]: Math.max(current.cooldowns?.[channel] ?? 0, resetAt ?? this.now() + 5 * 60_000) };
    this.state.accounts[slot] = {
      ...current,
      cooldowns,
      cooldownUntil: Math.max(...Object.values(cooldowns)),
    };
    this.persist();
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
        if (until <= now || antigravityQuotaStatus(quota, channel) === 'available') {
          delete nextCooldowns[channel];
          changed = true;
          continue;
        }
        if (antigravityQuotaStatus(quota, channel) === 'exhausted') {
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
    if (next.restrictedAt === undefined && next.cooldownUntil === undefined && next.cooldowns === undefined && next.authRequiredAt === undefined) {
      delete this.state.accounts[slot];
    } else {
      this.state.accounts[slot] = next;
    }
    return true;
  }

  get activeSlot(): AntigravityAccountSlotId {
    return this.state.activeSlot;
  }

  account(slot: AntigravityAccountSlotId): AntigravityAccountEnvironment {
    return antigravityAccountEnvironment(slot, this.options);
  }

  private credentialIsolated(slot: AntigravityAccountSlotId): boolean {
    return antigravityCredentialIsolated(slot, this.options);
  }

  private hasStoredCredentials(slot: AntigravityAccountSlotId): boolean {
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
    return !this.loggedOut.has(slot) && (this.hasStoredCredentials(slot) || this.slotInitialized(slot));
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

  private restricted(slot: AntigravityAccountSlotId): boolean {
    const at = this.state.accounts[slot]?.restrictedAt;
    return at !== undefined && this.now() - at < 10 * 60_000;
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
    this.state.accounts[slot] = next;
    this.persist();
  }

  snapshot(): AntigravityAccountPoolSnapshot {
    return {
      activeSlot: this.state.activeSlot,
      multiAccountSupported: this.credentialIsolated(2),
      accounts: ANTIGRAVITY_ACCOUNT_SLOTS.map((slot) => {
        const persisted = this.state.accounts[slot];
        const configured = this.hasStoredCredentials(slot);
        const view = this.views.get(slot);
        const email = configured ? this.accountEmail(slot) : undefined;
        return {
          slot,
          isolated: slot !== 1,
          configured,
          ...(email ? { email } : {}),
          status: !this.credentialIsolated(slot) ? 'unverified' : this.loggedOut.has(slot) ? 'auth-required' : this.restricted(slot) ? 'restricted' : view?.status === 'restricted' ? 'unknown' : view?.status ?? (configured ? 'unknown' : 'auth-required'),
          ...(view?.quota ? { quota: { ...view.quota, windows: view.quota.windows.map((window) => ({ ...window })) } } : {}),
          ...(view?.error ? { error: view.error } : {}),
          ...(persisted?.cooldownUntil ? { cooldownUntil: persisted.cooldownUntil } : {}),
          ...(persisted?.cooldowns ? { cooldowns: { ...persisted.cooldowns } } : {}),
          ...((this.logins.get(slot)?.state ?? view?.login) ? { login: { ...(this.logins.get(slot)?.state ?? view?.login)! } } : {}),
        };
      }),
      queriedAt: this.queriedAt,
      refreshing: this.allInFlight !== undefined,
    };
  }

  setActiveSlot(slot: AntigravityAccountSlotId): AntigravityAccountPoolSnapshot {
    if (!this.credentialIsolated(slot)) throw new Error('当前 agy 使用系统共享凭据，备用槽不是已验证的独立账号，已阻止选择');
    if (!this.hasStoredCredentials(slot)) throw new Error('该账号槽尚未登录，请先完成登录再选择');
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
    // 已知需要登录：后台探测不 spawn（agy 会拉浏览器弹 OAuth 并等 60s）。
    // force（用户点刷新/登录）可立即绕过，以便登录后立刻恢复额度。
    let fresh = force;
    if (!fresh && this.authBlocked(slot)) {
      if (this.credentialsRefreshedSinceAuthRequired(slot)) {
        // 凭据文件变新 = 用户在应用外重新登录了：这一次必须真查，
        // 不能又被 30s 失败节流 / 旧缓存挡住。
        this.clearAuthRequired(slot);
        fresh = true;
      } else {
        const blocked: AntigravityAccountView = {
          slot,
          isolated: slot !== 1,
          status: 'auth-required',
          error: 'agy 需要重新登录（后台额度查询已暂停；完成登录或点刷新可立即重试）',
          ...(cached?.quota ? { quota: cached.quota } : {}),
        };
        this.views.set(slot, blocked);
        return blocked;
      }
    }
    if (!fresh && cached?.quota && this.now() - cached.quota.queriedAt < 60_000) return cached;
    if (!fresh && cached && cached.status !== 'unknown' && this.now() - (this.lastAttemptAt.get(slot) ?? 0) < 30_000) return cached;
    const pending = this.inFlight.get(slot);
    if (pending && !fresh) return pending;
    const version = (this.queryVersions.get(slot) ?? 0) + 1;
    this.queryVersions.set(slot, version);
    if (fresh && pending) await this.cancelSlotUsage(slot);
    this.lastAttemptAt.set(slot, this.now());
    const promise = this.fetchAccount(slot, version).finally(() => {
      if (this.inFlight.get(slot) === promise) {
        this.inFlight.delete(slot);
        this.usageChildren.delete(slot);
      }
    });
    this.inFlight.set(slot, promise);
    return promise;
  }

  private async fetchAccount(slot: AntigravityAccountSlotId, version: number): Promise<AntigravityAccountView> {
    const generation = this.generation;
    const current = (): boolean => generation === this.generation && version === this.queryVersions.get(slot);
    try {
      const quota = this.options.queryUsage
        ? await this.options.queryUsage(this.account(slot), this.options.cliPath)
        : await this.fetchUsage(slot);
      if (!current()) return { slot, isolated: slot !== 1, status: 'error', error: '额度查询已被更新请求取代' };
      const view: AntigravityAccountView = {
        slot,
        isolated: slot !== 1,
        status: this.restricted(slot) ? 'restricted' : 'ready',
        quota,
      };
      this.views.set(slot, view);
      this.queriedAt = this.now();
      this.clearAuthRequired(slot);
      if (this.reconcileCooldowns(slot, quota)) this.persist();
      // 只缓存额度比例/重置时刻：下次冷启动先画旧值，再由后台刷新覆盖。
      this.persistQuota(slot, { queriedAt: quota.queriedAt, windows: quota.windows.map((window) => ({ ...window })) });
      log.info('engine.antigravity', 'account quota checked', { slot, windows: quota.windows.length });
      return view;
    } catch (error) {
      if (!current()) return { slot, isolated: slot !== 1, status: 'error', error: '额度查询已被更新请求取代' };
      const kind = classifyAntigravityAccountError(diagnostic(error));
      if (kind === 'restricted') {
        this.state.accounts[slot] = { ...this.state.accounts[slot], restrictedAt: this.now() };
        log.warn('engine.antigravity', 'account restricted', { slot });
      }
      if (kind === 'auth-required') this.markAuthRequired(slot);
      const previous = this.views.get(slot);
      const view: AntigravityAccountView = {
        slot,
        isolated: slot !== 1,
        status: kind === 'restricted' ? 'restricted' : kind === 'auth-required' ? 'auth-required' : 'error',
        error: diagnostic(error),
        ...(previous?.quota ? { quota: previous.quota } : {}),
      };
      this.views.set(slot, view);
      if (kind === 'restricted') this.persist();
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

  private async refreshAll(force: boolean): Promise<void> {
    let timedOut = false;
    const task = (async () => {
      for (const slot of ANTIGRAVITY_ACCOUNT_SLOTS) {
        if (this.disposed || timedOut) break;
        // 无凭据且从未初始化的槽直接跳过：force 也不为它 mkdir / spawn CLI，
        // 否则显式刷新会被空槽拖到 45s 截止。
        if (!this.shouldQuery(slot)) continue;
        await this.queryAccount(slot, force);
      }
    })();
    try {
      await withDeadline(task, 45_000, () => {
        timedOut = true;
        for (const child of this.usageChildren.values()) void child.cancel();
        return new Error('账号额度查询整体超时');
      });
    } catch (error) {
      log.warn('engine.antigravity', 'account quota query deadline', { error: diagnostic(error) });
    }
  }

  async findFailover(current: AntigravityAccountSlotId, modelId: string): Promise<AntigravityFailoverResult> {
    if (this.loggedOut.has(current)) return { kind: 'unconfirmed' };
    if (this.failoverInFlight) return { kind: 'unconfirmed' };
    const task = this.evaluateFailover(current, modelId);
    this.failoverInFlight = task;
    try {
      return await task;
    } finally {
      if (this.failoverInFlight === task) this.failoverInFlight = undefined;
    }
  }

  private async evaluateFailover(current: AntigravityAccountSlotId, modelId: string): Promise<AntigravityFailoverResult> {
    if (this.disposed) return { kind: 'unconfirmed' };
    if (this.restricted(current)) return { kind: 'restricted' };
    const source = await this.queryAccount(current, true);
    if (source.status === 'restricted' || this.restricted(current)) return { kind: 'restricted' };
    // 只有本次查询成功（ready）才允许用额度判定 exhausted；失败时快照里可能
    // 还留着上一次的缓存额度，拿它切号会造成误判。
    if (source.status !== 'ready') return { kind: 'unconfirmed' };
    const channel = antigravityChannelForModel(modelId);
    if (antigravityQuotaStatus(source.quota, channel) !== 'exhausted') return { kind: 'unconfirmed' };
    const reset = source.quota && channel !== 'unknown' ? antigravityQuotaResetAt(source.quota, channel) : undefined;
    this.setCooldown(current, channel, reset);
    for (const slot of ANTIGRAVITY_ACCOUNT_SLOTS) {
      if (slot === current || this.loggedOut.has(slot)) continue;
      // 非隔离平台禁止把残留的备用槽 restrictedAt 当作熔断信号。
      if (!this.credentialIsolated(slot)) continue;
      if (this.disposed) return { kind: 'unconfirmed' };
      if (this.restricted(slot)) return { kind: 'restricted' };
      const cooldown = this.state.accounts[slot]?.cooldowns?.[channel] ?? (this.state.accounts[slot]?.cooldowns ? 0 : this.state.accounts[slot]?.cooldownUntil ?? 0);
      if (cooldown > this.now()) continue;
      const candidate = await this.queryAccount(slot, true);
      if (candidate.status === 'restricted') return { kind: 'restricted' };
      if (candidate.status !== 'ready') continue;
      if (antigravityQuotaStatus(candidate.quota, channel) === 'available') return { kind: 'switch', slot };
      if (antigravityQuotaStatus(candidate.quota, channel) === 'exhausted' && candidate.quota && channel !== 'unknown') {
        this.setCooldown(slot, channel, antigravityQuotaResetAt(candidate.quota, channel));
      }
    }
    return { kind: 'exhausted' };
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
    await this.cancelSlotUsage(slot);
    if (this.disposed) throw new Error('账号池已关闭');
    if (generation !== this.generation) throw new Error('账号池已重置，请重新发起登录');
    const account = this.account(slot);
    // 换号登录时旧账号的额度缓存必须作废，避免新号首屏闪出上一号的数据。
    if (this.quotaCache.delete(slot)) this.flushQuotaCache();
    this.views.set(slot, { slot, isolated: slot !== 1, status: 'unknown', login: { status: 'starting' } });
    const token = {};
    this.loginTokens.set(slot, token);
    const isCurrent = (): boolean => this.loginTokens.get(slot) === token;
    const process = startAntigravityLogin({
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
        this.views.set(slot, { slot, isolated: slot !== 1, status: 'unknown' });
        delete this.state.accounts[slot]?.restrictedAt;
        delete this.state.accounts[slot]?.cooldownUntil;
        delete this.state.accounts[slot]?.cooldowns;
        this.persist();
        await this.queryAccount(slot, true);
      },
    });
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
    await this.cancelSlotUsage(slot);
    // 先删凭据再改内存/台账：删除失败必须保留已登录状态，不能 UI 假装退出。
    rmSync(join(this.options.rootDir, 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), { force: true });
    this.queryVersions.set(slot, (this.queryVersions.get(slot) ?? 0) + 1);
    this.loggedOut.add(slot);
    this.inFlight.delete(slot);
    this.emailLogCache.delete(slot);
    if (this.quotaCache.delete(slot)) this.flushQuotaCache();
    delete this.state.accounts[slot];
    if (this.state.activeSlot === slot) this.state.activeSlot = 1;
    this.views.set(slot, { slot, isolated: true, status: 'auth-required' });
    this.persist();
    log.info('engine.antigravity', 'account logged out', { slot });
    return this.snapshot();
  }

  private async cancelSlotUsage(slot: AntigravityAccountSlotId): Promise<void> {
    await this.usageChildren.get(slot)?.cancel();
  }

  async cancelUsage(_slot: AntigravityAccountSlotId): Promise<void> {
    await Promise.allSettled([...this.usageChildren.values()].map((child) => child.cancel()));
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.generation++;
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
    findFailover: (slot, modelId) => pool().findFailover(slot, modelId),
    cancelUsage: (slot) => pool().cancelUsage(slot),
    markRestricted: (slot) => pool().markRestricted(slot),
  };
}

export function resolveAntigravitySessionAccount(options: {
  rootDir: string;
  cliPath?: string;
  slot?: AntigravityAccountSlotId;
}): { account: AntigravityCredentialSpec; quota: AntigravityQuotaClassifier } {
  const pool = antigravityAccountPool({ rootDir: options.rootDir, cliPath: options.cliPath });
  const provider = antigravityCredentialProvider(pool);
  const slot = options.slot ?? provider.activeSlot();
  const account = provider.credential(slot);
  if (!account.credentialIsolated) {
    throw new Error('当前 agy 使用系统共享凭据，备用槽不是已验证的独立账号，已阻止启动以避免串号');
  }
  return { account, quota: DEFAULT_ANTIGRAVITY_QUOTA_CLASSIFIER };
}
