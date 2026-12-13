/**
 * 双端共享「回合错误自动重试与 429 限流策略」文案基座（纯数据，遵守 check-reuse R2 / 契约 206）。
 *
 * 桌面 `i18n/domains/settings.ts` 与手机 `mobile/src/i18n/{zh,en}.ts` 共用同一份词条与占位符。
 */
export const errorRetryZh = {
  errorRetryExhausted: '已重试 {n} 次仍失败',
  errorRetryCurrent: '重试当前任务',
  errorRetryCancel: '取消',
  errorRetryNow: '立即重试',
  errorRetryNowUnavailable: '当前暂无可立即执行的自动重试',
  errorRetryContinueFailed: '重试当前任务失败：{msg}',
  errorRetryAttempt: '↻ 自动重试 {attempt}/{max} · {seconds}s',
  errorRetryRunning: '↻ 自动重试 {attempt}/{max} · 执行中…',
  errorRetryRateLimitAttempt: '↻ 限流冷却中 {attempt}/{max} · {seconds}s 后重试',
  errorRetryRateLimitRunning: '↻ 限流冷却完成 {attempt}/{max} · 执行中…',
  errorRetryRateLimitPolicy: '429 限流处理',
  errorRetryRateLimitPolicyHint: '遇到 429 限流时先冷却隔一会再试，或直接停下；套餐/用量上限一律不自动重试',
  errorRetryRateLimitDelay: '隔一会重试',
  errorRetryRateLimitNever: '不自动重试',
  errorRetryContinuePrompt: '继续',
} as const;

export type ErrorRetryI18nKey = keyof typeof errorRetryZh;

export const errorRetryEn: Record<ErrorRetryI18nKey, string> = {
  errorRetryExhausted: 'Failed after {n} retries',
  errorRetryCurrent: 'Retry this task',
  errorRetryCancel: 'Cancel',
  errorRetryNow: 'Retry now',
  errorRetryNowUnavailable: 'No pending auto-retry can run right now',
  errorRetryContinueFailed: 'Failed to retry current task: {msg}',
  errorRetryAttempt: '↻ Auto-retry {attempt}/{max} · {seconds}s',
  errorRetryRunning: '↻ Auto-retry {attempt}/{max} · running…',
  errorRetryRateLimitAttempt: '↻ Rate-limited cooldown {attempt}/{max} · {seconds}s',
  errorRetryRateLimitRunning: '↻ Rate-limit cooldown done {attempt}/{max} · running…',
  errorRetryRateLimitPolicy: 'On 429 rate limit',
  errorRetryRateLimitPolicyHint: 'Wait through a cooldown before retrying 429 rate limits, or stop immediately; plan/quota limits never auto-retry.',
  errorRetryRateLimitDelay: 'Wait & retry',
  errorRetryRateLimitNever: "Don't auto-retry",
  errorRetryContinuePrompt: 'Continue',
};
