/**
 * turnRetry — client-side safety net for turn-level LLM/provider failures.
 *
 * Engines already retry inside their own process (claude-code, codex, kimi,
 * opencode, pi, dsh all do), but once an error becomes `turn.ended(error)`
 * the client currently treats the task as terminal and the renderer outbox
 * stops. This module owns the error classification and backoff policy used
 * by SessionManager to retry the *turn boundary* with `继续`.
 */

import type { ErrorRetryRateLimitPolicy } from '@shared/types';
import { mainLang } from '../i18n';

export interface RetryDecision {
  retryable: boolean;
  reason: 'provider-transient' | 'network-transient' | 'engine-transient' | 'not-retryable';
}

/** 429 速率限制默认首次冷却延迟（60s，跨过主流分钟级 RPM/TPM 滑动窗口）。 */
export const RATE_LIMIT_INITIAL_DELAY_MS = 60_000;
/** 429 速率限制单链最大重试次数上限（与用户全局 maxAttempts 取较小者）。 */
export const RATE_LIMIT_MAX_ATTEMPTS = 3;
/** 解析出上游 Retry-After 时的最小等待与边界缓冲。 */
export const RATE_LIMIT_MIN_PARSED_DELAY_MS = 15_000;
export const RATE_LIMIT_RETRY_BUFFER_MS = 2_000;
/** 若上游告知需等待超过该窗口（或用户配置的 maxDelayMs），直接停下不挂机等待。 */
export const RATE_LIMIT_MAX_AUTO_WAIT_MS = 600_000;

/** 明确的套餐/周期/账户硬额度耗尽签名：即便上游用 HTTP 429 + rate_limit_error 返回
 *  且标了 retryable:true，也不得进入自动重试（须充值、切号或等待长周期重置）。 */
const HARD_QUOTA_RE =
  /已(?:达到|触及|超过|超出)[^。\n]{0,40}(?:用量|额度|套餐)上限|Token\s*Plan[^。\n]{0,30}(?:已?(?:用尽|耗尽|用完)|不足|超限|已达上限)|(?:升级|购买|充值)[^。\n]{0,20}(?:套餐|积分|用量|额度)|套餐(?:用量|额度)已?(?:耗尽|用完|用尽)|账号?(?:用量|额度)已?(?:耗尽|用完|用尽)|(?:可用|当前)?余额不足|insufficient[ _-]?quota|exceeded your current quota|billing[ _-]?(?:hard|soft)?[ _-]?limit|spend[ _-]?limit|usage[ _-]?limit(?:_|\s)?(?:reached|exceeded)|plan[ _-]?limit|monthly[ _-]?limit|weekly[ _-]?limit|quota[ _-]?(?:exhausted|depleted)|upgrade your (?:plan|subscription|tier)|purchase (?:more )?(?:credits|quota)|top up your balance|account has run out of credits|(?:credit\s+)?balance\s+(?:is\s+)?(?:too\s+low|insufficient|exhausted|depleted)/i;

/** 识别真实的 429 / 速率或并发限制（避免把文件行号 `:429` 当成 HTTP 429）。 */
const RATE_LIMIT_RE =
  /(?:^|[^\w:.])429(?:[^\w]|$)|http\s*429|\(429\)|code\s*429|rate[ _-]?limit(?:_error)?|too many requests|requests per (?:minute|second)|tokens per (?:minute|second)|(?:rpm|tpm|qps|rpd)\b.*limit|请求(?:过于)?频繁|触发限流|速率限制|并发(?:请求)?(?:数|上限|已满)/i;

const RATE_LIMIT_ERROR_CODES = new Set([
  'ratelimitexceeded',
  'provider.rate-limit',
  'provider.rate_limit',
  'rate_limited',
  'rate_limit_error',
  'too_many_requests',
  'throttling',
  'ratelimit',
]);

/** Errors that should never be retried blindly. These generally require a
 *  user/config change and retrying only spends tokens or duplicates work. */
const NEVER_RETRY_RE =
  /auth|login|api[ _-]?key|invalid[ _-]?(request|api|model)|model not found|not found|spawn|enoent|eacces|permission denied|forbidden|policy|sandbox|\b40[0-4]\b|\b422\b|quota|usage limit|usage_limit|free tier|credit|billing|context (window|overflow|length)|input length|max_tokens|too long|cancel|abort|interrupted|superseded|model unavailable:|spend limit|token sharing doesn't support|token sharing isn't available|chatgpt connection is no longer valid|额度|用量|上下文|权限|拒绝|未找到|认证|登录|密钥|取消|中止|中断/i;

/** Transient signatures copied from the retry policies found in the engine
 *  sources under D:\ai-agent (opencode session/retry.ts, kimi retry.ts,
 *  claude-code withRetry.ts, pi provider-retry.ts). The malformed/unexpected
 *  tool-call entries are model-generation failures (Gemini finish reasons,
 *  surfaced by omp as "Generation failed with finish reason: …") — a fresh
 *  generation with 继续 normally succeeds, same transient class. */
const RETRYABLE_RE =
  /429|rate[ _-]?limit|too many requests|\b5\d\d\b|529|overloaded|service[ _-]?unavailable|endpoint is unavailable|upstream request failed|upstream connect|internal (server )?error|server error|try (your request )?again|at capacity|resource[ _-]?exhausted|timeout|timed? out|econnreset|econnrefused|etimedout|socket hang up|fetch failed|failed to fetch|network[ _-]?(error|request)|connection (lost|reset|refused|closed|error)|getaddrinfo|eai_again|engine exited|process exited|rpc closed|disconnected|malformed[ _-]?function[ _-]?call|unexpected[ _-]?tool[ _-]?call|超时|上游|不可用|服务不可用|请求失败|网络错误|进程退出|已断开|连接断开/i;

/** 协议语义明确为「瞬时容量/路由受限」的语言无关错误码（**整码全等**，大小写不敏感）。
 *
 *  **为什么需要独立白名单**：码名里的字面单词会与 `NEVER_RETRY_RE` 撞车 —— codex 的
 *  `CodexErrorInfo.policyCapacityUnavailable` 含 `policy`，而该子串在终态表里代表
 *  「内容安全/策略拒绝」。但该码的协议语义是**路由策略受限造成的容量瞬时不足**
 *  （上游随附 `retry_after`，codex-rs `app-server-protocol/src/protocol/v2/shared.rs`），
 *  按字面归类会把带退避窗口的自愈故障判成终态。判据取自协议枚举定义、不取自码名
 *  字面，故先于两张文本表短路。只做**整码全等**：前缀/子串匹配会放走 `CyberPolicy` /
 *  `MisalignmentPolicyViolation` 这类真终态码；`transient: false` 与 `quotaExhausted`
 *  仍压过本表（产出点与用量面的显式终态声明更强）。 */
const TRANSIENT_ERROR_CODES = new Set([
  // 路由策略受限的容量瞬时不足（带 retry_after）—— 不是内容安全策略拒绝。
  'policycapacityunavailable',
  // OpenCode v2 UnknownProvider explicitly sets isRetryable=true (packages/ai/src/schema/errors.ts);
  // short-circuit before NEVER_RETRY_RE so localized/English "not found" phrasing won't veto retry.
  'provider.unknown',
]);
const TERMINAL_ERROR_CODES = new Set([
  'antigravity-account-restricted',
  'antigravity-account-unverified',
  // 地区限制是用户网络出口配置问题，重试同一出口只会重复失败（语言无关）。
  'antigravity-location-unsupported',
  // 模型不可用（例如 Pro 会员掉落导致 hydrogen 模型下线）需切 Pro 账号或换模型，在原账号盲目重试无效。
  'antigravity-model-unavailable',
  // 内容安全审核拒绝（如 dsh v0.2.2-rc.3+ 上游停止码 CONTENT_REFUSED），同一请求重试只会重复拒答。
  'content_refused',
  // Codex 0.172.0+ CodexErrorInfo 费用/预算/额度上限、上下文超窗与策略拒绝均属不可靠「继续」自愈的终态码；
  // 这些驼峰枚举值不含空格/下划线，纯文本正则无法命中 quota / usage limit / context_length_exceeded。
  'apikeyspendlimitexceeded',
  'projectspendlimitexceeded',
  'organizationspendlimitexceeded',
  'sessionbudgetexceeded',
  'usagelimitexceeded',
  'contextwindowexceeded',
  'toomanydenials',
  'inferencehookdenied',
  // OpenCode v2 terminal SessionError types (packages/core/src/session/to-session-error.ts).
  // Note: provider.unknown (UnknownProvider) explicitly sets isRetryable=true upstream (packages/ai/src/schema/errors.ts).
  'provider.auth',
  'provider.no-route',
  'provider.unsupported-operation',
  'provider.invalid-request',
  'provider.chatgpt-limit',
  'provider.go-limit',
  'provider.free-limit',
  'provider.budget-limit',
  'provider.model-budget-limit',
  'provider.quota',
  'provider.content-filter',
  'permission.rejected',
]);

export interface TurnErrorHints {
  /** 语言无关的英文原文或引擎错误码（`error` 事件的 `code`）。 */
  code?: string;
  /** HTTP 状态码（如 429）。 */
  status?: number;
  /** 产出点显式声明的瞬时性（`error` 事件的 `transient`）。 */
  transient?: boolean;
  quotaExhausted?: boolean;
  /** 用户配置的 429 速率限制处理策略（缺省 'delay'）。 */
  rateLimitPolicy?: ErrorRetryRateLimitPolicy;
}

const NOT_RETRYABLE: RetryDecision = { retryable: false, reason: 'not-retryable' };

function retryableFor(source: 'client' | 'engine' | 'provider'): RetryDecision {
  return {
    retryable: true,
    reason:
      source === 'provider' ? 'provider-transient' : source === 'client' ? 'network-transient' : 'engine-transient',
  };
}

/** 判别是否属于明确的套餐/周期/账户硬额度耗尽文案（排除通用 transient 429 占位）。 */
export function isHardQuotaMessage(message: string, code?: string): boolean {
  const codeLower = code?.trim().toLowerCase();
  if (codeLower && (TRANSIENT_ERROR_CODES.has(codeLower) || codeLower === 'antigravity-transient')) {
    return false;
  }
  return HARD_QUOTA_RE.test(message ?? '') || (codeLower ? HARD_QUOTA_RE.test(codeLower) : false);
}

/** 判别是否为 HTTP 429 / 速率或并发限制错误。 */
export function isRateLimit429Error(input: { status?: number; code?: string; message: string }): boolean {
  if (input.status === 429) return true;
  const codeLower = input.code?.trim().toLowerCase();
  if (codeLower && RATE_LIMIT_ERROR_CODES.has(codeLower)) return true;
  if (codeLower && RATE_LIMIT_RE.test(codeLower)) return true;
  return RATE_LIMIT_RE.test(input.message ?? '');
}

function unitToMs(unit: string | undefined, defaultBareUnitMs: number): number {
  if (!unit) return defaultBareUnitMs;
  const u = unit.toLowerCase();
  if (u === 'ms' || u === '毫秒') return 1;
  if (u.startsWith('h') || u.startsWith('小')) return 3_600_000;
  if (u.startsWith('m') || u.startsWith('分')) return 60_000;
  return 1_000;
}

/** 从错误正文中提取上游建议的冷却/重试等待毫秒数（支持 Retry-After、英文复合时长与常见中文提示）。 */
export function parseRetryAfterMs(message: string): number | undefined {
  const text = String(message ?? '');
  if (!text) return undefined;

  const explicitMs = /retry[-_ ]?after[-_ ]?ms\s*[:=]\s*(\d+(?:\.\d+)?)/i.exec(text);
  if (explicitMs) {
    const val = Number(explicitMs[1]);
    if (Number.isFinite(val) && val > 0) return Math.round(val);
  }

  const headerCompound =
    /retry[-_ ]?after\s*[:=]\s*((?:\d+(?:\.\d+)?\s*(?:ms|hr|hrs|hours|hour|mins|min|minutes|minute|secs|sec|seconds|second|h|m|s)(?![a-z])\s*)+)/i.exec(
      text,
    );
  if (headerCompound?.[1]) {
    let total = 0;
    const segRe =
      /(\d+(?:\.\d+)?)\s*(ms|hr|hrs|hours|hour|mins|min|minutes|minute|secs|sec|seconds|second|h|m|s)(?![a-z])/gi;
    let m: RegExpExecArray | null;
    while ((m = segRe.exec(headerCompound[1])) !== null) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) total += val * unitToMs(m[2], 1_000);
    }
    if (total > 0) return Math.round(total);
  }

  const headerLike =
    /retry[-_ ]?after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(ms|hr|hrs|hours|hour|mins|min|minutes|minute|secs|sec|seconds|second|h|m|s)?(?![a-z]|\s*\d)/i.exec(
      text,
    );
  if (headerLike) {
    const val = Number(headerLike[1]);
    if (Number.isFinite(val) && val > 0) {
      return Math.round(val * unitToMs(headerLike[2], 1_000));
    }
  }

  const compound =
    /(?:try again|retry|available|resets?|cooldown)\s*(?:in|after|:)\s*((?:\d+(?:\.\d+)?\s*(?:ms|hr|hrs|hours|hour|mins|min|minutes|minute|secs|sec|seconds|second|h|m|s)(?![a-z])\s*)+)/i.exec(
      text,
    );
  if (compound?.[1]) {
    let total = 0;
    const partRe =
      /(\d+(?:\.\d+)?)\s*(ms|hr|hrs|hours|hour|mins|min|minutes|minute|secs|sec|seconds|second|h|m|s)(?![a-z])/gi;
    let m: RegExpExecArray | null;
    while ((m = partRe.exec(compound[1])) !== null) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > 0) total += n * unitToMs(m[2], 1_000);
    }
    if (total > 0) return Math.round(total);
  }

  const zhHint = /(?:请(?:于|在)?|等待)?\s*(\d+(?:\.\d+)?)\s*(毫秒|秒钟?|分钟?|小时)\s*(?:后(?:再试|重试)|后再试|后重试)/.exec(text);
  if (zhHint) {
    const val = Number(zhHint[1]);
    if (Number.isFinite(val) && val > 0) {
      return Math.round(val * unitToMs(zhHint[2], 1_000));
    }
  }
  return undefined;
}

export interface BlockedEngineRetryDecision {
  blocked: boolean;
  hardQuota: boolean;
  rateLimitBlocked: boolean;
  status?: number;
}

/**
 * 统一判定引擎侧自动重试事件是否应立即阻断（停止引擎继续重试并按终态收口）：
 * 1) 硬配额/套餐耗尽消息无条件阻断；
 * 2) 普通 429 限流在用户设置 `rateLimitPolicy === 'never'` 时阻断。
 */
export function evaluateBlockedEngineRetry(params: {
  message?: string;
  code?: string;
  status?: number;
  rateLimitPolicy?: ErrorRetryRateLimitPolicy;
}): BlockedEngineRetryDecision {
  const message = params.message ?? '';
  const hardQuota = isHardQuotaMessage(message, params.code);
  const isRateLimit = isRateLimit429Error({
    message,
    ...(params.code ? { code: params.code } : {}),
    ...(params.status !== undefined ? { status: params.status } : {}),
  });
  const rateLimitBlocked = (params.rateLimitPolicy ?? 'delay') === 'never' && isRateLimit;
  const blocked = hardQuota || rateLimitBlocked;
  const status = params.status ?? (isRateLimit ? 429 : undefined);
  return {
    blocked,
    hardQuota,
    rateLimitBlocked,
    ...(status !== undefined ? { status } : {}),
  };
}

/**
 * 回合级错误的重试判定。
 *
 * **判定次序**（越靠前越是真值）：
 *   1. `transient: false` 与 `quotaExhausted`（强终态）；
 *   2. 结构化终态码 `TERMINAL_ERROR_CODES` 与强硬额度/套餐上限文案 `HARD_QUOTA_RE`
 *      （压过引擎仅按 HTTP 状态随手标出的 `retryable: true`）；
 *   3. 429 策略为 `'never'` 且命中速率限制 → 不重试；
 *   4. `transient: true` 与结构化瞬时码白名单（`TRANSIENT_ERROR_CODES`）；
 *   5. 文本表与 HTTP 429 / provider 兜底。
 */
export function classifyTurnError(
  source: 'client' | 'engine' | 'provider',
  message: string,
  /** `boolean` 形态是历史的 `quotaExhausted` 第三参（既有判据文件按此调用）。 */
  hints: TurnErrorHints | boolean = {},
): RetryDecision {
  const h: TurnErrorHints = typeof hints === 'boolean' ? { quotaExhausted: hints } : hints;
  if (h.transient === false) return NOT_RETRYABLE;
  if (h.quotaExhausted) return NOT_RETRYABLE;
  const codeLower = h.code?.trim().toLowerCase();
  if (codeLower && TERMINAL_ERROR_CODES.has(codeLower)) return NOT_RETRYABLE;
  const isKnownTransientCode = !!codeLower && TRANSIENT_ERROR_CODES.has(codeLower);
  if (!isKnownTransientCode && isHardQuotaMessage(message, h.code)) return NOT_RETRYABLE;

  const isRateLimit = isRateLimit429Error({ status: h.status, code: h.code, message });
  if (isRateLimit && h.rateLimitPolicy === 'never') return NOT_RETRYABLE;

  if (h.transient === true) return retryableFor(source);
  // 结构化码的语义取自协议枚举，不取自码名字面：先于两张文本表短路（契约 496）。
  if (isKnownTransientCode) return retryableFor(source);

  const text = String(message ?? '').toLowerCase();
  const probe = codeLower ?? text;
  if (NEVER_RETRY_RE.test(probe)) return NOT_RETRYABLE;
  if (RETRYABLE_RE.test(probe)) return retryableFor(source);
  // code 与 message 内容不同 → 再用本地化文案兜一次（两表都是文本表）。
  if (h.code && probe !== text) {
    if (NEVER_RETRY_RE.test(text)) return NOT_RETRYABLE;
    if (RETRYABLE_RE.test(text)) return retryableFor(source);
  }
  if (h.status === 429) return retryableFor(source);
  // Provider errors are normally transport/upstream failures. If the adapter
  // already classified the event as provider-side and the text does not hit
  // the explicit blacklist, err on the side of retrying once the turn has
  // truly ended.
  if (source === 'provider') return retryableFor(source);
  return NOT_RETRYABLE;
}

export interface EvaluatedTurnRetry {
  decision: RetryDecision;
  isRateLimit: boolean;
  cooldownTooLong?: boolean;
  suggestedDelayMs?: number;
  suggestedMaxAttempts?: number;
  hasExplicitRetryAfter?: boolean;
}

/** 综合判定是否重试及 429 冷却参数（`SessionRetryRouter` 单一入口）。 */
export function evaluateTurnErrorRetry(
  source: 'client' | 'engine' | 'provider',
  message: string,
  hints: TurnErrorHints = {},
  retryConfig?: { initialDelayMs: number; maxDelayMs: number },
): EvaluatedTurnRetry {
  const decision = classifyTurnError(source, message, hints);
  if (!decision.retryable) {
    return { decision, isRateLimit: false };
  }
  const isRateLimit = isRateLimit429Error({ status: hints.status, code: hints.code, message });
  if (!isRateLimit) {
    return { decision, isRateLimit: false };
  }
  const parsedMs = parseRetryAfterMs(message);
  const maxWaitMs = Math.max(RATE_LIMIT_MAX_AUTO_WAIT_MS, retryConfig?.maxDelayMs ?? 300_000);
  if (parsedMs !== undefined && parsedMs > maxWaitMs) {
    return { decision: NOT_RETRYABLE, isRateLimit: true, cooldownTooLong: true };
  }
  const suggestedDelayMs =
    parsedMs !== undefined
      ? Math.max(RATE_LIMIT_MIN_PARSED_DELAY_MS, parsedMs + RATE_LIMIT_RETRY_BUFFER_MS)
      : Math.max(RATE_LIMIT_INITIAL_DELAY_MS, retryConfig?.initialDelayMs ?? 5_000);
  return {
    decision,
    isRateLimit: true,
    suggestedDelayMs,
    suggestedMaxAttempts: RATE_LIMIT_MAX_ATTEMPTS,
    hasExplicitRetryAfter: parsedMs !== undefined,
  };
}

/** Symmetric jitter, matching the engine implementations:
 *  base = min(initial * 2^(attempt-1), max); actual = base ± jitterRatio%.
 *  attempt is 1-based (first retry = 1). */
export function retryDelayMs(
  attempt: number,
  initialDelayMs: number,
  maxDelayMs: number,
  jitterRatio: number,
): number {
  const n = Math.max(1, Math.round(attempt));
  const initial = Math.max(1_000, Math.round(initialDelayMs));
  const max = Math.max(initial, Math.round(maxDelayMs));
  const ratio = Math.min(0.5, Math.max(0, Number.isFinite(jitterRatio) ? jitterRatio : 0.25));
  const base = Math.min(initial * 2 ** (n - 1), max);
  const jittered = base * (1 + (Math.random() * 2 - 1) * ratio);
  return Math.max(1_000, Math.round(jittered));
}

/** The retry prompt is intentionally fixed to `继续` / `Continue`: engine-side session
 *  history is durable, so this resumes from the failed step without re-running
 *  completed tool work. */
export const TURN_RETRY_TEXT = '继续';

export function turnRetryText(lang: 'zh' | 'en' = mainLang()): string {
  return lang === 'en' ? 'Continue' : TURN_RETRY_TEXT;
}

export interface BlockedRetryTurnState {
  errorEmitted: boolean;
  cancelState: 'in-flight' | 'confirmed' | 'failed';
  cancelAttempts: number;
  escalated?: boolean;
  escalationFailures?: number;
  confirmedAttempt?: number;
  confirmedRetryId?: string;
  asyncConfirmed?: boolean;
}

export const MAX_BLOCKED_RETRY_CANCEL_ATTEMPTS = 3;

/**
 * 引擎侧单回合「硬配额 / rateLimitPolicy=never」阻断重试的状态守卫：
 *  - 同一回合最多发一次终态 error（`errorEmitted`）；
 *  - 严格区分取消「进行中 / 已确认 / 失败」，绝不把失败/被拒的中止请求当成已确认去重；
 *  - 若取消已确认后引擎仍推进到更高级重试（`attempt` 递增、换新 `retryId`，或显式开启异步确认后重入），
 *    立即作废旧确认并携带 `escalate: true` 触发强制收口；确认失效后的最终强停与普通取消失败重试分开计数，
 *    绝不被普通 `MAX_BLOCKED_RETRY_CANCEL_ATTEMPTS` 上限吞掉；
 *  - 取消失败后退回 `failed`，允许后续重试帧在上限内重触发取消或触发强制收口。
 */
export class BlockedRetryTurnGuard {
  private readonly turns = new Map<number, BlockedRetryTurnState>();

  has(turnId: number): boolean {
    return this.turns.has(turnId);
  }

  consume(turnId: number): boolean {
    return this.turns.delete(turnId);
  }

  delete(turnId: number): void {
    this.turns.delete(turnId);
  }

  clear(): void {
    this.turns.clear();
  }

  intercept(
    turnId: number,
    opts: {
      attempt?: number;
      retryId?: string;
      /** 协议帧本身无 attempt/retryId 计数时（如 Codex error{willRetry:true}），若异步取消已 resolve 后仍收到后续帧则判作废并升级强停。 */
      escalateAfterAsyncConfirm?: boolean;
      emitError: () => void;
      runCancel?: (attempt: number, meta: { escalate: boolean }) => Promise<void> | void;
      onCancelError?: (err: unknown, attempt: number) => void;
    },
  ): void {
    let state = this.turns.get(turnId);
    if (!state) {
      state = { errorEmitted: false, cancelState: 'failed', cancelAttempts: 0 };
      this.turns.set(turnId, state);
    }
    if (!state.errorEmitted) {
      state.errorEmitted = true;
      opts.emitError();
    }
    const progressedAfterConfirm =
      state.cancelState === 'confirmed' &&
      ((opts.attempt !== undefined &&
        state.confirmedAttempt !== undefined &&
        opts.attempt > state.confirmedAttempt) ||
        (opts.retryId !== undefined &&
          state.confirmedRetryId !== undefined &&
          opts.retryId !== state.confirmedRetryId) ||
        (opts.escalateAfterAsyncConfirm === true && state.asyncConfirmed === true));
    if (progressedAfterConfirm) {
      state.cancelState = 'failed';
      state.escalated = true;
    }
    if (state.cancelState === 'in-flight' || state.cancelState === 'confirmed') return;
    const isEscalation = progressedAfterConfirm || state.escalated === true;
    if (isEscalation) {
      // 确认失效后的每次新进展始终允许触发 escalate:true 强停；若升级本身连续失败，则单独按上限防死循环。
      if (!progressedAfterConfirm && (state.escalationFailures ?? 0) >= MAX_BLOCKED_RETRY_CANCEL_ATTEMPTS) return;
    } else if (state.cancelAttempts >= MAX_BLOCKED_RETRY_CANCEL_ATTEMPTS) {
      return;
    }
    state.cancelState = 'in-flight';
    if (!isEscalation) {
      state.cancelAttempts += 1;
    }
    const attempt = isEscalation ? Math.max(1, state.cancelAttempts) : state.cancelAttempts;
    const captured = state;
    const seenAttempt = opts.attempt;
    const seenRetryId = opts.retryId;
    if (!opts.runCancel) {
      captured.cancelState = 'confirmed';
      captured.confirmedAttempt = seenAttempt;
      captured.confirmedRetryId = seenRetryId;
      return;
    }
    let ret: Promise<void> | void;
    try {
      ret = opts.runCancel(attempt, { escalate: isEscalation });
    } catch (err) {
      if (this.turns.get(turnId) === captured) {
        captured.cancelState = 'failed';
        if (isEscalation) captured.escalationFailures = (captured.escalationFailures ?? 0) + 1;
      }
      opts.onCancelError?.(err, attempt);
      return;
    }
    if (ret && typeof (ret as Promise<void>).then === 'function') {
      void Promise.resolve(ret).then(
        () => {
          if (this.turns.get(turnId) === captured) {
            captured.cancelState = 'confirmed';
            captured.asyncConfirmed = true;
            if (isEscalation) captured.escalationFailures = 0;
            if (seenAttempt !== undefined) captured.confirmedAttempt = seenAttempt;
            if (seenRetryId !== undefined) captured.confirmedRetryId = seenRetryId;
          }
        },
        (err) => {
          if (this.turns.get(turnId) === captured) {
            captured.cancelState = 'failed';
            if (isEscalation) captured.escalationFailures = (captured.escalationFailures ?? 0) + 1;
          }
          opts.onCancelError?.(err, attempt);
        },
      );
    } else {
      captured.cancelState = 'confirmed';
      if (isEscalation) captured.escalationFailures = 0;
      if (seenAttempt !== undefined) captured.confirmedAttempt = seenAttempt;
      if (seenRetryId !== undefined) captured.confirmedRetryId = seenRetryId;
    }
  }
}
