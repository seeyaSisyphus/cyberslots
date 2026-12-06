/**
 * dshSessionProbe — `session/projections` 存在性探针的唯一编排点。
 *
 * 为什么单独成模块（而不是继续长在 `DshAdapter.sessionExists` 里）：
 * 1. 探针 + 存量砖化日志自愈 + 重试 + 恢复备份是一条完整事务，适配器只该决定
 *    「存在 / 不存在 / 失败怎么报」，不该自己铺这条事务；
 * 2. 适配器是架构体量棘轮的在册文件，事务细节放叶子模块才能守住只减不增。
 *
 * 语义不变（契约 461 的边界补齐）：transport / 业务错误 / 畸形载荷仍然上抛，
 * 绝不能吞成「不存在」；只有服务端明确返回 `null` 才是 missing。修复只对
 * `Session projection read failed` 这一条稳定外层文案尝试一次，且修复器只认
 * 「surface 非空 + 无头 + 已出现 system/message」这一种确定损坏。
 */

import { L } from '../../i18n';
import { log } from '../../log/logger';
import { repairDshSessionHead, restoreDshSessionHeadRepair, type DshHeadRepairResult } from './dshRepair';
import {
  SESSION_PROJECTIONS_ENDPOINT,
  dshRpcFailureDetail,
  dshRpcWithTimeoutRetry,
  parseProjectionsResult,
  sessionProjectionsArgs,
  type DshConnection,
  type DshRpcCall,
} from './protocol';

export type DshSessionProbeResult =
  | { kind: 'exists' }
  | { kind: 'missing' }
  | { kind: 'malformed'; detail: string; message: string; value: unknown }
  | {
    kind: 'error';
    detail: string;
    message: string;
    repair?: DshHeadRepairResult;
    restored?: boolean;
  };

/** 一次探针失败的统一文案（transport / 业务错误同形）。 */
function rpcDetail(call: DshRpcCall): string {
  if (call.ok) return 'ok';
  return dshRpcFailureDetail(call);
}

/** session-controller 把 `SESSION_QUERY_CORRUPT_SESSION` 包成 `gateway/internal`；
 *  这里只认这条稳定的外层文案，避免对其它 `gateway/internal` 误做日志手术。 */
function isProjectionReadFailure(detail: string): boolean {
  return detail.includes('Session projection read failed');
}

/** 探针失败的用户可见文案（与适配器原口径逐字一致）。 */
function lookupFailed(detail: string): string {
  return L(
    `dsh 会话状态探测失败：${detail}；为避免误建新会话，本次未继续`,
    `dsh session lookup failed: ${detail}; no new session was created to avoid losing context`,
  );
}

/**
 * 探测一个 dsh 会话是否存在；命中已知的「缺受保护 system 头」砖化时先自愈再重试。
 * 遇到请求超时且未中止时自动幂等重试一次，避免冷唤醒/重 I/O 瞬时抖动阻塞恢复。
 *
 * @returns `exists` / `missing` / `malformed` / `error` 四态。`error` 的 `message`
 *   已本地化，调用方直接抛；`detail` 供 compatAudit 记账。
 */
export async function probeDshSession(opts: {
  conn: DshConnection | (() => DshConnection | undefined);
  sessionId: string;
  home: string;
  cwd: string;
  timeoutMs: number;
  isDisposed?: () => boolean;
}): Promise<DshSessionProbeResult> {
  const { conn, sessionId, home, cwd, timeoutMs, isDisposed } = opts;
  const resolveConn = typeof conn === 'function' ? conn : () => conn;
  const probe = async (): Promise<DshRpcCall> => {
    try {
      const call = await dshRpcWithTimeoutRetry({
        conn: resolveConn,
        endpoint: SESSION_PROJECTIONS_ENDPOINT,
        args: sessionProjectionsArgs(sessionId),
        timeoutMs,
        isAborted: isDisposed,
        onTimeoutRetry: (message) =>
          log.warn('dsh', 'session/projections timed out — retrying once', { sessionId, timeoutMs, message }),
      });
      return call ?? { ok: false, transport: L('dsh 未连接', 'dsh is not connected') };
    } catch (err) {
      return { ok: false, transport: err instanceof Error ? err.message : String(err) };
    }
  };
  let call = await probe();
  let repair: DshHeadRepairResult | undefined;
  if (!call.ok && isProjectionReadFailure(rpcDetail(call))) {
    repair = repairDshSessionHead({ home, cwd, sessionId });
    if (repair.status === 'repaired') {
      log.warn('dsh', 'repaired dsh session log missing protected system head', {
        sessionId,
        file: repair.file,
        backup: repair.backup,
        headSeq: repair.headSeq,
        shifted: repair.shifted,
      });
      call = await probe();
    } else if (repair.status === 'failed') {
      log.warn('dsh', 'dsh session log head repair failed', {
        sessionId,
        file: repair.file,
        backup: repair.backup,
        reason: repair.reason,
      });
    } else if (repair.status === 'unsupported') {
      log.info('dsh', 'dsh session log head repair not applicable', { sessionId, file: repair.file, reason: repair.reason });
    }
  }
  if (!call.ok) {
    const detail = rpcDetail(call);
    // 修完仍报同一损坏 = 这次手术没解决问题 → 恢复修复前字节，保持原现场。
    let restored = false;
    if (repair?.status === 'repaired' && isProjectionReadFailure(detail)) {
      restored = restoreDshSessionHeadRepair(repair);
      if (restored) {
        log.warn('dsh', 'restored original dsh session log after failed head repair', { sessionId, file: repair.file });
      } else {
        log.warn('dsh', 'failed to restore original dsh session log after failed head repair', {
          sessionId,
          file: repair.file,
          backup: repair.backup,
        });
      }
    }
    return {
      kind: 'error',
      detail,
      message: lookupFailed(detail),
      ...(repair === undefined ? {} : { repair }),
      ...(restored ? { restored } : {}),
    };
  }
  // 修复后引擎仍说“不存在”：它没看到我们刚修的日志（home/cwd 不一致等）。
  // 不能按“不存在”去 create —— 那会静默丢上下文；恢复备份并明确报错。
  if (call.value === null) {
    if (repair?.status !== 'repaired') return { kind: 'missing' };
    const restored = restoreDshSessionHeadRepair(repair);
    if (!restored) {
      log.warn('dsh', 'failed to restore original dsh session log after head repair left the session absent', {
        sessionId,
        file: repair.file,
        backup: repair.backup,
      });
    }
    const detail = restored
      ? 'session still absent after head repair'
      : 'session still absent after head repair (restore failed)';
    return {
      kind: 'error',
      detail,
      message: L(
        'dsh 会话状态探测在修复后仍返回不存在；为避免误建新会话，本次未继续',
        'dsh session lookup still reports missing after head repair; no new session was created to avoid losing context',
      ),
      repair,
      restored,
    };
  }
  // 存在性响应的形状漂移也必须报错，不能按 true/false 猜。
  if (parseProjectionsResult(call.value) === null) {
    return {
      kind: 'malformed',
      detail: 'unrecognized session/projections payload',
      message: L(
        'dsh 会话状态探测返回了无法识别的载荷；为避免误建新会话，本次未继续',
        'dsh session lookup returned an unrecognized payload; no new session was created to avoid losing context',
      ),
      value: call.value,
    };
  }
  return { kind: 'exists' };
}
