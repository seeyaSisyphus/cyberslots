/**
 * antigravityTurnError — Antigravity 回合错误的**纯分类**（P3 减行第一刀）。
 *
 * 从 `AntigravityAdapter.classifyTurnError` 原样搬出：输入是错误详情字符串，
 * 输出是给上层用的 `{message, code, transient?, quotaExhausted?}`。
 * 不碰实例状态、不发事件 —— 所以可以直接单测每条分支。
 *
 * 归类顺序有意义（先认证、再限制、再配额、再限流、再进程退出、最后网络/兜底）：
 * 同一条错误文本可能同时命中多个正则，前面的判定拥有更高优先级。
 */
import { L } from '../../i18n';
import { isAntigravityAuthRequired } from './antigravityProtocol';
import { hasAntigravityQuotaReachedHeader } from '../../providers/antigravity/antigravityQuota';
import type { AntigravityQuotaClassifier } from '../../providers/antigravity/ports';

const NOOP_QUOTA_CLASSIFIER: AntigravityQuotaClassifier = {
  quotaNotice: () => undefined,
  classifyAccountError: () => 'unavailable',
};

const MODEL_UNAVAILABLE_PATTERNS: readonly RegExp[] = [
  /selected model\b.*\bnot among the models available/i,
  /model\b.*\bnot in the user'?s model dropdown/i,
  /failed to resolve model\b.*\bmodel not found/i,
  /\bunknown model\b/i,
  /\bmodel\b[^\n]*(?:is not available|not available to this account|not supported for this account|not eligible|requires?\b[^\n]*(?:pro|subscription|upgrade))/i,
  /\bthinking level\b[^\n]*\bis not offered for model\b/i,
  /\bthinking level\b[^\n]*\bis not available without an active model\b/i,
];

/** 错误文本是否明确表示「目标模型在当前账号不可用」（如 Pro 会员掉落 / 模型不在可用列表 / 思考档失配回落）。 */
export function isAntigravityModelUnavailableDetail(detail: string): boolean {
  return MODEL_UNAVAILABLE_PATTERNS.some((pattern) => pattern.test(detail));
}

/** 异常对象或其文案是否代表当前账号无法运行目标模型（含 `.code === 'antigravity-model-unavailable'` 标记）。 */
export function isAntigravityModelUnavailableError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'antigravity-model-unavailable') {
    return true;
  }
  const detail = error instanceof Error ? error.message : String(error);
  return isAntigravityModelUnavailableDetail(detail);
}

export interface AntigravityTurnError {
  message: string;
  code?: string;
  transient?: boolean;
  quotaExhausted?: boolean;
  modelUnavailable?: boolean;
}

export function isAntigravityGenericResourceExhausted(detail: string): boolean {
  return (
    /RESOURCE_EXHAUSTED\s*\(code\s*429\)/i.test(detail) &&
    /Resource has been exhausted\s*\(e\.g\.\s*check quota\)/i.test(detail) &&
    !hasAntigravityQuotaReachedHeader(detail)
  );
}

/** Gemini Enterprise 预付费余额耗尽（agy 1.5.17+）。 */
export function isAntigravityPrepaidBalanceDetail(detail: string): boolean {
  return /prepaid\s+balance\s+is\s+insufficient|insufficient.*prepaid\s+balance/i.test(detail);
}

/** 上游容量过载 / 503 瞬时故障（agy 1.5.17 流式续接/退避目标）。 */
export function isAntigravityTransientCapacityDetail(detail: string): boolean {
  return /MODEL_CAPACITY_EXHAUSTED|PREFILL_QUEUE_OVERLOADED|\bUNAVAILABLE\s*\(code\s+503\)/i.test(detail);
}

export function classifyAntigravityTurnError(
  detail: string,
  quota: AntigravityQuotaClassifier = NOOP_QUOTA_CLASSIFIER,
): AntigravityTurnError {
  if (isAntigravityAuthRequired({ code: -32000, message: detail })) {
    return {
      message: L(
        'Antigravity 登录已失效，请重新运行 agy acp --login',
        'Antigravity authentication expired; run agy acp --login again',
      ),
      code: 'antigravity-auth-required',
    };
  }
  if (quota.classifyAccountError(detail) === 'restricted') {
    return {
      message: L(
        `Antigravity 账号已被限制，自动切换链已停止：${detail}`,
        `Antigravity account is restricted; automatic switching stopped: ${detail}`,
      ),
      code: 'antigravity-account-restricted',
      transient: false,
    };
  }
  if (isAntigravityGenericResourceExhausted(detail)) {
    return {
      message: L(
        `Antigravity 上游暂时返回 429（未坐实套餐额度耗尽）：${detail}`,
        `Antigravity upstream returned a transient 429 (plan quota exhaustion unconfirmed): ${detail}`,
      ),
      code: 'antigravity-transient',
      transient: true,
    };
  }
  if (
    /resource_exhausted|resource has been exhausted|quota|usage limit/i.test(detail) ||
    isAntigravityPrepaidBalanceDetail(detail)
  ) {
    return {
      message: L(
        `Antigravity 当前账号或模型通道额度已耗尽：${detail}`,
        `Antigravity quota is exhausted for the current account or model channel: ${detail}`,
      ),
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
    };
  }
  if (isAntigravityModelUnavailableDetail(detail)) {
    return {
      message: L(
        `Antigravity 当前账号不支持所选模型或思考深度（可能 Pro 会员已失效）：${detail}`,
        `Antigravity current account does not support the requested model or thinking level (Pro membership may have expired): ${detail}`,
      ),
      code: 'antigravity-model-unavailable',
      transient: false,
      modelUnavailable: true,
    };
  }
  if (/rate limit|429/i.test(detail)) {
    return {
      message: L(
        `Antigravity 请求频率暂时受限：${detail}`,
        `Antigravity rate limit is transient: ${detail}`,
      ),
      code: 'antigravity-transient',
      transient: true,
    };
  }
  if (/ACP connection closed|process exited|Unexpected end of JSON input/i.test(detail)) {
    return {
      message: L(
        `Antigravity ACP 进程意外退出：${detail}`,
        `Antigravity ACP process exited unexpectedly: ${detail}`,
      ),
      code: 'antigravity-process-exited',
      transient: true,
    };
  }
  if (
    isAntigravityTransientCapacityDetail(detail) ||
    /overloaded|high traffic|503|529|timeout|timed out|ECONNRESET|ENOTFOUND|network/i.test(detail)
  ) {
    return {
      message: L(
        `Antigravity 服务暂时不可用：${detail}`,
        `Antigravity is temporarily unavailable: ${detail}`,
      ),
      code: 'antigravity-transient',
      transient: true,
    };
  }
  return {
    message: L(`Antigravity 回合失败：${detail}`, `Antigravity turn failed: ${detail}`),
    code: 'antigravity-turn-failed',
  };
}
