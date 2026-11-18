import { existsSync, mkdirSync, readFileSync } from 'node:fs';

import {
  antigravityQuotaMergesArgonIntoGemini,
  isAntigravityAccountSlot,
  type AntigravityAccountQuotaView,
  type AntigravityAccountSlotId,
  type AntigravityAccountView,
  type AntigravityQuotaChannel,
} from '@shared/antigravity';

import { log } from '../../log/logger';
import { retainCorruptCopy, writeJsonAtomicSync } from '../../util/atomicFile';
import { antigravityDiagnostic as diagnostic, isRecord, num } from '../../engine/antigravity/antigravityProtocol';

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

/** `queriedAt` 允许领先本机时钟的容差（超过即视为不可信、不投影）。 */
const QUOTA_CLOCK_SKEW_MS = 5 * 60_000;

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
  return age <= maxAgeMs && age >= -QUOTA_CLOCK_SKEW_MS;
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

export interface LoadedQuotaCache {
  current: Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>;
  stale: Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>;
  pins: Map<string, DisagreedCooldownPin>;
  pinsDirty: boolean;
}

/** 读取 `quota-cache.json` 并按新鲜度分流为 current（<=30m）、stale（<=24h 占位池）与冷却钉子。 */
export function loadQuotaCacheFromFile(
  file: string,
  now: number,
  expectedCooldownUntil: (slot: AntigravityAccountSlotId, channel: AntigravityQuotaChannel) => number | undefined,
): LoadedQuotaCache | undefined {
  if (!existsSync(file)) return undefined;
  const current = new Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>();
  const stale = new Map<AntigravityAccountSlotId, AntigravityAccountQuotaView>();
  const pins = new Map<string, DisagreedCooldownPin>();
  let pinsDirty = false;
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isRecord(raw) || raw.version !== 1 || !isRecord(raw.accounts)) throw new Error('unsupported quota cache');
    if (isRecord(raw.pins)) {
      for (const [key, value] of Object.entries(raw.pins)) {
        const [rawSlot, channel] = key.split(':');
        const slot = Number(rawSlot);
        if (!isAntigravityAccountSlot(slot) || (channel !== 'argon' && channel !== 'gemini' && channel !== 'thirdParty') || !isRecord(value)) {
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
    return { current, stale, pins, pinsDirty };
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
): void {
  const accounts: Record<string, AntigravityAccountQuotaView> = {};
  for (const [key, value] of quotaCache) accounts[String(key)] = value;
  const pins: Record<string, DisagreedCooldownPin> = {};
  for (const [key, value] of disagreedCooldowns) pins[key] = value;
  try {
    mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    writeJsonAtomicSync(file, {
      version: 1,
      accounts,
      ...(Object.keys(pins).length > 0 ? { pins } : {}),
    });
  } catch (error) {
    log.warn('engine.antigravity', 'quota cache write failed', { error: diagnostic(error) });
  }
}

/** 计算快照阶段应投影给渲染层的账号额度（新鲜读数优先，后台主动刷新期间对健康槽允许 24h 内旧值先行占位）。 */
export function resolveSnapshotQuota(params: {
  view: AntigravityAccountView | undefined;
  cachedQuota: AntigravityAccountQuotaView | undefined;
  staleQuota: AntigravityAccountQuotaView | undefined;
  now: number;
  refreshing: boolean;
  cliMissing: boolean;
  configured: boolean;
  loggedOut: boolean;
  restricted: boolean;
  loggingIn: boolean;
  authBlocked: boolean;
}): AntigravityAccountQuotaView | undefined {
  const freshQuota = currentQuota(params.view?.quota, params.now);
  if (freshQuota) return freshQuota;
  if (
    !params.refreshing ||
    params.cliMissing ||
    !params.configured ||
    params.loggedOut ||
    params.restricted ||
    params.loggingIn ||
    params.authBlocked
  ) {
    return undefined;
  }
  if (params.view !== undefined && params.view.status !== 'unknown' && params.view.status !== 'ready') {
    return undefined;
  }
  const candidate = params.view?.quota ?? params.cachedQuota ?? params.staleQuota;
  return quotaIsStaleDisplayable(candidate, params.now) ? candidate : undefined;
}
