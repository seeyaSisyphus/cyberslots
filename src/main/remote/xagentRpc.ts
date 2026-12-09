/**
 * xagentRpc — 远程控制 `xagent.*` RPC 路由与公开设置 patch 校验。
 *
 * 独立成模块以控制 `rpcHandler.ts` 与 `remoteService.ts` 的 AST 体量，
 * 并通过结构化端口 `XAgentRemotePort` 解耦，避免 `remote/` 直接耦合 `xagent/` 具体类。
 */

import { sanitizeXAgentSettings, type XAgentParentSignal, type XAgentTaskPublicView } from '@shared/xagent';
import { isXAgentTerminalStatus, summarizeXAgentParentSignal } from '@shared/xagentStateMachine';
import { projectBackgroundActivity, type BackgroundTaskStatus } from '@shared/backgroundTask';
import type { SettingsWritePatch } from '@shared/remote';
import type { AppSettings, SessionMeta } from '@shared/types';
import { RemoteError } from './deviceRegistry';
import type { RpcCtx } from './rpcShared';

export interface XAgentRemotePort {
  listTasksForParent(parentSessionId: string): XAgentTaskPublicView[];
  getParentSignal?(parentSessionId: string): XAgentParentSignal | undefined;
  countPendingAskReturns?(parentSessionId: string): number;
  dispatchPendingReturn(parentSessionId: string): Promise<{ dispatched: boolean; count: number; reason?: string }>;
  cancelTaskFromUi(taskId: string, parentSessionId?: string): Promise<boolean>;
  setComposerPresence(parentSessionId: string, active: boolean): void;
  onParentUserTurn(parentSessionId: string): void;
}

export interface XAgentRpcContext {
  xagent?: XAgentRemotePort;
  requireSession: (sessionId: unknown) => SessionMeta;
  onComposerPresence?: (sessionId: string, active: boolean) => void;
}

const MAX_TASK_ID_CHARS = 128;

/** 远程广播/快照投影剔除结论正文（`resultSummary` / `error`），避免任务变化推送撑爆 128KiB 回放环与中继帧；完整结论仍保留在对话流 `TaskCard` / `session.messageBody` / `agent_wait` / `agent_status`。 */
export function stripXAgentTaskPayloadsForRemote(tasks: readonly XAgentTaskPublicView[]): XAgentTaskPublicView[] {
  let changed = false;
  const out = tasks.map((task) => {
    if (task.resultSummary === undefined && task.error === undefined) return task;
    changed = true;
    const copy = { ...task };
    delete copy.resultSummary;
    delete copy.error;
    return copy;
  });
  return changed ? out : [...tasks];
}

/** 计算会话在 Ask 模式或 always 降级态下待手动回传的终态 XAgent 任务数（断线重连/冷启动补救）。 */
export function countPendingXAgentAskReturns(
  xagent: XAgentRemotePort | undefined,
  settings: AppSettings,
  parentSessionId: string,
): number {
  if (!xagent || settings.xagent?.defaultReturnMode === 'off') return 0;
  if (xagent.countPendingAskReturns) {
    return xagent.countPendingAskReturns(parentSessionId);
  }
  if (settings.xagent?.defaultReturnMode !== 'ask') return 0;
  return xagent
    .listTasksForParent(parentSessionId)
    .filter((t) => isXAgentTerminalStatus(t.status) && !t.returnedToParent && t.closeReason !== 'parent_closed')
    .length;
}

/** 构造可展开到 `SessionRuntimeView` 的 XAgent 运行时扩展字段。 */
export function xagentRuntimeFields(
  xagent: XAgentRemotePort | undefined,
  settings: AppSettings,
  parentSessionId: string,
): { xagentAskReturnCount?: number } {
  const count = countPendingXAgentAskReturns(xagent, settings, parentSessionId);
  return count > 0 ? { xagentAskReturnCount: count } : {};
}

/** 构造可展开到 `SessionDigest` 的后台任务/XAgent 冒泡摘要字段。 */
export function xagentDigestFields(
  xagent: XAgentRemotePort | undefined,
  parentSessionId: string,
  bgTasks: readonly { status: BackgroundTaskStatus; owner?: 'engine' | 'host' }[] | undefined,
  bg?: { alive: number; pending: number } | null,
): { bgActive?: boolean; engineBgActive?: boolean; xagentActive: boolean; xagentAt?: number } {
  const signal = xagent
    ? (xagent.getParentSignal
        ? xagent.getParentSignal(parentSessionId)
        : summarizeXAgentParentSignal(xagent.listTasksForParent(parentSessionId)))
    : undefined;
  const xagentActive = Boolean(signal?.active);
  const activity = projectBackgroundActivity({ bgAlive: bg?.alive, bgPending: bg?.pending, tasks: bgTasks });
  const engineBgActive = activity.engineActive > 0 || activity.continuationPending > 0;
  const bgActive = engineBgActive || xagentActive;
  const xagentAt = signal?.activeAt && signal.activeAt > 0 ? signal.activeAt : undefined;
  return {
    ...(bgActive ? { bgActive: true } : {}),
    ...(engineBgActive ? { engineBgActive: true } : {}),
    xagentActive,
    ...(xagentAt !== undefined ? { xagentAt } : {}),
  };
}

/** 校验并归一化手机端提交的 `settings.update` `xagent` 子对象。 */
export function sanitizeXAgentPublicPatch(raw: unknown, current: AppSettings): SettingsWritePatch['xagent'] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const base = sanitizeXAgentSettings(current.xagent);
  const draft: Record<string, unknown> = { ...base };
  let touched = false;

  if (typeof obj.enabled === 'boolean') {
    draft.enabled = obj.enabled;
    touched = true;
  }
  if (
    obj.defaultReturnMode === 'always' ||
    obj.defaultReturnMode === 'ask' ||
    obj.defaultReturnMode === 'off'
  ) {
    draft.defaultReturnMode = obj.defaultReturnMode;
    touched = true;
  }
  if (typeof obj.taskTimeoutMin === 'number' && Number.isFinite(obj.taskTimeoutMin)) {
    draft.taskTimeoutMin = obj.taskTimeoutMin;
    touched = true;
  }
  if (typeof obj.waitTimeoutSec === 'number' && Number.isFinite(obj.waitTimeoutSec)) {
    draft.waitTimeoutSec = obj.waitTimeoutSec;
    touched = true;
  }

  return touched ? sanitizeXAgentSettings(draft) : undefined;
}

function readTaskId(raw: unknown): string {
  if (typeof raw !== 'string') throw new RemoteError(-32602, 'invalid_params: taskId');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TASK_ID_CHARS) {
    throw new RemoteError(-32602, 'invalid_params: taskId');
  }
  return trimmed.startsWith('xagent:') ? trimmed.slice('xagent:'.length) : trimmed;
}

/** 分发所有 `xagent.*` RPC 方法；会话 ID 一律经 `requireSession` 隔离可见性。 */
export async function dispatchXAgentRpc(
  method: string,
  params: Record<string, unknown>,
  ctx: XAgentRpcContext,
  rpcCtx?: RpcCtx,
): Promise<unknown> {
  switch (method) {
    case 'xagent.tasks': {
      const meta = ctx.requireSession(params.sessionId);
      rpcCtx?.stampSync?.('xagent', meta.id, false);
      const tasks = ctx.xagent ? stripXAgentTaskPayloadsForRemote(ctx.xagent.listTasksForParent(meta.id)) : [];
      const askPendingCount = ctx.xagent?.countPendingAskReturns?.(meta.id);
      return askPendingCount !== undefined ? { tasks, askPendingCount } : { tasks };
    }
    case 'xagent.dispatchReturn': {
      const meta = ctx.requireSession(params.sessionId);
      if (!ctx.xagent) return { dispatched: false, count: 0, reason: 'unavailable' };
      return ctx.xagent.dispatchPendingReturn(meta.id);
    }
    case 'xagent.cancel': {
      const meta = ctx.requireSession(params.sessionId);
      const taskId = readTaskId(params.taskId);
      const cancelled = ctx.xagent ? await ctx.xagent.cancelTaskFromUi(taskId, meta.id) : false;
      return { cancelled };
    }
    case 'xagent.composerPresence': {
      const meta = ctx.requireSession(params.sessionId);
      if (typeof params.active !== 'boolean') {
        throw new RemoteError(-32602, 'invalid_params: active');
      }
      ctx.xagent?.setComposerPresence(meta.id, params.active);
      ctx.onComposerPresence?.(meta.id, params.active);
      return { ok: true };
    }
    default:
      throw new RemoteError(-32601, 'method_not_found');
  }
}
