import type { SessionMeta } from '@shared/types';

export interface MarkReadOptions {
  /** 仅清未读角标、保留 `interrupted` 可恢复状态（用于手机端进出会话查看）。 */
  keepInterrupted?: boolean;
}

export interface MarkReadPatch {
  unread?: boolean;
  interrupted?: undefined;
}

/**
 * 计算并就地应用已读收敛补丁；无需修改任何字段时返回 null。
 *
 * 注意：保留 `interrupted` 时补丁对象绝不可包含 `interrupted: undefined` 键，
 * 否则对象展开/Assign 会把目标对象上的 `interrupted` 字段静默擦除。
 */
export function applyMarkReadMetaPatch(
  meta: Pick<SessionMeta, 'unread' | 'interrupted'>,
  opts?: MarkReadOptions,
): MarkReadPatch | null {
  const clearUnread = !!meta.unread;
  const clearInterrupted = !opts?.keepInterrupted && !!meta.interrupted;
  if (!clearUnread && !clearInterrupted) return null;

  if (opts?.keepInterrupted) {
    meta.unread = false;
    return { unread: false };
  }

  meta.unread = false;
  meta.interrupted = undefined;
  return { unread: false, interrupted: undefined };
}
