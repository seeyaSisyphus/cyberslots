/**
 * accountPoolStore —— Antigravity 账号池的落盘状态、额度缓存、冷却对账与凭据/邮箱文件探针。
 * 从 accountPool.ts 抽出。
 */
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import {
  ANTIGRAVITY_DEFAULT_SLOTS,
  antigravityModelRequiresPro,
  antigravityQuotaHasProChannels,
  antigravityQuotaLacksProChannels,
  antigravityRequiredQuotaWindows,
  isAntigravityAccountSlot,
  type AntigravityAccountQuotaView,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
  type AntigravityQuotaChannel as KnownQuotaChannel,
} from '@shared/antigravity';

import { log } from '../../log/logger';
import { retainCorruptCopy, writeJsonAtomicSync } from '../../util/atomicFile';
import { antigravityDiagnostic as diagnostic, isRecord, num, str } from '../../engine/antigravity/antigravityProtocol';
import {
  antigravityQuotaResetAt,
  antigravityQuotaStatus,
  type AntigravityQuotaChannel,
} from './antigravityQuota';

export interface AccountState {
  restrictedAt?: number;
  cooldownUntil?: number;
  cooldowns?: Partial<Record<AntigravityQuotaChannel, number>>;
  /** 最近一次「agy 需要登录」的时刻（落盘：重启也不该再弹一次登录页）。 */
  authRequiredAt?: number;
  /** 用户显式退出登录或未配置凭据槽鉴权失败的时刻（落盘：重启后不复查已退出的隔离槽）。 */
  loggedOutAt?: number;
}

export interface PoolState {
  version: 1;
  activeSlot: AntigravityAccountSlotId;
  /** 动态账号槽位列表（与默认 `[1, 2, 3, 4]` 一致时省略落盘，保持旧格式兼容）。 */
  slots?: AntigravityAccountSlotId[];
  accounts: Partial<Record<AntigravityAccountSlotId, AccountState>>;
}

export interface DisagreedCooldownPin {
  until: number;
  minFraction: number;
  shortestResetAt?: number;
}

export interface EmailLogCacheEntry {
  file: string;
  mtimeMs: number;
  size: number;
  email?: string;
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
export const QUOTA_CLOCK_SKEW_MS = 5 * 60_000;

/** 邮箱兜底只读日志尾部：agy 日志会随会话增长，整读会在每次快照同步打满 I/O。 */
const EMAIL_LOG_TAIL_BYTES = 256 * 1024;

export function initialPoolState(): PoolState {
  return { version: 1, activeSlot: 1, accounts: {} };
}

export function isDefaultSlotList(slots: readonly AntigravityAccountSlotId[]): boolean {
  return (
    slots.length === ANTIGRAVITY_DEFAULT_SLOTS.length &&
    slots.every((slot, index) => slot === ANTIGRAVITY_DEFAULT_SLOTS[index])
  );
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
export function restoreQuota(value: unknown): AntigravityAccountQuotaView | undefined {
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

export function quotaIsCurrent(quota: AntigravityAccountQuotaView | undefined, now: number): boolean {
  if (!quota) return false;
  // 上界挡住「未来时间戳」：`now - queriedAt` 为负会永远判新鲜（NTP 回拨 / 拷贝了
  // 时钟超前的数据目录）。5 分钟足以容纳正常抖动。
  const age = now - quota.queriedAt;
  return age <= ANTIGRAVITY_QUOTA_CACHE_TTL_MS && age >= -QUOTA_CLOCK_SKEW_MS;
}

export function pinKey(slot: AntigravityAccountSlotId, channel: KnownQuotaChannel): string {
  return `${slot}:${channel}`;
}

export function clearSlotCooldownPins(
  disagreedCooldowns: Map<string, DisagreedCooldownPin>,
  slot: AntigravityAccountSlotId,
): boolean {
  let removed = false;
  for (const channel of ['argon', 'gemini', 'thirdParty'] as const) {
    if (disagreedCooldowns.delete(pinKey(slot, channel))) removed = true;
  }
  return removed;
}

export function channelWindowMetrics(
  quota: AntigravityAccountQuotaView,
  channel: KnownQuotaChannel,
): { minFraction: number; shortestResetAt?: number } | undefined {
  const required = antigravityRequiredQuotaWindows(channel);
  const matching = quota.windows.filter((item) => item.channel === channel && required.includes(item.window));
  if (matching.length < required.length) return undefined;
  const minFraction = Math.min(...matching.map((item) => item.remainingFraction));
  const resets = matching.map((item) => item.resetsAt).filter((value): value is number => value !== undefined);
  return {
    minFraction,
    ...(resets.length > 0 ? { shortestResetAt: Math.min(...resets) } : {}),
  };
}

export function isPinReleasedByRecovery(
  pin: DisagreedCooldownPin,
  quota: AntigravityAccountQuotaView,
  channel: KnownQuotaChannel,
): boolean {
  const metrics = channelWindowMetrics(quota, channel);
  if (!metrics) return false;
  if (pin.minFraction < 0.9 && metrics.minFraction >= 0.99) return true;
  if (
    pin.shortestResetAt !== undefined &&
    metrics.shortestResetAt !== undefined &&
    metrics.shortestResetAt > pin.until + 60_000
  ) {
    return true;
  }
  return false;
}

export function assignAccountState(
  state: PoolState,
  slot: AntigravityAccountSlotId,
  next: AccountState,
): void {
  if (
    next.restrictedAt === undefined &&
    next.cooldownUntil === undefined &&
    next.cooldowns === undefined &&
    next.authRequiredAt === undefined &&
    next.loggedOutAt === undefined
  ) {
    delete state.accounts[slot];
  } else {
    state.accounts[slot] = next;
  }
}

export function discoverDiskSlots(rootDir: string): AntigravityAccountSlotId[] {
  const dir = join(rootDir, 'accounts');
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

export function slotGeminiHome(rootDir: string, slot: AntigravityAccountSlotId): string {
  return slot === 1
    ? join(homedir(), '.gemini')
    : join(rootDir, 'accounts', `slot-${slot}`, 'home', '.gemini');
}

export function slotTokenPath(rootDir: string, slot: AntigravityAccountSlotId): string {
  return join(rootDir, 'accounts', `slot-${slot}`, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
}

export function hasSlotStoredCredentials(
  rootDir: string,
  slot: AntigravityAccountSlotId,
  credentialIsolated: boolean,
): boolean {
  if (slot === 1) return true;
  return credentialIsolated && existsSync(slotTokenPath(rootDir, slot));
}

export function isSlotInitialized(
  rootDir: string,
  slot: AntigravityAccountSlotId,
  credentialIsolated: boolean,
): boolean {
  if (slot === 1) return true;
  if (!credentialIsolated) return false;
  return existsSync(join(rootDir, 'accounts', `slot-${slot}`));
}

export function credentialsRefreshedSinceAuthRequired(
  rootDir: string,
  state: PoolState,
  slot: AntigravityAccountSlotId,
): boolean {
  const markedAt = state.accounts[slot]?.authRequiredAt;
  if (markedAt === undefined || slot === 1) return false;
  try {
    const token = slotTokenPath(rootDir, slot);
    // **精度对齐**：`mtimeMs` 带小数（同毫秒内也有亚毫秒位），而 `markedAt` 是
    // `Date.now()` 截断后的整数毫秒 —— 先各自落到整毫秒再比，防同毫秒误判。
    return Math.floor(statSync(token).mtimeMs) > Math.floor(markedAt);
  } catch {
    return false;
  }
}

export function readSlotAccountEmail(
  rootDir: string,
  slot: AntigravityAccountSlotId,
  emailLogCache: Map<AntigravityAccountSlotId, EmailLogCacheEntry>,
): string | undefined {
  const geminiHome = slotGeminiHome(rootDir, slot);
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
  return profileEmailFromLog(slot, join(geminiHome, 'antigravity-cli', 'log'), emailLogCache);
}

function profileEmailFromLog(
  slot: AntigravityAccountSlotId,
  logDir: string,
  emailLogCache: Map<AntigravityAccountSlotId, EmailLogCacheEntry>,
): string | undefined {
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
      const cached = emailLogCache.get(slot);
      if (cached && cached.file === latest.file && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.email;
      }
      const text = readFdTail(fd, stat.size);
      const match = /authenticated successfully as ([^\s,]+)/i.exec(text) ?? /email=([^\s,]+)/i.exec(text);
      const email = match?.[1]?.trim();
      emailLogCache.set(slot, {
        file: latest.file,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        ...(email ? { email } : {}),
      });
      return email || undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function persistPoolState(rootDir: string, state: PoolState): void {
  mkdirSync(rootDir, { recursive: true, mode: 0o700 });
  writeJsonAtomicSync(join(rootDir, 'accounts.json'), state);
}

export function loadPoolState(input: {
  rootDir: string;
  state: PoolState;
  loggedOut: Set<AntigravityAccountSlotId>;
  credentialIsolated: (slot: AntigravityAccountSlotId) => boolean;
  hasStoredCredentials: (slot: AntigravityAccountSlotId) => boolean;
  setManagedSlots: (slots: Iterable<AntigravityAccountSlotId>) => void;
}): void {
  const file = join(input.rootDir, 'accounts.json');
  let baseSlots: AntigravityAccountSlotId[] = [...ANTIGRAVITY_DEFAULT_SLOTS];
  if (existsSync(file)) {
    try {
      const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
      if (
        !isRecord(raw) ||
        raw.version !== 1 ||
        !isAntigravityAccountSlot(raw.activeSlot) ||
        !isRecord(raw.accounts)
      ) {
        throw new Error('unsupported account pool state');
      }
      if (Array.isArray(raw.slots)) {
        baseSlots = raw.slots.filter((item): item is AntigravityAccountSlotId => isAntigravityAccountSlot(item));
      }
      input.state.activeSlot = raw.activeSlot;
      if (!input.credentialIsolated(raw.activeSlot) || !input.hasStoredCredentials(raw.activeSlot)) {
        input.state.activeSlot = 1;
      }
      for (const [key, value] of Object.entries(raw.accounts)) {
        const slot = Number(key);
        if (!isAntigravityAccountSlot(slot) || !isRecord(value)) continue;
        const rawCooldowns = isRecord(value.cooldowns) ? value.cooldowns : {};
        const cooldowns: AccountState['cooldowns'] = {};
        for (const ch of ['argon', 'gemini', 'thirdParty'] as const) {
          if (num(rawCooldowns[ch]) !== undefined) cooldowns[ch] = num(rawCooldowns[ch]);
        }
        const loggedOutAt = num(value.loggedOutAt);
        const stillLoggedOut = loggedOutAt !== undefined && slot > 1 && !input.hasStoredCredentials(slot);
        if (stillLoggedOut) input.loggedOut.add(slot);
        assignAccountState(input.state, slot, {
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
  const accountKeys = Object.keys(input.state.accounts)
    .map((key) => Number(key))
    .filter((slot): slot is AntigravityAccountSlotId => isAntigravityAccountSlot(slot));
  input.setManagedSlots([
    ...baseSlots,
    input.state.activeSlot,
    ...accountKeys,
    ...discoverDiskSlots(input.rootDir),
  ]);
}

export function flushQuotaCache(input: {
  rootDir: string;
  quotaCache: Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>;
  disagreedCooldowns: Map<string, DisagreedCooldownPin>;
}): void {
  const accounts: Record<string, AntigravityAccountQuotaView> = {};
  for (const [key, value] of input.quotaCache) accounts[String(key)] = value;
  const pins: Record<string, DisagreedCooldownPin> = {};
  for (const [key, value] of input.disagreedCooldowns) pins[key] = value;
  try {
    mkdirSync(input.rootDir, { recursive: true, mode: 0o700 });
    writeJsonAtomicSync(join(input.rootDir, 'quota-cache.json'), {
      version: 1,
      accounts,
      ...(Object.keys(pins).length > 0 ? { pins } : {}),
    });
  } catch (error) {
    log.warn('engine.antigravity', 'quota cache write failed', { error: diagnostic(error) });
  }
}

export function reconcileSlotCooldowns(input: {
  state: PoolState;
  disagreedCooldowns: Map<string, DisagreedCooldownPin>;
  slot: AntigravityAccountSlotId;
  quota: AntigravityAccountQuotaView;
  now: number;
}): { changed: boolean; pinsDirty: boolean } {
  const current = input.state.accounts[input.slot];
  if (!current || (!current.cooldowns && current.cooldownUntil === undefined)) {
    return { changed: false, pinsDirty: false };
  }
  let changed = false;
  let pinsDirty = false;
  const next: AccountState = { ...current };

  if (current.cooldowns) {
    const nextCooldowns: Partial<Record<AntigravityQuotaChannel, number>> = { ...current.cooldowns };
    for (const channel of ['argon', 'gemini', 'thirdParty'] as const) {
      const until = nextCooldowns[channel];
      if (until === undefined) continue;
      const key = pinKey(input.slot, channel);
      const pin = input.disagreedCooldowns.get(key);
      const status = antigravityQuotaStatus(input.quota, channel);
      if (until <= input.now) {
        delete nextCooldowns[channel];
        if (pin && input.disagreedCooldowns.delete(key)) pinsDirty = true;
        changed = true;
        continue;
      }
      if (status === 'available') {
        if (pin && pin.until === until && !isPinReleasedByRecovery(pin, input.quota, channel)) {
          continue;
        }
        delete nextCooldowns[channel];
        if (pin && input.disagreedCooldowns.delete(key)) pinsDirty = true;
        changed = true;
        continue;
      }
      if (status === 'exhausted') {
        if (pin && input.disagreedCooldowns.delete(key)) pinsDirty = true;
        const resetAt = antigravityQuotaResetAt(input.quota, channel);
        if (resetAt !== undefined && until > resetAt) {
          if (resetAt <= input.now) delete nextCooldowns[channel];
          else nextCooldowns[channel] = resetAt;
          changed = true;
        }
      }
    }
    const remaining = Object.values(nextCooldowns).filter(
      (value): value is number => value !== undefined && value > input.now,
    );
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
    const statuses = (['argon', 'gemini', 'thirdParty'] as const).map((channel) =>
      antigravityQuotaStatus(input.quota, channel),
    );
    const allKnownAvailable =
      statuses.some((status) => status === 'available') && !statuses.some((status) => status === 'exhausted');
    if (next.cooldownUntil <= input.now || allKnownAvailable) {
      delete next.cooldownUntil;
      changed = true;
    }
  }

  if (!changed) return { changed: false, pinsDirty };
  assignAccountState(input.state, input.slot, next);
  return { changed: true, pinsDirty };
}

export function loadQuotaCache(input: {
  rootDir: string;
  now: number;
  state: PoolState;
  quotaCache: Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>;
  views: Map<AntigravityAccountSlotId, AntigravityAccountView>;
  disagreedCooldowns: Map<string, DisagreedCooldownPin>;
  getQueriedAt: () => number;
  setQueriedAt: (ts: number) => void;
  persist: () => void;
}): boolean {
  const file = join(input.rootDir, 'quota-cache.json');
  if (!existsSync(file)) return false;
  let stateDirty = false;
  let pinsDirty = false;
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.accounts)) {
      throw new Error('unsupported quota cache');
    }
    if (isRecord(raw.pins)) {
      for (const [key, value] of Object.entries(raw.pins)) {
        const [rawSlot, channel] = key.split(':');
        const slot = Number(rawSlot);
        if (
          !isAntigravityAccountSlot(slot) ||
          (channel !== 'argon' && channel !== 'gemini' && channel !== 'thirdParty') ||
          !isRecord(value)
        ) {
          pinsDirty = true;
          continue;
        }
        const until = num(value.until);
        const minFraction = num(value.minFraction);
        if (
          until === undefined ||
          minFraction === undefined ||
          until <= input.now ||
          input.state.accounts[slot]?.cooldowns?.[channel] !== until
        ) {
          pinsDirty = true;
          continue;
        }
        const shortestResetAt = num(value.shortestResetAt);
        input.disagreedCooldowns.set(key, {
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
      if (!quotaIsCurrent(quota, input.now)) {
        log.info('engine.antigravity', 'stale quota cache ignored', { slot, ageMs: input.now - quota.queriedAt });
        continue;
      }
      input.quotaCache.set(slot, quota);
      input.views.set(slot, { slot, isolated: slot !== 1, status: 'unknown', quota });
      input.setQueriedAt(Math.max(input.getQueriedAt(), quota.queriedAt));
      const res = reconcileSlotCooldowns({
        state: input.state,
        disagreedCooldowns: input.disagreedCooldowns,
        slot,
        quota,
        now: input.now,
      });
      if (res.changed) stateDirty = true;
      if (res.pinsDirty) pinsDirty = true;
    }
    if (stateDirty) input.persist();
    if (pinsDirty) {
      pinsDirty = false;
      flushQuotaCache({
        rootDir: input.rootDir,
        quotaCache: input.quotaCache,
        disagreedCooldowns: input.disagreedCooldowns,
      });
    }
  } catch (error) {
    retainCorruptCopy(file);
    log.warn('engine.antigravity', 'quota cache ignored', { error: diagnostic(error) });
  }
  return pinsDirty;
}

export function reconcileProDowngrade(input: {
  slot: AntigravityAccountSlotId;
  previousQuota: AntigravityAccountQuotaView | undefined;
  quota: AntigravityAccountQuotaView;
  proDowngraded: Set<AntigravityAccountSlotId>;
  unavailableModels: Map<AntigravityAccountSlotId, Set<string>>;
}): void {
  const completeGeminiFree = antigravityRequiredQuotaWindows('gemini').every((win) =>
    input.quota.windows.some((item) => item.channel === 'gemini' && item.window === win),
  );
  if (
    antigravityQuotaHasProChannels(input.previousQuota) &&
    antigravityQuotaLacksProChannels(input.quota) &&
    completeGeminiFree
  ) {
    input.proDowngraded.add(input.slot);
    log.warn('engine.antigravity', 'account Pro channels disappeared; Pro models unavailable', { slot: input.slot });
  } else if (antigravityQuotaHasProChannels(input.quota)) {
    input.proDowngraded.delete(input.slot);
    const blocked = input.unavailableModels.get(input.slot);
    if (blocked) {
      for (const key of blocked) {
        if (antigravityModelRequiresPro(key)) blocked.delete(key);
      }
      if (blocked.size === 0) input.unavailableModels.delete(input.slot);
    }
  }
}
