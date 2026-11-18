/**
 * rpcCronSkillHandlers — 定时任务、技能建议与斜线命令清单 RPC。
 */
import { join } from 'node:path';
import { app } from 'electron';
import type { CronRailActResult, SkillProposalSaveResult, SkillProposalStatusResult } from '@shared/ipc';
import { isErrorToolResultText, validateProposal } from '@shared/skillProposal';
import { SKILL_TARGET_IDS } from '@shared/extensionRegistry';
import { getSharedSkillService } from '../extension/skillService';
import { normalizeExpectedHash, skillProposalStatuses } from '../extension/skillProposalStatus';
import type { AppSettings, CronRun, CronTask, EngineId, SessionMeta, SkillTargetId, UnifiedMessage } from '@shared/types';
import { sanitizeCronTaskId } from '@shared/cronTaskId';
import { isRemoteVisible, type RemoteCronTask, type SessionSummary, type RemoteSlashItem } from '@shared/remote';
import { sanitizeCronAgentPreset } from '../cron/CronService';
import { actCronRail } from '../cron/rail';
import { log } from '../log/logger';
import { RemoteError } from './deviceRegistry';
import { cronAttachmentLimits, splitCronAttachments } from './attachmentStore';
import { toRemoteCronTask, toSessionSummary } from './settingsProjection';
import { readRemoteRuntimeSnapshot } from './sessionRuntimeMirror';
import { listSlashItems } from '../slash/slashService';
import { REMOTE_ENGINE_IDS, SCOPE, skillSaveFailure, requireRemoteSession, requireRemoteSessionOrSidechat, assertNotUndoing, str, MAX_SEND_TEXT_CHARS, parseCronHandover, type RpcDeps, ingestAttachments } from './rpcShared';

export interface RpcCronSkillHost {
  readonly deps: RpcDeps;
  emitSettingsChanged(next: AppSettings, before?: AppSettings): void;
}

export function cronList(host: RpcCronSkillHost): RemoteCronTask[] {
  const metas = host.deps.sessions.list();
  const out: RemoteCronTask[] = [];
  for (const t of host.deps.cron.list()) {
    const projected = toRemoteCronTask(t, metas);
    if (projected) out.push(projected);
  }
  return out;
}

/** cron 任务变更广播（CronService.onChanged 由 RemoteService 接线）：任务触发
 *  消耗（一次性任务自动停用/删除、执行结果回写）等主进程侧变更也实时推手机端，
 *  与桌面 cron:changed 推送同源，避免移动端任务列表陈旧。返回全量投影列表。 */
export function pushCronUpdated(host: RpcCronSkillHost): RemoteCronTask[] {
  const { deps } = host;
  const list = cronList(host);
  deps.service.push('cron.updated', { items: list });
  return list;
}

/** cron.runs — 多目标批量任务的运行台账（firedAt 倒序，可带 taskId 过滤）。
 *  只放行手机端可见任务的台账（与 cron.list 投影过滤同口径）。 */
export function cronRuns(host: RpcCronSkillHost, params: Record<string, unknown>): { runs: CronRun[] } {
  const taskId = typeof params.taskId === 'string' && params.taskId ? params.taskId : undefined;
  const visible = new Set(cronList(host).map((t) => t.id));
  return { runs: host.deps.cron.listRuns(taskId).filter((r) => visible.has(r.taskId)) };
}

/** cron.cancelRun — 温和取消进行中的 run（不杀在途回合，未派发项记 canceled）。 */
export function cronCancelRun(host: RpcCronSkillHost, params: Record<string, unknown>): { ok: true } {
  const runId = str(params.runId, 'runId', 128);
  const visible = new Set(cronList(host).map((t) => t.id));
  const runRec = host.deps.cron.listRuns().find((r) => r.id === runId);
  if (!runRec || !visible.has(runRec.taskId)) throw new RemoteError(4004, 'run not found');
  host.deps.cron.cancelRun(runId);
  return { ok: true };
}

/** 运行台账变更广播（CronService.onRunsChanged 由 RemoteService 接线）：
 *  run/item 每次状态迁移即推全量（封顶 50 条），与桌面 cron:runs-changed 同源。 */
export function pushCronRunsUpdated(host: RpcCronSkillHost): void {
  const { deps } = host;
  const visible = new Set(cronList(host).map((t) => t.id));
  deps.service.push('cron.runsUpdated', { runs: deps.cron.listRuns().filter((r) => visible.has(r.taskId)) });
}

/** cron.save — 新建/编辑定时任务（upsert，与桌面 IPC cron:save 同源语义）。
 *  兼容两种调用：`{ task }` 包装，或直接把任务字段放在 params 顶层。
 *  附件支持桌面路径字符串，也支持手机新上传的 base64 图片载荷。 */
export async function cronSave(host: RpcCronSkillHost, params: Record<string, unknown>): Promise<RemoteCronTask[]> {
  const raw = params.task && typeof params.task === 'object' && !Array.isArray(params.task) ? params.task : params;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new RemoteError(-32602, 'invalid_params: task');
  }
  const p = raw as Record<string, unknown>;
  const sessionId = typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : undefined;
  if (sessionId) {
    // 手机端只能操作可见会话的绑定任务；归档/隐藏会话由 CronService 兜底。
    requireRemoteSession(host.deps.sessions, sessionId);
  }
  // 多目标绑定白名单：非空 string 数组、去重（绑定总数不设限——机器负载由
  // 并行派发并发窗口保护；存在性/可见性由 CronService 运行时兜底，run 内按
  //  item 记 skipped）。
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
    agentPreset: sanitizeCronAgentPreset({
      engine: str(p.engine, 'engine', 64),
      switchEngine,
      sessionId,
      sessionIds,
      agentPreset: p.agentPreset,
    }),
    handover: parseCronHandover(p.handover),
    onceAt: typeof p.onceAt === 'number' && Number.isFinite(p.onceAt) ? p.onceAt : undefined,
    onceAfter: p.onceAfter === 'delete' ? 'delete' : p.onceAfter === 'disable' ? 'disable' : undefined,
    enabled: typeof p.enabled === 'boolean' ? p.enabled : true,
    createdAt: typeof p.createdAt === 'number' ? p.createdAt : 0,
  };
  const attachments = await ingestCronAttachments(host, p.attachments, taskId);
  if (attachments.length) task.attachments = attachments;
  // 推送走 CronService.onChanged（persist 单点触发），这里只回传全量列表。
  host.deps.cron.save(task);
  return cronList(host);
}

/** cron.save 的附件落盘：保留桌面路径字符串；base64 载荷（图片或文档）先写入
 *  userData/remote-attachments/cron-upload/<taskId>/，再由 CronService
 *  materializeAttachments 复制到任务自有托管目录。
 *
 *  校验复用 `ingestAttachments`（与 session.send 同一份类型/张数/体积判据）——
 *  文档不再被图片白名单拒绝；拒绝仍先于任何落盘。 */
export async function ingestCronAttachments(host: RpcCronSkillHost, raw: unknown, taskId: string): Promise<string[]> {
  const { paths, uploads } = splitCronAttachments(raw);
  if (uploads.length) {
    const root = join(app.getPath('userData'), 'remote-attachments', 'cron-upload');
    // 目录名与 CronService 的托管目录**共用同一真源**（原先是本文件手抄的一份
    // sanitize，两处若分叉会出现「中转落在 A、物化读 B」的静默失配）。
    const saved = await ingestAttachments(host.deps, sanitizeCronTaskId(taskId), uploads, cronAttachmentLimits(), root);
    paths.push(...saved);
  }
  return paths.slice(0, 64);
}

/** cron.delete — 删除定时任务（与桌面 IPC cron:delete 同源语义）。
 *  推送走 CronService.onChanged（persist 单点触发），这里只回传全量列表。 */
export function cronDelete(host: RpcCronSkillHost, params: Record<string, unknown>): RemoteCronTask[] {
  const id = str(params.id, 'id', 128);
  host.deps.cron.delete(id);
  return cronList(host);
}

export function cronTrigger(host: RpcCronSkillHost, params: Record<string, unknown>): Record<string, never> {
  const id = str(params.id, 'id', 128);
  const visible = cronList(host).find((t) => t.id === id);
  if (!visible) throw new RemoteError(4004, 'task not found');
  // 仅重跑指定目标（多目标任务「重试失败项」）：非空 string 数组白名单。
  const onlySessionIds = Array.isArray(params.onlySessionIds)
    ? [...new Set(params.onlySessionIds.filter((x): x is string => typeof x === 'string' && !!x.trim()))].slice(0, 50)
    : undefined;
  const bound = [visible.sessionId, ...(visible.sessionIds ?? [])].filter((x): x is string => !!x);
  if (bound.some((sid) => host.deps.sessions.isUndoing(sid))) throw new RemoteError(4009, 'undoing');
  try {
    host.deps.cron.runNow(id, onlySessionIds); // fire-and-forget；不消耗一次性计划
  } catch (err) {
    // 已归档绑定会话等抛错映射为普通 RPC error（文案本地化、不含正文）。
    throw new RemoteError(-32603, err instanceof Error ? err.message.slice(0, 120) : 'cron_run_failed');
  }
  return {};
}

/**
 * cron.railAct — 「定时任务去向」rail 表态（手机端与桌面同源语义）。
 * 主进程原子批处理：候选归属实时校验 + 迁移 + 表态落定；resolve 后补推一次
 * session.updated，让其它在线端（桌面/另一台手机）立即收起 rail。
 */
export async function cronRailAct(host: RpcCronSkillHost, params: Record<string, unknown>): Promise<CronRailActResult & { session: SessionSummary }> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  assertNotUndoing(host.deps.sessions, meta);
  const raw = str(params.decision, 'decision', 16);
  if (raw !== 'move' && raw !== 'copy' && raw !== 'keep') {
    throw new RemoteError(-32602, 'invalid_params: decision');
  }
  const result = actCronRail(host.deps.sessions, host.deps.cron, meta.id, raw);
  const fresh = host.deps.sessions.list().find((m) => m.id === meta.id) ?? meta;
  if (result.resolved && isRemoteVisible(fresh)) host.deps.service.push('session.updated', toSessionSummary(fresh));
  log.info(SCOPE, 'cron rail act via remote', {
    sessionId: meta.id,
    decision: raw,
    applied: result.applied.length,
    remaining: result.remaining.length,
    resolved: result.resolved,
  });
  return { ...result, session: toSessionSummary(fresh) };
}

/** skill.proposalSave — 手机端技能提案保存（与桌面 `IPC.skillProposalSave` 同一条
 *  权威链路）。线上只传**定位**（sessionId / messageId / index / targets）：主进程按
 *  `messageId` 从 SessionManager 回读权威消息与提案正文，渲染层传来的 name/skillMd
 *  一律不信任（防视图层被篡改或用陈旧帧覆盖磁盘）。
 *
 *  只允许终态成功（completed 且正文不是错误）的提案写盘；赛马角色会话（无人值守泳道）
 *  只读：明确返回结构化拒绝，不落盘、不投影（UI 侧同样隐藏保存按钮）。
 *  日志只记定位/目标/结果，**绝不记 description / skillMd / evidence**。 */
export async function skillProposalSave(host: RpcCronSkillHost, params: Record<string, unknown>): Promise<SkillProposalSaveResult> {
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
  const messageId = typeof params.messageId === 'string' ? params.messageId : '';
  if (!sessionId || !messageId) return skillSaveFailure('invalid-request', 'missing sessionId / messageId');
  const indexRaw = params.index;
  if (typeof indexRaw !== 'number' || !Number.isInteger(indexRaw) || indexRaw < 0) {
    return skillSaveFailure('invalid-request', 'invalid proposal index');
  }
  const index = indexRaw;
  // 赛马角色会话带 raceId：先于会话守卫识别，给出可展示的结构化拒绝（而不是笼统 4004）。
  const rawMeta = host.deps.sessions.list().find((s) => s.id === sessionId);
  if (rawMeta?.raceId) {
    log.info(SCOPE, 'skill proposal save rejected (race lane read-only)', { sessionId, messageId, index });
    return skillSaveFailure('invalid-request', 'race lane is read-only');
  }
  let meta: SessionMeta;
  try {
    // 可见性守卫：archived / 不存在一律按不存在处理；sidechat 放行 —— 桌面 IPC
    // 本来就允许从分支保存，手机端不应成为更窄的策略（双端同策）。
    meta = requireRemoteSessionOrSidechat(host.deps.sessions, sessionId);
  } catch {
    return skillSaveFailure('message-not-found', 'session not found');
  }
  let messages: UnifiedMessage[];
  try {
    messages = host.deps.sessions.getMessages(meta.id);
  } catch {
    return skillSaveFailure('message-not-found', 'session messages are unreadable');
  }
  const msg = messages.find((m) => m.id === messageId);
  if (!msg) return skillSaveFailure('message-not-found', 'proposal message not found');
  if (msg.kind !== 'tool_call' || msg.toolKind !== 'skill_proposal') {
    return skillSaveFailure('not-proposal', 'message is not a skill proposal');
  }
  if (msg.status !== 'completed') {
    return skillSaveFailure('not-completed', 'proposal is not completed successfully');
  }
  if (isErrorToolResultText(msg.content?.text)) {
    return skillSaveFailure('error-result', 'tool result is an error');
  }
  const items = msg.content?.skillProposals?.items ?? [];
  if (index >= items.length) return skillSaveFailure('index-out-of-range', 'proposal index out of range');
  const proposal = validateProposal(items[index]);
  if (!proposal) return skillSaveFailure('invalid-proposal', 'proposal is invalid');
  // expectedHash 只接受 canonical 的 sha256 hex；非法/缺省 = 跳过复核（老客户端兼容）。
  const expectedHash = normalizeExpectedHash(params.expectedHash);
  // targets 只认已知目标（未知值静默丢弃；空 = skillService 默认 claude）。
  const rawTargets = Array.isArray(params.targets) ? params.targets : [];
  const targets: SkillTargetId[] = SKILL_TARGET_IDS.filter((t) => rawTargets.includes(t));
  const svc = host.deps.skillService ?? getSharedSkillService(host.deps.settings);
  let result: SkillProposalSaveResult;
  try {
    result = await svc.saveProposal({
      sessionId: meta.id,
      messageId,
      index,
      targets,
      proposal,
      // 发现技能就地改进：与 slash.list 同源的会话 cwd / engine / 额外根。
      cwd: meta.cwd ?? '',
      engine: meta.engine,
      extraRoots: host.deps.sessions.extraRootsOf(meta.id),
      ...(expectedHash ? { expectedHash } : {}),
    });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    log.warn(SCOPE, 'skill proposal save threw', { sessionId: meta.id, messageId, index, error });
    // 与桌面 IPC 同口径：写盘后抛错也可能已改 settings，广播是幂等重拉。
    host.emitSettingsChanged(host.deps.settings.get());
    return skillSaveFailure('io-error', error);
  }
  // 保存会写 settings.skills（注册表 + 投影状态）：只要落过盘就必须显式广播。
  // 判据与桌面 IPC **完全一致**（`result.ok || targets !== undefined || io-error`）：
  // 新技能登记成功但全部 target 冲突（projection-conflict）时 settings 同样已变，
  // 只看「至少一个 target 投影成功」会让手机/桌面停在旧快照（跨端策略分叉）。
  if (result.ok || result.targets !== undefined || result.code === 'io-error') {
    host.emitSettingsChanged(host.deps.settings.get());
  }
  log.info(SCOPE, 'skill proposal saved via remote', {
    sessionId: meta.id,
    messageId,
    index,
    name: proposal.name,
    kind: proposal.kind,
    targets,
    ok: result.ok,
    ...(result.ok ? { alreadySaved: result.alreadySaved } : { code: result.code }),
  });
  return result;
}

/** skill.proposalStatus — 手机端技能提案状态查询（只读，与桌面 IPC 同口径）。
 *  与保存分开：未完成/失败消息返回逐条 unsupported，而不是顶层失败。 */
export async function skillProposalStatus(host: RpcCronSkillHost, params: Record<string, unknown>): Promise<SkillProposalStatusResult> {
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
  const messageId = typeof params.messageId === 'string' ? params.messageId : '';
  if (!sessionId || !messageId) {
    return { ok: false, code: 'invalid-request', error: 'missing sessionId / messageId' };
  }
  const rawMeta = host.deps.sessions.list().find((s) => s.id === sessionId);
  if (rawMeta?.raceId) {
    return { ok: false, code: 'invalid-request', error: 'race lane is read-only' };
  }
  let meta: SessionMeta;
  try {
    meta = requireRemoteSessionOrSidechat(host.deps.sessions, sessionId);
  } catch {
    return { ok: false, code: 'message-not-found', error: 'session not found' };
  }
  let messages: UnifiedMessage[];
  try {
    messages = host.deps.sessions.getMessages(meta.id);
  } catch {
    return { ok: false, code: 'message-not-found', error: 'session messages are unreadable' };
  }
  const svc = host.deps.skillService ?? getSharedSkillService(host.deps.settings);
  return skillProposalStatuses(
    svc,
    {
      sessionId: meta.id,
      messageId,
      msg: messages.find((m) => m.id === messageId),
      cwd: meta.cwd ?? '',
      engine: meta.engine,
      extraRoots: host.deps.sessions.extraRootsOf(meta.id),
      skillManager: host.deps.settings.get().skillManager,
    },
    params.indexes,
  );
}

/** slash.list — 手机端斜线命令候选（与桌面 IPC.slashList 同口径）。
 *  按 sessionId 取 cwd/engine，无需手机端传路径；pushedCommands 从
 *  SessionManager 记录的 runtimeSnaps 读取（omp/kimi 等引擎推送命令）。 */
export async function slashList(host: RpcCronSkillHost, params: Record<string, unknown>): Promise<RemoteSlashItem[]> {
  const meta = requireRemoteSession(host.deps.sessions, params.sessionId);
  // 若未拿到引擎推送命令且引擎进程未常驻，尝试 warmUp 预热（加载 commands.update）
  if (!readRemoteRuntimeSnapshot(host.deps.sessions, meta.id)?.commands) {
    await host.deps.sessions.warmUp(meta.id).catch(() => undefined);
  }
  const managedRoot = host.deps.settings.get().skillManager
    ? join(app.getPath('userData'), 'skills')
    : undefined;
  const snap = readRemoteRuntimeSnapshot(host.deps.sessions, meta.id);
  const pushed = snap?.commands ?? [];
  const items = await listSlashItems(
    meta.cwd ?? '',
    meta.engine,
    pushed,
    managedRoot,
    // 额外工作区根（多根会话）：与引擎 spawn 侧同源解析，否则额外根里被引擎
    // 加载的技能查不到来源，会被误标成「引擎」徽标。
    host.deps.sessions.extraRootsOf(meta.id),
  );
  return items.map((it) => ({
    name: it.name,
    description: it.description,
    kind: it.kind,
    scope: it.scope,
  }));
}
