/**
 * rpcCronSkillHandlers — 定时任务、技能建议与斜线命令清单 RPC。
 */
import { join } from 'node:path';
import { app } from 'electron';
import type { CronRailActResult, SkillProposalSaveResult, SkillProposalStatusResult } from '@shared/ipc';
import type { CronRun, CronTask, EngineId, SkillTargetId } from '@shared/types';
import { sanitizeCronTaskId } from '@shared/cronTaskId';
import { isRemoteVisible, type RemoteCronTask, type SessionSummary, type RemoteSlashItem } from '@shared/remote';
import type { ApplicationServices } from '../composition/application';
import { log } from '../log/logger';
import { RemoteError } from './deviceRegistry';
import { cronAttachmentLimits, splitCronAttachments } from './attachmentStore';
import { toRemoteCronTask, toSessionSummary } from './settingsProjection';
import { REMOTE_ENGINE_IDS, SCOPE, requireRemoteSession, assertNotUndoing, str, MAX_SEND_TEXT_CHARS, type RpcCtx, type RpcDeps, ingestAttachments, wrapAppRpc, wrapAppRpcSync } from './rpcShared';

export interface RpcCronSkillHost {
  readonly deps: RpcDeps;
  readonly apps: ApplicationServices;
}

export function cronList(host: RpcCronSkillHost, ctx?: RpcCtx): RemoteCronTask[] {
  ctx?.stampSync?.('crons', '*', true);
  const metas = host.deps.sessions.list();
  const out: RemoteCronTask[] = [];
  for (const t of host.apps.cron.list()) {
    const projected = toRemoteCronTask(t, metas);
    if (projected) out.push(projected);
  }
  return out;
}

export function pushCronUpdated(host: RpcCronSkillHost): RemoteCronTask[] {
  const { deps } = host;
  const list = cronList(host);
  deps.service.push('cron.updated', { items: list });
  return list;
}

export function cronRuns(host: RpcCronSkillHost, params: Record<string, unknown>, ctx?: RpcCtx): { runs: CronRun[] } {
  const taskId = typeof params.taskId === 'string' && params.taskId ? params.taskId : undefined;
  ctx?.stampSync?.('cronRuns', taskId ?? '*', !taskId);
  const visible = new Set(cronList(host).map((t) => t.id));
  return { runs: host.apps.cron.runsList(taskId).filter((r) => visible.has(r.taskId)) };
}

export function cronCancelRun(host: RpcCronSkillHost, params: Record<string, unknown>): { ok: true } {
  const runId = str(params.runId, 'runId', 128);
  const visible = new Set(cronList(host).map((t) => t.id));
  const runRec = host.apps.cron.runsList().find((r) => r.id === runId);
  if (!runRec || !visible.has(runRec.taskId)) throw new RemoteError(4004, 'run not found');
  wrapAppRpcSync(() => host.apps.cron.cancelRun(runId));
  return { ok: true };
}

export function pushCronRunsUpdated(host: RpcCronSkillHost): void {
  const { deps } = host;
  const visible = new Set(cronList(host).map((t) => t.id));
  deps.service.push('cron.runsUpdated', { runs: host.apps.cron.runsList().filter((r) => visible.has(r.taskId)) });
}

export async function cronSave(host: RpcCronSkillHost, params: Record<string, unknown>): Promise<RemoteCronTask[]> {
  const raw = params.task && typeof params.task === 'object' && !Array.isArray(params.task) ? params.task : params;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new RemoteError(-32602, 'invalid_params: task');
  const p = raw as Record<string, unknown>;
  const sessionId = typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : undefined;
  if (sessionId) requireRemoteSession(host.deps.sessions, sessionId);
  const sessionIds = Array.isArray(p.sessionIds)
    ? [...new Set(p.sessionIds.filter((x): x is string => typeof x === 'string' && !!x.trim()))]
    : undefined;
  const switchEngine =
    typeof p.switchEngine === 'string' && (REMOTE_ENGINE_IDS as string[]).includes(p.switchEngine)
      ? (p.switchEngine as EngineId)
      : undefined;
  const taskId = typeof p.id === 'string' ? p.id : '';
  const task: CronTask = {
    id: taskId,
    name: str(p.name, 'name', 200),
    cron: typeof p.cron === 'string' ? p.cron : '',
    crons: Array.isArray(p.crons) ? p.crons.filter((x): x is string => typeof x === 'string').slice(0, 64) : undefined,
    prompt: str(p.prompt, 'prompt', MAX_SEND_TEXT_CHARS),
    engine: str(p.engine, 'engine', 64) as EngineId,
    cwd: typeof p.cwd === 'string' ? p.cwd : '',
    modelId: typeof p.modelId === 'string' ? p.modelId : undefined,
    effort: typeof p.effort === 'string' ? p.effort : undefined,
    workspaceId: typeof p.workspaceId === 'string' ? p.workspaceId : undefined,
    attachments: undefined,
    sessionId,
    sessionIds,
    serial: typeof p.serial === 'boolean' ? p.serial : undefined,
    stopOnError: typeof p.stopOnError === 'boolean' ? p.stopOnError : undefined,
    switchEngine,
    agentPreset: typeof p.agentPreset === 'string' ? p.agentPreset : undefined,
    handover: p.handover as CronTask['handover'],
    onceAt: typeof p.onceAt === 'number' && Number.isFinite(p.onceAt) ? p.onceAt : undefined,
    onceAfter: p.onceAfter === 'delete' ? 'delete' : p.onceAfter === 'disable' ? 'disable' : undefined,
    enabled: typeof p.enabled === 'boolean' ? p.enabled : true,
    createdAt: typeof p.createdAt === 'number' ? p.createdAt : 0,
  };
  const attachments = await ingestCronAttachments(host, p.attachments, taskId);
  if (attachments.length) task.attachments = attachments;
  wrapAppRpcSync(() => host.apps.cron.save(task));
  return cronList(host);
}

export async function ingestCronAttachments(host: RpcCronSkillHost, raw: unknown, taskId: string): Promise<string[]> {
  const { paths, uploads } = splitCronAttachments(raw);
  if (uploads.length) {
    const root = join(app.getPath('userData'), 'remote-attachments', 'cron-upload');
    const saved = await ingestAttachments(host.deps, sanitizeCronTaskId(taskId), uploads, cronAttachmentLimits(), root);
    paths.push(...saved);
  }
  return paths.slice(0, 64);
}

export function cronDelete(host: RpcCronSkillHost, params: Record<string, unknown>): RemoteCronTask[] {
  const id = str(params.id, 'id', 128);
  wrapAppRpcSync(() => host.apps.cron.remove(id));
  return cronList(host);
}

export function cronTrigger(host: RpcCronSkillHost, params: Record<string, unknown>): Record<string, never> {
  const id = str(params.id, 'id', 128);
  const visible = cronList(host).find((t) => t.id === id);
  if (!visible) throw new RemoteError(4004, 'task not found');
  const onlySessionIds = Array.isArray(params.onlySessionIds)
    ? [...new Set(params.onlySessionIds.filter((x): x is string => typeof x === 'string' && !!x.trim()))].slice(0, 50)
    : undefined;
  const bound = [visible.sessionId, ...(visible.sessionIds ?? [])].filter((x): x is string => !!x);
  if (bound.some((sid) => host.deps.sessions.isUndoing(sid))) throw new RemoteError(4009, 'undoing');
  try {
    host.apps.cron.runNow(id, onlySessionIds);
  } catch (err) {
    throw new RemoteError(-32603, err instanceof Error ? err.message.slice(0, 120) : 'cron_run_failed');
  }
  return {};
}

export async function cronRailAct(host: RpcCronSkillHost, params: Record<string, unknown>): Promise<CronRailActResult & { session: SessionSummary }> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  assertNotUndoing(host.deps.sessions, meta);
  const raw = str(params.decision, 'decision', 16);
  if (raw !== 'move' && raw !== 'copy' && raw !== 'keep') throw new RemoteError(-32602, 'invalid_params: decision');
  const result = wrapAppRpcSync(() => host.apps.cron.railAct(meta.id, raw));
  const fresh = host.deps.sessions.list().find((m) => m.id === meta.id) ?? meta;
  if (result.resolved && isRemoteVisible(fresh)) host.deps.service.push('session.updated', toSessionSummary(fresh));
  log.info(SCOPE, 'cron rail act via remote', { sessionId: meta.id, decision: raw, applied: result.applied.length, remaining: result.remaining.length, resolved: result.resolved });
  return { ...result, session: toSessionSummary(fresh) };
}

export async function skillProposalSave(host: RpcCronSkillHost, params: Record<string, unknown>): Promise<SkillProposalSaveResult> {
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
  const messageId = typeof params.messageId === 'string' ? params.messageId : '';
  const index = typeof params.index === 'number' ? params.index : -1;
  const targets = Array.isArray(params.targets) ? (params.targets as SkillTargetId[]) : [];
  const expectedHash = typeof params.expectedHash === 'string' ? params.expectedHash : undefined;
  const result = await host.apps.skillProposal.save(
    { sessionId, messageId, index, targets, ...(expectedHash !== undefined ? { expectedHash } : {}) },
    { enforceRemoteVisible: true },
  );
  log.info(SCOPE, 'skill proposal saved via remote', { sessionId, messageId, index, ok: result.ok, ...(!result.ok ? { code: result.code } : {}) });
  return result;
}

export async function skillProposalStatus(host: RpcCronSkillHost, params: Record<string, unknown>): Promise<SkillProposalStatusResult> {
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
  const messageId = typeof params.messageId === 'string' ? params.messageId : '';
  return host.apps.skillProposal.status(
    { sessionId, messageId, indexes: params.indexes as number[] | undefined },
    { enforceRemoteVisible: true },
  );
}

/** slash.list — 手机端斜线命令候选（与桌面 IPC.slashList 同口径）。
 *  按 sessionId 取 cwd/engine，无需手机端传路径；pushedCommands 从
 *  SessionManager 记录的 runtimeSnaps 读取（omp/kimi 等引擎推送命令）。 */
export async function slashList(host: RpcCronSkillHost, params: Record<string, unknown>): Promise<RemoteSlashItem[]> {
  if (typeof params.sessionId !== 'string' || !params.sessionId) {
    throw new RemoteError(-32602, 'invalid_params');
  }
  return wrapAppRpc(() => host.apps.skillProposal.listRemoteSlash(params.sessionId as string));
}
