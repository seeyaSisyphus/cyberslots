import { existsSync, mkdirSync, readFileSync } from 'node:fs';

import {
  ANTIGRAVITY_QUOTA_CHANNELS,
  ANTIGRAVITY_QUOTA_CLOCK_SKEW_MS,
  antigravityEffectiveQuotaWindows,
  isAntigravityAccountSlot,
  type AntigravityAccountQuotaView,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
  type AntigravityQuotaChannel,
} from '@shared/antigravity';

import { log } from '../../log/logger';
import { retainCorruptCopy, writeJsonAtomicSync } from '../../util/atomicFile';
import { antigravityDiagnostic as diagnostic, isRecord, num } from '../../engine/antigravity/antigravityProtocol';
import {
  antigravityQuotaResetAt,
  antigravityQuotaStatus,
  type AntigravityQuotaChannel as CooldownQuotaChannel,
  type AntigravityUsageGroupMeta,
} from './antigravityQuota';

/**
 * 落盘/沿用的旧额度还能不能当「当前额度」用（投影百分比与倒计时、参与冷却对账、失败保底）。
 *
 * 只按 `queriedAt` 年龄判定，不逐窗看 `resetsAt`：逐窗丢弃会让「通道缺窗口」被
 * `antigravityQuotaLacksChannel` 误读成账号根本没有该通道。
 * TTL = 30 分钟（6 轮自动刷新地板），而超过 24 小时的陈旧读数绝不复用
 * （2026-11-12 事故：未装 agy 的机器把 5 天前的 5h 窗 100% 当成实时额度）。
 */
export const ANTIGRAVITY_QUOTA_CACHE_TTL_MS = 30 * 60_000;

/** 后台主动刷新期间（`refreshing=true`）用于 Stale-While-Revalidate 先显旧值的最大年龄上限（24 小时）。 */
export const ANTIGRAVITY_QUOTA_STALE_MAX_MS = 24 * 3_600_000;

export interface DisagreedCooldownPin {
  until: number;
  minFraction: number;
  shortestResetAt?: number;
}

function quotaAgeInRange(quota: AntigravityAccountQuotaView | undefined, now: number, maxAgeMs: number): boolean {
  if (!quota) return false;
  // 上界挡住「未来时间戳」：`now - queriedAt` 为负会永远判新鲜（NTP 回拨 / 拷贝了
  // 时钟超前的数据目录）。5 分钟足以容纳正常抖动。
  const age = now - quota.queriedAt;
  return age <= maxAgeMs && age >= -ANTIGRAVITY_QUOTA_CLOCK_SKEW_MS;
}

export function quotaIsCurrent(quota: AntigravityAccountQuotaView | undefined, now: number): boolean {
  return quotaAgeInRange(quota, now, ANTIGRAVITY_QUOTA_CACHE_TTL_MS);
}

export function quotaIsStaleDisplayable(quota: AntigravityAccountQuotaView | undefined, now: number): boolean {
  return quotaAgeInRange(quota, now, ANTIGRAVITY_QUOTA_STALE_MAX_MS);
}

export function currentQuota(
  quota: AntigravityAccountQuotaView | undefined,
  now: number,
): AntigravityAccountQuotaView | undefined {
  return quota && quotaIsCurrent(quota, now) ? quota : undefined;
}

/** 恢复落盘额度：只接受结构完整的窗口（比例 0–1、已知通道/窗口）。
 *  新鲜度（`queriedAt` 年龄）由 `loadQuotaCacheFromFile` 按 TTL 另判 —— 结构合法不等于「还是当前额度」。 */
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
    if (channel !== 'gemini' && channel !== 'thirdParty') continue;
    if (window !== '5h' && window !== 'weekly') continue;
    if (remainingFraction === undefined || remainingFraction < 0 || remainingFraction > 1) continue;
    const resetsAt = num(item.resetsAt);
    windows.push({ channel, window, remainingFraction, ...(resetsAt !== undefined ? { resetsAt } : {}) });
  }
  if (windows.length === 0) return undefined;
  return { queriedAt, windows };
}

function restoreUsageMeta(value: unknown): AntigravityUsageGroupMeta | undefined {
  if (!isRecord(value) || typeof value.signature !== 'string' || !value.signature.trim()) return undefined;
  const rawCounts = isRecord(value.groupModelCounts) ? value.groupModelCounts : {};
  const groupModelCounts: Partial<Record<AntigravityQuotaChannel, number>> = {};
  for (const ch of ANTIGRAVITY_QUOTA_CHANNELS) {
    const count = num(rawCounts[ch]);
    if (count !== undefined && Number.isInteger(count) && count > 0) groupModelCounts[ch] = count;
  }
  const rawModels = isRecord(value.groupModels) ? value.groupModels : undefined;
  const groupModels: Partial<Record<AntigravityQuotaChannel, string[]>> = {};
  if (rawModels) {
    for (const ch of ANTIGRAVITY_QUOTA_CHANNELS) {
      const list = rawModels[ch];
      if (!Array.isArray(list)) continue;
      const clean = list.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
      if (clean.length > 0) groupModels[ch] = clean;
    }
  }
  return {
    groupModelCounts,
    ...(Object.keys(groupModels).length > 0 ? { groupModels } : {}),
    signature: value.signature,
  };
}

export interface LoadedQuotaCache {
  current: Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>;
  stale: Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>;
  pins: Map<string, DisagreedCooldownPin>;
  usageMeta: Map<AntigravityAccountSlotId, AntigravityUsageGroupMeta>;
  pinsDirty: boolean;
}

/** 读取 `quota-cache.json` 并按新鲜度分流为 current（<=30m）、stale（<=24h 占位池）、冷却钉子与 `/usage` 模型分组元数据。 */
export function loadQuotaCacheFromFile(
  file: string,
  now: number,
  expectedCooldownUntil: (slot: AntigravityAccountSlotId, channel: AntigravityQuotaChannel) => number | undefined,
): LoadedQuotaCache | undefined {
  if (!existsSync(file)) return undefined;
  const current = new Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>();
  const stale = new Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>();
  const pins = new Map<string, DisagreedCooldownPin>();
  const usageMeta = new Map<AntigravityAccountSlotId, AntigravityUsageGroupMeta>();
  let pinsDirty = false;
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.accounts)) throw new Error('unsupported quota cache');
    if (isRecord(raw.pins)) {
      for (const [key, value] of Object.entries(raw.pins)) {
        const [rawSlot, channel] = key.split(':');
        const slot = Number(rawSlot);
        if (!isAntigravityAccountSlot(slot) || (channel !== 'gemini' && channel !== 'thirdParty') || !isRecord(value)) {
          pinsDirty = true;
          continue;
        }
        const until = num(value.until);
        const minFraction = num(value.minFraction);
        if (until === undefined || minFraction === undefined || until <= now || expectedCooldownUntil(slot, channel) !== until) {
          pinsDirty = true;
          continue;
        }
        const shortestResetAt = num(value.shortestResetAt);
        pins.set(key, {
          until,
          minFraction,
          ...(shortestResetAt !== undefined ? { shortestResetAt } : {}),
        });
      }
    }
    if (isRecord(raw.usageMeta)) {
      for (const [key, value] of Object.entries(raw.usageMeta)) {
        const slot = Number(key);
        if (!isAntigravityAccountSlot(slot)) continue;
        const meta = restoreUsageMeta(value);
        if (meta) usageMeta.set(slot, meta);
      }
    }
    for (const [key, value] of Object.entries(raw.accounts)) {
      const slot = Number(key);
      if (!isAntigravityAccountSlot(slot)) continue;
      const quota = restoreQuota(value);
      if (!quota) continue;
      if (quotaIsCurrent(quota, now)) {
        current.set(slot, quota);
      } else if (quotaIsStaleDisplayable(quota, now)) {
        stale.set(slot, quota);
      } else {
        log.info('engine.antigravity', 'stale quota cache ignored', { slot, ageMs: now - quota.queriedAt });
      }
    }
    return { current, stale, pins, usageMeta, pinsDirty };
  } catch (error) {
    retainCorruptCopy(file);
    log.warn('engine.antigravity', 'quota cache ignored', { error: diagnostic(error) });
    return undefined;
  }
}

export function writeQuotaCacheFile(
  file: string,
  rootDir: string,
  quotaCache: ReadonlyMap<AntigravityAccountSlotId, AntigravityAccountQuotaView>,
  disagreedCooldowns: ReadonlyMap<string, DisagreedCooldownPin>,
  usageMetaMap?: ReadonlyMap<AntigravityAccountSlotId, AntigravityUsageGroupMeta>,
): void {
  const accounts: Record<string, AntigravityAccountQuotaView> = {};
  for (const [key, value] of quotaCache) accounts[String(key)] = value;
  const pins: Record<string, DisagreedCooldownPin> = {};
  for (const [key, value] of disagreedCooldowns) pins[key] = value;
  const usageMeta: Record<string, AntigravityUsageGroupMeta> = {};
  if (usageMetaMap) {
    for (const [key, value] of usageMetaMap) {
      usageMeta[String(key)] = {
        groupModelCounts: { ...value.groupModelCounts },
        ...(value.groupModels
          ? {
              groupModels: Object.fromEntries(
                Object.entries(value.groupModels).map(([ch, list]) => [ch, [...(list ?? [])]]),
              ),
            }
          : {}),
        signature: value.signature,
      };
    }
  }
  try {
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    writeJsonAtomicSync(file, {
      version: 1,
      accounts,
      ...(Object.keys(pins).length > 0 ? { pins } : {}),
      ...(Object.keys(usageMeta).length > 0 ? { usageMeta } : {}),
    });
  } catch (error) {
    log.warn('engine.antigravity', 'quota cache write failed', { error: diagnostic(error) });
  }
}

/** 计算快照阶段应投影给渲染层的账号额度（`quota` 仅放 ≤30m 实时权威值；超出但 ≤24h 的参考读数放入 `staleQuota`，永不污染自动容灾与切换门禁）。 */
export function resolveSnapshotQuotas(params: {
  view: AntigravityAccountView | undefined;
  cachedQuota: AntigravityAccountQuotaView | undefined;
  staleQuota: AntigravityAccountQuotaView | undefined;
  now: number;
  cliMissing: boolean;
  configured: boolean;
  loggedOut: boolean;
  restricted: boolean;
  loggingIn: boolean;
  authBlocked: boolean;
}): { quota?: AntigravityAccountQuotaView; staleQuota?: AntigravityAccountQuotaView } {
  const freshQuota = currentQuota(params.view?.quota, params.now);
  if (freshQuota) return { quota: freshQuota };
  if (
    params.cliMissing ||
    !params.configured ||
    params.loggedOut ||
    params.restricted ||
    params.loggingIn ||
    params.authBlocked
  ) {
    return {};
  }
  if (
    params.view !== undefined &&
    params.view.status !== 'unknown' &&
    params.view.status !== 'ready' &&
    params.view.status !== 'error'
  ) {
    return {};
  }
  const candidate = [params.view?.quota, params.cachedQuota, params.staleQuota].find((q) =>
    quotaIsStaleDisplayable(q, params.now),
  );
  return candidate ? { staleQuota: candidate } : {};
}

/** 落盘时合并 24h 内参考缓存与实时缓存（同槽以 `quotaCache` 优先），防止单槽刷新或清钉子抹掉其余槽的磁盘参考额度。 */
export function mergeQuotaCacheForFlush(
  quotaCache: ReadonlyMap<AntigravityAccountSlotId, AntigravityAccountQuotaView>,
  staleQuotaCache: ReadonlyMap<AntigravityAccountSlotId, AntigravityAccountQuotaView>,
  now: number,
): Map<AntigravityAccountSlotId, AntigravityAccountQuotaView> {
  const merged = new Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>();
  for (const [slot, quota] of staleQuotaCache) {
    if (quotaIsStaleDisplayable(quota, now)) merged.set(slot, quota);
  }
  for (const [slot, quota] of quotaCache) {
    merged.set(slot, quota);
  }
  return merged;
}

/**
 * Scheme B 智能探测 TTL 与防抖阈值：
 * 1. 未动用/未到重置窗口的干净槽保留 30 分钟长缓存，避免打开 UI/轮询时反复拉起多账号 `agy -p /usage` 触发风控；
 * 2. 实际跑过对话/预热/429 冷却（dirty）或时间窗刚跨越 resetsAt 的槽位，仅受 60 秒防突发地板约束；
 * 3. 单槽直查（`queryAccount(slot, false)`，供 failover 等路径）保留 5 分钟默认缓存。
 */
export const CLEAN_AUTO_FRESH_MS = ANTIGRAVITY_QUOTA_CACHE_TTL_MS;
export const DIRTY_RETRY_MIN_MS = 60_000;
export const QUOTA_AUTO_FRESH_MS = 5 * 60_000;
export const FAILURE_RETRY_THROTTLE_MS = 30_000;

export function channelWindowMetrics(
  quota: AntigravityAccountQuotaView,
  channel: AntigravityQuotaChannel,
): { minFraction: number; shortestResetAt?: number } | undefined {
  const required = antigravityEffectiveQuotaWindows(quota, channel);
  const matching = quota.windows.filter((item) => item.channel === channel && required.includes(item.window));
  if (matching.length < required.length) return undefined;
  const minFraction = Math.min(...matching.map((item) => item.remainingFraction));
  const resets = matching.map((item) => item.resetsAt).filter((value): value is number => value !== undefined);
  return {
    minFraction,
    ...(resets.length > 0 ? { shortestResetAt: Math.min(...resets) } : {}),
  };
}

function isPinReleasedByRecovery(
  pin: DisagreedCooldownPin,
  quota: AntigravityAccountQuotaView,
  channel: AntigravityQuotaChannel,
): boolean {
  const metrics = channelWindowMetrics(quota, channel);
  if (!metrics) return false;
  if (pin.minFraction < 0.9 && metrics.minFraction >= 0.99) return true;
  if (pin.shortestResetAt !== undefined && metrics.shortestResetAt !== undefined && metrics.shortestResetAt > pin.until + 60_000) {
    return true;
  }
  return false;
}

export interface CooldownStateFields {
  cooldownUntil?: number;
  cooldowns?: Partial<Record<CooldownQuotaChannel, number>>;
}

/** 按已知额度清除「已恢复可用」或「旧版误将 weekly 重置写成冷却」的陈旧冷却记录。 */
export function reconcileSlotCooldowns<T extends CooldownStateFields>(params: {
  slot: AntigravityAccountSlotId;
  state: T | undefined;
  quota: AntigravityAccountQuotaView;
  disagreedCooldowns: Map<string, DisagreedCooldownPin>;
  now: number;
}): { next: T; changed: boolean; pinsDirty: boolean } | undefined {
  const current = params.state;
  if (!current || (!current.cooldowns && current.cooldownUntil === undefined)) return undefined;
  let changed = false;
  let pinsDirty = false;
  const next: T = { ...current };

  if (current.cooldowns) {
    const nextCooldowns: Partial<Record<CooldownQuotaChannel, number>> = { ...current.cooldowns };
    for (const channel of ANTIGRAVITY_QUOTA_CHANNELS) {
      const until = nextCooldowns[channel];
      if (until === undefined) continue;
      const key = `${params.slot}:${channel}`;
      const pin = params.disagreedCooldowns.get(key);
      const status = antigravityQuotaStatus(params.quota, channel);
      if (until <= params.now) {
        delete nextCooldowns[channel];
        if (pin && params.disagreedCooldowns.delete(key)) pinsDirty = true;
        changed = true;
        continue;
      }
      if (status === 'available') {
        if (pin && pin.until === until && !isPinReleasedByRecovery(pin, params.quota, channel)) {
          continue;
        }
        delete nextCooldowns[channel];
        if (pin && params.disagreedCooldowns.delete(key)) pinsDirty = true;
        changed = true;
        continue;
      }
      if (status === 'exhausted') {
        if (pin && params.disagreedCooldowns.delete(key)) pinsDirty = true;
        const resetAt = antigravityQuotaResetAt(params.quota, channel);
        if (resetAt !== undefined && until > resetAt) {
          if (resetAt <= params.now) delete nextCooldowns[channel];
          else nextCooldowns[channel] = resetAt;
          changed = true;
        }
      }
    }
    const remaining = Object.values(nextCooldowns).filter((value): value is number => value !== undefined && value > params.now);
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
    const statuses = ANTIGRAVITY_QUOTA_CHANNELS.map((channel) => antigravityQuotaStatus(params.quota, channel));
    const allKnownAvailable = statuses.some((status) => status === 'available') && !statuses.some((status) => status === 'exhausted');
    if (next.cooldownUntil <= params.now || allKnownAvailable) {
      delete next.cooldownUntil;
      changed = true;
    }
  }

  return { next, changed, pinsDirty };
}

export function windowCrossedReset(quota: AntigravityAccountQuotaView | undefined, now: number): boolean {
  if (!quota) return false;
  return quota.windows.some(
    (w) => w.remainingFraction < 0.999 && w.resetsAt !== undefined && w.resetsAt > quota.queriedAt && w.resetsAt <= now,
  );
}

/** 仅当目标通道下所有低于阈值的必填窗口都已跨过各自重置时刻时才返回 true；任一低余量窗口未重置均继续拦截快切。 */
export function channelLowWindowsAllReset(
  quota: AntigravityAccountQuotaView | undefined,
  channel: AntigravityQuotaChannel | 'unknown',
  minFraction: number,
  now: number,
): boolean {
  if (!quota || channel === 'unknown') return false;
  const required = antigravityEffectiveQuotaWindows(quota, channel);
  const matching = quota.windows.filter((w) => w.channel === channel && required.includes(w.window));
  if (matching.length < required.length) return false;
  const low = matching.filter((w) => w.remainingFraction < minFraction);
  if (low.length === 0) return false;
  return low.every((w) => w.resetsAt !== undefined && w.resetsAt > quota.queriedAt && w.resetsAt <= now);
}

export function ageWithin(
  ts: number,
  now: number,
  windowMs: number,
  maxSkewMs = ANTIGRAVITY_QUOTA_CLOCK_SKEW_MS,
): boolean {
  const age = now - ts;
  return age >= -maxSkewMs && age < windowMs;
}

export function selectCachedAutoView(params: {
  cached: AntigravityAccountView | undefined;
  lastAttempt: number;
  dirty: boolean;
  now: number;
}): AntigravityAccountView | undefined {
  const { cached, lastAttempt, dirty, now } = params;
  if (cached?.quota) {
    const dirtyOrReset = dirty || windowCrossedReset(cached.quota, now);
    if (!dirtyOrReset) {
      if (ageWithin(cached.quota.queriedAt, now, QUOTA_AUTO_FRESH_MS)) return cached;
    } else if (ageWithin(Math.max(lastAttempt, cached.quota.queriedAt), now, DIRTY_RETRY_MIN_MS)) {
      return cached;
    }
  }
  if (cached && cached.status !== 'unknown' && ageWithin(lastAttempt, now, FAILURE_RETRY_THROTTLE_MS)) return cached;
  return undefined;
}

export function shouldAutoQuerySlot(params: {
  shouldQuery: boolean;
  loggingIn: boolean;
  inFlight: boolean;
  authBlocked: boolean;
  credentialsRefreshed: boolean;
  cached: AntigravityAccountView | undefined;
  fallbackQuota: AntigravityAccountQuotaView | undefined;
  lastAttempt: number;
  dirty: boolean;
  now: number;
}): boolean {
  if (!params.shouldQuery || params.loggingIn) return false;
  if (params.inFlight) return true;
  if (params.authBlocked) return params.credentialsRefreshed;
  const quota = params.cached?.quota ?? params.fallbackQuota;
  if (quota && ageWithin(quota.queriedAt, params.now, CLEAN_AUTO_FRESH_MS)) {
    if (!params.dirty && !windowCrossedReset(quota, params.now)) return false;
    return !ageWithin(Math.max(params.lastAttempt, quota.queriedAt), params.now, DIRTY_RETRY_MIN_MS);
  }
  if (params.cached && params.cached.status !== 'unknown' && ageWithin(params.lastAttempt, params.now, FAILURE_RETRY_THROTTLE_MS)) return false;
  return true;
}

export function sortProbeSlotsByPriority(params: {
  slots: readonly AntigravityAccountSlotId[];
  prioritySlot: AntigravityAccountSlotId;
  isCoolingDown: (slot: AntigravityAccountSlotId) => boolean;
  isDirtyOrReset: (slot: AntigravityAccountSlotId) => boolean;
}): AntigravityAccountSlotId[] {
  const groupRank = (slot: AntigravityAccountSlotId): number => {
    if (slot === params.prioritySlot) return 0;
    return params.isCoolingDown(slot) ? 2 : 1;
  };
  return [...params.slots].sort((a, b) => {
    const groupDiff = groupRank(a) - groupRank(b);
    if (groupDiff !== 0) return groupDiff;
    const dirtyDiff = (params.isDirtyOrReset(a) ? 0 : 1) - (params.isDirtyOrReset(b) ? 0 : 1);
    if (dirtyDiff !== 0) return dirtyDiff;
    return a - b;
  });
}
