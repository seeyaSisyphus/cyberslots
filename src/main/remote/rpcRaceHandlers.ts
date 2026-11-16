/**
 * rpcRaceHandlers — 赛马（Race）控制与读取远端 RPC 处理函数。
 */
import { type EngineId, type WorkflowAgentTranscript, coerceEngineId } from '@shared/types';
import type { RemoteMessage, RemoteMessageBody, RemoteRaceGroup, RemoteRaceDefaults, RemoteRaceCreateResult, RemoteRaceArtifact, RemoteRaceArtifactKind } from '@shared/remote';
import { RACE_ADOPT_STRATEGIES, RACE_PRE_JUDGE_MODES, sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import type { RaceManager } from '../race/RaceManager';
import { RACER_ROLES, RACE_ROLES, type RaceAdoptStrategy, type RaceCreateRequest, type RaceGroup, type RacePreJudgeMode, type RaceRole, type RaceRoleConfig, type RacerRole } from '@shared/race';
import { raceCommandAllowed, type RaceCommand } from '@shared/raceMachine';
import { log } from '../log/logger';
import { trustService } from '../trust/trustService';
import { RemoteError } from './deviceRegistry';
import { mergeAttachmentParams, raceAttachmentLimits, sessionAttachmentLimits } from './attachmentStore';
import { toRemoteMessages, toRemoteRaceDefaults } from './settingsProjection';
import { toRemoteRaceGroup, buildRaceContextSeed } from './raceProjection';
import { assertRaceMessageVisible, readRaceMessages } from './raceMessageReads';
import { parseRaceContextRecipe } from '@shared/raceContext';
import { SCOPE, RACE_ARTIFACT_KINDS, requireRemoteSession, str, MAX_SEND_TEXT_CHARS, RACE_PROMPT_MAX_CHARS, type RpcDeps, msgLang, messageBodyOf, autoTitleRemote, ingestAttachments } from './rpcShared';

export interface RpcRaceHost {
  readonly deps: RpcDeps;
}

// ------------------------------------------------------------- 查询实现

/** race.list — 手机端赛马状态投影。普通 session.list 仍排除角色会话；
 *  本 RPC 是唯一例外，只返回赛马摘要与角色实时视图（状态/活动/token）。 */
export function raceList(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup[] {
  if (!host.deps.race) return [];
  let sessionId: string | undefined;
  if (params.sessionId !== undefined) {
    if (typeof params.sessionId !== 'string' || !params.sessionId) throw new RemoteError(-32602, 'invalid_params: sessionId');
    sessionId = params.sessionId;
  }
  return host.deps.race
    .list()
    .filter((g) => !sessionId || g.parentSessionId === sessionId || Object.values(g.sessions).includes(sessionId))
    .map((g) => toRemoteRaceGroup(g, host.deps.sessions));
}

/** race.defaults — 手机发令面板默认配置（只投影展示/回传所需字段）。 */
export function raceDefaults(host: RpcRaceHost): RemoteRaceDefaults {
  return toRemoteRaceDefaults(host.deps.settings.get().race);
}

/** race.create — 手机端发起赛马：自动信任、自动上下文、仅图片附件。 */
export async function raceCreate(host: RpcRaceHost, params: Record<string, unknown>): Promise<RemoteRaceCreateResult> {
  const race = host.deps.race;
  if (!race) throw new RemoteError(-32603, 'race_unavailable');
  const meta = requireRemoteSession(host.deps.sessions, params.parentSessionId);
  const prompt = str(params.prompt, 'prompt', RACE_PROMPT_MAX_CHARS).trim();
  if (!prompt) throw new RemoteError(-32602, 'invalid_params: prompt');

  const defaults = raceDefaults(host);
  const rawRoles = params.roles && typeof params.roles === 'object' ? (params.roles as Record<string, unknown>) : {};
  const role = (key: RaceRole, fallback: RaceRoleConfig | undefined): RaceRoleConfig => {
    const raw = rawRoles[key];
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const engine = typeof obj.engine === 'string' && obj.engine.trim() ? coerceEngineId(obj.engine) : fallback?.engine ?? 'codex';
    const modelId = typeof obj.modelId === 'string' ? obj.modelId.trim().slice(0, 200) : fallback?.modelId ?? '';
    const effort = typeof obj.effort === 'string' && obj.effort.trim() ? obj.effort.trim().slice(0, 64) : fallback?.effort;
    // dsh agent preset：手机端 builder 行的模式选择走这里进 cfg（漏了则手机端
    // 的 preset 控件是纯摆设 —— 选了 minimal 静默跑 standard，且无任何报错）。
    const agentPreset =
      typeof obj.agentPreset === 'string' && obj.agentPreset.trim() ? obj.agentPreset.trim().slice(0, 64) : fallback?.agentPreset;
    return { engine, modelId, effort, ...(agentPreset ? { agentPreset } : {}) };
  };
  const includeC =
    params.racerC === true ||
    (params.racerC === undefined && ('racerC' in rawRoles ? true : defaults.enableRacerC));
  const cfg: RaceCreateRequest['roles'] = {
    racerA: role('racerA', defaults.roles.racerA),
    racerB: role('racerB', defaults.roles.racerB),
    ...(includeC ? { racerC: role('racerC', defaults.roles.racerC) } : {}),
    judge: role('judge', defaults.roles.judge),
    builder: role('builder', defaults.roles.builder),
    auditor: role('auditor', defaults.roles.auditor),
  };

  const rawMode = params.preJudgeMode === undefined ? defaults.defaultPreJudgeMode : params.preJudgeMode;
  const preJudgeMode = RACE_PRE_JUDGE_MODES.includes(rawMode as RacePreJudgeMode)
    ? (rawMode as RacePreJudgeMode)
    : defaults.defaultPreJudgeMode;
  if (preJudgeMode === 'suggest' || preJudgeMode === 'auto') {
    cfg.preJudge = role('preJudge', defaults.roles.preJudge ?? defaults.roles.judge);
  }
  const rawStrategy = params.designateStrategy;
  const designateStrategy =
    typeof rawStrategy === 'string' && RACE_ADOPT_STRATEGIES.includes(rawStrategy as RaceAdoptStrategy)
      ? (rawStrategy as RaceAdoptStrategy)
      : preJudgeMode === 'designate'
        ? defaults.defaultDesignateStrategy
        : undefined;
  const designateComment = typeof params.designateComment === 'string' ? params.designateComment.trim().slice(0, 2000) : undefined;

  // 自动信任：与桌面 workspaceAutoTrust 同一语义，手机不弹确认。
  const cwd = meta.cwd;
  if (cwd) {
    const engines = [...new Set(Object.values(cfg).map((c) => c?.engine).filter((e): e is EngineId => !!e))];
    for (const engine of engines) {
      await trustService.confirm(engine, cwd).catch((err) => {
        log.warn(SCOPE, 'race auto trust failed', { engine, cwd }, err instanceof Error ? err : undefined);
      });
    }
  }

  // 附件：复用 session.send 同一条落盘/校验链路（图片 + 文档分桶）。
  // 图片额度按**实际收图的角色**取：赛马图片只随选手（A/B + 可选 C）的规划回合下发
  // （RaceOrchestrator 的 g.attachments 只进 runRacerTurn；runPreJudge 不传附件），
  // 任一收图选手为 omp 时整场按 5 张收口（omp 对超预算图片静默裁旧图，必须客户端先拦）。
  // 兼容旧客户端的 `images` 字段：与 `attachments` 合并后再统一校验。
  const raceRacerEngines = [cfg.racerA?.engine, cfg.racerB?.engine, cfg.racerC?.engine];
  const attachmentPaths = await ingestAttachments(host.deps, 
    meta.id,
    mergeAttachmentParams(params.images, params.attachments),
    raceAttachmentLimits(raceRacerEngines),
  );

  // 上下文摘录：新版客户端自己生成并随请求传入（用户在发令面板逐条勾选/编辑过）。
  // 参数**存在即为权威**——传空串 = 用户关掉了携带，绝不回落自动生成；
  // 只有参数缺席（老客户端）才按同口径兜底生成。
  const rawSeed = params.contextSeed;
  const contextRecipe = parseRaceContextRecipe(params.contextRecipe);
  if (params.contextRecipe !== undefined && !contextRecipe) throw new RemoteError(-32602, 'invalid_params: contextRecipe');
  // 结构化配方存在即权威：conversation/none 的空选择不再走旧 user-only 兜底。
  const contextSeed = contextRecipe
    ? (contextRecipe.mode === 'none' ? undefined : (typeof rawSeed === 'string' ? rawSeed.trim().slice(0, 50_000) : undefined))
    : (typeof rawSeed === 'string' ? rawSeed.trim().slice(0, 50_000) : buildRaceContextSeed(host.deps.sessions.getMessages(meta.id))) || undefined;

  const group = race.create({
    prompt,
    cwd,
    roles: cfg,
    parentSessionId: meta.id,
    contextSeed: contextSeed || undefined,
    contextRecipe,
    preJudgeMode,
    designateStrategy,
    designateComment,
    attachments: attachmentPaths.length ? attachmentPaths : undefined,
  });
  // 首条消息即赛马：宿主会话仍是默认标题时，用赛马任务命名（桌面 raceStore
  // startRace 的 autoTitleIfDefault 同口径）。
  autoTitleRemote(host.deps, meta.id, prompt);
  return { raceId: group.id, race: toRemoteRaceGroup(group, host.deps.sessions) };
}

export function requireRace(host: RpcRaceHost, raceId: unknown): { race: RaceManager; group: NonNullable<ReturnType<RaceManager['get']>> } {
  const manager = host.deps.race;
  if (!manager) throw new RemoteError(-32603, 'race_unavailable');
  const id = typeof raceId === 'string' ? raceId : '';
  const group = id ? manager.get(id) : null;
  if (!group) throw new RemoteError(4004, 'race_not_found');
  return { race: manager, group };
}

export function raceGet(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  return toRemoteRaceGroup(group, host.deps.sessions);
}

export function raceMessages(host: RpcRaceHost, params: Record<string, unknown>): { total: number; items: RemoteMessage[] } {
  const { group } = requireRace(host, params.raceId);
  const role = params.role;
  // preJudge 是编排器内部临时角色，不在 RACE_ROLES 配置遍历里，但手机端
  // AI 初审直播 lane 需要单独拉取它的消息。
  if (typeof role !== 'string' || (role !== 'preJudge' && !(RACE_ROLES as readonly string[]).includes(role))) {
    throw new RemoteError(-32602, 'invalid_params: role');
  }
  const sessionId = group.sessions[role as RaceRole];
  if (!sessionId) return { total: 0, items: [] };
  return readRaceMessages(host.deps.sessions, sessionId, params, msgLang(host.deps), toRemoteMessages);
}

/** A role-bound live intervention; race sessions are intentionally hidden from session.* RPCs. */
export async function raceSteer(host: RpcRaceHost, params: Record<string, unknown>): Promise<{ delivery: 'steered' }> {
  const { race, group } = requireRace(host, params.raceId);
  const role = params.role;
  if (role !== 'builder' && role !== 'auditor') throw new RemoteError(-32602, 'invalid_params: role');
  const sessionId = group.sessions[role];
  const stageMatches = role === 'builder'
    ? group.stage === 'building' || group.stage === 'repairing'
    : group.stage === 'auditing';
  if (!stageMatches || group.interrupted || !sessionId) {
    throw new RemoteError(4009, 'race_invalid_state');
  }
  const stageAtRequest = group.stage;
  const configAtRequest = group.roles[role];
  const text = str(params.text, 'text', MAX_SEND_TEXT_CHARS).trim();
  const mergedAttachments = mergeAttachmentParams(params.images, params.attachments);
  const hasAttachments = Array.isArray(mergedAttachments) && mergedAttachments.length > 0;
  if (!text && !hasAttachments) throw new RemoteError(-32602, 'invalid_params: text');
  const paths = await ingestAttachments(host.deps, 
    sessionId,
    mergedAttachments,
    sessionAttachmentLimits(group.roles[role].engine),
  );
  // Image ingestion is asynchronous. Reject if the stage/role changed while bytes were written.
  const current = race.get(group.id);
  if (!current || current.stage !== stageAtRequest || current.interrupted || current.sessions[role] !== sessionId ||
    current.roles[role] !== configAtRequest) {
    throw new RemoteError(4009, 'race_invalid_state');
  }
  try {
    return await race.sendSteering(group.id, sessionId, text, paths);
  } catch (err) {
    if (err instanceof Error && (err.message === 'race_not_steerable' || err.message === 'race_steer_unsupported')) {
      throw new RemoteError(4009, err.message);
    }
    throw err;
  }
}

export function raceStop(host: RpcRaceHost, params: Record<string, unknown>): Record<string, never> {
  const { race, group } = requireRace(host, params.raceId);
  race.cancel(group.id);
  return {};
}

export function raceResume(host: RpcRaceHost, params: Record<string, unknown>): Record<string, never> {
  const { race, group } = requireRace(host, params.raceId);
  race.resume(group.id);
  return {};
}

/** 赛马命令准入：与编排器同一口径（`@shared/raceMachine`），不满足回 4009 `race_invalid_state`。
 *  严禁在本类再内联 `group.stage !== '…'` 之类的状态判据（桌面能放行、手机却报无效状态的分叉根源）。 */
export function assertRaceCommand(host: RpcRaceHost, group: RaceGroup, cmd: RaceCommand): void {
  const verdict = raceCommandAllowed(group, cmd);
  if (!verdict.ok) throw new RemoteError(4009, verdict.code);
}

/** race.adopt — 手机端裁判决策：选定采纳策略（+可选评语）→ 裁判出最终方案。
 *  状态门槛与桌面 JudgePanel 入口一致（judging 且未采纳），不满足按无效状态拒绝。 */
export function raceAdopt(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  const raw = params.strategy;
  if (typeof raw !== 'string' || !RACE_ADOPT_STRATEGIES.includes(raw as RaceAdoptStrategy)) {
    throw new RemoteError(-32602, 'invalid_params: strategy');
  }
  assertRaceCommand(host, group, { type: 'adopt' });
  const comment = params.comment === undefined ? undefined : str(params.comment, 'comment', 4000).trim() || undefined;
  race.adopt(group.id, raw as RaceAdoptStrategy, comment);
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.revise — 提交批注 → 裁判修订出 v+1（须已有最终方案）。 */
export function raceRevise(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  const annotation = str(params.annotation, 'annotation', 8000).trim();
  if (!annotation) throw new RemoteError(-32602, 'invalid_params: annotation');
  assertRaceCommand(host, group, { type: 'revise' });
  race.revise(group.id, annotation);
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.finalize — 定稿当前最终方案 → 进入 Builder 执行。 */
export function raceFinalize(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  assertRaceCommand(host, group, { type: 'finalize' });
  race.finalize(group.id);
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.artifact — 产物正文按需拉取（投影只外发存在性位图，正文走这里）。 */
export function raceArtifact(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceArtifact {
  const { group } = requireRace(host, params.raceId);
  const raw = params.kind;
  if (typeof raw !== 'string' || !RACE_ARTIFACT_KINDS.includes(raw as RemoteRaceArtifactKind)) {
    throw new RemoteError(-32602, 'invalid_params: kind');
  }
  const kind = raw as RemoteRaceArtifactKind;
  let text = '';
  if (kind === 'finalPlan') {
    text = group.finalPlan ?? '';
  } else if (kind === 'audit') {
    // 只回审计正文本身：passed/issues 已随投影下发，降级摘要由客户端按自身语言生成
    // （手机端 locale 由设备决定，主进程合成用户可见文案必然语言错配，且与客户端重复一份）。
    // 纯空白正文按「无正文」归一，交由客户端走空态/摘要分支。
    const body = group.audit?.body ?? '';
    text = body.trim() ? body : '';
  } else if (kind === 'preJudgeDetail') {
    text = group.preJudgeRecommendation?.detail ?? '';
  } else {
    text = group.artifacts?.[kind] ?? '';
  }
  return { kind, text };
}

/** race.overrideAudit — 审计未通过时人工放行交付（编排器叫停审计/修复回合后按已交付收官）。
 *  门卫必须与编排器 `overrideAudit` **同批同口径**（否则会出现「桌面能放行、
 *  手机报 race_invalid_state」）：按终局性质判，只有「修复预算耗尽未交付」
 *  可在终态事后放行，「用户中止」不得被标成人工放行。 */
export function raceOverrideAudit(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  assertRaceCommand(host, group, { type: 'overrideAudit' });
  race.overrideAudit(group.id);
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.eliminateRacer — 剔除选手。窗口：planning/rebuttal/judging 未采纳；
 *  剩余 ≥2 铁规与编排器一致（此处提前拒绝给手机端真实反馈，编排器侧仍是最终门禁）。 */
export function raceEliminateRacer(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  const role = params.role;
  if (typeof role !== 'string' || !(RACER_ROLES as readonly string[]).includes(role)) throw new RemoteError(-32602, 'invalid_params: role');
  const racer = role as RacerRole;
  assertRaceCommand(host, group, { type: 'eliminateRacer', role: racer });
  race.eliminateRacer(group.id, racer);
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.retryRacer — 单选手重试当前阶段回合（清历史白纸重跑；编排器校验产物缺失）。 */
export function raceRetryRacer(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  const role = params.role;
  if (typeof role !== 'string' || !(RACER_ROLES as readonly string[]).includes(role)) throw new RemoteError(-32602, 'invalid_params: role');
  assertRaceCommand(host, group, { type: 'retryRacer', role: role as RacerRole });
  race.retryRacer(group.id, role as RacerRole);
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.acceptPreJudge — 采纳 AI 初审推荐（等同用推荐策略 adopt）。 */
export function raceAcceptPreJudge(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  assertRaceCommand(host, group, { type: 'acceptPreJudge' });
  race.acceptPreJudge(group.id);
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.dismissPreJudge — 忽略 AI 初审推荐，回到纯人工选择。 */
export function raceDismissPreJudge(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  assertRaceCommand(host, group, { type: 'dismissPreJudge' });
  race.dismissPreJudge(group.id);
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.updateRole — 改选手/裁判/执行者/审计的引擎/模型/思考档（桌面 RoleTuneDialog 同语义）：
 *  引擎/模型变更弃用旧会话并作废该选手当前阶段产物，阶段链停摆时编排器自动重跑；
 *  裁判/执行者/审计在对应环节进行中或已报错时保存即自动按新配置重跑该步。 */
export function raceUpdateRole(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  const role = params.role;
  if (typeof role !== 'string' || !(RACE_ROLES as readonly string[]).includes(role)) {
    throw new RemoteError(-32602, 'invalid_params: role');
  }
  assertRaceCommand(host, group, { type: 'updateRole', role: role as RaceRole });
  const raw = params.cfg && typeof params.cfg === 'object' ? (params.cfg as Record<string, unknown>) : {};
  const prev = group.roles[role as RaceRole];
  const engine = typeof raw.engine === 'string' && raw.engine.trim() ? coerceEngineId(raw.engine) : prev?.engine;
  if (!engine) throw new RemoteError(-32602, 'invalid_params: cfg.engine');
  const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim().slice(0, 200) : prev?.modelId ?? '';
  const effort = typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim().slice(0, 64) : undefined;
  // dsh 模式是建会话参数：白名单归一（仅 builder + 支持 preset 的引擎），未提供沿用旧值。
  const preset = sanitizeRaceRoleAgentPreset(role, engine, typeof raw.agentPreset === 'string' ? raw.agentPreset : prev?.agentPreset);
  race.updateRole(group.id, role as RaceRole, { engine, modelId, effort, ...(preset ? { agentPreset: preset } : {}) });
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.stopRole — 单角色停止（只中止该角色当前回合，不终止整场赛马）。
 *  与 race.stop（cancel → 整场 aborted）严格区分；无在飞回合按无效状态拒绝
 *  （不假成功：手机端据此如实报错而不是静默什么都不做）。 */
export function raceStopRole(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  const role = params.role;
  if (!(RACE_ROLES as readonly unknown[]).includes(role) && role !== 'preJudge') {
    throw new RemoteError(-32602, 'invalid_params: role');
  }
  assertRaceCommand(host, group, { type: 'stopRole', role: role as RaceRole });
  if (!race.stopRole(group.id, role as RaceRole)) throw new RemoteError(4009, 'race_invalid_state');
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.restartPlanning — 对方案不满意，清空各方方案与反驳回炉重赛
 *  （窗口与编排器一致：planning/rebuttal/judging 且未采纳未出方案）。 */
export function raceRestartPlanning(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  assertRaceCommand(host, group, { type: 'restartPlanning' });
  race.restartPlanning(group.id);
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.rerunJudge — 按既定采纳策略让裁判重新出方案（全新裁判会话白纸重出，v+1 覆盖）。 */
export function raceRerunJudge(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  assertRaceCommand(host, group, { type: 'rerunJudge' });
  race.rerunJudge(group.id);
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.revokeAdopt — 撤回采纳决策，回到「选择采纳策略」关口重选（仅裁判尚未出方案时）。 */
export function raceRevokeAdopt(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { race, group } = requireRace(host, params.raceId);
  assertRaceCommand(host, group, { type: 'revokeAdopt' });
  race.revokeAdopt(group.id);
  return toRemoteRaceGroup(group, host.deps.sessions);
}

/** race.messageBody：赛马泳道同款按需取回。
 *  **必须单独一条** —— 赛马角色会话带 `raceId`，被 `requireRemoteSessionOrSidechatAllowArchived`
 *  一律按 4004 拒（赛马会话不进 session 面，是既有防线）；但 `race.messages` 的投影同样带
 *  `*Deferred` 标记，泳道里不提供取回通道就等于把大正文变成不可达。
 *  信任边界与 `race.messages` 完全一致：`requireRace` + 该角色会话 id。 */
export function raceMessageBody(host: RpcRaceHost, params: Record<string, unknown>): RemoteMessageBody {
  const sessionId = raceRoleSessionId(host, params);
  const messageId = str(params.messageId, 'messageId', 64);
  assertRaceMessageVisible(host.deps.sessions, sessionId, messageId);
  return messageBodyOf(host.deps, sessionId, messageId);
}

/** race.workflowTranscript：赛马泳道内 Workflow 子代理转录的同款按需拉取
 *  （守卫口径同 `race.messageBody` —— 角色会话被 session 面 4004 拒，泳道必须走 race 面）。 */
export async function raceWorkflowTranscript(host: RpcRaceHost, params: Record<string, unknown>): Promise<WorkflowAgentTranscript> {
  const sessionId = raceRoleSessionId(host, params);
  const messageId = str(params.messageId, 'messageId', 64);
  assertRaceMessageVisible(host.deps.sessions, sessionId, messageId);
  return host.deps.sessions.workflowAgentTranscript(sessionId, messageId, str(params.agentId, 'agentId', 64));
}

/** race 面「角色 → 会话 id」解析（race.messageBody / race.workflowTranscript 共用同一信任边界）。 */
export function raceRoleSessionId(host: RpcRaceHost, params: Record<string, unknown>): string {
  const { group } = requireRace(host, params.raceId);
  const role = params.role;
  if (typeof role !== 'string' || (role !== 'preJudge' && !(RACE_ROLES as readonly string[]).includes(role))) {
    throw new RemoteError(-32602, 'invalid_params: role');
  }
  const sessionId = group.sessions[role as RaceRole];
  if (!sessionId) throw new RemoteError(4004, 'session not found');
  return sessionId;
}
