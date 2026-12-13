import { stripIpcError } from '@shared/ipcError';
import { translate } from '../i18n';
import { rlog } from '../log/logger';
import { showToast } from './toastStore';

/**
 * continueTurnAction — 渲染层「继续生成 / 立即重试」的编排与错误反馈（叶子件）。
 *
 * 先试引擎原生续跑（`sessionContinue` IPC → 适配器 `Continuable` facet）；引擎
 * 不支持 / 当前不可续跑时回落**通用**路径：发送一条文本「继续」的用户消息。
 * 失败不升级成错误卡，走 Toast 显性提示。
 *
 * 收在叶子件：`chatStore` 已接近体量上限（arch-budget 棘轮，契约 452）。
 */
export interface ContinueTurnDeps {
  archived: boolean;
  native: () => Promise<boolean>;
  fallback: () => Promise<unknown>;
  onError: (err: unknown) => void;
}

export function reportContinueError(sessionId: string, err: unknown, label = 'sessionContinue ipc failed'): void {
  rlog.warn('chat', label, { sessionId, err: String(err) });
  showToast({
    message: translate('errorRetryContinueFailed', { msg: stripIpcError(err) }),
    kind: 'warn',
  });
}

export function patchTurnRetryClear<T extends { retryId: string }>(
  s: { turnRetry: Record<string, T | undefined> },
  sessionId: string,
  expectedRetryId: string | undefined,
): { turnRetry: Record<string, T | undefined> } | Record<string, never> {
  const cur = s.turnRetry[sessionId];
  if (!cur || !expectedRetryId || cur.retryId !== expectedRetryId) return {};
  return { turnRetry: { ...s.turnRetry, [sessionId]: undefined } };
}

export async function runCancelTurnRetry(
  sessionId: string,
  expectedRetryId: string | undefined,
  clearTurnRetry: (expectedRetryId: string | undefined) => void,
): Promise<void> {
  try {
    await window.cyberslots.sessionRetryCancel(sessionId);
    clearTurnRetry(expectedRetryId);
  } catch (err) {
    reportContinueError(sessionId, err, 'sessionRetryCancel ipc failed');
  }
}

export async function runRetryTurnNow(
  sessionId: string,
  expectedRetryId: string | undefined,
  clearTurnRetry: (expectedRetryId: string | undefined) => void,
): Promise<void> {
  try {
    const triggered = await window.cyberslots.sessionRetryNow(sessionId);
    if (!triggered) {
      clearTurnRetry(expectedRetryId);
      showToast({ message: translate('errorRetryNowUnavailable'), kind: 'warn' });
    }
  } catch (err) {
    reportContinueError(sessionId, err, 'sessionRetryNow ipc failed');
  }
}

/** @returns true = 原生续跑已受理；false = 走了回落路径或归档只读。 */
export async function runContinueTurn(deps: ContinueTurnDeps): Promise<boolean> {
  if (deps.archived) return false;
  let native = false;
  try {
    native = await deps.native();
  } catch (err) {
    deps.onError(err);
  }
  if (native) return true;
  try {
    await deps.fallback();
  } catch (err) {
    deps.onError(err);
  }
  return false;
}
