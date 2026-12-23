/**
 * appResult — 应用层统一结果模型、确定性错误码与传输层（RPC）错误映射。
 *
 * 注意：本模块位于 `src/main/app/**`，不得导入 `electron` 或 `src/main/remote/**`
 * （D9/D11 依赖边界）；`toRemoteError` 返回纯数据规格 `{ code, message, data? }`，
 * 由传输层 `rpcShared` 转为 `RemoteError` 实例抛出。
 */

import { cutText } from '@shared/text';
import { FsBrowseError } from '../fs/browse';
import { UntrustedWorkspaceError } from '../trust/trustService';
import { WorktreeError } from '../worktree/WorktreeService';

/** 应用层稳定错误码全集（桌面结果卡与手机 RPC 错误码同一真源）。 */
export type AppErrorCode =
  | 'busy'
  | 'undoing'
  | 'conflict'
  | 'race-invalid-state'
  | 'untrusted-workspace'
  | 'locked'
  | 'sidechat-guard'
  | 'invalid-params'
  | 'worktree-error'
  | 'dir-not-found'
  | 'dir-unavailable'
  | 'not-found'
  | 'skill-manager-off'
  | 'manager-off'
  | 'merge-conflict'
  | 'internal';

export type AppResult<T, E extends string = AppErrorCode> =
  | { ok: true; value: T }
  | { ok: false; code: E; error: string; data?: unknown };

export class AppCodedError<E extends string = AppErrorCode> extends Error {
  constructor(
    public readonly code: E,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = 'AppCodedError';
  }
}

export interface RemoteErrorSpec {
  code: number;
  message: string;
  data?: unknown;
}

export function appOk<T>(value: T): AppResult<T, never> {
  return { ok: true, value };
}

export function appErr<E extends string = AppErrorCode>(code: E, error: string, data?: unknown): AppResult<never, E> {
  return data !== undefined ? { ok: false, code, error, data } : { ok: false, code, error };
}

/**
 * 将应用层 / 领域层异常确定性映射为 RPC 错误规格（code / message / data）。
 *
 * 错误码约定：
 * - `4009`：busy / undoing / conflict / merge-conflict / race-invalid-state
 * - `4011`：locked（锁定会话拒绝归档）/ untrusted-workspace（若未带 UntrustedWorkspaceError 专用码）
 *   注：线上 `mobile/src/pages/HomePage.tsx` 针对 `UntrustedWorkspaceError` 监听 `4030` + `{ engine, cwd }`，
 *   因此 `UntrustedWorkspaceError` 实例继续保真为 `4030` `workspace_untrusted`；`locked` 保持 `4011`。
 * - `4030`：UntrustedWorkspaceError / sidechat-guard
 * - `4004`：not-found（会话不存在或对远程不可见）
 * - `-32602`：invalid-params / WorktreeError(`WORKTREE_*`) / FsBrowseError / skill-manager-off / manager-off
 * - `-32603`：兜底未知内部错误
 */
export function toRemoteError(err: unknown): RemoteErrorSpec {
  if (err instanceof AppCodedError) {
    const extra = err.data !== undefined ? { data: err.data } : {};
    switch (err.code) {
      case 'busy':
      case 'undoing':
      case 'conflict':
      case 'merge-conflict':
      case 'race-invalid-state':
        return { code: 4009, message: err.message || err.code, ...extra };
      case 'locked':
        return { code: 4011, message: err.message || 'locked', ...extra };
      case 'untrusted-workspace':
        // 与线上 mobile HomePage 对齐：带 cwd/engine 走 4030 workspace_untrusted，否则保底 4011。
        if (err.data && typeof err.data === 'object' && 'cwd' in err.data) {
          return { code: 4030, message: err.message || 'workspace_untrusted', ...extra };
        }
        return { code: 4011, message: err.message || 'untrusted_workspace', ...extra };
      case 'sidechat-guard':
        return { code: 4030, message: err.message || 'sidechat_guard', ...extra };
      case 'not-found':
        return { code: 4004, message: err.message || 'session_not_found', ...extra };
      case 'invalid-params':
      case 'worktree-error':
      case 'dir-not-found':
      case 'dir-unavailable':
      case 'skill-manager-off':
      case 'manager-off':
        return { code: -32602, message: err.message || err.code, ...extra };
      default:
        return { code: -32603, message: err.message || 'internal_error', ...extra };
    }
  }

  if (err instanceof UntrustedWorkspaceError) {
    return { code: 4030, message: 'workspace_untrusted', data: { engine: err.engine, cwd: err.cwd } };
  }

  if (err instanceof WorktreeError) {
    const message = cutText(err.message, 1500);
    return err.residues?.length
      ? { code: -32602, message, data: { residues: err.residues } }
      : { code: -32602, message };
  }

  if (err instanceof FsBrowseError) {
    return { code: -32602, message: err.message };
  }

  // 已经是传输层 RemoteError 形态（鸭子类型，不反向 import remote）时幂等透传。
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    typeof (err as { code?: unknown }).code === 'number' &&
    'message' in err &&
    typeof (err as { message?: unknown }).message === 'string'
  ) {
    const shaped = err as { code: number; message: string; data?: unknown };
    return shaped.data !== undefined
      ? { code: shaped.code, message: shaped.message, data: shaped.data }
      : { code: shaped.code, message: shaped.message };
  }

  const msg = err instanceof Error ? err.message : String(err ?? 'internal_error');
  return { code: -32603, message: msg || 'internal_error' };
}
