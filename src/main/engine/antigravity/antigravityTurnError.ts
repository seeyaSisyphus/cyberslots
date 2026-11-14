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
import type { AntigravityQuotaClassifier } from '../../providers/antigravity/ports';

const NOOP_QUOTA_CLASSIFIER: AntigravityQuotaClassifier = {
  quotaNotice: () => undefined,
  classifyAccountError: () => 'unavailable',
};

export interface AntigravityTurnError {
  message: string;
  code?: string;
  transient?: boolean;
  quotaExhausted?: boolean;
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
  if (/resource_exhausted|resource has been exhausted|quota|usage limit/i.test(detail)) {
    return {
      message: L(
        `Antigravity 当前账号或模型通道额度已耗尽：${detail}`,
        `Antigravity quota is exhausted for the current account or model channel: ${detail}`,
      ),
      code: 'antigravity-quota-exhausted',
      quotaExhausted: true,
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
  if (/overloaded|high traffic|503|529|timeout|timed out|ECONNRESET|ENOTFOUND|network/i.test(detail)) {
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
