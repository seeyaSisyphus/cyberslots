/**
 * rpcSessionControlHandlers — 队列、打断、压缩、预热、分叉、引擎切换与审批控制 RPC。
 */
import { antigravityAccountPoolSupported, isAntigravityAccountSlot } from '@shared/antigravity';
import type { CodexProviderCatalog, SwitchProviderResult } from '@shared/codexProvider';
import { discoverCodexProviderCatalog } from '../config/codexProviders';
import * as engineCatalogFacade from '../engine/engineCatalogFacade';
import { ProviderSwitchConfirmRequiredError } from '../engine/session/sessionProviderSwitch';
import { isXAgentDispatchUnavailableError } from '@shared/xagentDispatch';
import { hasDispatchSessionLinkItems, sanitizeSessionLinkDraftItems } from '@shared/sessionLink';
import { canCompactSession } from '@shared/sessionActivity';
import type { ModelSwitchEffect } from '@shared/modelSwitchEffect';
import { type EngineSwitchPlan, type GoalControlAction, type SessionMeta, type SteerCancelResult, type SwarmBoardView, type SwarmSnapshot, type TowerInboxView, type TowerSnapshot, coerceEngineId } from '@shared/types';
import { sessionReadOnlyPolicyView } from '@shared/engines/readOnlySpec';
import { assertSessionModeMutable, assertSessionWriteControlAllowed } from '../engine/session/sessionAccessGuard';
import { isRemoteVisible, type EngineInfo, type RemoteQueuedItem, type RemoteRemoveQueuedResult, type RemoteSteerQueuedOutcome, type RemoteSteerQueuedResult, type SidechatOpenResult, type SidechatPromoteResult, type SessionSummary, type SessionRuntimeView } from '@shared/remote';
import type { ApplicationServices } from '../composition/application';
import {
  ASK_FREE_TEXT_UNSUPPORTED_CODE,
  isAskFreeTextUnsupportedError,
} from '../engine/askFreeTextError';
import { log } from '../log/logger';
import { mainLang } from '../i18n';
import { trustService } from '../trust/trustService';
import { RemoteError } from './deviceRegistry';
import { throwAsRemoteError } from './rpcShared';
import { sessionAttachmentLimits } from './attachmentStore';
import { serializeSelections } from '@shared/selectionChips';
import { toSafeMeta, toSessionSummary } from './settingsProjection';
import { SCOPE, type RpcCtx, requireRemoteSession, requireRemoteSessionOrSidechat, requireRemoteSessionOrSidechatAllowArchived, assertNotUndoing, str, MAX_SEND_TEXT_CHARS, MAX_APPROVAL_NOTE_CHARS, optStr, parseHandover, META_FLAG_OPS, type RpcDeps, ingestAttachments, ingestFileAttachments, ingestSelections, ingestXAgentDispatch, wrapAppRpc } from './rpcShared';

export interface RpcSessionControlHost {
  readonly deps: RpcDeps;
  readonly apps: ApplicationServices;
  readonly compactingSessions?: Set<string>;
  engineList(force: boolean): Promise<EngineInfo[]>;
  engineAvailable?: (engine: import('@shared/types').EngineId, force: boolean) => Promise<boolean>;
  hydrateEngineCatalog(meta: SessionMeta): Promise<{ snapMs?: number; hydratorMs?: number } | void>;
  pushRuntime(sessionId: string): void;
}

/** session.goalControl：手机端暂停/继续/清除引擎原生 Goal（桌面 GoalBar 控制面
 *  同语义）。clear 与「同时停止当前回合」的组合由手机端自行先调 session.cancel
 * （同桌面 GoalDeleteDialog 先停后清 —— cancel 内部会先 pause goal 防中断后
 *  自动续跑）。控制动作不做 busy 校验：桌面 GoalBar 随时可点，pause/clear 本身
 *  就是给执行中的 goal 用的。 */
export async function sessionGoalControl(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<Record<string, never>> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const action = str(params.action, 'action', 16) as GoalControlAction;
  if (action !== 'pause' && action !== 'resume' && action !== 'clear') {
    throw new RemoteError(-32602, 'invalid_params: action');
  }
  try {
    assertSessionWriteControlAllowed(meta, 'goalControl');
    await host.apps.sessionDispatch.controlGoal(meta.id, action);
  } catch (err) {
    if (err instanceof RemoteError) throw err;
    if ((err as { code?: string }).code === 'sidechat-guard') throwAsRemoteError(err);
    throw new RemoteError(4000, (err instanceof Error ? err.message : String(err)).slice(0, 160));
  }
  log.info(SCOPE, 'goal control via remote', { sessionId: meta.id, action });
  return {};
}

export async function sessionEnqueue(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ ok: true }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  const text = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
  const hasAttachments = Array.isArray(params.attachments) && params.attachments.length > 0;
  const selections = ingestSelections(host.deps, params.selections, meta);
  if (!text.trim() && !hasAttachments && !selections.length) throw new RemoteError(-32602, 'invalid_params: text');
  if (sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'undoing');
  const busy = meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting';
  if (!busy && !sessions.isDispatching(meta.id)) throw new RemoteError(4005, 'not_busy');
  const clientId = params.clientId === undefined ? undefined : str(params.clientId, 'clientId', 64);
  const goal = params.goal === true;
  const xagentDispatch = ingestXAgentDispatch(params.xagentDispatch, meta, host.deps.settings);
  if (params.sessionLinks !== undefined && (!Array.isArray(params.sessionLinks) || hasDispatchSessionLinkItems(params.sessionLinks))) {
    throw new RemoteError(-32602, 'invalid_params: sessionLinks dispatch requires sessionLink.submit');
  }
  const sessionLinks = sanitizeSessionLinkDraftItems(params.sessionLinks);
  if (goal && xagentDispatch) throw new RemoteError(-32602, 'invalid_params: xagentDispatch');
  const attachmentPaths = [
    ...(await ingestAttachments(host.deps, meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
    ...ingestFileAttachments(host.deps, meta, params.fileAttachments),
  ];
  try {
    await host.apps.sessionDispatch.enqueueRemote({
      sessionId: meta.id,
      text,
      attachments: attachmentPaths.length ? attachmentPaths : undefined,
      clientId,
      goal,
      ...(selections.length ? { selections } : {}),
      ...(xagentDispatch ? { xagentDispatch } : {}),
      ...(sessionLinks ? { sessionLinks } : {}),
    });
  } catch (err) {
    log.warn(SCOPE, 'session enqueue renderer ack failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
    if (isXAgentDispatchUnavailableError(err)) throw new RemoteError(4012, 'xagent_dispatch_unavailable');
    throw new RemoteError(-32000, 'desktop_queue_unavailable');
  }
  log.info(SCOPE, 'session enqueued via remote', { sessionId: meta.id, chars: text.length, attachments: attachmentPaths.length, goal });
  return { ok: true };
}

export async function sessionSteerQueued(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<RemoteSteerQueuedResult> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  const text = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
  const hasAttachments = Array.isArray(params.attachments) && params.attachments.length > 0;
  const selections = params.synced === true ? [] : ingestSelections(host.deps, params.selections, meta);
  // synced 项本身已在桌面队列中携带附件，手机端 guide 时不需重传附件；
  // 因此图片-only 的排队项也允许以空文本引导。
  if (!text.trim() && !hasAttachments && !selections.length && params.synced !== true) throw new RemoteError(-32602, 'invalid_params: text');
  if (sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'undoing');
  const id = params.id === undefined ? undefined : str(params.id, 'id', 64);
  if (params.synced === true) {
    if (!id) throw new RemoteError(-32602, 'invalid_params: id');
    let accepted: boolean | undefined;
    try {
      accepted = await host.apps.sessionDispatch.steerRemoteQueued(meta.id, id, text);
    } catch (err) {
      log.warn(SCOPE, 'queued steer execution failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
      if (isXAgentDispatchUnavailableError(err)) throw new RemoteError(4012, 'xagent_dispatch_unavailable');
      throw new RemoteError(-32000, 'desktop_queue_unavailable');
    }
    if (accepted === false) {
      log.info(SCOPE, 'queued steer held on stop via remote', { sessionId: meta.id, chars: text.length });
      return { ok: true, steered: false, outcome: 'held' };
    }
    log.info(SCOPE, 'queued steer forwarded via remote', { sessionId: meta.id, chars: text.length });
    return { ok: true };
  }
  const busy = meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting';
  if (!busy && !sessions.isDispatching(meta.id)) throw new RemoteError(4005, 'not_busy');
  const xagentDispatch = ingestXAgentDispatch(params.xagentDispatch, meta, host.deps.settings);
  if (params.sessionLinks !== undefined && (!Array.isArray(params.sessionLinks) || hasDispatchSessionLinkItems(params.sessionLinks))) {
    throw new RemoteError(-32602, 'invalid_params: sessionLinks dispatch requires sessionLink.submit');
  }
  const sessionLinks = sanitizeSessionLinkDraftItems(params.sessionLinks);
  const attachmentPaths = [
    ...(await ingestAttachments(host.deps, meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
    ...ingestFileAttachments(host.deps, meta, params.fileAttachments),
  ];
  const engineText = (selections.length ? serializeSelections(selections, mainLang()) : '') + text;
  const steered = await wrapAppRpc(() => host.apps.sessionDispatch.steer({
    sessionId: meta.id,
    text: engineText,
    attachments: attachmentPaths.length ? attachmentPaths : undefined,
    messageId: id,
    ...(selections.length ? { displayText: text, selections } : {}),
    ...(xagentDispatch ? { xagentDispatch } : {}),
    ...(sessionLinks ? { sessionLinks } : {}),
  }));
  const held = !steered && sessions.isUserStopped?.(meta.id) === true;
  const outcome: RemoteSteerQueuedOutcome = steered ? 'steered' : held ? 'held' : 'rejected';
  log.info(SCOPE, 'queued steer via remote', { sessionId: meta.id, chars: text.length, attachments: attachmentPaths.length, steered, outcome });
  return { ok: true, steered, outcome };
}

export async function sessionCancelSteer(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ ok: true; result: SteerCancelResult }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  const messageId = str(params.messageId, 'messageId', 128);
  if (sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'undoing');
  const result = await host.apps.sessionDispatch.cancelSteer(meta.id, messageId);
  log.info(SCOPE, 'steer cancel via remote', { sessionId: meta.id, messageId, result });
  return { ok: true, result };
}

/** session.removeQueued：手机端删除排队项（含已委托桌面的 synced 项）——转发
 *  渲染层按 id 出队桌面队列；未命中（本机项桌面本无对应）幂等视为已删。
 *  等渲染层应用回执后才返回 ok，失败抛错由手机端拉权威快照回滚。 */
export async function sessionRemoveQueued(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<RemoteRemoveQueuedResult> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  const id = str(params.id, 'id', 64);
  const existing =
    typeof sessions.outboxList === 'function'
      ? sessions.outboxList(meta.id)?.find((q) => q.id === id)
      : undefined;
  try {
    await host.apps.sessionDispatch.removeRemoteQueued(meta.id, id);
  } catch (err) {
    log.warn(SCOPE, 'queued remove renderer ack failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
    throw new RemoteError(-32000, 'desktop_queue_unavailable');
  }
  log.info(SCOPE, 'queued item removed via remote', { sessionId: meta.id });
  return {
    ok: true,
    ...(existing?.selections?.length ? { selections: existing.selections } : {}),
    ...(existing?.xagentDispatch ? { xagentDispatch: existing.xagentDispatch } : {}),
    ...(existing?.sessionLinks?.length ? { sessionLinks: existing.sessionLinks } : {}),
  };
}

export async function sessionMoveQueued(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ ok: true }> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  const id = str(params.id, 'id', 64);
  if (typeof params.to !== 'number' || !Number.isInteger(params.to) || params.to < 0) {
    throw new RemoteError(-32602, 'invalid_params: to');
  }
  try {
    await host.apps.sessionDispatch.moveRemoteQueued(meta.id, id, params.to);
  } catch (err) {
    log.warn(SCOPE, 'queued move renderer ack failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
    throw new RemoteError(-32000, 'desktop_queue_unavailable');
  }
  log.info(SCOPE, 'queued item moved via remote', { sessionId: meta.id, to: params.to });
  return { ok: true };
}

export function sessionGetQueued(host: RpcSessionControlHost, params: Record<string, unknown>, ctx?: RpcCtx): { sessionId: string; items: RemoteQueuedItem[] } {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  ctx?.stampSync?.('queues', meta.id, false);
  return { sessionId: meta.id, items: host.deps.service.getQueuedSnapshot(meta.id) };
}

export async function sessionCancel(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ goalPauseFailed?: boolean }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const r = await host.apps.sessionDispatch.cancel(meta.id);
  return { goalPauseFailed: r.goalPauseFailed };
}

export async function sessionCancelSubagents(
  host: RpcSessionControlHost,
  params: Record<string, unknown>,
): Promise<{ cancelled: number; noop: number; failed: number }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const raw = params.subagentIds;
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > 64 ||
    raw.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 128)
  ) {
    throw new RemoteError(-32602, 'subagentIds must be a non-empty string array (≤64, each ≤128)');
  }
  return host.apps.sessionDispatch.cancelSubagents(meta.id, raw as string[]);
}

export async function sessionRetryCancel(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<Record<string, never>> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  host.apps.sessionDispatch.cancelAutoRetry(meta.id);
  return {};
}

export async function sessionRetryNow(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ triggered: boolean }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const triggered = host.apps.sessionDispatch.retryAutoRetryNow?.(meta.id) ?? false;
  return { triggered };
}

export async function sessionContinue(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ continued: boolean }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  if (meta.archived) throw new RemoteError(4003, 'archived');
  assertNotUndoing(sessions, meta);
  const continued = await sessions.continueTurn(meta.id);
  return { continued };
}

/** session.compact — 手机端主动触发上下文压缩（桌面 ContextRing 同款动作）。
 *  压缩是独立回合：running/awaiting 或投递在途时拒绝（与桌面按钮 busy 同口径）；
 *  starting 放行 —— SessionManager.compact 会等引擎启动完成后再执行 /compact。 */
export async function sessionCompact(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<Record<string, never>> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const hostCompacting = typeof sessions.isCompacting === 'function';
  const alreadyCompacting = (hostCompacting ? sessions.isCompacting(meta.id) : false) || host.compactingSessions?.has(meta.id) === true;
  if (
    !canCompactSession({
      archived: meta.archived,
      status: meta.status,
      dispatching: sessions.isDispatching(meta.id),
      undoing: sessions.isUndoing(meta.id),
      compacting: alreadyCompacting,
    })
  ) {
    throw new RemoteError(4009, 'busy');
  }
  if (!hostCompacting) host.compactingSessions?.add(meta.id);
  try {
    await sessions.compact(meta.id);
    log.info(SCOPE, 'context compaction requested via remote', { sessionId: meta.id, engine: meta.engine });
    // 部分引擎提交即返回（codex/KAP），部分等完整回合收尾；统一补一帧
    // runtime，让手机 ContextRing 尽快反映最新状态，后续仍有 usage.update。
    host.pushRuntime(meta.id);
    return {};
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new RemoteError(4000, msg.slice(0, 200));
  } finally {
    if (!hostCompacting) host.compactingSessions?.delete(meta.id);
  }
}

export async function sessionWarmUp(host: RpcSessionControlHost, params: Record<string, unknown>, ctx: RpcCtx): Promise<Record<string, never>> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const runWarm = async (): Promise<{ ms: number; outcome: string }> => {
    const t0 = Date.now();
    const outcome =
      typeof sessions.warmUpDetailed === 'function'
        ? await sessions.warmUpDetailed(meta.id)
        : (await sessions.warmUp(meta.id), 'unknown');
    return { ms: Date.now() - t0, outcome };
  };
  const runHydrate = async (): Promise<{ ms: number; snapMs?: number; hydratorMs?: number }> => {
    const t0 = Date.now();
    const diag = await host.hydrateEngineCatalog(meta);
    return {
      ms: Date.now() - t0,
      ...(diag && typeof diag.snapMs === 'number' ? { snapMs: diag.snapMs } : {}),
      ...(diag && typeof diag.hydratorMs === 'number' ? { hydratorMs: diag.hydratorMs } : {}),
    };
  };

  let warmRes: { ms: number; outcome: string };
  let hydRes: { ms: number; snapMs?: number; hydratorMs?: number };
  // Antigravity 适配器未常驻时先让正式适配器启动并顺带回写槽位目录，避免并行另起第二个 ACP 探针进程；
  // 其余引擎（以及已常驻的 Antigravity）warmUp 与目录水合并行等待，既砍耗时又保住移动端 models.pending 语义。
  const agyNeedsColdStartFirst =
    antigravityAccountPoolSupported(meta.engine) &&
    (typeof sessions.hasLiveAdapter !== 'function' || !sessions.hasLiveAdapter(meta.id));
  if (agyNeedsColdStartFirst) {
    warmRes = await runWarm();
    hydRes = await runHydrate();
  } else {
    [warmRes, hydRes] = await Promise.all([runWarm(), runHydrate()]);
  }
  ctx.diag = {
    engine: meta.engine,
    warmOutcome: warmRes.outcome,
    warmMs: warmRes.ms,
    hydrateMs: hydRes.ms,
    ...(hydRes.snapMs !== undefined ? { snapMs: hydRes.snapMs } : {}),
    ...(hydRes.hydratorMs !== undefined ? { hydratorMs: hydRes.hydratorMs } : {}),
  };
  host.pushRuntime(meta.id);
  return {};
}

/** session.setPinned / session.setLocked — 手机端置顶/锁定状态切换。 */
export function sessionToggleFlag(host: RpcSessionControlHost, params: Record<string, unknown>, field: 'pinned' | 'locked'): Record<string, never> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  const val = params[field] !== undefined ? Boolean(params[field]) : true;
  const cfg = META_FLAG_OPS[field];
  host.deps.sessions[cfg.fn](meta.id, val);
  log.info(SCOPE, val ? cfg.on : cfg.off, { sessionId: meta.id });
  return {};
}

/** session.rename — 手机端重命名会话标题（桌面 ChatView 同款能力）。
 *  不拦 busy：重命名只改 meta 展示态，与引擎回合无冲突（同桌面口径）。
 *  返回权威投影，手机端据标题版本戳拒绝改名前生成的迟到推送与列表快照。 */
export function sessionRename(host: RpcSessionControlHost, params: Record<string, unknown>): SessionSummary {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  const title = str(params.title, 'title', 200).trim();
  if (!title) throw new RemoteError(-32602, 'invalid_params: title');
  if (title.length > 80) throw new RemoteError(-32602, 'invalid_params: title too long');
  sessions.rename(meta.id, title);
  log.info(SCOPE, 'session renamed via remote', { sessionId: meta.id });
  return toSessionSummary(meta);
}

export async function sessionSetModel(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ effect?: ModelSwitchEffect }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const modelId = str(params.modelId, 'modelId', 256);
  const effect = await sessions.setModel(meta.id, modelId);
  // 切模型后思考档值域可能变化：先水合新模型目录再推 runtime，
  // 手机端选择器不会在 models.update 事件帧短暂消失。
  await host.hydrateEngineCatalog(meta);
  host.pushRuntime(meta.id);
  return effect ? { effect } : {};
}

export function sessionSetEffort(host: RpcSessionControlHost, params: Record<string, unknown>): SessionRuntimeView {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const effort = params.effort === null || params.effort === undefined ? null : str(params.effort, 'effort', 64);
  sessions.setEffort(meta.id, effort);
  host.pushRuntime(meta.id);
  return host.deps.service.buildRuntimeView(meta);
}

export async function sessionSetMode(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ mode: string }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const mode = str(params.mode, 'mode', 32);
  if (mode !== 'default' && mode !== 'auto' && mode !== 'yolo') throw new RemoteError(-32602, 'invalid_params: mode');
  let effective: string;
  try {
    assertSessionModeMutable(meta, 'setMode');
    effective = await sessions.setMode(meta.id, mode);
  } catch (err) {
    throwAsRemoteError(err);
  }
  host.pushRuntime(meta.id);
  return { mode: effective };
}

export async function sessionSetPlanMode(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ planMode: boolean }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  if (typeof params.active !== 'boolean') throw new RemoteError(-32602, 'invalid_params: active');
  let planMode: boolean;
  try {
    assertSessionModeMutable(meta, 'setPlanMode');
    planMode = await sessions.setPlanMode(meta.id, params.active);
  } catch (err) {
    throwAsRemoteError(err);
  }
  host.pushRuntime(meta.id);
  return { planMode };
}

/** session.getProviderCatalog — 只读发现指定 Codex Provider 下的可用模型目录（不修改会话）。 */
export async function sessionGetProviderCatalog(
  host: RpcSessionControlHost,
  params: Record<string, unknown>,
): Promise<CodexProviderCatalog> {
  requireRemoteSessionOrSidechatAllowArchived(host.deps.sessions, params.sessionId);
  const providerId = str(params.providerId, 'providerId', 128).trim();
  if (!providerId) throw new RemoteError(-32602, 'invalid_params: providerId');
  const force = params.force === true;
  let snap: Awaited<ReturnType<typeof engineCatalogFacade.loadEngineConfigsSnap>>;
  let canCommitSnap = true;
  if (typeof engineCatalogFacade.loadSingleEngineConfigSnap === 'function') {
    let res = await engineCatalogFacade.loadSingleEngineConfigSnap('codex', force, host.deps.settings);
    if (res.invalidated) {
      res = await engineCatalogFacade.loadSingleEngineConfigSnap('codex', false, host.deps.settings);
    }
    snap = res.snap;
    canCommitSnap = !res.invalidated;
  } else {
    snap = await engineCatalogFacade.loadEngineConfigsSnap(force, host.deps.settings);
  }
  if (canCommitSnap) host.deps.service.setCodexConfigSnapshot?.(snap.codex);
  return discoverCodexProviderCatalog(providerId, {
    home: snap.codex.home,
    version: snap.codex.version,
    force,
  });
}

/** session.switchProvider — 会话级切换 Codex Provider 与目标模型（有历史时默认直接重建并携带本地历史；显式 `confirmRebuild: false` 时拒绝）。 */
export async function sessionSwitchProvider(
  host: RpcSessionControlHost,
  params: Record<string, unknown>,
): Promise<{ result: SwitchProviderResult; session: SessionSummary; runtime: SessionRuntimeView }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const providerId = str(params.providerId, 'providerId', 128).trim();
  if (!providerId) throw new RemoteError(-32602, 'invalid_params: providerId');
  const modelId = optStr(params.modelId, 256);
  const useProviderDefault = params.useProviderDefault === true;
  const effort = params.effort === null ? null : optStr(params.effort, 64);
  const confirmRebuild =
    params.confirmRebuild === true
      ? true
      : params.confirmRebuild === false
        ? false
        : undefined;
  let result: SwitchProviderResult;
  try {
    result = await sessions.switchProvider({
      sessionId: meta.id,
      providerId,
      ...(modelId ? { modelId } : {}),
      ...(useProviderDefault ? { useProviderDefault: true } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(confirmRebuild !== undefined ? { confirmRebuild } : {}),
    });
  } catch (err) {
    if (err instanceof ProviderSwitchConfirmRequiredError) {
      throw new RemoteError(4092, err.message, { code: err.code });
    }
    if (err instanceof RemoteError) throw err;
    if ((err as { code?: string }).code === 'sidechat-guard') throwAsRemoteError(err);
    throw new RemoteError(4000, (err instanceof Error ? err.message : String(err)).slice(0, 500));
  }
  const updated = sessions.metaOf?.(meta.id) ?? sessions.list().find((s) => s.id === meta.id) ?? meta;
  const initialSummary = toSessionSummary(updated);
  if (isRemoteVisible(updated)) host.deps.service.push('session.updated', initialSummary);
  await host.hydrateEngineCatalog(updated);
  host.pushRuntime(meta.id);
  const latest = sessions.metaOf?.(meta.id) ?? sessions.list().find((s) => s.id === meta.id) ?? updated;
  const summary = toSessionSummary(latest);
  const baseRuntime = host.deps.service.buildRuntimeView(latest);
  const cursor = host.deps.service.getRuntimeCursor?.(meta.id);
  const runtime = cursor ? { ...baseRuntime, ...cursor } : baseRuntime;
  log.info(SCOPE, 'codex provider switched for session via remote', {
    sessionId: meta.id,
    providerId: result.providerId,
    modelId: result.modelId,
    rebuiltThread: result.rebuiltThread,
  });
  return { result, session: summary, runtime };
}

/** session.switchAntigravityAccount — 手动切换单条 Antigravity 会话的绑定账号槽位。 */
export async function sessionSwitchAntigravityAccount(
  host: RpcSessionControlHost,
  params: Record<string, unknown>,
): Promise<{ session: SessionSummary }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  if (!isAntigravityAccountSlot(params.slot)) throw new RemoteError(-32602, 'invalid_params: slot');
  let updated: SessionMeta;
  try {
    updated = await sessions.switchAntigravityAccount(meta.id, params.slot);
  } catch (err) {
    throw err instanceof RemoteError
      ? err
      : new RemoteError(4000, (err instanceof Error ? err.message : String(err)).slice(0, 500));
  }
  const summary = toSessionSummary(updated);
  if (isRemoteVisible(updated)) host.deps.service.push('session.updated', summary);
  await host.hydrateEngineCatalog(updated);
  host.pushRuntime(meta.id);
  log.info(SCOPE, 'antigravity account switched for session via remote', { sessionId: meta.id, slot: params.slot });
  return { session: summary };
}

export async function sessionSetSwarm(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<null> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  if (typeof params.active !== 'boolean') throw new RemoteError(-32602, 'invalid_params: active');
  try {
    assertSessionWriteControlAllowed(meta, 'setSwarm');
    await sessions.setSwarm(meta.id, params.active);
  } catch (err) {
    if (err instanceof RemoteError) throw err;
    if ((err as { code?: string }).code === 'sidechat-guard') throwAsRemoteError(err);
    throw new RemoteError(4000, (err instanceof Error ? err.message : String(err)).slice(0, 500));
  }
  host.pushRuntime(meta.id);
  return null;
}

/**
 * session.setTower — 手机端开关塔（kimi 原生 `tower_mode`）。
 *
 * **base 恒不传 = 引擎用当前分支**：`SessionManager.assertTowerBaseSafe` 明确
 * 「不给 base = 引擎用当前分支（已存在）→ 安全，无需校验」，与官方 TUI `/tower on`、
 * Web 🗼 同一口径。分支选择器（桌面 `TowerToggle` 的 base 下拉）留在桌面 ——
 * 手机端不引入第二个选择面，改由二次确认把后果讲清（开塔会 `git checkout -b`
 * 切走主检出，属有副作用动作）。
 *
 * **能力门禁不在此硬编码**（契约 200/311）：无原生面的引擎由 `sessions.setTower`
 * 自己抛「引擎 X 不支持原生塔模式」，与桌面 IPC 走同一条通路、同一份判据。
 * 开塔前的 git 前置校验（非仓库 / base 不存在）同样在 `SessionManager` 内完成，
 * 本处只做参数形状校验、业务错误透传与运行时回声。
 */
export async function sessionSetTower(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<null> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  if (typeof params.active !== 'boolean') throw new RemoteError(-32602, 'invalid_params: active');
  try {
    assertSessionWriteControlAllowed(meta, 'setTower');
    await sessions.setTower(meta.id, params.active);
  } catch (err) {
    // 塔的占用 / 实验开关 / 前置校验错误必须到达手机，不能落入统一的 internal_error 掩码。
    if (err instanceof RemoteError) throw err;
    if ((err as { code?: string }).code === 'sidechat-guard') throwAsRemoteError(err);
    throw new RemoteError(4000, (err instanceof Error ? err.message : String(err)).slice(0, 500));
  }
  host.pushRuntime(meta.id);
  return null;
}

/**
 * session.towerInbox — 当前对话实例的塔收件箱（只读投影，最新在前）。
 *
 * **只读红线**：不写盘、**不推进引擎的已读水位线** —— 那只有 `TowerInbox` 工具能做；
 * 代读顺手标已读会绕过 worker 的「未读未清不得 completed」闸门（协议正确性）。
 * 纯读盘，故与 `session.setTower` 不同：**不需要 ensureRuntime**，也不推 runtime。
 */
export async function sessionTowerInbox(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<TowerInboxView> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  return sessions.towerInboxFor(meta.id);
}

/**
 * session.towerSnapshot — 手机端手动刷新当前对话的塔看板（重读本实例 state.json）。
 *
 * **只读**：与 `session.towerInbox` 同一条边界 —— 不写盘、不动引擎状态。
 * 与桌面 `session:tower-snapshot` IPC 复用同一个 `refreshTowerSnapshot`。
 *
 * `force` 是必需的：主进程只在**实质变化**时推 `tower.snapshot` 事件
 * （`readAt` 刻意不进比较）。远端没有「IPC 返回值就地回写」那种本地通道 ——
 * 手机端只靠推送更新 runtime，不 force 就等于「用户点了刷新，主进程读过了，
 * 但谁也没收到新 readAt」，年龄不动、看板不响（假死）。
 * 手动刷新是**用户主动动作**，推一帧不构成噪声（自动触发点才需要去重）。
 */
export async function sessionTowerSnapshot(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<TowerSnapshot> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  const snap = await sessions.refreshTowerSnapshot(meta.id, { force: true });
  // 会话在读盘期间被删：如实报错，绝不回一个编造的空快照。
  if (!snap) throw new RemoteError(4004, 'session not found');
  return snap;
}

/**
 * session.swarmSnapshot — 手机端手动刷新当前对话的 Antigravity Swarm 看板快照（纯只读）。
 */
export async function sessionSwarmSnapshot(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<SwarmSnapshot> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechatAllowArchived(sessions, params.sessionId);
  const snap = await sessions.refreshSwarmSnapshot(meta.id, { force: true });
  if (!snap) throw new RemoteError(4004, 'session not found');
  return snap;
}

/**
 * session.swarmBoard — 手机端读取当前对话的完整 Swarm 消息板（纯只读，不推进已读游标）。
 */
export async function sessionSwarmBoard(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<SwarmBoardView> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechatAllowArchived(sessions, params.sessionId);
  return sessions.swarmBoardFor(meta.id);
}

/** sidechat.open — 手机端打开（或复用）某会话的只读分支。幂等：同父已有活
 *  分支直接返回（每会话一个分支，移动端语义）；否则 fork 新分支。分支的
 *  plan 隔离与引擎默认思考档由 `SessionManager.fork` 统一落定（与桌面
 *  openSidechat 同一条链），这里不再补写，避免双端各抄一份漂移。 */
export async function sidechatOpen(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<SidechatOpenResult> {
  const parent = requireRemoteSession(host.deps.sessions, params.parentId);
  const { meta } = await wrapAppRpc(() =>
    host.apps.sessionDispatch.openSidechat(parent.id, { reuseExisting: true, warmUp: true }),
  );
  await host.hydrateEngineCatalog(meta);
  host.pushRuntime(meta.id);
  return {
    ...toSafeMeta(meta),
    forkSeedCount: meta.forkSeedCount,
    forkAnchorText: meta.forkAnchorText,
    readOnlyPolicy: sessionReadOnlyPolicyView({
      ...meta,
      toolMode: host.deps.sessions.readOnlyToolModeFor?.(meta.id),
    }),
  };
}

export async function sessionFork(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ sessionId: string; session: SessionSummary }> {
  const sessions = host.deps.sessions;
  const parent = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, parent);
  const created = await wrapAppRpc(() => host.apps.sessionDispatch.forkSession(parent.id));
  const session = toSessionSummary(created);
  host.deps.sessions.notifyMetasChanged();
  host.deps.service.push('session.updated', session);
  log.info(SCOPE, 'session forked via remote', { sessionId: created.id, parentId: parent.id, engine: created.engine });
  return { sessionId: created.id, session };
}

/** sidechat.promote — 将活跃只读 Sidechat 转正为挂在原父会话下的正式 fork（保留原 Sidechat、不挂 cronRail）。 */
export async function sidechatPromote(
  host: RpcSessionControlHost,
  params: Record<string, unknown>,
): Promise<SidechatPromoteResult<SessionSummary>> {
  const sessions = host.deps.sessions;
  const sidechat = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  if (!sidechat.sidechat) {
    throw new RemoteError(4004, 'sidechat_not_found');
  }
  if (sessions.isUndoing(sidechat.id)) {
    throw new RemoteError(4009, 'undoing', { reason: 'busy' });
  }
  const opId = params.opId === undefined ? undefined : str(params.opId, 'opId', 64);
  if (opId !== undefined && !opId.trim()) {
    throw new RemoteError(-32602, 'invalid_params: opId');
  }
  const created = await wrapAppRpc(() => host.apps.sessionDispatch.promoteSidechat(sidechat.id, opId));
  const session = toSessionSummary(created);
  host.deps.sessions.notifyMetasChanged();
  host.deps.service.push('session.updated', session);
  log.info(SCOPE, 'sidechat promoted via remote', {
    sessionId: created.id,
    sidechatId: sidechat.id,
    parentId: created.parentId,
    engine: created.engine,
  });
  return { sessionId: created.id, session };
}

export async function sessionEngineSwitchPlan(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<EngineSwitchPlan> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const engineId = coerceEngineId(str(params.engineId, 'engineId', 64));
  const available = host.engineAvailable
    ? await host.engineAvailable(engineId, false)
    : Boolean((await host.engineList(false)).find((e) => e.id === engineId)?.available);
  if (!available) throw new RemoteError(-32602, 'engine_unavailable');
  return sessions.planEngineSwitch(meta.id, engineId, {
    modelId: optStr(params.modelId, 256),
    effort: optStr(params.effort, 64),
    agentPreset: optStr(params.agentPreset, 64),
  });
}

export async function sessionForkToEngine(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ newSessionId: string; session: SessionSummary; inPlace: boolean }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const prevEngine = meta.engine;
  const prevSlot = meta.antigravityAccountSlot;
  const engineId = coerceEngineId(str(params.engineId, 'engineId', 64));
  const available = host.engineAvailable
    ? await host.engineAvailable(engineId, false)
    : Boolean((await host.engineList(false)).find((e) => e.id === engineId)?.available);
  if (!available) throw new RemoteError(-32602, 'engine_unavailable');
  const handover = parseHandover(params.handover);
  const modelId = optStr(params.modelId, 256);
  const effort = optStr(params.effort, 64);
  const agentPreset = optStr(params.agentPreset, 64);
  const switchOpts =
    modelId === undefined && effort === undefined && agentPreset === undefined && !handover
      ? undefined
      : { ...(handover ? { handover } : {}), modelId, effort, agentPreset };
  const created = await wrapAppRpc(() => host.apps.sessionDispatch.forkToEngine(meta.id, engineId, switchOpts));
  const inPlace = created.id === meta.id;
  const engineChanged = engineId !== prevEngine;
  const slotChanged = created.antigravityAccountSlot !== prevSlot;
  if (engineChanged || slotChanged || !inPlace) {
    host.deps.service.invalidateRuntime(created.id);
    await host.hydrateEngineCatalog(created);
    host.pushRuntime(created.id);
  }
  if (inPlace) void sessions.warmUp(created.id);
  host.deps.sessions.notifyMetasChanged();
  log.info(SCOPE, 'fork to engine ok', { sessionId: meta.id, engineId, newSessionId: created.id, inPlace, engineChanged });
  return { newSessionId: created.id, session: toSessionSummary(created), inPlace };
}

export async function approvalRespond(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ ok: true; alreadyResolved?: boolean }> {
  const tracker = host.deps.tracker;
  const sessionId = str(params.sessionId, 'sessionId', 128);
  const requestId = str(params.requestId, 'requestId', 256);
  // 超限显式拒收（**不得静默截断**）：批注清单/长自定义回答被截断而 UI 报成功，
  // 是「批注丢了但用户不知道」的最隐蔽形态。上限与 note 语义匹配（8000 字符）。
  const rawNote = typeof params.note === 'string' && params.note.length > 0 ? params.note : undefined;
  if (rawNote && rawNote.length > MAX_APPROVAL_NOTE_CHARS) {
    throw new RemoteError(-32602, `invalid_params: note too long (max ${MAX_APPROVAL_NOTE_CHARS})`);
  }
  const note = rawNote;
  const optionId = params.optionId as string | string[] | null | undefined;

  const card = tracker.get(sessionId, requestId);
  if (!card) {
    // 双端竞态/超时兜底：卡已不在，但 question 通知可能仍挂在通知中心。
    host.deps.notifications.markReadForRequest(sessionId, requestId);
    return { ok: true, alreadyResolved: true };
  }

  if (card.isQuestion && note !== undefined && note.trim().length > 0 && card.allowFreeText === false) {
    throw new RemoteError(-32602, ASK_FREE_TEXT_UNSUPPORTED_CODE);
  }

  // 校验 optionId：
  const validIds = new Set(card.options.map((o) => o.optionId));
  const toolLayer =
    requestId.startsWith('browser:') ||
    requestId.startsWith('computer:') ||
    card.origin === 'browser' ||
    card.origin === 'computer';
  if (Array.isArray(optionId)) {
    if (!card.isQuestion || !card.multiSelect) throw new RemoteError(-32602, 'invalid_params: multiSelect required');
    if (optionId.some((o) => !validIds.has(o))) throw new RemoteError(-32602, 'invalid_params: unknown optionId');
  } else if (typeof optionId === 'string') {
    if (!toolLayer && !validIds.has(optionId) && optionId !== '__back__') {
      throw new RemoteError(-32602, 'invalid_params: unknown optionId');
    }
  } else if (optionId != null) {
    throw new RemoteError(-32602, 'invalid_params: optionId');
  } else if ('optionId' in params) {
    // **显式 null = 取消该提问**（与桌面 IPC 传 `optionId: undefined` 同语义）。
    // 必须用 `'optionId' in params` 而不是 `optionId == null` 来判定：JSON 里
    // 字段缺失与显式 null 都会反序列化成 null，只有键存在性分得开两者。
    // 仅提问卡可取消 —— 审批卡不设取消入口（桌面同规：审批必须明确「允许/拒绝」，
    // 不替用户做沉默的拒绝决定），带 null 到达一律按参数错误拒收。
    if (!card.isQuestion) throw new RemoteError(-32602, 'invalid_params: optionId required');
    // 落到下方 answerPermission(…, optionId ?? undefined)，各引擎适配器的
    // `!optionId` 分支即整批取消（claude 还会把 message 区分为「用户取消」）。
  } else if (!(card.isQuestion && note)) {
    // 自由文本提问允许缺省 optionId 只提交 note；其余必须有选项。
    throw new RemoteError(-32602, 'invalid_params: optionId required');
  }
  // 审片栏/会话内审批完成与通知置已读统经 SessionDispatchAppService 收口。
  try {
    await host.apps.sessionDispatch.answerPermission({
      sessionId,
      requestId,
      optionId: optionId ?? undefined,
      note,
    });
  } catch (err) {
    if (isAskFreeTextUnsupportedError(err)) {
      throw new RemoteError(-32602, ASK_FREE_TEXT_UNSUPPORTED_CODE);
    }
    throw err;
  }
  return { ok: true };
}

/** trust.confirm：手机端信任确认（untrusted 流程第二步），写本程序记录并
 *  传播引擎原生状态；返回体只含 propagated/warning 摘要，无敏感字段。 */
export async function trustConfirm(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ propagated: boolean; warning?: string }> {
  const engineId = coerceEngineId(str(params.engine, 'engine', 64));
  const cwd = str(params.cwd, 'cwd', 1024);
  const r = await trustService.confirm(engineId, cwd);
  log.info(SCOPE, 'trust confirmed via remote', { engine: engineId });
  return { propagated: r.propagated, ...(r.warning ? { warning: r.warning } : {}) };
}
