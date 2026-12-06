/**
 * dshSessionCreate — DSH `session/create` 会话创建的唯一事务封装。
 *
 * 设计要点：
 * 1. DSH 服务端在冷唤醒 / 重 I/O 期间会对全工作区会话目录执行顺序扫描（findLog），
 *    单次 `session/create` 可能超过通用控制面 15s 上限；默认超时放宽到 30s，
 *    并在确认超时（且适配器未 dispose）时用**同一 sessionId** 幂等重试一次
 *    （DSH 的 `ApiSessionAgentController.createSession` 按 sessionId 串行化并复用空白会话，
 *    不会分裂出孤儿会话）。
 * 2. 保留既有的 `agent-preset/conflict|not-found` 降级无 preset 重建、全新会话路径的
 *    `session/conflict` 换 UUID 重建，以及响应实值回写；同时把失败细节与超时标志透传
 *    给调用方，避免界面只见笼统的「dsh 建会话失败」。
 */

import { randomUUID } from 'node:crypto';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { compatAudit } from '../compatAudit';
import {
  dshRpcFailureDetail,
  dshRpcWithTimeoutRetry,
  isDshRpcTimeout,
  parseSessionCreated,
  sessionCreateArgs,
  type DshConnection,
  type DshRpcCall,
} from './protocol';

export interface DshSessionCreateHost {
  conn: () => DshConnection | undefined;
  isDisposed: () => boolean;
  cwd: string;
  timeoutMs: number;
  getAgentPreset: () => string | undefined;
  clearAgentPreset: () => void;
  applyResolvedPreset: (agentPreset: string | undefined) => void;
}

export interface DshSessionCreateResult {
  sid: string;
  detail?: string;
  timedOut?: boolean;
}

interface CreateOnceResult extends DshSessionCreateResult {
  conflict: boolean;
}

async function callCreateRpc(
  host: DshSessionCreateHost,
  sessionId: string,
  agentPreset: string | undefined,
): Promise<DshRpcCall | undefined> {
  return dshRpcWithTimeoutRetry({
    conn: host.conn,
    endpoint: 'session/create',
    args: sessionCreateArgs({ cwd: host.cwd, sessionId, agentPreset }),
    timeoutMs: host.timeoutMs,
    isAborted: host.isDisposed,
    onTimeoutRetry: (message) =>
      log.warn('dsh', 'session/create timed out — retrying once with same sessionId', {
        sessionId,
        timeoutMs: host.timeoutMs,
        message,
      }),
  });
}

async function createSessionOnce(
  host: DshSessionCreateHost,
  sessionId: string,
  withPreset: boolean,
): Promise<CreateOnceResult> {
  let call = await callCreateRpc(host, sessionId, withPreset ? host.getAgentPreset() : undefined);
  if (!call) {
    const detail = L('dsh 未连接', 'dsh is not connected');
    log.warn('dsh', 'session/create failed', { sessionId, message: detail });
    return { sid: '', conflict: false, detail, timedOut: false };
  }
  // 两类 preset 拒绝都降级为「不带 preset 重建」：
  //   · conflict —— 既有会话记着别的 preset，不带即收养（dsh 侧 requested===undefined 恒放行）；
  //   · not-found —— preset 值失效（settings 手编错值 / 自定义 preset 被删 / dsh 降级）。
  if (!call.ok && 'error' in call && (call.error.code === 'agent-preset/conflict' || call.error.code === 'agent-preset/not-found')) {
    log.warn('dsh', 'session/create preset rejected — retrying without preset', { sessionId, code: call.error.code });
    host.clearAgentPreset();
    call = await callCreateRpc(host, sessionId, undefined);
    if (!call) {
      const detail = L('dsh 未连接', 'dsh is not connected');
      log.warn('dsh', 'session/create failed', { sessionId, message: detail });
      return { sid: '', conflict: false, detail, timedOut: false };
    }
  }
  if (!call.ok) {
    const message = dshRpcFailureDetail(call);
    log.warn('dsh', 'session/create failed', { sessionId, message });
    return {
      sid: '',
      conflict: 'error' in call && call.error.code === 'session/conflict',
      detail: message,
      timedOut: isDshRpcTimeout(call),
    };
  }
  const created = parseSessionCreated(call.value);
  if (!created) {
    compatAudit.record('dsh', 'parse-error', 'session/create:value', call.value);
    return { sid: '', conflict: false, detail: 'unrecognized session/create response', timedOut: false };
  }
  host.applyResolvedPreset(created.agentPreset);
  return { sid: created.sessionId, conflict: false };
}

/**
 * 全新会话路径：预分配 sessionId 创建；若 id 已被绑定到其他 cwd（`session/conflict`），
 * 换新 UUID 重建一次；若超时则用同一 sessionId 幂等重试，不误换 id。
 */
export async function createDshFreshSession(
  host: DshSessionCreateHost,
  sessionId: string,
  withPreset: boolean,
): Promise<DshSessionCreateResult> {
  const first = await createSessionOnce(host, sessionId, withPreset);
  if (first.sid) {
    if (first.sid !== sessionId) {
      log.warn('dsh', 'session/create returned a different id for a fresh session — adopting server id', {
        sessionId,
        createdId: first.sid,
      });
    }
    return { sid: first.sid };
  }
  if (!first.conflict || host.isDisposed()) {
    return { sid: '', detail: first.detail, timedOut: first.timedOut };
  }
  log.warn('dsh', 'session/create id already bound to another cwd — recreating with a fresh id', { sessionId });
  const second = await createSessionOnce(host, randomUUID(), withPreset);
  return second.sid ? { sid: second.sid } : { sid: '', detail: second.detail, timedOut: second.timedOut };
}

/** 恢复目标确认不存在后，新建一个不同 UUID 的替代会话（超时重试保持同一替换 UUID）。 */
export async function createDshReplacementSession(
  host: DshSessionCreateHost,
  withPreset: boolean,
): Promise<DshSessionCreateResult> {
  const result = await createSessionOnce(host, randomUUID(), withPreset);
  return result.sid ? { sid: result.sid } : { sid: '', detail: result.detail, timedOut: result.timedOut };
}

/** 把建会话失败信息格式化为用户可读错误，透出超时提示或具体错误原因。 */
export function formatDshCreateSessionError(
  kind: 'fresh' | 'resume',
  outcome: Pick<DshSessionCreateResult, 'detail' | 'timedOut'>,
): Error {
  const { detail, timedOut } = outcome;
  if (kind === 'fresh') {
    if (timedOut) {
      return new Error(
        detail
          ? L(`dsh 建会话失败（请求超时，请重试）：${detail}`, `dsh session creation failed (timed out — please retry): ${detail}`)
          : L('dsh 建会话失败（请求超时，请重试）', 'dsh session creation failed (timed out — please retry)'),
      );
    }
    return new Error(
      detail
        ? L(`dsh 建会话失败：${detail}`, `dsh session creation failed: ${detail}`)
        : L('dsh 建会话失败', 'dsh session creation failed'),
    );
  }
  if (timedOut) {
    return new Error(
      detail
        ? L(`dsh 会话恢复失败且新建替代会话超时（请重试）：${detail}`, `dsh session resume failed and creating a replacement session timed out (please retry): ${detail}`)
        : L('dsh 会话恢复失败且新建替代会话超时（请重试）', 'dsh session resume failed and creating a replacement session timed out (please retry)'),
    );
  }
  return new Error(
    detail
      ? L(`dsh 会话恢复失败且无法新建替代会话：${detail}`, `dsh session resume failed and no replacement session could be created: ${detail}`)
      : L('dsh 会话恢复失败且无法新建替代会话', 'dsh session resume failed and no replacement session could be created'),
  );
}
