/**
 * rpcSessionControlHandlers — 队列、打断、压缩、预热、分叉、引擎切换与审批控制 RPC。
 */
import { isAntigravityAccountSlot } from '@shared/antigravity';
import { canCompactSession } from '@shared/sessionActivity';
import { type EngineSwitchPlan, type GoalControlAction, type SessionMeta, type SteerCancelResult, type SwarmBoardView, type SwarmSnapshot, type TowerInboxView, type TowerSnapshot, coerceEngineId } from '@shared/types';
import { isRemoteVisible, type EngineInfo, type RemoteQueuedItem, type RemoteRemoveQueuedResult, type RemoteSteerQueuedResult, type SidechatOpenResult, type SessionSummary, type SessionRuntimeView } from '@shared/remote';
import { attachCronRail } from '../cron/rail';
import { log } from '../log/logger';
import { trustService } from '../trust/trustService';
import { RemoteError } from './deviceRegistry';
import { sessionAttachmentLimits } from './attachmentStore';
import { serializeSelections } from '@shared/selectionChips';
import { toSafeMeta, toSessionSummary } from './settingsProjection';
import { SCOPE, type RpcCtx, requireRemoteSession, requireRemoteSessionOrSidechat, requireRemoteSessionOrSidechatAllowArchived, assertNotUndoing, str, MAX_SEND_TEXT_CHARS, MAX_APPROVAL_NOTE_CHARS, optStr, parseHandover, META_FLAG_OPS, type RpcDeps, ingestAttachments, ingestFileAttachments, ingestSelections } from './rpcShared';

export interface RpcSessionControlHost {
  readonly deps: RpcDeps;
  readonly compactingSessions?: Set<string>;
  engineList(force: boolean): Promise<EngineInfo[]>;
  hydrateEngineCatalog(meta: SessionMeta): Promise<void>;
  pushRuntime(sessionId: string): void;
}

/** session.goalControl：手机端暂停/继续/清除引擎原生 Goal（桌面 GoalBar 控制面
 *  同语义）。clear 与「同时停止当前回合」的组合由手机端自行先调 session.cancel
 * （同桌面 GoalDeleteDialog 先停后清 —— cancel 内部会先 pause goal 防中断后
 *  自动续跑）。控制动作不做 busy 校验：桌面 GoalBar 随时可点，pause/clear 本身
 *  就是给执行中的 goal 用的。 */
export async function sessionGoalControl(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<Record<string, never>> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const action = str(params.action, 'action', 16) as GoalControlAction;
  if (action !== 'pause' && action !== 'resume' && action !== 'clear') {
    throw new RemoteError(-32602, 'invalid_params: action');
  }
  try {
    await sessions.controlGoal(meta.id, action);
  } catch (err) {
    // 同 sessionGoalSet：「引擎不支持原生 Goal」等业务错误透传，不吃 -32603 掩码。
    throw err instanceof RemoteError ? err : new RemoteError(4000, (err instanceof Error ? err.message : String(err)).slice(0, 160));
  }
  log.info(SCOPE, 'goal control via remote', { sessionId: meta.id, action });
  return {};
}

/** session.enqueue：手机端在会话忙碌时排队 —— 委托给桌面渲染层队列（唯一
 *  权威）：桌面同款可见、outbox.json 落盘、回合结束自动派发；手机端只镜像
 *  展示不重复派发。真正空闲（无运行态且无投递在途）才回 4005，手机端降级为直接发送。 */
export async function sessionEnqueue(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ ok: true }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  const text = str(params.text, 'text', MAX_SEND_TEXT_CHARS);
  const hasAttachments = Array.isArray(params.attachments) && params.attachments.length > 0;
  const selections = ingestSelections(host.deps, params.selections, meta);
  if (!text.trim() && !hasAttachments && !selections.length) throw new RemoteError(-32602, 'invalid_params: text');
  if (sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'undoing');
  const busy = meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting';
  // 投递在途（dispatching）同样是忙碌态：桌面 Composer 在 dispatching 期间也会把
  // 新消息折进 outbox。此前把 dispatching 当 not_busy，手机会退回 session.send，
  // 产生「主对话气泡闪一下再进等待队列」的双跳。
  if (!busy && !sessions.isDispatching(meta.id)) throw new RemoteError(4005, 'not_busy');
  const clientId = params.clientId === undefined ? undefined : str(params.clientId, 'clientId', 64);
  // goal 标记随队列项落桌面 FIFO（桌面 QueuedMessage.goal），回合结束派发时
  // 走 setGoalTo 而非普通 prompt —— 与桌面 Composer 目标模式 busy 入队同语义。
  const goal = params.goal === true;
  const attachmentPaths = [
    ...(await ingestAttachments(host.deps, meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
    ...ingestFileAttachments(host.deps, meta, params.fileAttachments),
  ];
  // ack 红线：必须等渲染层实际应用队列变更（桌面队列是唯一权威：可见/outbox
  // 落盘/回合结束派发）。渲染帧不可用/回执超时/应用失败 → 抛错让手机端走本机
  // 兜底队列（带 fallbackForClientId 防双发），绝不返回「假成功」。
  try {
    await sessions.enqueueRemote(
      meta.id,
      text,
      attachmentPaths.length ? attachmentPaths : undefined,
      clientId,
      goal,
      ...(selections.length ? [{ selections }] : []),
    );
  } catch (err) {
    log.warn(SCOPE, 'session enqueue renderer ack failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
    throw new RemoteError(-32000, 'desktop_queue_unavailable');
  }
  log.info(SCOPE, 'session enqueued via remote', { sessionId: meta.id, chars: text.length, attachments: attachmentPaths.length, goal });
  return { ok: true };
}

/** session.steerQueued：手机端引导排队消息进当前回合（桌面 QueuePanel steer
 *  同语义）。synced 项（已委托桌面队列）转发 remote.steer 事件给渲染层，按
 *  id 命中队列项后走桌面 steerQueued 全语义（空闲→直接发送 / 注入 / 不可
 *  注入降级队首），故不做忙碌前置校验；本机队列项（桌面不知道）忙碌时直接
 *  走 SessionManager.steer 注入运行中回合，返回 steered 供手机端决定移除或
 *  降级队首。空闲回 4005，手机端降级直发。 */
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
    // 等渲染层应用回执；未命中队列项/渲染帧不可用 → 抛错让手机端清 steering
    // 并拉权威快照对账，不再「toast 已请求引导但桌面从未收到」。超窗只代表
    // 本次 RPC 不再等待：原操作可能仍在途，返回 pending，迟到 ack 不改已回结果。
    try {
      await sessions.steerRemoteQueued(meta.id, id, text);
    } catch (err) {
      log.warn(SCOPE, 'queued steer execution failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
      throw new RemoteError(-32000, 'desktop_queue_unavailable');
    }
    log.info(SCOPE, 'queued steer forwarded via remote', { sessionId: meta.id, chars: text.length });
    return { ok: true };
  }
  const busy = meta.status === 'starting' || meta.status === 'running' || meta.status === 'awaiting';
  if (!busy && !sessions.isDispatching(meta.id)) throw new RemoteError(4005, 'not_busy');
  const attachmentPaths = [
    ...(await ingestAttachments(host.deps, meta.id, params.attachments, sessionAttachmentLimits(meta.engine))),
    ...ingestFileAttachments(host.deps, meta, params.fileAttachments),
  ];
  const engineText = (selections.length ? serializeSelections(selections) : '') + text;
  const steered = selections.length
    ? await sessions.steer(meta.id, engineText, attachmentPaths.length ? attachmentPaths : undefined, id, text, selections)
    : await sessions.steer(meta.id, engineText, attachmentPaths.length ? attachmentPaths : undefined, id);
  if (steered) host.deps.xagent?.onParentUserTurn(meta.id);
  log.info(SCOPE, 'queued steer via remote', { sessionId: meta.id, chars: text.length, attachments: attachmentPaths.length, steered });
  return { ok: true, steered };
}

/** session.cancelSteer：手机端撤回一条已受理、尚未消费的 steer。
 *  返回引擎裁决（cancelled/consumed/unsupported/unknown）；手机端按结果清
 *  steering 或如实提示，不静默删除队列项。 */
export async function sessionCancelSteer(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ ok: true; result: SteerCancelResult }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  const messageId = str(params.messageId, 'messageId', 128);
  if (sessions.isUndoing(meta.id)) throw new RemoteError(4009, 'undoing');
  const result = await sessions.cancelSteer(meta.id, messageId);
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
    await sessions.removeRemoteQueued(meta.id, id);
  } catch (err) {
    log.warn(SCOPE, 'queued remove renderer ack failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
    throw new RemoteError(-32000, 'desktop_queue_unavailable');
  }
  log.info(SCOPE, 'queued item removed via remote', { sessionId: meta.id });
  return existing?.selections?.length ? { ok: true, selections: existing.selections } : { ok: true };
}

/** session.moveQueued：手机端拖拽排序（含 synced 项）——转发渲染层按 id 移到
 *  同序位；两端队列顺序通常一致，分歧时以桌面重排结果为准。同样等回执。 */
export async function sessionMoveQueued(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ ok: true }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  const id = str(params.id, 'id', 64);
  if (typeof params.to !== 'number' || !Number.isInteger(params.to) || params.to < 0) {
    throw new RemoteError(-32602, 'invalid_params: to');
  }
  try {
    await sessions.moveRemoteQueued(meta.id, id, params.to);
  } catch (err) {
    log.warn(SCOPE, 'queued move renderer ack failed', { sessionId: meta.id }, err instanceof Error ? err : undefined);
    throw new RemoteError(-32000, 'desktop_queue_unavailable');
  }
  log.info(SCOPE, 'queued item moved via remote', { sessionId: meta.id, to: params.to });
  return { ok: true };
}

/** session.getQueued：拉取桌面排队队列投影（手机页面打开/重连时对账一次，
 *  后续增量靠 session.queued 推送）。数据源 = 渲染层推送维护的镜像。 */
export function sessionGetQueued(host: RpcSessionControlHost, params: Record<string, unknown>): { sessionId: string; items: RemoteQueuedItem[] } {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  return { sessionId: meta.id, items: host.deps.service.getQueuedSnapshot(meta.id) };
}

export async function sessionCancel(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ goalPauseFailed?: boolean }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const r = await sessions.cancel(meta.id);
  return { goalPauseFailed: r.goalPauseFailed };
}

/** session.cancelSubagents — 单独取消运行中的后台子代理（不打断主回合）。
 *  与桌面 IPC 同一条主进程链路；引擎对已结束/未知 id 返回 no-op 成功。 */
export async function sessionCancelSubagents(
  host: RpcSessionControlHost,
  params: Record<string, unknown>,
): Promise<{ cancelled: number; noop: number; failed: number }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const raw = params.subagentIds;
  // 上界与相邻方法同口径：每个 id 都是串行引擎 RPC（单次最长 60s），
  // 超长数组可让 handler 挂很久 —— 数组 ≤64、单 id ≤128（引擎 id 远短于此）。
  if (
    !Array.isArray(raw) ||
    raw.length === 0 ||
    raw.length > 64 ||
    raw.some((id) => typeof id !== 'string' || id.length === 0 || id.length > 128)
  ) {
    throw new RemoteError(-32602, 'subagentIds must be a non-empty string array (≤64, each ≤128)');
  }
  return sessions.cancelSubagents(meta.id, raw as string[]);
}

/** session.retryCancel — 取消回合级自动重试（客户端链或 omp 引擎内重试）。
 *  与桌面取消按钮同一条主进程链路（SessionManager.cancelAutoRetry）；无在途
 *  重试时 no-op。幂等：引擎侧已结束的重试由适配器 no-op 承接。 */
export async function sessionRetryCancel(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<Record<string, never>> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  sessions.cancelAutoRetry(meta.id);
  return {};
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
  const t0 = Date.now();
  await sessions.warmUp(meta.id);
  const warmMs = Date.now() - t0;
  // 目录水合：codex/kimi 等引擎不发 thinking.update，思考档位从引擎目录补齐
  // 并立即回推 runtime —— 手机打开会话后选择器即有可选项。
  const t1 = Date.now();
  await host.hydrateEngineCatalog(meta);
  // 成因：引擎预热与目录水合各占多少 —— 线上 4.5s 那次两者都有嫌疑。
  ctx.diag = { warmMs, hydrateMs: Date.now() - t1 };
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

export async function sessionSetModel(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<Record<string, never>> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSessionOrSidechat(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const modelId = str(params.modelId, 'modelId', 256);
  await sessions.setModel(meta.id, modelId);
  // 切模型后思考档值域可能变化：先水合新模型目录再推 runtime，
  // 手机端选择器不会在 models.update 事件帧短暂消失。
  await host.hydrateEngineCatalog(meta);
  host.pushRuntime(meta.id);
  return {};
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
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const mode = str(params.mode, 'mode', 32);
  if (mode !== 'default' && mode !== 'auto' && mode !== 'yolo') throw new RemoteError(-32602, 'invalid_params: mode');
  const effective = await sessions.setMode(meta.id, mode);
  host.pushRuntime(meta.id);
  return { mode: effective };
}

export async function sessionSetPlanMode(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ planMode: boolean }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  if (typeof params.active !== 'boolean') throw new RemoteError(-32602, 'invalid_params: active');
  const planMode = await sessions.setPlanMode(meta.id, params.active);
  host.pushRuntime(meta.id);
  return { planMode };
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
  const meta = requireRemoteSession(sessions, params.sessionId);
  if (typeof params.active !== 'boolean') throw new RemoteError(-32602, 'invalid_params: active');
  try {
    await sessions.setTower(meta.id, params.active);
  } catch (err) {
    // 塔的占用 / 实验开关 / 前置校验错误必须到达手机，不能落入统一的 internal_error 掩码。
    throw err instanceof RemoteError ? err : new RemoteError(4000, (err instanceof Error ? err.message : String(err)).slice(0, 500));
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
  const sessions = host.deps.sessions;
  const parent = requireRemoteSession(sessions, params.parentId);
  let meta = sessions.list().find((s) => s.sidechat && s.parentId === parent.id);
  if (!meta) {
    meta = await sessions.fork(parent.id, { sidechat: true });
    log.info(SCOPE, 'sidechat opened via remote', { sessionId: meta.id, parentId: parent.id });
  }
  // 打开即预热 + 水合思考档目录 + 回推 runtime：手机端选择器立即有可选项。
  await sessions.warmUp(meta.id);
  await host.hydrateEngineCatalog(meta);
  host.pushRuntime(meta.id);
  return { ...toSafeMeta(meta), forkSeedCount: meta.forkSeedCount, forkAnchorText: meta.forkAnchorText };
}

/** session.fork — 手机端创建普通永久分支（与桌面「创建分支」同源）。
 *  新分支会进入首页会话列表，与临时只读的 sidechat 明确区分。 */
export async function sessionFork(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ sessionId: string; session: SessionSummary }> {
  const sessions = host.deps.sessions;
  const parent = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, parent);
  const created = attachCronRail(sessions, host.deps.cron, await sessions.fork(parent.id), parent.id);
  const session = toSessionSummary(created);
  // 桌面侧栏与其它在线手机端立即看到新分支；创建端通过响应直接跳转。
  host.deps.sessions.notifyMetasChanged();
  host.deps.service.push('session.updated', session);
  log.info(SCOPE, 'session forked via remote', { sessionId: created.id, parentId: parent.id, engine: created.engine });
  return { sessionId: created.id, session };
}

/** 切引擎预检（纯测量，无副作用）：与桌面同一真源。手机端据 tier 决定
 *  「直接切 / 切后提示 / 先让用户选有损档」，避免在目标窗口装不下时静默
 *  裁剪或被拒后无从选择。 */
export async function sessionEngineSwitchPlan(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<EngineSwitchPlan> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const engineId = coerceEngineId(str(params.engineId, 'engineId', 64));
  const engines = await host.engineList(false);
  const info = engines.find((e) => e.id === engineId);
  if (!info || !info.available) throw new RemoteError(-32602, 'engine_unavailable');
  return sessions.planEngineSwitch(meta.id, engineId, {
    modelId: optStr(params.modelId, 256),
    effort: optStr(params.effort, 64),
    agentPreset: optStr(params.agentPreset, 64),
  });
}

export async function sessionForkToEngine(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ newSessionId: string; session: SessionSummary; inPlace: boolean }> {
  const sessions = host.deps.sessions;
  const meta = requireRemoteSession(sessions, params.sessionId);
  assertNotUndoing(sessions, meta);
  const engineId = coerceEngineId(str(params.engineId, 'engineId', 64));
  const engines = await host.engineList(false);
  const info = engines.find((e) => e.id === engineId);
  if (!info || !info.available) throw new RemoteError(-32602, 'engine_unavailable');
  // 交接口径（缺省全量）。远程是信任边界：形状非法一律忽略为缺省档而不是抛错
  // ——手机端旧版本/半破包不该因此切不了引擎。
  const handover = parseHandover(params.handover);
  // modelId/effort/agentPreset 与 planEngineSwitch 同口径透传（预检用它们算窗口，
  // 真切若不带就会「预检按 A 模型、实际切到 B」）。远程是信任边界：形状非法一律
  // 忽略为缺省而不是抛错 —— 手机端旧版本/半破包不该因此切不了引擎。
  // 三个可选值**全空时传 undefined**（而非空对象）：保持既有「缺省 = 不带 opts」
  // 语义，调用方与单测都以 undefined 为「未指定」的判据。
  const modelId = optStr(params.modelId, 256);
  const effort = optStr(params.effort, 64);
  const agentPreset = optStr(params.agentPreset, 64);
  const switchOpts =
    modelId === undefined && effort === undefined && agentPreset === undefined && !handover
      ? undefined
      : { ...(handover ? { handover } : {}), modelId, effort, agentPreset };
  const created = attachCronRail(
    sessions,
    host.deps.cron,
    await sessions.forkToEngine(meta.id, engineId, switchOpts),
    meta.id,
  );
  const inPlace = created.id === meta.id;
  const engineChanged = engineId !== meta.engine;
  // 原地换引擎（空白会话）会返回同一个 id：旧引擎喂给 RemoteService 的
  // models/thinking 缓存必须清掉，并立即按新引擎/新模型水合思考档后重推，
  // 否则手机端会一直停留在 OMP 的旧模型和旧思考深度，直到重新进页才刷新。
  // 切到同一引擎无需清缓存（保留已水合的目录/模式信息）。
  if (engineChanged || !inPlace) {
    host.deps.service.invalidateRuntime(created.id);
    await host.hydrateEngineCatalog(created);
    host.pushRuntime(created.id);
  }
  // 原地换引擎后**目标引擎尚未启动**（fork 路径由新会话挂载期的 session.warmUp
  // 兜底；原地换引擎 sessionId 不变、不重新挂载，挂载期 warmUp 不会重跑）：
  // 不唤醒则 status 停在 closed —— 手机端模型选择器永远只剩兜底单条、无 loading，
  // 输入框也无「引擎启动中」。补一次唤醒（与桌面 selectSession 的选中预热同语义）；
  // fire-and-forget：引擎启动可达秒级，不拖 RPC 回包（warmUp 内部已吞错）。
  if (inPlace) void sessions.warmUp(created.id);
  host.deps.sessions.notifyMetasChanged();
  log.info(SCOPE, 'fork to engine ok', { sessionId: meta.id, engineId, newSessionId: created.id, inPlace, engineChanged });
  return { newSessionId: created.id, session: toSessionSummary(created), inPlace };
}

export async function approvalRespond(host: RpcSessionControlHost, params: Record<string, unknown>): Promise<{ ok: true; alreadyResolved?: boolean }> {
  const sessions = host.deps.sessions;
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

  // 校验 optionId：
  const validIds = new Set(card.options.map((o) => o.optionId));
  const toolLayer = requestId.startsWith('browser:') || requestId.startsWith('computer:');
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
  sessions.answerPermission(sessionId, requestId, optionId ?? undefined, note);
  // 审片栏/会话内审批完成 = 该 question 通知在源头上已读。
  host.deps.notifications.markReadForRequest(sessionId, requestId);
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
