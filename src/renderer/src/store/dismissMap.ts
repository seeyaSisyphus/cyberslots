import { parseDismissedSignatures, serializeDismissedSignatures } from '@shared/dismissedRails';

/** 上下文超窗行条的关闭记忆键（同构于 cs.shadowRefusalDismissed）。 */
export const CTX_OVERFLOW_DISMISS_KEY = 'cs.contextOverflowDismissed';

/** 「已关闭行条签名」读取：解析/校验口径在 @shared/dismissedRails（双端唯一真源），
 *  这里只做 localStorage 读写（shared 不碰 DOM 全局，见 check-reuse 的 R2）。 */
export function readDismissMap(key: string): Record<string, string | undefined> {
  try {
    return parseDismissedSignatures(localStorage.getItem(key));
  } catch {
    return {};
  }
}

export function persistDismissMap(key: string, value: Record<string, string | undefined>): void {
  try {
    localStorage.setItem(key, serializeDismissedSignatures(value));
  } catch {
    // 存储不可用时静默降级 — 仅本次运行内生效。
  }
}
