/**
 * ompQuota — 调 `omp usage --json --provider google-antigravity` 拉取
 * 所有已登录 Google 账号的 Claude 系列额度（5h + 7d），无需活跃会话。
 *
 * 带 5 min TTL 缓存；force=true 跳过缓存。
 */
import { spawn } from 'node:child_process';
import { ANTIGRAVITY_GEMINI_MERGED_ARGON_LABEL } from '@shared/antigravity';
import type { OmpAccountQuota, OmpModelFamily, OmpQuota, OmpQuotaChannel, OmpQuotaWindow } from '@shared/types';
import { resolveOmpCli } from '../engine/ompShared/resolveOmp';
import { log } from '../log/logger';

const TTL_MS = 5 * 60_000;
let cache: { at: number; data: OmpQuota } | undefined;
let inflight: Promise<OmpQuota> | undefined;

export function queryOmpQuota(force = false): Promise<OmpQuota> {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return Promise.resolve(cache.data);
  if (inflight) return inflight;
  inflight = fetchAndParse().finally(() => {
    inflight = undefined;
  });
  return inflight;
}

function fetchAndParse(): Promise<OmpQuota> {
  const now = Date.now();
  const { promise, resolve } = Promise.withResolvers<OmpQuota>();

  const spec = resolveOmpCli(['usage', '--json', '--provider', 'google-antigravity']);
  const child = spawn(spec.command, spec.args, {
    shell: spec.shell ?? false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let out = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d: string) => { out += d; });

  const fail = (reason: string): void => {
    log.warn('usage.omp', 'queryOmpQuota failed', { reason });
    const result: OmpQuota = { ok: false, error: reason, accounts: [], queriedAt: now };
    cache = { at: now, data: result };
    resolve(result);
  };

  const timer = setTimeout(() => {
    try { child.kill(); } catch { /* ignore */ }
    fail('omp usage --json timed out');
  }, 20_000);

  child.on('error', (e: Error) => {
    clearTimeout(timer);
    fail(`omp CLI spawn error: ${e.message}`);
  });

  child.on('close', () => {
    clearTimeout(timer);
    try {
      const parsed = JSON.parse(out) as Record<string, unknown>;
      const result = normalizeCliResponse(parsed, now);
      cache = { at: now, data: result };
      resolve(result);
    } catch {
      fail('omp usage --json parse error');
    }
  });

  return promise;
}

type Json = Record<string, unknown>;

/**
 * limit id 是**四段结构**：`<provider>:<scope>:<project>:<windowKey>`
 *   google-antigravity:google:default:gemini-weekly
 *   google-antigravity:google:default:gemini-5h
 *   google-antigravity:google:default:gemini-argon-wtu-weekly   ← Gemini 4 Argon 独立周桶
 *   google-antigravity:anthropic:default:3p-5h                  ┐ Claude & GPT 共享 3P 池
 *   google-antigravity:openai:default:3p-weekly                 ┘ （两条 id 值恒等）
 *
 * 严禁整串子串匹配：provider 前缀 `google-antigravity` 让**每个** id 都命中
 * 「google」，`openai` 的 3P 桶因此被误判成 Gemini，还会因去重顶掉真 Gemini 行
 * （真实事故：`tuvantay111` 账号 Gemini 显示成与 Claude 完全相同的 42%/71%，
 * 而该账号 Gemini 实际 100%）。只认第 2 段的 scope + 尾段的 windowKey。
 */
function classifyLimitId(id: string): { family: OmpModelFamily; channel: OmpQuotaChannel } | undefined {
  const parts = id.toLowerCase().split(':');
  if (parts.length < 2) return undefined;
  const scope = parts[1] ?? '';
  const windowKey = parts[parts.length - 1] ?? '';
  if (scope === 'google') {
    return { family: 'gemini', channel: windowKey.includes('argon') ? 'gemini-argon' : 'gemini' };
  }
  // anthropic / openai 是同一个共享池的两条投影，归入同一条 claude 通道后去重。
  if (scope === 'anthropic' || scope === 'openai') return { family: 'claude', channel: 'claude' };
  return undefined;
}

function channelRank(c?: OmpQuotaChannel): number {
  if (c === 'claude') return 0;
  if (c === 'gemini') return 1;
  if (c === 'gemini-argon') return 2;
  return 3;
}

/**
 * 共享 3P 池有 anthropic / openai 两条投影（值恒等）。去重按固定优先级取
 * anthropic（Claude 标签那条），**不允许上游返回顺序决定谁被保留** ——
 * 顺序依赖会让同一账号在不同刷新里显示不同数值。
 */
function scopeRank(id: string): number {
  const scope = id.toLowerCase().split(':')[1] ?? '';
  if (scope === 'anthropic') return 0;
  if (scope === 'openai') return 1;
  return 2;
}

/** 解析一条 report 的 limits，返回各通道（Claude / Gemini / Gemini Argon）时间窗余量。 */
function extractWindows(limits: Json[]): OmpQuotaWindow[] {
  const windows: OmpQuotaWindow[] = [];
  let geminiDescIncludesArgon = false;
  const ordered = [...limits].sort((a, b) => {
    const rankA = scopeRank(typeof a.id === 'string' ? a.id : '');
    const rankB = scopeRank(typeof b.id === 'string' ? b.id : '');
    return rankA - rankB;
  });
  for (const limit of ordered) {
    const id = typeof limit.id === 'string' ? limit.id : '';
    const kind = classifyLimitId(id);
    if (!kind) continue;
    if (kind.channel === 'gemini' && typeof limit.description === 'string' && limit.description.toLowerCase().includes('argon')) {
      geminiDescIncludesArgon = true;
    }

    const win = (typeof limit.window === 'object' && limit.window ? limit.window : {}) as Json;
    const windowId = typeof win.id === 'string' && win.id ? win.id
      : typeof win.label === 'string' && win.label ? win.label : 'default';

    // 同 channel + windowId 去重（anthropic / openai 共享池两条 id 值恒等，只留第一条；
    // argon 与 gemini 主桶是不同的 channel，各自保留）。
    if (windows.some((w) => w.channel === kind.channel && w.windowId === windowId)) continue;

    const amount = (typeof limit.amount === 'object' && limit.amount ? limit.amount : {}) as Json;
    const remainingFraction = typeof amount.remainingFraction === 'number' && Number.isFinite(amount.remainingFraction)
      ? amount.remainingFraction : undefined;
    const resetsAt = typeof win.resetsAt === 'number' && Number.isFinite(win.resetsAt) ? win.resetsAt : undefined;

    windows.push({
      family: kind.family,
      channel: kind.channel,
      windowId,
      windowLabel: typeof win.label === 'string' && win.label ? win.label : windowId,
      remainingFraction,
      resetsAt,
      status: typeof limit.status === 'string' ? limit.status : 'ok',
    });
  }

  if (geminiDescIncludesArgon && !windows.some((w) => w.channel === 'gemini-argon')) {
    for (const w of windows) {
      if (w.channel === 'gemini') w.channelLabel = ANTIGRAVITY_GEMINI_MERGED_ARGON_LABEL;
    }
  }

  // 先 Claude、再 Gemini 主池、最后 Gemini Argon；窗口 daily/5h 在前，weekly/7d 在后
  return windows.sort((a, b) => {
    const cDiff = channelRank(a.channel) - channelRank(b.channel);
    if (cDiff !== 0) return cDiff;
    return windowRank(a.windowId) - windowRank(b.windowId);
  });
}

function windowRank(id: string): number {
  const lower = id.toLowerCase();
  if (lower === 'daily' || lower === '5h' || lower === '5hour') return 0;
  if (lower === 'weekly' || lower === '7d' || lower === '7day') return 1;
  return 2;
}

/**
 * `omp usage --json --provider google-antigravity` 输出 → OmpQuota。
 *
 * 每个登录的 Google 账号对应一条 report（metadata.email 不同），
 * 全部迭代，每条转为一个 OmpAccountQuota。
 */
export function normalizeCliResponse(raw: Json, now: number): OmpQuota {
  const reports = Array.isArray(raw.reports) ? (raw.reports as Json[]) : [];

  const accounts: OmpAccountQuota[] = [];
  for (const report of reports) {
    if (typeof report.provider !== 'string' || report.provider !== 'google-antigravity') continue;

    const meta = (typeof report.metadata === 'object' && report.metadata ? report.metadata : {}) as Json;
    const email = typeof meta.email === 'string' && meta.email ? meta.email : undefined;
    const limits = Array.isArray(report.limits) ? (report.limits as Json[]) : [];

    const windows = extractWindows(limits);
    // 上游若改了 limit id 形状（新增 scope / 去掉 provider 前缀），结构化解析会静默
    // 丢掉整行 —— 该账号可能因此整条消失（windows=0 不收录）。留一条可诊断的告警，
    // 但不回退子串匹配（那正是本次修复的误判来源）。
    const unclassified = limits.filter((l) => {
      const id = typeof l.id === 'string' ? l.id : '';
      return id !== '' && !classifyLimitId(id);
    });
    if (unclassified.length > 0) {
      log.warn('usage.omp', 'unclassified omp limit ids skipped', {
        count: unclassified.length,
        sample: typeof unclassified[0]?.id === 'string' ? unclassified[0].id : undefined,
      });
    }
    // 只收录有至少一条时间窗数据的账号（无任何已知通道额度的账号不展示）
    if (windows.length > 0) accounts.push({ email, windows });
  }

  return { ok: true, accounts, queriedAt: now };
}
