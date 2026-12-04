/**
 * turnRetry — client-side safety net for turn-level LLM/provider failures.
 *
 * Engines already retry inside their own process (claude-code, codex, kimi,
 * opencode, pi, dsh all do), but once an error becomes `turn.ended(error)`
 * the client currently treats the task as terminal and the renderer outbox
 * stops. This module owns the error classification and backoff policy used
 * by SessionManager to retry the *turn boundary* with `继续`.
 */

import { mainLang } from '../i18n';

export interface RetryDecision {
  retryable: boolean;
  reason: 'provider-transient' | 'network-transient' | 'engine-transient' | 'not-retryable';
}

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
  /** 产出点显式声明的瞬时性（`error` 事件的 `transient`）。 */
  transient?: boolean;
  quotaExhausted?: boolean;
}

const NOT_RETRYABLE: RetryDecision = { retryable: false, reason: 'not-retryable' };

function retryableFor(source: 'client' | 'engine' | 'provider'): RetryDecision {
  return {
    retryable: true,
    reason:
      source === 'provider' ? 'provider-transient' : source === 'client' ? 'network-transient' : 'engine-transient',
  };
}

/**
 * 回合级错误的重试判定。
 *
 * **判定次序**（越靠前越是真值）：
 *   1. `transient`（产出点显式声明）—— 见下；
 *   2. `quotaExhausted`；
 *   3. 结构化瞬时码白名单（整码全等，见 `TRANSIENT_ERROR_CODES`）—— 先于文本表；
 *   4. 文本表：先看 `code`（语言无关），没命中再用 `message` 兜一次。
 *
 * **为什么显式声明必须压过文本表**：`message` 是**本地化之后**的文案
 * （`L(zh,en)` 只返回界面语言那一种），而两张表都是**纯文本正则**。两个后果：
 *   · 同族文案缺一个子串就判反 —— `codex 进程意外退出` 既不匹配英文
 *     `process exited`，也不含中文表里的 `进程退出` 子串 → 中文界面不重试、
 *     英文界面重试（同一故障）；
 *   · 看门狗 / server 崩溃的文案**必然**含「中断 / interrupt」，而 NEVER_RETRY
 *     表就含 `interrupt|中止|中断` → 这类瞬时故障**永远命中终态分支**，
 *     与多份代码注释明写的意图（「看门狗中止 ≠ 用户主动停止，可自动重试」）相反。
 * 故：产出点握有原文/错误码时放 `code`，明确是瞬时故障时置 `transient: true`；
 * 文本嗅探只在两者都缺席时兜底。
 *
 * **为什么码白名单要单独一层**：两张表都是字面匹配 —— `policy` 在码名里可能只是
 * 路由/策略域的名词（`policyCapacityUnavailable` = 路由容量受限、带 retry_after），
 * 在文案里却是终态语义。整码全等让「协议枚举的语义」压过「码名里恰好出现的单词」，
 * 又不会放宽 `CyberPolicy` / `MisalignmentPolicyViolation` 一类真终态码。
 */
export function classifyTurnError(
  source: 'client' | 'engine' | 'provider',
  message: string,
  /** `boolean` 形态是历史的 `quotaExhausted` 第三参（既有判据文件按此调用）。 */
  hints: TurnErrorHints | boolean = {},
): RetryDecision {
  const h: TurnErrorHints = typeof hints === 'boolean' ? { quotaExhausted: hints } : hints;
  if (h.transient === true) return retryableFor(source);
  if (h.transient === false) return NOT_RETRYABLE;
  if (h.quotaExhausted) return NOT_RETRYABLE;
  // 结构化码的语义取自协议枚举，不取自码名字面：先于两张文本表短路（契约 496）。
  if (h.code && TRANSIENT_ERROR_CODES.has(h.code.trim().toLowerCase())) return retryableFor(source);
  if (h.code && TERMINAL_ERROR_CODES.has(h.code.trim().toLowerCase())) return NOT_RETRYABLE;
  const text = String(message ?? '').toLowerCase();
  const probe = h.code ? h.code.toLowerCase() : text;
  if (NEVER_RETRY_RE.test(probe)) return NOT_RETRYABLE;
  if (RETRYABLE_RE.test(probe)) return retryableFor(source);
  // code 与 message 内容不同 → 再用本地化文案兜一次（两表都是文本表）。
  if (h.code && probe !== text) {
    if (NEVER_RETRY_RE.test(text)) return NOT_RETRYABLE;
    if (RETRYABLE_RE.test(text)) return retryableFor(source);
  }
  // Provider errors are normally transport/upstream failures. If the adapter
  // already classified the event as provider-side and the text does not hit
  // the explicit blacklist, err on the side of retrying once the turn has
  // truly ended.
  if (source === 'provider') return retryableFor(source);
  return NOT_RETRYABLE;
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
