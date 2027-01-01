/**
 * rpcRaceHandlers — 赛马（Race）控制与读取远端 RPC 处理函数。
 */
import { type EngineId, type SteerCancelResult, type WorkflowAgentTranscript, normalizeEngineId } from '@shared/types';
import type { RemoteMessage, RemoteMessageBody, RemoteRaceGroup, RemoteRaceDefaults, RemoteRaceCreateResult, RemoteRaceArtifact, RemoteRaceLaneSubscribeResult, RemoteStreamSnapshot } from '@shared/remote';
import { RACE_ADOPT_STRATEGIES, RACE_PRE_JUDGE_MODES, sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import type { RaceManager } from '../race/RaceManager';
import type { RaceHandoffToHostResult } from '@shared/ipc';
import {
  RACE_MAX_REPAIR_OPTIONS,
  RACER_ROLES,
  isRaceWorkflowMode,
  participatingRoles,
  raceFlowSpec,
  resolveRaceWorkflowMode,
  sanitizeRaceMaxRepairRounds,
  validateDesignateStrategy,
  type AuditorRole,
  type RaceAdoptStrategy,
  type RaceAuditRoleBinding,
  type RaceContinuationRef,
  type RaceCreateRequest,
  type RaceGroup,
  type RaceInterventionMode,
  type RacePreJudgeMode,
  type RaceRole,
  type RaceRoleConfig,
  type RaceSteeringDelivery,
  type RaceUpdateRoleResult,
  type RaceWorkflowMode,
  type RacerRole,
} from '@shared/race';
import {
  AUDITOR_ROLES,
  MAX_AUDIT_ROLE_NAME_CHARS,
  MAX_AUDIT_ROLE_PROMPT_CHARS,
  RACE_RUNTIME_ROLES,
  isAuditorRole,
} from '@shared/raceAuditRoles';
import { raceRoleConfigOf } from '@shared/raceRoleState';
import type { ApplicationServices } from '../composition/application';
import { customAcpProfileStore } from '../config/customAcpProfileStore';
import { log } from '../log/logger';
import { formatRaceStartedAnnounceText } from '@shared/raceAnnounce';
import { RemoteError } from './deviceRegistry';
import { mergeAttachmentParams, raceAttachmentLimits, sessionAttachmentLimits } from './attachmentStore';
import { toRemoteMessages, toRemoteRaceDefaults } from './settingsProjection';
import { peekCachedModelDisplayLabel } from '../engine/engineCatalogFacade';
import { toRemoteRaceGroup, buildRaceContextSeed } from './raceProjection';
import { readClaudeAliasModelMap } from '../engine/claude/resolveClaude';
import { assertRaceMessageVisible, readRaceMessages } from './raceMessageReads';
import { parseRaceContextRecipe } from '@shared/raceContext';
import { requireRemoteSession, str, MAX_SEND_TEXT_CHARS, RACE_PROMPT_MAX_CHARS, type RpcCtx, type RpcDeps, msgLang, messageBodyOf, ingestAttachments, wrapAppRpc, wrapAppRpcSync } from './rpcShared';

export interface RpcRaceHost {
  readonly deps: RpcDeps;
  readonly apps: ApplicationServices;
}

function projectRace(
  host: RpcRaceHost,
  group: RaceGroup,
  readAliases?: () => ReturnType<typeof readClaudeAliasModelMap>,
): RemoteRaceGroup {
  const race = host.deps.race;
  // 优先走 RaceManager.remoteViewModel，确保同源带上 isRoleTurnSettling / isAwaitingBgDrain / readClaudeAliases。
  if (typeof race?.remoteViewModel === 'function') {
    const vm = race.remoteViewModel(group.id);
    if (vm) return vm;
  }
  const head = race?.remoteViewHead?.(group.id) ?? race?.viewHead?.(group.id) ?? undefined;
  return toRemoteRaceGroup(
    group,
    host.deps.sessions,
    race ? (sid) => race.isAwaitingBgDrain?.(sid) ?? false : undefined,
    readAliases,
    head,
    (engine, modelId) =>
      peekCachedModelDisplayLabel(engine, modelId, {
        opencodeHost: host.deps.opencodeHost,
        dshCatalog: host.deps.dshCatalog,
        kapHost: host.deps.kapHost,
        customAcpModelLabels: customAcpProfileStore.getModelCatalog().labels,
      }),
  );
}

// ------------------------------------------------------------- 查询实现

/** race.list — 手机端赛马状态投影。普通 session.list 仍排除角色会话；
 *  本 RPC 是唯一例外，只返回赛马摘要与角色实时视图（状态/活动/token）。 */
export function raceList(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup[] {
  let sessionId: string | undefined;
  if (params.sessionId !== undefined) {
    if (typeof params.sessionId !== 'string' || !params.sessionId) throw new RemoteError(-32602, 'invalid_params: sessionId');
    sessionId = params.sessionId;
  }
  let cachedAliases: ReturnType<typeof readClaudeAliasModelMap> | undefined;
  const readAliases = (): ReturnType<typeof readClaudeAliasModelMap> => (cachedAliases ??= readClaudeAliasModelMap());
  return host.apps.raceControl
    .list()
    .filter((g) => !sessionId || g.parentSessionId === sessionId || Object.values(g.sessions).includes(sessionId))
    .map((g) => projectRace(host, g, readAliases));
}

export function raceDefaults(host: RpcRaceHost): RemoteRaceDefaults {
  return toRemoteRaceDefaults(host.deps.settings.get().race);
}

export async function raceCreate(host: RpcRaceHost, params: Record<string, unknown>): Promise<RemoteRaceCreateResult> {
  if (!host.deps.race) throw new RemoteError(-32603, 'race_unavailable');
  const meta = requireRemoteSession(host.deps.sessions, params.parentSessionId);
  const rawPrompt = params.prompt;
  if (rawPrompt !== undefined && typeof rawPrompt !== 'string') {
    throw new RemoteError(-32602, 'invalid_params: prompt');
  }
  const prompt = (rawPrompt ?? '').trim();
  if (prompt.length > RACE_PROMPT_MAX_CHARS) {
    throw new RemoteError(-32602, 'invalid_params: prompt too long');
  }

  const defaults = raceDefaults(host);
  const rawRoles = params.roles && typeof params.roles === 'object' ? (params.roles as Record<string, unknown>) : {};
  const role = (key: RaceRole, fallback: RaceRoleConfig | undefined): RaceRoleConfig => {
    const raw = rawRoles[key];
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
    let engine: EngineId | undefined;
    if (obj && obj.engine !== undefined) {
      if (typeof obj.engine !== 'string') throw new RemoteError(-32602, `invalid_params: roles.${key}.engine`);
      const trimmed = obj.engine.trim();
      if (trimmed) {
        engine = normalizeEngineId(trimmed);
        if (!engine) throw new RemoteError(-32602, `invalid_params: roles.${key}.engine`);
      }
    }
    const fallbackEngine = fallback?.engine ?? 'codex';
    engine ??= fallbackEngine;
    const sameEngine = Boolean(fallback) && engine === fallbackEngine;
    const modelId =
      obj && typeof obj.modelId === 'string'
        ? obj.modelId.trim().slice(0, 200)
        : sameEngine
          ? (fallback?.modelId ?? '')
          : '';
    const sameModel = sameEngine && modelId === (fallback?.modelId ?? '');
    const effort =
      obj && typeof obj.effort === 'string'
        ? obj.effort.trim().slice(0, 64) || undefined
        : sameModel
          ? fallback?.effort
          : undefined;
    const rawPreset =
      obj && typeof obj.agentPreset === 'string'
        ? obj.agentPreset.trim().slice(0, 64) || undefined
        : sameEngine
          ? fallback?.agentPreset
          : undefined;
    const agentPreset = sanitizeRaceRoleAgentPreset(key, engine, rawPreset);
    return { engine, modelId, ...(effort ? { effort } : {}), ...(agentPreset ? { agentPreset } : {}) };
  };
  const auditorSlotFallback: RaceRoleConfig = { engine: defaults.roles.auditor?.engine ?? 'codex', modelId: '' };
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
    ...('auditor2' in rawRoles && rawRoles.auditor2 ? { auditor2: role('auditor2', auditorSlotFallback) } : {}),
    ...('auditor3' in rawRoles && rawRoles.auditor3 ? { auditor3: role('auditor3', auditorSlotFallback) } : {}),
  };
  const auditRoleBindings = parseAuditRoleBindings(params.auditRoleBindings, cfg);

  const rawWorkflowMode = params.mode;
  if (rawWorkflowMode !== undefined && !isRaceWorkflowMode(rawWorkflowMode)) {
    throw new RemoteError(-32602, 'invalid_params: mode');
  }
  const workflowMode: RaceWorkflowMode = resolveRaceWorkflowMode(rawWorkflowMode);
  const flowSpec = raceFlowSpec(workflowMode);
  const sourcePlan =
    typeof params.sourcePlan === 'string' && params.sourcePlan.trim()
      ? params.sourcePlan.trim().slice(0, 200_000)
      : undefined;
  let continuation: RaceContinuationRef | undefined;
  if (params.continuation !== undefined) {
    if (!params.continuation || typeof params.continuation !== 'object' || Array.isArray(params.continuation)) {
      throw new RemoteError(-32602, 'invalid_params: continuation');
    }
    const c = params.continuation as Record<string, unknown>;
    if (typeof c.fromRaceId !== 'string' || !c.fromRaceId.trim()) {
      throw new RemoteError(-32602, 'invalid_params: continuation.fromRaceId');
    }
    const fromPlanVersion =
      typeof c.fromPlanVersion === 'number' && Number.isInteger(c.fromPlanVersion) && c.fromPlanVersion >= 0
        ? c.fromPlanVersion
        : undefined;
    continuation = {
      fromRaceId: c.fromRaceId.trim().slice(0, 128),
      ...(fromPlanVersion !== undefined ? { fromPlanVersion } : {}),
    };
  }
  const continuationRequestId =
    typeof params.continuationRequestId === 'string' && params.continuationRequestId.trim()
      ? params.continuationRequestId.trim().slice(0, 128)
      : undefined;
  // 旧版 PWA 可能仍传 forceConcurrentWrite，按 B 路线静默忽略（严禁报 invalid_params）。
  const auditGenericDefectOnly = params.auditGenericDefectOnly === true;

  const rawMode = params.preJudgeMode === undefined ? defaults.defaultPreJudgeMode : params.preJudgeMode;
  const preJudgeMode = flowSpec.participatesInPlanning
    ? RACE_PRE_JUDGE_MODES.includes(rawMode as RacePreJudgeMode)
      ? (rawMode as RacePreJudgeMode)
      : defaults.defaultPreJudgeMode
    : 'off';
  if (preJudgeMode === 'suggest' || preJudgeMode === 'auto') {
    cfg.preJudge = role('preJudge', defaults.roles.preJudge ?? defaults.roles.judge);
  }
  const rawStrategy = params.designateStrategy;
  if (preJudgeMode === 'designate' && rawStrategy !== undefined && typeof rawStrategy !== 'string') {
    throw new RemoteError(-32602, 'invalid_params: designateStrategy');
  }
  const candidateStrategy = typeof rawStrategy === 'string' ? rawStrategy : defaults.defaultDesignateStrategy;
  let designateStrategy: RaceAdoptStrategy | undefined;
  if (preJudgeMode === 'designate') {
    const verdict = validateDesignateStrategy('designate', candidateStrategy, {
      hasRacerC: includeC,
      hasSourcePlan: Boolean(sourcePlan),
    });
    if (!verdict.ok) {
      throw new RemoteError(-32602, 'invalid_params: designateStrategy');
    }
    designateStrategy = verdict.strategy;
  } else if (typeof rawStrategy === 'string' && RACE_ADOPT_STRATEGIES.includes(rawStrategy as RaceAdoptStrategy)) {
    designateStrategy = rawStrategy as RaceAdoptStrategy;
  }
  const designateComment = typeof params.designateComment === 'string' ? params.designateComment.trim().slice(0, 2000) : undefined;
  const hasRepairLoop = flowSpec.loopEdge !== undefined;
  let maxRepairRounds: number = hasRepairLoop
    ? sanitizeRaceMaxRepairRounds(defaults.defaultMaxRepairRounds)
    : 0;
  if (params.maxRepairRounds !== undefined) {
    const rawRounds = params.maxRepairRounds;
    const minRounds = hasRepairLoop ? 1 : 0;
    if (
      typeof rawRounds !== 'number' ||
      !Number.isInteger(rawRounds) ||
      !(RACE_MAX_REPAIR_OPTIONS as readonly number[]).includes(rawRounds) &&
        (rawRounds < minRounds || rawRounds > 20)
    ) {
      throw new RemoteError(-32602, 'invalid_params: maxRepairRounds');
    }
    maxRepairRounds = hasRepairLoop ? rawRounds : 0;
  }

  const activeRoles = participatingRoles({ mode: workflowMode, roles: cfg });
  const raceEngines = activeRoles.length
    ? activeRoles.map((r) => cfg[r]?.engine)
    : [cfg.racerA?.engine, cfg.racerB?.engine, cfg.racerC?.engine];
  const attachmentPaths = await ingestAttachments(
    host.deps,
    meta.id,
    mergeAttachmentParams(params.images, params.attachments),
    raceAttachmentLimits(raceEngines),
  );

  const rawSeed = params.contextSeed;
  const contextRecipe = parseRaceContextRecipe(params.contextRecipe);
  if (params.contextRecipe !== undefined && !contextRecipe) throw new RemoteError(-32602, 'invalid_params: contextRecipe');
  const contextSeed = contextRecipe
    ? (contextRecipe.mode === 'none' ? undefined : (typeof rawSeed === 'string' ? rawSeed.trim().slice(0, 50_000) : undefined))
    : (typeof rawSeed === 'string' ? rawSeed.trim().slice(0, 50_000) : buildRaceContextSeed(host.deps.sessions.getMessages(meta.id))) || undefined;
  const critiqueSourceMessageId =
    typeof params.critiqueSourceMessageId === 'string' && params.critiqueSourceMessageId.trim()
      ? params.critiqueSourceMessageId.trim().slice(0, 160)
      : undefined;
  const inheritedAttachmentTurnIds =
    Array.isArray(params.inheritedAttachmentTurnIds)
      ? params.inheritedAttachmentTurnIds
          .filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 160)
          .slice(0, 5_000)
      : undefined;
  const inheritedImageLimit =
    typeof params.inheritedImageLimit === 'number' && Number.isFinite(params.inheritedImageLimit) && params.inheritedImageLimit >= 0
      ? Math.floor(params.inheritedImageLimit)
      : undefined;
  const cloneFromBundleRef =
    typeof params.cloneFromBundleRef === 'string' && params.cloneFromBundleRef.trim()
      ? params.cloneFromBundleRef.trim().slice(0, 160)
      : undefined;
  if (cloneFromBundleRef) {
    const srcRace = host.deps.race.get(cloneFromBundleRef);
    if (srcRace?.parentSessionId && srcRace.parentSessionId !== meta.id) {
      requireRemoteSession(host.deps.sessions, srcRace.parentSessionId);
    }
  }
  const rawInputRoute = params.inputRoute;
  const inputRoute =
    rawInputRoute === 'direct' ||
    rawInputRoute === 'source-plan' ||
    rawInputRoute === 'staged-context' ||
    rawInputRoute === 'host-changes' ||
    rawInputRoute === 'clone'
      ? rawInputRoute
      : undefined;

  const existedBefore = Boolean(
    workflowMode === 'build_audit' &&
      continuationRequestId &&
      host.apps.raceControl.list?.().some((g) => g.continuationRequestId === continuationRequestId),
  );
  const group = await wrapAppRpc(() =>
    host.apps.raceControl.create(
      {
        mode: workflowMode,
        ...(sourcePlan ? { sourcePlan } : {}),
        ...(continuation ? { continuation } : {}),
        ...(continuationRequestId ? { continuationRequestId } : {}),
        ...(auditGenericDefectOnly ? { auditGenericDefectOnly: true } : {}),
        ...(inputRoute ? { inputRoute } : {}),
        ...(critiqueSourceMessageId ? { critiqueSourceMessageId } : {}),
        ...(inheritedAttachmentTurnIds !== undefined ? { inheritedAttachmentTurnIds } : {}),
        ...(inheritedImageLimit !== undefined ? { inheritedImageLimit } : {}),
        ...(cloneFromBundleRef ? { cloneFromBundleRef } : {}),
        prompt,
        cwd: meta.cwd,
        roles: cfg,
        ...(auditRoleBindings ? { auditRoleBindings } : {}),
        parentSessionId: meta.id,
        contextSeed: contextSeed || undefined,
        contextRecipe,
        maxRepairRounds,
        preJudgeMode,
        designateStrategy,
        designateComment,
        attachments: attachmentPaths.length ? attachmentPaths : undefined,
      },
      { autoTrustCwd: meta.cwd },
    ),
  );
  // 首条消息即赛马：宿主会话仍是默认标题且非系统派生标题时，用赛马任务命名（桌面 raceStore
  // startRace 的 autoTitleIfDefault 同口径）。
  if (!existedBefore && typeof host.deps.sessions.appendSystemText === 'function') {
    const announceText = formatRaceStartedAnnounceText(group.prompt || prompt, msgLang(host.deps));
    if (announceText) {
      void host.deps.sessions.appendSystemText(meta.id, announceText).catch((err) => {
        log.warn('remote', 'race start announce failed', { raceId: group.id, sessionId: meta.id }, err);
      });
    }
  }
  if (!group.promptDerived && prompt) {
    host.apps.sessionDispatch.autoTitleIfDefault(meta.id, prompt);
  }
  return { raceId: group.id, race: projectRace(host, group) };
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
  return projectRace(host, group);
}

function parseAuditRoleBindingEntry(raw: unknown): RaceAuditRoleBinding | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const presetId = typeof obj.presetId === 'string' ? obj.presetId.trim().slice(0, 80) : '';
  if (!presetId) return undefined;
  if (obj.focusPrompt !== undefined && typeof obj.focusPrompt !== 'string') return undefined;
  const focusPrompt = typeof obj.focusPrompt === 'string' ? obj.focusPrompt.trim().slice(0, MAX_AUDIT_ROLE_PROMPT_CHARS) : '';
  const customName =
    typeof obj.customName === 'string' && obj.customName.trim()
      ? obj.customName.trim().slice(0, MAX_AUDIT_ROLE_NAME_CHARS)
      : undefined;
  const displayName =
    typeof obj.displayName === 'string' && obj.displayName.trim()
      ? obj.displayName.trim().slice(0, MAX_AUDIT_ROLE_NAME_CHARS)
      : undefined;
  const ordinal =
    typeof obj.ordinal === 'number' && Number.isInteger(obj.ordinal) && obj.ordinal >= 2 && obj.ordinal <= 3
      ? obj.ordinal
      : undefined;
  const isBuiltinText = obj.isBuiltinText === true ? true : undefined;
  return {
    presetId,
    focusPrompt,
    ...(customName ? { customName } : {}),
    ...(displayName ? { displayName } : {}),
    ...(ordinal ? { ordinal } : {}),
    ...(isBuiltinText ? { isBuiltinText } : {}),
  };
}

function parseAuditRoleBindings(
  raw: unknown,
  roles: Partial<Record<RaceRole, RaceRoleConfig>>,
): Partial<Record<AuditorRole, RaceAuditRoleBinding>> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: Partial<Record<AuditorRole, RaceAuditRoleBinding>> = {};
  for (const ar of AUDITOR_ROLES) {
    if (!roles[ar] || !(ar in obj)) continue;
    const entry = parseAuditRoleBindingEntry(obj[ar]);
    if (!entry) throw new RemoteError(-32602, `invalid_params: auditRoleBindings.${ar}`);
    out[ar] = entry;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseRaceLaneRole(role: unknown): RaceRole {
  // 统一使用运行时全角色表（包含 auditor2 / auditor3 / preJudge，契约 484）。
  if (typeof role !== 'string' || !(RACE_RUNTIME_ROLES as readonly string[]).includes(role)) {
    throw new RemoteError(-32602, 'invalid_params: role');
  }
  return role as RaceRole;
}

function raceRoleCwd(host: RpcRaceHost, group: RaceGroup, sessionId: string): string | undefined {
  const meta =
    host.deps.sessions.metaOf?.(sessionId) ??
    host.deps.sessions.list().find((s) => s.id === sessionId);
  const cwd = meta?.cwd || group.cwd;
  return typeof cwd === 'string' && cwd ? cwd : undefined;
}

export async function raceMessages(
  host: RpcRaceHost,
  params: Record<string, unknown>,
  ctx?: RpcCtx,
): Promise<{
  total: number;
  items: RemoteMessage[];
  sessionId?: string;
  cwd?: string;
  refreshed?: RemoteMessage[];
  remainingRefreshIds?: string[];
  stream?: RemoteStreamSnapshot;
  thinking?: RemoteStreamSnapshot;
}> {
  const { group } = requireRace(host, params.raceId);
  const role = parseRaceLaneRole(params.role);
  const sessionId = group.sessions[role];
  if (!sessionId) return { total: 0, items: [] };
  const result = await readRaceMessages(
    host.deps.sessions,
    sessionId,
    params,
    msgLang(host.deps),
    toRemoteMessages,
    {
      signal: ctx?.signal,
      captureLive: (rawMsgs) => host.deps.service?.getActiveStreamSnapshots?.(sessionId, rawMsgs),
    },
  );
  const cwd = raceRoleCwd(host, group, sessionId);
  return {
    ...result,
    sessionId,
    ...(cwd ? { cwd } : {}),
  };
}

/** race.subscribeLane — 手机打开赛马泳道抽屉时按需订阅该角色会话的实时流式增量，
 *  返回当前活跃回合基线（中途进入可直接平滑续写，不依赖 2s 轮询整段跳变）。 */
export function raceSubscribeLane(
  host: RpcRaceHost,
  params: Record<string, unknown>,
  ctx?: RpcCtx,
): RemoteRaceLaneSubscribeResult {
  const { group } = requireRace(host, params.raceId);
  const role = parseRaceLaneRole(params.role);
  const sessionId = group.sessions[role];
  if (!sessionId) return { ok: true, sessionId: null };
  const cwd = raceRoleCwd(host, group, sessionId);
  const snapshots = ctx?.connId
    ? host.deps.service?.subscribeLane?.(ctx.connId, sessionId)
    : host.deps.service?.getActiveStreamSnapshots?.(sessionId);
  return {
    ok: true,
    sessionId,
    ...(cwd ? { cwd } : {}),
    ...(snapshots?.stream ? { stream: snapshots.stream } : {}),
    ...(snapshots?.thinking ? { thinking: snapshots.thinking } : {}),
  };
}

/** race.unsubscribeLane — 手机关闭/切换赛马泳道抽屉时解除按需流式订阅，零后台流量残留。 */
export function raceUnsubscribeLane(
  host: RpcRaceHost,
  params: Record<string, unknown>,
  ctx?: RpcCtx,
): { ok: true } {
  if (!ctx?.connId) return { ok: true };
  const hasTarget = params.sessionId !== undefined || params.raceId !== undefined || params.role !== undefined;
  let sessionId = typeof params.sessionId === 'string' && params.sessionId ? params.sessionId : undefined;
  if (!sessionId && typeof params.raceId === 'string' && typeof params.role === 'string') {
    const group = host.deps.race?.get(params.raceId);
    if (group && typeof params.role === 'string' && (RACE_RUNTIME_ROLES as readonly string[]).includes(params.role)) {
      sessionId = group.sessions[params.role as RaceRole];
    }
  }
  // 显式指定了目标但解析不到有效 sessionId（如赛马已删/角色未生会话/角色非法）：安全 no-op，绝不误清同连接其他订阅。
  if (hasTarget && !sessionId) return { ok: true };
  host.deps.service?.unsubscribeLane?.(ctx.connId, sessionId);
  return { ok: true };
}

export async function raceSteer(host: RpcRaceHost, params: Record<string, unknown>): Promise<{ delivery: RaceSteeringDelivery }> {
  const { group } = requireRace(host, params.raceId);
  if (typeof params.role !== 'string') throw new RemoteError(-32602, 'invalid_params: role');
  const rawMode = params.mode;
  let mode: RaceInterventionMode | undefined;
  if (rawMode !== undefined) {
    if (rawMode !== 'steer' && rawMode !== 'after_turn' && rawMode !== 'interrupt') {
      throw new RemoteError(-32602, 'invalid_params: mode');
    }
    mode = rawMode;
  }
  const promoteSteerId =
    params.promoteSteerId === undefined ? undefined : str(params.promoteSteerId, 'promoteSteerId', 128).trim() || undefined;
  const text =
    params.text === undefined && promoteSteerId ? '' : str(params.text, 'text', MAX_SEND_TEXT_CHARS);
  const clientId = params.clientId === undefined ? undefined : str(params.clientId, 'clientId', 128).trim() || undefined;
  const fromSteerId = params.fromSteerId === undefined ? undefined : str(params.fromSteerId, 'fromSteerId', 128).trim() || undefined;
  const mergedAttachments = mergeAttachmentParams(params.images, params.attachments);
  const hasAttachments = Array.isArray(mergedAttachments) && mergedAttachments.length > 0;
  return wrapAppRpc(() =>
    host.apps.raceControl.steerRole({
      raceId: group.id,
      role: params.role as string,
      text,
      hasAttachments,
      ...(clientId ? { clientId } : {}),
      ...(fromSteerId ? { fromSteerId } : {}),
      ...(mode ? { mode } : {}),
      ...(promoteSteerId ? { promoteSteerId } : {}),
      ...(mergedAttachments !== undefined
        ? {
            ingestAttachments: ({ sessionId, engine }) =>
              ingestAttachments(host.deps, sessionId, mergedAttachments, sessionAttachmentLimits(engine)),
          }
        : {}),
    }),
  );
}

export async function raceCancelSteer(
  host: RpcRaceHost,
  params: Record<string, unknown>,
): Promise<{ result: SteerCancelResult }> {
  const { group } = requireRace(host, params.raceId);
  if (typeof params.role !== 'string') throw new RemoteError(-32602, 'invalid_params: role');
  const steerId = str(params.steerId, 'steerId', 128).trim();
  if (!steerId) throw new RemoteError(-32602, 'invalid_params: steerId');
  const result = await wrapAppRpc(() => host.apps.raceControl.cancelSteering(group.id, params.role as string, steerId));
  return { result };
}

export function raceDismissSteer(
  host: RpcRaceHost,
  params: Record<string, unknown>,
): { ok: boolean } {
  const { group } = requireRace(host, params.raceId);
  if (typeof params.role !== 'string') throw new RemoteError(-32602, 'invalid_params: role');
  const steerId = str(params.steerId, 'steerId', 128).trim();
  if (!steerId) throw new RemoteError(-32602, 'invalid_params: steerId');
  const ok = wrapAppRpcSync(() => host.apps.raceControl.dismissSteering(group.id, params.role as string, steerId));
  return { ok };
}

export function raceStop(host: RpcRaceHost, params: Record<string, unknown>): Record<string, never> {
  const { group } = requireRace(host, params.raceId);
  wrapAppRpcSync(() => host.apps.raceControl.cancel(group.id));
  return {};
}

export function raceResume(host: RpcRaceHost, params: Record<string, unknown>): Record<string, never> {
  const { group } = requireRace(host, params.raceId);
  // 旧版 PWA 传 forceConcurrentWrite 静默忽略。
  wrapAppRpcSync(() => host.apps.raceControl.resume(group.id));
  return {};
}

export async function raceHandoffToHost(
  host: RpcRaceHost,
  params: Record<string, unknown>,
): Promise<RaceHandoffToHostResult> {
  const { group } = requireRace(host, params.raceId);
  const confirmTakeover = params.confirmTakeover === true;
  const note =
    typeof params.note === 'string' && params.note.trim()
      ? params.note.trim().slice(0, 4000)
      : undefined;
  return wrapAppRpc(() =>
    host.apps.raceControl.handoffToHost({
      raceId: group.id,
      ...(confirmTakeover ? { confirmTakeover: true } : {}),
      ...(note ? { note } : {}),
    }),
  );
}

export function raceAdopt(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  const raw = params.strategy;
  if (typeof raw !== 'string' || !RACE_ADOPT_STRATEGIES.includes(raw as RaceAdoptStrategy)) throw new RemoteError(-32602, 'invalid_params: strategy');
  const comment = params.comment === undefined ? undefined : str(params.comment, 'comment', 4000).trim() || undefined;
  wrapAppRpcSync(() => host.apps.raceControl.adopt(group.id, raw as RaceAdoptStrategy, comment, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceRevise(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  const annotation = str(params.annotation, 'annotation', 8000).trim();
  if (!annotation) throw new RemoteError(-32602, 'invalid_params: annotation');
  wrapAppRpcSync(() => host.apps.raceControl.revise(group.id, annotation, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceFinalize(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  // 旧版 PWA 传 forceConcurrentWrite 静默忽略。
  wrapAppRpcSync(() => host.apps.raceControl.finalize(group.id, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceReopen(host: RpcRaceHost, params: Record<string, unknown> = {}): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  const addRounds =
    typeof params.addRounds === 'number' && Number.isFinite(params.addRounds)
      ? Math.round(params.addRounds)
      : undefined;
  const builderConfig =
    params.builderConfig && typeof params.builderConfig === 'object'
      ? parseRpcRoleConfig(group, 'builder', params.builderConfig as Record<string, unknown>, 'builderConfig')
      : undefined;
  const revertBuilderChanges = params.revertBuilderChanges === true;
  // 旧版 PWA 传 forceConcurrentWrite 静默忽略。
  wrapAppRpcSync(() =>
    host.apps.raceControl.reopen(group.id, {
      checkAllowed: true,
      ...(addRounds !== undefined ? { addRounds } : {}),
      ...(builderConfig ? { builderConfig } : {}),
      ...(revertBuilderChanges ? { revertBuilderChanges: true } : {}),
    }),
  );
  return projectRace(host, group);
}

export function raceSetPreJudgeMode(host: RpcRaceHost, params: Record<string, unknown> = {}): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  const mode = params.mode;
  if (typeof mode !== 'string' || !(RACE_PRE_JUDGE_MODES as readonly string[]).includes(mode)) {
    throw new RemoteError(-32602, 'invalid_params: mode');
  }
  const typedMode = mode as RacePreJudgeMode;
  let designateStrategy: RaceAdoptStrategy | undefined;
  let designateComment: string | undefined;
  if (typedMode === 'designate') {
    const rawStrategy = params.designateStrategy;
    if (typeof rawStrategy !== 'string' || !(RACE_ADOPT_STRATEGIES as readonly string[]).includes(rawStrategy)) {
      throw new RemoteError(-32602, 'invalid_params: designateStrategy');
    }
    designateStrategy = rawStrategy as RaceAdoptStrategy;
    if (typeof params.designateComment === 'string' && params.designateComment.trim()) {
      designateComment = params.designateComment.trim().slice(0, 2000);
    }
  }
  let preJudgeConfig: RaceRoleConfig | undefined;
  if ((typedMode === 'suggest' || typedMode === 'auto') && params.preJudgeConfig !== undefined) {
    if (!params.preJudgeConfig || typeof params.preJudgeConfig !== 'object' || Array.isArray(params.preJudgeConfig)) {
      throw new RemoteError(-32602, 'invalid_params: preJudgeConfig');
    }
    preJudgeConfig = parseRpcRoleConfig(
      group,
      'preJudge',
      params.preJudgeConfig as Record<string, unknown>,
      'preJudgeConfig',
    );
  }
  wrapAppRpcSync(() =>
    host.apps.raceControl.setPreJudgeMode(group.id, {
      checkAllowed: true,
      mode: typedMode,
      ...(designateStrategy ? { designateStrategy } : {}),
      ...(designateComment !== undefined ? { designateComment } : {}),
      ...(preJudgeConfig ? { preJudgeConfig } : {}),
    }),
  );
  return projectRace(host, group);
}

export async function raceArtifact(host: RpcRaceHost, params: Record<string, unknown>): Promise<RemoteRaceArtifact> {
  const { group } = requireRace(host, params.raceId);
  if (typeof params.kind !== 'string') throw new RemoteError(-32602, 'invalid_params: kind');
  const subRole = params.subRole === undefined ? undefined : params.subRole;
  if (subRole !== undefined && (typeof subRole !== 'string' || !isAuditorRole(subRole))) {
    throw new RemoteError(-32602, 'invalid_params: subRole');
  }
  const round = params.round === undefined ? undefined : params.round;
  if (round !== undefined && (typeof round !== 'number' || !Number.isInteger(round) || round < 0)) {
    throw new RemoteError(-32602, 'invalid_params: round');
  }
  return wrapAppRpc(() =>
    host.apps.raceControl.readArtifact(group.id, params.kind as string, {
      ...(subRole !== undefined ? { subRole } : {}),
      ...(round !== undefined ? { round } : {}),
    }),
  );
}

export function raceOverrideAudit(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  wrapAppRpcSync(() => host.apps.raceControl.overrideAudit(group.id, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceEliminateRacer(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  if (typeof params.role !== 'string' || !(RACER_ROLES as readonly string[]).includes(params.role)) throw new RemoteError(-32602, 'invalid_params: role');
  wrapAppRpcSync(() => host.apps.raceControl.eliminateRacer(group.id, params.role as RacerRole, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceRetryRacer(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  if (typeof params.role !== 'string' || !(RACER_ROLES as readonly string[]).includes(params.role)) throw new RemoteError(-32602, 'invalid_params: role');
  wrapAppRpcSync(() => host.apps.raceControl.retryRacer(group.id, params.role as RacerRole, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceSetAuditorRoster(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  const rawList = params.auditors;
  if (!Array.isArray(rawList) || rawList.length === 0 || rawList.length > AUDITOR_ROLES.length) {
    throw new RemoteError(-32602, 'invalid_params: auditors');
  }
  const auditors: Array<{ role: AuditorRole; config: RaceRoleConfig; binding: RaceAuditRoleBinding }> = [];
  for (let i = 0; i < rawList.length; i++) {
    const item = rawList[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new RemoteError(-32602, `invalid_params: auditors[${i}]`);
    }
    const obj = item as Record<string, unknown>;
    const role = obj.role;
    if (typeof role !== 'string' || role !== AUDITOR_ROLES[i]) {
      throw new RemoteError(-32602, `invalid_params: auditors[${i}].role`);
    }
    const rawCfg = obj.config && typeof obj.config === 'object' ? (obj.config as Record<string, unknown>) : null;
    if (!rawCfg) throw new RemoteError(-32602, `invalid_params: auditors[${i}].config`);
    const config = parseRpcRoleConfig(group, role, rawCfg, `auditors[${i}].config`);
    const binding = parseAuditRoleBindingEntry(obj.binding);
    if (!binding) throw new RemoteError(-32602, `invalid_params: auditors[${i}].binding`);
    auditors.push({ role, config, binding });
  }
  wrapAppRpcSync(() => host.apps.raceControl.setAuditorRoster(group.id, auditors, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceRetryAuditor(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  if (typeof params.role !== 'string' || !isAuditorRole(params.role)) {
    throw new RemoteError(-32602, 'invalid_params: role');
  }
  wrapAppRpcSync(() => host.apps.raceControl.retryAuditor(group.id, params.role as AuditorRole, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceEliminateAuditor(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  if (typeof params.role !== 'string' || !isAuditorRole(params.role)) {
    throw new RemoteError(-32602, 'invalid_params: role');
  }
  wrapAppRpcSync(() => host.apps.raceControl.eliminateAuditor(group.id, params.role as AuditorRole, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceAcceptPreJudge(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  wrapAppRpcSync(() => host.apps.raceControl.acceptPreJudge(group.id, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceDismissPreJudge(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  wrapAppRpcSync(() => host.apps.raceControl.dismissPreJudge(group.id, { checkAllowed: true }));
  return projectRace(host, group);
}

function parseRpcRoleConfig(
  group: RaceGroup,
  role: RaceRole,
  raw: Record<string, unknown>,
  fieldPrefix = 'cfg',
): RaceRoleConfig {
  const prev = raceRoleConfigOf(group.roles, role);
  let engine: EngineId | undefined;
  if (raw.engine !== undefined) {
    const trimmed = typeof raw.engine === 'string' ? raw.engine.trim() : '';
    engine = trimmed ? normalizeEngineId(trimmed) : undefined;
    if (!engine) throw new RemoteError(-32602, `invalid_params: ${fieldPrefix}.engine`);
  } else {
    engine = prev?.engine;
  }
  if (!engine) throw new RemoteError(-32602, `invalid_params: ${fieldPrefix}.engine`);
  const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim().slice(0, 200) : prev?.modelId ?? '';
  const effort = typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim().slice(0, 64) : undefined;
  const preset = sanitizeRaceRoleAgentPreset(role, engine, typeof raw.agentPreset === 'string' ? raw.agentPreset : prev?.agentPreset);
  return { engine, modelId, effort, ...(preset ? { agentPreset: preset } : {}) };
}

export function raceUpdateRole(
  host: RpcRaceHost,
  params: Record<string, unknown>,
): RemoteRaceGroup | Promise<RemoteRaceGroup & RaceUpdateRoleResult> {
  const { group } = requireRace(host, params.raceId);
  const role = params.role;
  if (typeof role !== 'string' || !(RACE_RUNTIME_ROLES as readonly string[]).includes(role)) {
    throw new RemoteError(-32602, 'invalid_params: role');
  }
  const raw = params.cfg && typeof params.cfg === 'object' ? (params.cfg as Record<string, unknown>) : {};
  const cfg = parseRpcRoleConfig(group, role as RaceRole, raw, 'cfg');
  const revertBuilderChanges = params.revertBuilderChanges === true;
  const deferResume = params.deferResume === true;
  let auditRoleBinding: RaceAuditRoleBinding | undefined;
  if (isAuditorRole(role) && params.auditRoleBinding !== undefined) {
    const parsedBinding = parseAuditRoleBindingEntry(params.auditRoleBinding);
    if (!parsedBinding) throw new RemoteError(-32602, 'invalid_params: auditRoleBinding');
    auditRoleBinding = parsedBinding;
  }
  const res = wrapAppRpcSync(() =>
    host.apps.raceControl.updateRole(group.id, role as RaceRole, cfg, {
      checkAllowed: true,
      ...(revertBuilderChanges ? { revertBuilderChanges: true } : {}),
      ...(deferResume ? { deferResume: true } : {}),
      ...(auditRoleBinding ? { auditRoleBinding } : {}),
    }),
  );
  if (res && typeof (res as PromiseLike<RaceUpdateRoleResult>).then === 'function') {
    return wrapAppRpc(() =>
      Promise.resolve(res as PromiseLike<RaceUpdateRoleResult>).then((resolved) => {
        const latest = host.deps.race?.get(group.id);
        if (!latest) throw new RemoteError(4004, 'race_not_found');
        return {
          ...projectRace(host, latest),
          ...(resolved?.effortEffect ? { effortEffect: resolved.effortEffect } : {}),
          ...(resolved?.effortRerun ? { effortRerun: true } : {}),
          ...(resolved?.effortPendingStart ? { effortPendingStart: true } : {}),
        };
      }),
    );
  }
  const syncResult = res as RaceUpdateRoleResult | undefined;
  return {
    ...projectRace(host, group),
    ...(syncResult?.effortEffect ? { effortEffect: syncResult.effortEffect } : {}),
    ...(syncResult?.effortRerun ? { effortRerun: true } : {}),
    ...(syncResult?.effortPendingStart ? { effortPendingStart: true } : {}),
  };
}

export function raceStopRole(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  const role = params.role;
  if (typeof role !== 'string' || !(RACE_RUNTIME_ROLES as readonly string[]).includes(role)) {
    throw new RemoteError(-32602, 'invalid_params: role');
  }
  wrapAppRpcSync(() => host.apps.raceControl.stopRole(group.id, role as RaceRole, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceRestartPlanning(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  wrapAppRpcSync(() => host.apps.raceControl.restartPlanning(group.id, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceRerunJudge(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  wrapAppRpcSync(() => host.apps.raceControl.rerunJudge(group.id, { checkAllowed: true }));
  return projectRace(host, group);
}

export function raceRevokeAdopt(host: RpcRaceHost, params: Record<string, unknown>): RemoteRaceGroup {
  const { group } = requireRace(host, params.raceId);
  wrapAppRpcSync(() => host.apps.raceControl.revokeAdopt(group.id, { checkAllowed: true }));
  return projectRace(host, group);
}

/** race.messageBody：赛马泳道同款按需取回。
 *  **必须单独一条** —— 赛马角色会话带 `raceId`，被 `requireRemoteSessionOrSidechatAllowArchived`
 *  一律按 4004 拒（赛马会话不进 session 面，是既有防线）；但 `race.messages` 的投影同样带
 *  `*Deferred` 标记，泳道里不提供取回通道就等于把大正文变成不可达。
 *  信任边界与 `race.messages` 完全一致：`requireRace` + 该角色会话 id。 */
export function raceMessageBody(
  host: RpcRaceHost,
  params: Record<string, unknown>,
): RemoteMessageBody | Promise<RemoteMessageBody> {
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
  if (typeof role !== 'string' || !(RACE_RUNTIME_ROLES as readonly string[]).includes(role)) {
    throw new RemoteError(-32602, 'invalid_params: role');
  }
  const sessionId = group.sessions[role as RaceRole];
  if (!sessionId) throw new RemoteError(4004, 'session not found');
  return sessionId;
}
