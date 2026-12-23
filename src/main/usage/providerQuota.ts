/**
 * providerQuota — 供应商套餐余量/余额查询（对照 cc-switch 的接口口径）：
 * - Kimi For Coding：GET api.kimi.com/coding/v1/usages（5小时窗 + 按 usages 下发的周/月窗）
 * - MiniMax Coding Plan：GET api.minimax{i.com,io}/v1/api/openplatform/coding_plan/remains
 * - DeepSeek：GET api.deepseek.com/user/balance（无 token plan，查余额）
 *
 * apiKey 从 kimi config.toml、codex env_key 环境变量、omp models.yml、
 * opencode json/jsonc 本地配置只读探测；再从 dsh 凭据链补充 DeepSeek key
 * （环境 > .credentials.yaml > 主目录 .env）。命令型/文件型间接凭据不展开，
 * 全程只在主进程使用，从不跨进 renderer。
 * 结果带 5 分钟 TTL 缓存 + in-flight 去重（force 跳过缓存）。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as tomlParse } from 'smol-toml';

import type { ProviderQuotaInfo, QuotaProviderId, QuotaTierInfo } from '@shared/types';
import { codexHomeDir, kimiHomeDir } from '../config/engineConfigs';
import { dshHome } from '../engine/dsh/resolveDsh';
import { ompSessionStorage } from '../engine/ompShared/ompHome';
import { resolveOpencodeConfigPath } from '../engine/opencode/resolveOpencode';
import { L } from '../i18n';
import { log } from '../log/logger';
import { detectDshDeepseekKey } from './dshCredential';
import { detectOmpCredentials, detectOpencodeCredentials } from './engineConfigCredentials';

type Json = Record<string, unknown>;

interface DetectedKey {
  key: string;
  /** minimax 国际站（api.minimax.io）。 */
  intl?: boolean;
}

const TTL_MS = 5 * 60_000;
let cache: { at: number; data: ProviderQuotaInfo[] } | undefined;
let inflight: Promise<ProviderQuotaInfo[]> | undefined;

export function getProviderQuotas(force = false): Promise<ProviderQuotaInfo[]> {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return Promise.resolve(cache.data);
  if (inflight) return inflight;
  inflight = queryAll().then(
    (data) => {
      cache = { at: Date.now(), data };
      inflight = undefined;
      return data;
    },
    (err) => {
      inflight = undefined;
      throw err;
    },
  );
  return inflight;
}

async function queryAll(): Promise<ProviderQuotaInfo[]> {
  const keys = detectKeys();
  const jobs: Array<Promise<ProviderQuotaInfo>> = [];
  for (const [provider, det] of keys) {
    jobs.push(
      queryOne(provider, det).catch((err): ProviderQuotaInfo => {
        log.warn('quota', 'provider quota query failed', { provider }, err);
        return {
          provider,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          queriedAt: Date.now(),
        };
      }),
    );
  }
  return Promise.all(jobs);
}

function queryOne(provider: QuotaProviderId, det: DetectedKey): Promise<ProviderQuotaInfo> {
  switch (provider) {
    case 'kimi':
      return queryKimi(det.key);
    case 'minimax':
      return queryMinimax(det.key, det.intl ?? false);
    case 'deepseek':
      return queryDeepseek(det.key);
  }
}

// ------------------------------------------------------------ key 探测

/** 按 baseUrl 域名归类（与 cc-switch 的 detect_provider 同口径）。 */
function classifyUrl(rawUrl: string): { p: QuotaProviderId; intl?: boolean } | undefined {
  const url = rawUrl.toLowerCase();
  if (url.includes('api.kimi.com')) return { p: 'kimi' };
  if (url.includes('api.minimaxi.com')) return { p: 'minimax' };
  if (url.includes('api.minimax.io')) return { p: 'minimax', intl: true };
  if (url.includes('api.deepseek.com')) return { p: 'deepseek' };
  return undefined;
}

function detectKeys(): Map<QuotaProviderId, DetectedKey> {
  const found = new Map<QuotaProviderId, DetectedKey>();
  const offer = (p: QuotaProviderId | undefined, key: string | undefined, intl?: boolean): void => {
    if (!p || !key?.trim() || found.has(p)) return;
    found.set(p, { key: key.trim(), intl });
  };

  // kimi CLI：~/.kimi-code/config.toml 的 providers.*.{base_url,api_key}
  try {
    const path = join(kimiHomeDir(), 'config.toml');
    if (existsSync(path)) {
      const doc = tomlParse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as Json;
      for (const p of Object.values((doc.providers ?? {}) as Record<string, Json>)) {
        const hit = classifyUrl(str(p.base_url) ?? '');
        offer(hit?.p, str(p.api_key), hit?.intl);
      }
    }
  } catch {
    /* 配置损坏不阻断探测 */
  }

  // codex CLI：~/.codex/config.toml 的 model_providers（key 在 env_key 环境变量）
  try {
    const path = join(codexHomeDir(), 'config.toml');
    if (existsSync(path)) {
      const doc = tomlParse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) as Json;
      for (const p of Object.values((doc.model_providers ?? {}) as Record<string, Json>)) {
        const hit = classifyUrl(str(p.base_url) ?? '');
        const envKey = str(p.env_key);
        offer(hit?.p, envKey ? process.env[envKey] : undefined, hit?.intl);
      }
    }
  } catch {
    /* ignore */
  }

  // omp：agent/models.yml（或 .yaml）providers.*.{baseUrl,apiKey}。
  // apiKey 沿用 omp 语义：先当环境变量名，未设/为空再回退字面值。
  try {
    for (const credential of detectOmpCredentials(ompSessionStorage().agentDir)) {
      const hit = classifyUrl(credential.baseUrl);
      offer(hit?.p, credential.apiKey, hit?.intl);
    }
  } catch {
    /* 配置损坏不阻断其他引擎 */
  }

  // opencode：全局 opencode.json/jsonc provider.*.options.{baseURL|baseUrl,apiKey}。
  try {
    const config = resolveOpencodeConfigPath();
    for (const credential of detectOpencodeCredentials(config.configPath, config.configExists)) {
      const hit = classifyUrl(credential.baseUrl);
      offer(hit?.p, credential.apiKey, hit?.intl);
    }
  } catch {
    /* 配置损坏不阻断其他引擎 */
  }

  // dsh 引擎默认启用：dsh 凭据链只读探测 DeepSeek key（环境 > .credentials.yaml
  // refs > 主目录 .env，对齐 dsh-credentials-local 固定优先级）。已从前序
  // 引擎探测到 deepseek key 时 offer 语义不变（先到先得，dsh 仅作补充来源）。
  offer('deepseek', detectDshDeepseekKey(dshHome()));

  return found;
}

// ------------------------------------------------------------ 查询实现

async function fetchJson(url: string, key: string): Promise<Json> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: ctrl.signal,
    });
    if (res.status === 401 || res.status === 403) throw new Error(L('API key 无效或已过期', 'API key invalid or expired'));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as Json;
  } finally {
    clearTimeout(timer);
  }
}

/** 重置时间归一为 ms：兼容 ISO 字符串与秒/毫秒时间戳（cc-switch 同款）。 */
function toMs(v: unknown): number | undefined {
  if (typeof v === 'string') {
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : undefined;
  }
  if (typeof v === 'number' && v > 0) return v < 1_000_000_000_000 ? v * 1000 : v;
  return undefined;
}

function parseF64(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/** limit/remaining → 已用百分比 tier。 */
function tierFromLimit(name: QuotaTierInfo['name'], d: Json): QuotaTierInfo {
  const limit = parseF64(d.limit) ?? 1;
  const remaining = parseF64(d.remaining) ?? 0;
  const used = Math.max(0, limit - remaining);
  return {
    name,
    utilization: limit > 0 ? Math.min(100, (used / limit) * 100) : 0,
    resetsAt: toMs(d.resetTime),
  };
}

/** usages 新结构条目（used_ratio 0–1 + reset_time）→ 已用百分比 tier；
 *  缺 ratio 即视为该窗口未下发（窗口不适用，不是「没消耗」）。 */
function tierFromRatio(name: QuotaTierInfo['name'], d: unknown): QuotaTierInfo | undefined {
  if (!d || typeof d !== 'object' || Array.isArray(d)) return undefined;
  const entry = d as Json;
  const ratio = parseF64(entry.used_ratio);
  if (ratio === undefined) return undefined;
  return {
    name,
    utilization: Math.min(100, Math.max(0, ratio * 100)),
    resetsAt: toMs(entry.reset_time),
  };
}

/**
 * Kimi For Coding：limits[].detail = 5小时计数窗；usages 新结构是「窗口是否适用」的
 * 权威来源 —— 周窗仅在 limit_7d 下发时存在，月窗取 limit_month_total；limit_month_code
 * 是同一月池里 Kimi Code 的贡献，不单独成条（相加会双计）。顶层 usage 是旧版周窗，
 * 仅在完全没有 usages 时兼容回退：新结构在场时它仍会返回，不能据此判定周额度还在。
 */
async function queryKimi(key: string): Promise<ProviderQuotaInfo> {
  const body = await fetchJson('https://api.kimi.com/coding/v1/usages', key);
  const tiers: QuotaTierInfo[] = [];
  if (Array.isArray(body.limits)) {
    for (const li of body.limits as Json[]) {
      const detail = li.detail as Json | undefined;
      if (detail) tiers.push(tierFromLimit('five_hour', detail));
    }
  }
  const hasFiveHour = tiers.length > 0;
  const usages = body.usages;
  if (usages && typeof usages === 'object' && !Array.isArray(usages)) {
    const u = usages as Json;
    if (!hasFiveHour) {
      const five = tierFromRatio('five_hour', u.limit_5h);
      if (five) tiers.push(five);
    }
    const weekly = tierFromRatio('weekly', u.limit_7d);
    if (weekly) tiers.push(weekly);
    const monthly = tierFromRatio('monthly', u.limit_month_total);
    if (monthly) tiers.push(monthly);
  } else {
    const usage = body.usage as Json | undefined;
    if (usage) tiers.push(tierFromLimit('weekly', usage));
  }
  return { provider: 'kimi', ok: true, tiers, queriedAt: Date.now() };
}

/** MiniMax Coding Plan：model_remains 里 model_name=general 的条目；
 *  接口给「剩余百分比」，反转为已用百分比。 */
async function queryMinimax(key: string, intl: boolean): Promise<ProviderQuotaInfo> {
  const domain = intl ? 'api.minimax.io' : 'api.minimaxi.com';
  const body = await fetchJson(`https://${domain}/v1/api/openplatform/coding_plan/remains`, key);
  const baseResp = body.base_resp as Json | undefined;
  const code = parseF64(baseResp?.status_code) ?? 0;
  if (code !== 0) throw new Error(str(baseResp?.status_msg) ?? `API error (code ${code})`);

  const tiers: QuotaTierInfo[] = [];
  const remains = Array.isArray(body.model_remains) ? (body.model_remains as Json[]) : [];
  const item = remains.find((r) => str(r.model_name) === 'general');
  if (item) {
    const fiveHourRemain = parseF64(item.current_interval_remaining_percent);
    if (fiveHourRemain !== undefined) {
      tiers.push({ name: 'five_hour', utilization: 100 - fiveHourRemain, resetsAt: toMs(item.end_time) });
    }
    // 周窗仅当 status=1 时存在（status=3 等表示套餐无周限额）
    if (parseF64(item.current_weekly_status) === 1) {
      const weeklyRemain = parseF64(item.current_weekly_remaining_percent);
      if (weeklyRemain !== undefined) {
        tiers.push({ name: 'weekly', utilization: 100 - weeklyRemain, resetsAt: toMs(item.weekly_end_time) });
      }
    }
  }
  return { provider: 'minimax', ok: true, tiers, queriedAt: Date.now() };
}

/** DeepSeek：无 token plan，查账户余额（balance_infos 按币种）。 */
async function queryDeepseek(key: string): Promise<ProviderQuotaInfo> {
  const body = await fetchJson('https://api.deepseek.com/user/balance', key);
  const balances: Array<{ currency: string; amount: number }> = [];
  if (Array.isArray(body.balance_infos)) {
    for (const info of body.balance_infos as Json[]) {
      balances.push({
        currency: str(info.currency) ?? 'CNY',
        amount: parseF64(info.total_balance) ?? 0,
      });
    }
  }
  return { provider: 'deepseek', ok: true, balances, queriedAt: Date.now() };
}

// ---------------------------------------------------------------- utils

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}
