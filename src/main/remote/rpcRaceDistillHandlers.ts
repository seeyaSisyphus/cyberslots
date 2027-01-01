/**
 * rpcRaceDistillHandlers — 通道 A 异步需求提炼远端 RPC 处理函数。
 * 复用 `requireRemoteSession` 守卫远端会话可见性，严格校验入参后统一委托 `apps.raceControl.distill*`。
 */

import { isRaceWorkflowMode } from '@shared/race';
import type { RaceDistillJobSnapshot, RaceDistillStartRequest } from '@shared/raceDistill';
import { normalizeEngineId, type EngineId } from '@shared/types';
import { RemoteError } from './deviceRegistry';
import type { RpcRaceHost } from './rpcRaceHandlers';
import { requireRemoteSession, str, wrapAppRpc, wrapAppRpcSync } from './rpcShared';

function optionalStr(params: Record<string, unknown>, key: string, maxLen: number): string | undefined {
  if (params[key] === undefined) return undefined;
  return str(params[key], key, maxLen);
}

export async function raceDistillStart(
  host: RpcRaceHost,
  params: Record<string, unknown>,
): Promise<{ taskId: string }> {
  const meta = requireRemoteSession(host.deps.sessions, params.hostSessionId);
  if (!isRaceWorkflowMode(params.mode)) {
    throw new RemoteError(-32602, 'invalid_params: mode');
  }
  const launchRunId = str(params.launchRunId, 'launchRunId', 128).trim();
  if (!launchRunId) {
    throw new RemoteError(-32602, 'invalid_params: launchRunId');
  }
  let engine: EngineId | undefined;
  if (params.engine !== undefined) {
    const rawEngine = str(params.engine, 'engine', 64).trim();
    const normalized = rawEngine ? normalizeEngineId(rawEngine) : undefined;
    if (!normalized) throw new RemoteError(-32602, 'invalid_params: engine');
    engine = normalized;
  }
  const contextRecipe = optionalStr(params, 'contextRecipe', 256_000);
  const userPrefix = optionalStr(params, 'userPrefix', 64_000);
  const previousDraft = optionalStr(params, 'previousDraft', 128_000);
  const userEdits = optionalStr(params, 'userEdits', 128_000);
  const modelId = optionalStr(params, 'modelId', 200);
  const effort = optionalStr(params, 'effort', 64);
  const inheritedImageLimit =
    typeof params.inheritedImageLimit === 'number' && Number.isFinite(params.inheritedImageLimit) && params.inheritedImageLimit >= 0
      ? Math.floor(params.inheritedImageLimit)
      : undefined;

  const req: RaceDistillStartRequest = {
    hostSessionId: meta.id,
    mode: params.mode,
    launchRunId,
    ...(inheritedImageLimit !== undefined ? { inheritedImageLimit } : {}),
    ...(contextRecipe !== undefined ? { contextRecipe } : {}),
    ...(userPrefix !== undefined ? { userPrefix } : {}),
    ...(previousDraft !== undefined ? { previousDraft } : {}),
    ...(userEdits !== undefined ? { userEdits } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(effort !== undefined ? { effort } : {}),
  };
  return wrapAppRpc(() => host.apps.raceControl.distillStart(req));
}

export async function raceDistillCancel(
  host: RpcRaceHost,
  params: Record<string, unknown>,
): Promise<{ cancelled: boolean }> {
  const meta = requireRemoteSession(host.deps.sessions, params.hostSessionId);
  let taskId: string | undefined;
  if (params.taskId !== undefined) {
    const raw = str(params.taskId, 'taskId', 200).trim();
    if (!raw) throw new RemoteError(-32602, 'invalid_params: taskId');
    taskId = raw;
  }
  return wrapAppRpc(() => host.apps.raceControl.distillCancel(meta.id, taskId));
}

export function raceDistillGet(
  host: RpcRaceHost,
  params: Record<string, unknown>,
): RaceDistillJobSnapshot | null {
  const meta = requireRemoteSession(host.deps.sessions, params.hostSessionId);
  let taskId: string | undefined;
  if (params.taskId !== undefined) {
    const raw = str(params.taskId, 'taskId', 200).trim();
    if (!raw) throw new RemoteError(-32602, 'invalid_params: taskId');
    taskId = raw;
  }
  return wrapAppRpcSync(() => host.apps.raceControl.distillGet(meta.id, taskId));
}
