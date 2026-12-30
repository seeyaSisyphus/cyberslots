/**
 * RaceControlAppService — 赛马创建、状态机准入、控制动作、Artifact 读取、审计与交付的应用服务。
 *
 * 注意 D6 依赖约束：`src/main/app/**` 对 `src/main/race/**` 仅允许 `import type`。
 */

import type { RaceHandoffToHostRequest, RaceHandoffToHostResult, RaceResumeOptions } from '@shared/ipc';
import type {
  AuditorRole,
  PreparedRaceCreateRequest,
  RaceAdoptStrategy,
  RaceAuditRoleBinding,
  RaceCreateRequest,
  RaceFinalizeOptions,
  RaceGroup,
  RaceInterventionMode,
  RaceReopenOptions,
  RaceRole,
  RaceRoleConfig,
  RaceSendSteeringOptions,
  RaceSetPreJudgeModeOptions,
  RaceSteerableRole,
  RaceSteeringDelivery,
  RaceUpdateRoleOptions,
  RaceUpdateRoleResult,
} from '@shared/race';
import { isRaceWorkflowMode, participatingRoles } from '@shared/race';
import { isCustomAcpEngine } from '@shared/engines';
import { isHiddenDerivedSession } from '@shared/sessionPolicy';
import { activeAuditorRoles, isAuditorRole, isSteerableRole } from '@shared/raceAuditRoles';
import { RACE_ADOPT_STRATEGIES, RACE_PRE_JUDGE_MODES, sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import { RACE_OVERRIDE_BLOCKED_BY_REPAIR, raceCommandAllowed, type RaceCommand } from '@shared/raceMachine';
import type { RemoteRaceArtifactKind } from '@shared/remote';
import type { RaceDistillJobSnapshot, RaceDistillStartRequest } from '@shared/raceDistill';
import { normalizeEngineId, type EngineId, type SteerCancelResult } from '@shared/types';
import { log } from '../log/logger';
import type { RaceManager } from '../race/RaceManager';
import type { SessionQueryPort } from './sessionPort';
import { trustService } from '../trust/trustService';
import { AppCodedError } from './appResult';
import {
  handoffPlanOnlyRaceToHost,
  type RaceHandoffDispatchPort,
  type RaceHandoffSessionPort,
} from './raceHandoff';

const SCOPE = 'app.raceControl';

export const RACE_ARTIFACT_KINDS: readonly RemoteRaceArtifactKind[] = [
  'planA',
  'planB',
  'planC',
  'rebuttalA',
  'rebuttalB',
  'rebuttalC',
  'finalPlan',
  'audit',
  'preJudgeDetail',
  'contextSeed',
  'stagedContext',
  'sourcePlan',
];

export interface RaceStagedContextStorePort {
  delete(raceId: string): Promise<void>;
}

/** 通道 A 异步需求提炼端口（由 SpecDistillService 实现，组合根注入）。 */
export interface RaceDistillPort {
  start(req: RaceDistillStartRequest): Promise<{ taskId: string }>;
  cancel(hostSessionId: string, taskId?: string): Promise<{ cancelled: boolean }>;
  get(hostSessionId: string): RaceDistillJobSnapshot | null;
}

export type RaceControlPort = Pick<
  RaceManager,
  | 'list'
  | 'get'
  | 'allocateRaceId'
  | 'readStagedContext'
  | 'create'
  | 'adopt'
  | 'revise'
  | 'finalize'
  | 'reopen'
  | 'setPreJudgeMode'
  | 'resume'
  | 'overrideAudit'
  | 'updateRole'
  | 'retryRacer'
  | 'setAuditorRoster'
  | 'retryAuditor'
  | 'eliminateAuditor'
  | 'stopRole'
  | 'eliminateRacer'
  | 'restartPlanning'
  | 'cancel'
  | 'acceptPreJudge'
  | 'dismissPreJudge'
  | 'sendSteering'
  | 'cancelSteering'
  | 'dismissSteering'
  | 'getPendingSteerAttachments'
  | 'rerunJudge'
  | 'revokeAdopt'
>;

export interface RaceControlTrustPort {
  confirm(engine: EngineId, cwd: string): Promise<unknown>;
}

export interface RaceControlAppDeps {
  race?: RaceControlPort & {
    prepareStagedCreate?: (preparedId: string, req: RaceCreateRequest) => Promise<PreparedRaceCreateRequest>;
    updateRoleWithReceipt?: RaceManager['updateRoleWithReceipt'];
  };
  trust?: RaceControlTrustPort;
  /** V1 分阶段需求预处理与宿主存活校验端口（只读可选子集，兼容既有单测 fake）。 */
  sessions?: Pick<SessionQueryPort, 'hasSession' | 'isArchived'> & Partial<Pick<SessionQueryPort, 'metaOf'>>;
  /** V1 组合根共享单例 sidecar bundle 存储端口（与 RaceManager 同实例，D6 零值边）。 */
  stagedStore?: RaceStagedContextStorePort;
  /** V2 通道 A 异步需求提炼端口（由 SpecDistillService 实现，D6 零值边）。 */
  distill?: RaceDistillPort;
  handoff?: {
    sessions: RaceHandoffSessionPort;
    dispatch: RaceHandoffDispatchPort;
  };
}

export interface SteerRoleInput {
  raceId: string;
  role: string;
  text: string;
  hasAttachments?: boolean;
  clientId?: string;
  fromSteerId?: string;
  mode?: RaceInterventionMode;
  promoteSteerId?: string;
  /** 异步附件落盘回调：应用层在 await 前后二次复核 stage / interrupted / sessionId / config 一致性。 */
  ingestAttachments?: (ctx: { sessionId: string; engine: EngineId }) => Promise<string[] | undefined>;
}

export function readRaceArtifactBody(
  group: Pick<
    RaceGroup,
    | 'finalPlan'
    | 'planSubject'
    | 'audit'
    | 'preJudgeRecommendation'
    | 'artifacts'
    | 'contextSeed'
    | 'stage'
    | 'repairRound'
    | 'repairHistory'
    | 'pendingSubAudits'
  >,
  kind: RemoteRaceArtifactKind,
  opts?: { subRole?: AuditorRole; round?: number; stagedContextBody?: string },
): string {
  if (kind === 'contextSeed') return group.contextSeed ?? '';
  if (kind === 'stagedContext') return opts?.stagedContextBody ?? '';
  if (kind === 'finalPlan') return group.finalPlan ?? '';
  if (kind === 'audit') {
    if (opts?.subRole) {
      const targetRound = opts.round;
      if (targetRound !== undefined && targetRound !== group.repairRound) {
        const hist = group.repairHistory?.find((r) => r.round === targetRound + 1);
        const sub = hist?.trigger?.subAudits?.find((s) => s.role === opts.subRole);
        return sub?.body ?? '';
      }
      if (group.stage === 'auditing') {
        const pending = group.pendingSubAudits?.[opts.subRole];
        if (pending?.body !== undefined) return pending.body;
      }
      const sub = group.audit?.subAudits?.find((s) => s.role === opts.subRole);
      if (sub?.body !== undefined) return sub.body;
      if (opts.subRole === 'auditor' && !group.audit?.subAudits?.length) {
        const body = group.audit?.body ?? '';
        return body.trim() ? body : '';
      }
      return '';
    }
    if (opts?.round !== undefined && opts.round !== group.repairRound) {
      const hist = group.repairHistory?.find((r) => r.round === opts.round! + 1);
      const body = hist?.trigger?.body ?? '';
      return body.trim() ? body : '';
    }
    const body = group.audit?.body ?? '';
    return body.trim() ? body : '';
  }
  if (kind === 'preJudgeDetail') return group.preJudgeRecommendation?.detail ?? '';
  if (kind === 'sourcePlan') return group.planSubject ?? '';
  return group.artifacts?.[kind] ?? '';
}

export class RaceControlAppService {
  /** 按宿主会话加内存单飞锁，避免并发异步预取重复冻结或抢建场。 */
  private readonly createFlightByHost = new Map<string, Promise<RaceGroup>>();

  constructor(private readonly deps: RaceControlAppDeps) {}

  private requireRace(): NonNullable<RaceControlAppDeps['race']> {
    if (!this.deps.race) {
      throw new AppCodedError('internal', 'race_unavailable');
    }
    return this.deps.race;
  }

  private requireGroup(raceId: string): RaceGroup {
    const group = this.requireRace().get(raceId);
    if (!group) throw new AppCodedError('not-found', 'race_not_found');
    return group;
  }

  private assertCommandAllowed(group: RaceGroup, cmd: RaceCommand): void {
    const verdict = raceCommandAllowed(group, cmd);
    if (!verdict.ok) {
      throw new AppCodedError('race-invalid-state', verdict.code);
    }
  }

  list(): RaceGroup[] {
    return this.deps.race?.list() ?? [];
  }

  get(raceId: string): RaceGroup | null {
    return this.deps.race?.get(raceId) ?? null;
  }

  async create(req: RaceCreateRequest, opts?: { autoTrustCwd?: string }): Promise<RaceGroup> {
    const race = this.requireRace();
    const hostKey = req.parentSessionId?.trim();
    if (hostKey && this.createFlightByHost.has(hostKey)) {
      throw new AppCodedError('conflict', 'race_host_create_in_progress');
    }
    const task = this.runCreateInternal(race, req, opts);
    if (!hostKey) return task;
    this.createFlightByHost.set(hostKey, task);
    try {
      return await task;
    } finally {
      if (this.createFlightByHost.get(hostKey) === task) {
        this.createFlightByHost.delete(hostKey);
      }
    }
  }

  private async runCreateInternal(
    race: RaceControlPort,
    req: RaceCreateRequest,
    opts?: { autoTrustCwd?: string },
  ): Promise<RaceGroup> {
    const cwd = opts?.autoTrustCwd;
    if (cwd) {
      const trust = this.deps.trust ?? trustService;
      const activeRoles = participatingRoles({ mode: req.mode, roles: req.roles });
      const engines = [
        ...new Set(
          (activeRoles.length ? activeRoles.map((r) => req.roles[r]?.engine) : Object.values(req.roles).map((c) => c?.engine)).filter(
            (e): e is EngineId => !!e,
          ),
        ),
      ];
      for (const engine of engines) {
        await trust.confirm(engine, cwd).catch((err) => {
          log.warn(SCOPE, 'race auto trust failed', { engine, cwd }, err instanceof Error ? err : undefined);
        });
      }
    }
    const store = this.deps.stagedStore;
    const prepareStagedCreate = this.deps.race?.prepareStagedCreate?.bind(this.deps.race);
    // 剥离任何外部传入的 id 及 PreparedRaceCreateRequest 专用字段，防止 IPC 调用方伪造/覆盖既有赛马或绕过配额校验。
    const {
      id: _ignoredExternalId,
      stagedBundleRef: _ignoredBundleRef,
      stagedContextHash: _ignoredCtxHash,
      stagedTurnCount: _ignoredTurnCount,
      hasLaunchSupplement: _ignoredHasSupp,
      launchSupplementHash: _ignoredSuppHash,
      attachmentManifest: _ignoredManifest,
      preparedHostChanges: _ignoredHostChanges,
      contextSnapshotId: _ignoredSnapshotId,
      ...cleanReq
    } = req as PreparedRaceCreateRequest;
    let preparedId: string | undefined;
    let preparedReq: PreparedRaceCreateRequest = cleanReq;
    const needsPrepare = Boolean(
      prepareStagedCreate &&
        (cleanReq.cloneFromBundleRef ||
          cleanReq.inheritedAttachmentTurnIds !== undefined ||
          cleanReq.attachments?.length ||
          cleanReq.critiqueSourceMessageId ||
          cleanReq.contextRecipe ||
          !cleanReq.prompt.trim() ||
          cleanReq.mode === 'build_audit' ||
          cleanReq.mode === 'audit_repair'),
    );
    try {
      if (needsPrepare && prepareStagedCreate) {
        preparedId = race.allocateRaceId();
        preparedReq = await prepareStagedCreate(preparedId, cleanReq);
        preparedReq = { ...preparedReq, id: preparedId };
      }
      // TOCTOU 二次校验：异步预取返回后再次确认宿主仍存活且未归档
      if (cleanReq.parentSessionId && this.deps.sessions) {
        if (!this.deps.sessions.hasSession(cleanReq.parentSessionId) || this.deps.sessions.isArchived(cleanReq.parentSessionId)) {
          throw new Error('race_host_unavailable');
        }
      }
      const created = race.create(preparedReq);
      // 幂等 continuation 返回旧场时，立即清理本次新预建的 sidecar 避免孤儿堆积。
      if (preparedId && created.id !== preparedId && store) {
        try {
          await store.delete(preparedId);
        } catch (delErr) {
          log.warn(SCOPE, 'failed to clean unused staged bundle after idempotent create', { preparedId, existingId: created.id }, delErr instanceof Error ? delErr : undefined);
        }
      }
      return created;
    } catch (err) {
      if (preparedId && store) {
        try {
          await store.delete(preparedId);
        } catch (delErr) {
          log.warn(SCOPE, 'failed to rollback staged bundle after create failure', { preparedId }, delErr instanceof Error ? delErr : undefined);
        }
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('invalid_params')) {
        throw new AppCodedError('invalid-params', msg);
      }
      throw new AppCodedError('conflict', msg);
    }
  }

  cancel(raceId: string, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'cancel' });
    }
    race.cancel(raceId);
  }

  stop(raceId: string): void {
    this.cancel(raceId, { checkAllowed: true });
  }

  resume(raceId: string, opts?: RaceResumeOptions & { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'resume' });
    }
    const forward = opts?.forceConcurrentWrite ? { forceConcurrentWrite: true } : undefined;
    try {
      race.resume(raceId, forward);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'race_cwd_write_conflict') {
        throw new AppCodedError('conflict', msg);
      }
      if (opts?.checkAllowed) throw new AppCodedError('race-invalid-state', msg);
      throw err;
    }
  }

  async handoffToHost(req: RaceHandoffToHostRequest): Promise<RaceHandoffToHostResult> {
    const race = this.requireRace();
    if (!this.deps.handoff) {
      throw new AppCodedError('internal', 'race_handoff_unavailable');
    }
    if (!req || typeof req.raceId !== 'string' || !req.raceId.trim()) {
      throw new AppCodedError('invalid-params', 'invalid_params: raceId');
    }
    return handoffPlanOnlyRaceToHost(
      {
        race,
        sessions: this.deps.handoff.sessions,
        dispatch: this.deps.handoff.dispatch,
      },
      req,
    );
  }

  adopt(raceId: string, strategy: RaceAdoptStrategy, comment?: string, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'adopt' });
    }
    race.adopt(raceId, strategy, comment);
  }

  deliver(raceId: string, strategy: RaceAdoptStrategy, comment?: string): void {
    this.adopt(raceId, strategy, comment, { checkAllowed: true });
  }

  revise(raceId: string, annotation: string, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'revise' });
    }
    race.revise(raceId, annotation);
  }

  finalize(raceId: string, opts?: RaceFinalizeOptions & { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'finalize' });
    }
    const forward: RaceFinalizeOptions | undefined = opts?.forceConcurrentWrite ? { forceConcurrentWrite: true } : undefined;
    try {
      race.finalize(raceId, forward);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'race_cwd_write_conflict') {
        throw new AppCodedError('conflict', msg);
      }
      if (opts?.checkAllowed) throw new AppCodedError('race-invalid-state', msg);
      throw err;
    }
  }

  reopen(raceId: string, opts?: RaceReopenOptions & { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'reopen' });
    }
    const forward: RaceReopenOptions | undefined = opts
      ? {
          ...(opts.addRounds !== undefined ? { addRounds: opts.addRounds } : {}),
          ...(opts.builderConfig ? { builderConfig: opts.builderConfig } : {}),
          ...(opts.revertBuilderChanges ? { revertBuilderChanges: true } : {}),
          ...(opts.forceConcurrentWrite ? { forceConcurrentWrite: true } : {}),
        }
      : undefined;
    try {
      race.reopen(raceId, forward);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'race_cwd_write_conflict') {
        throw new AppCodedError('conflict', msg);
      }
      if (opts?.checkAllowed) throw new AppCodedError('race-invalid-state', msg);
      throw err;
    }
  }

  setPreJudgeMode(raceId: string, opts: RaceSetPreJudgeModeOptions & { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'setPreJudgeMode' });
    }
    if (!opts || typeof opts.mode !== 'string' || !(RACE_PRE_JUDGE_MODES as readonly string[]).includes(opts.mode)) {
      throw new AppCodedError('invalid-params', 'invalid_params: mode');
    }
    if (
      opts.mode === 'designate' &&
      (!opts.designateStrategy || !(RACE_ADOPT_STRATEGIES as readonly string[]).includes(opts.designateStrategy))
    ) {
      throw new AppCodedError('invalid-params', 'invalid_params: designateStrategy');
    }
    let preJudgeConfig: RaceRoleConfig | undefined;
    if ((opts.mode === 'suggest' || opts.mode === 'auto') && opts.preJudgeConfig !== undefined) {
      const raw = opts.preJudgeConfig;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new AppCodedError('invalid-params', 'invalid_params: preJudgeConfig');
      }
      const rawEngine = (raw as { engine?: unknown }).engine;
      const engine = normalizeEngineId(typeof rawEngine === 'string' ? rawEngine.trim() : rawEngine);
      if (!engine) {
        throw new AppCodedError('invalid-params', 'invalid_params: preJudgeConfig.engine');
      }
      const modelId = typeof raw.modelId === 'string' ? raw.modelId.trim().slice(0, 200) : '';
      const effort = typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim().slice(0, 64) : undefined;
      const agentPreset = sanitizeRaceRoleAgentPreset(
        'preJudge',
        engine,
        typeof raw.agentPreset === 'string' ? raw.agentPreset : undefined,
      );
      preJudgeConfig = {
        engine,
        modelId,
        ...(effort ? { effort } : {}),
        ...(agentPreset ? { agentPreset } : {}),
      };
    }
    try {
      race.setPreJudgeMode(raceId, {
        mode: opts.mode,
        ...(opts.designateStrategy ? { designateStrategy: opts.designateStrategy } : {}),
        ...(opts.designateComment !== undefined ? { designateComment: opts.designateComment } : {}),
        ...(preJudgeConfig ? { preJudgeConfig } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (opts.checkAllowed) throw new AppCodedError('race-invalid-state', msg);
      throw err;
    }
  }

  overrideAudit(raceId: string, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'overrideAudit' });
    }
    try {
      race.overrideAudit(raceId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (opts?.checkAllowed || msg === RACE_OVERRIDE_BLOCKED_BY_REPAIR) {
        throw new AppCodedError('race-invalid-state', msg);
      }
      throw err;
    }
  }

  eliminateRacer(raceId: string, role: RaceRole, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'eliminateRacer', role });
    }
    race.eliminateRacer(raceId, role);
  }

  retryRacer(raceId: string, role: RaceRole, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'retryRacer', role });
    }
    race.retryRacer(raceId, role);
  }

  setAuditorRoster(
    raceId: string,
    auditors: Array<{ role: AuditorRole; config: RaceRoleConfig; binding: RaceAuditRoleBinding }>,
    opts?: { checkAllowed?: boolean },
  ): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'setAuditorRoster' });
    }
    race.setAuditorRoster(raceId, auditors);
  }

  retryAuditor(raceId: string, role: AuditorRole, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'retryAuditor', role });
    }
    race.retryAuditor(raceId, role);
  }

  eliminateAuditor(raceId: string, role: AuditorRole, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'eliminateAuditor', role });
    }
    race.eliminateAuditor(raceId, role);
  }

  stopRole(raceId: string, role: RaceRole, opts?: { checkAllowed?: boolean }): boolean {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'stopRole', role });
      if (!race.stopRole(group.id, role)) {
        throw new AppCodedError('race-invalid-state', 'race_invalid_state');
      }
      return true;
    }
    return race.stopRole(raceId, role);
  }

  /** 校验并同步落配置；若触发在飞角色思考深度热切则返回包含 `effortEffect` 真实回执的 Promise。 */
  updateRole(
    raceId: string,
    role: RaceRole,
    cfg: RaceRoleConfig,
    opts?: RaceUpdateRoleOptions & { checkAllowed?: boolean },
  ): RaceUpdateRoleResult | Promise<RaceUpdateRoleResult> {
    const race = this.requireRace();
    const forward: RaceUpdateRoleOptions | undefined =
      opts?.revertBuilderChanges || opts?.deferResume || opts?.auditRoleBinding
        ? {
            ...(opts?.revertBuilderChanges ? { revertBuilderChanges: true } : {}),
            ...(opts?.deferResume ? { deferResume: true } : {}),
            ...(opts?.auditRoleBinding ? { auditRoleBinding: opts.auditRoleBinding } : {}),
          }
        : undefined;
    const invoke = (id: string): RaceUpdateRoleResult | Promise<RaceUpdateRoleResult> => {
      if (typeof race.updateRoleWithReceipt === 'function') {
        return race.updateRoleWithReceipt(id, role, cfg, forward);
      }
      race.updateRole(id, role, cfg, forward);
      return {};
    };
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'updateRole', role });
      try {
        return invoke(group.id);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new AppCodedError('race-invalid-state', msg);
      }
    }
    return invoke(raceId);
  }

  acceptPreJudge(raceId: string, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'acceptPreJudge' });
    }
    race.acceptPreJudge(raceId);
  }

  dismissPreJudge(raceId: string, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'dismissPreJudge' });
    }
    race.dismissPreJudge(raceId);
  }

  restartPlanning(raceId: string, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'restartPlanning' });
    }
    race.restartPlanning(raceId);
  }

  rerunJudge(raceId: string, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'rerunJudge' });
    }
    race.rerunJudge(raceId);
  }

  revokeAdopt(raceId: string, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'revokeAdopt' });
    }
    race.revokeAdopt(raceId);
  }

  async readArtifact(
    raceId: string,
    kind: string,
    opts?: { subRole?: string; round?: number },
  ): Promise<{ kind: RemoteRaceArtifactKind; subRole?: AuditorRole; round?: number; text: string }> {
    if (!(RACE_ARTIFACT_KINDS as readonly string[]).includes(kind)) {
      throw new AppCodedError('invalid-params', 'invalid_params: kind');
    }
    let subRole: AuditorRole | undefined;
    if (opts?.subRole !== undefined) {
      if (!isAuditorRole(opts.subRole)) {
        throw new AppCodedError('invalid-params', 'invalid_params: subRole');
      }
      subRole = opts.subRole;
    }
    let round: number | undefined;
    if (opts?.round !== undefined) {
      if (typeof opts.round !== 'number' || !Number.isInteger(opts.round) || opts.round < 0) {
        throw new AppCodedError('invalid-params', 'invalid_params: round');
      }
      round = opts.round;
    }
    const group = this.requireGroup(raceId);
    const k = kind as RemoteRaceArtifactKind;
    const stagedContextBody = k === 'stagedContext' ? await this.requireRace().readStagedContext(raceId) : undefined;
    return {
      kind: k,
      ...(subRole ? { subRole } : {}),
      ...(round !== undefined ? { round } : {}),
      text: readRaceArtifactBody(group, k, { subRole, round, stagedContextBody }),
    };
  }

  async steerRole(input: SteerRoleInput): Promise<{ delivery: RaceSteeringDelivery }> {
    const race = this.requireRace();
    const group = this.requireGroup(input.raceId);
    const role = input.role;
    if (!isSteerableRole(role)) {
      throw new AppCodedError('invalid-params', 'invalid_params: role');
    }
    const sessionId = group.sessions[role];
    const stageMatches =
      role === 'builder'
        ? group.stage === 'building' || group.stage === 'repairing'
        : group.stage === 'auditing' && activeAuditorRoles(group).includes(role);
    if (!stageMatches || group.interrupted || !sessionId) {
      throw new AppCodedError('race-invalid-state', 'race_invalid_state');
    }
    const stageAtRequest = group.stage;
    const configAtRequest = group.roles[role];
    if (!configAtRequest) {
      throw new AppCodedError('race-invalid-state', 'race_invalid_state');
    }
    const text = input.text.trim();
    const promoting = input.mode === 'interrupt' && Boolean(input.promoteSteerId?.trim());
    const reusedPaths =
      !input.hasAttachments && input.fromSteerId
        ? race.getPendingSteerAttachments(group.id, role as RaceSteerableRole, input.fromSteerId)
        : undefined;
    if (!promoting && !text && !input.hasAttachments && !reusedPaths?.length) {
      throw new AppCodedError('invalid-params', 'invalid_params: text');
    }
    const paths = input.ingestAttachments
      ? await input.ingestAttachments({ sessionId, engine: configAtRequest.engine })
      : undefined;
    const finalPaths = paths?.length ? paths : reusedPaths;
    // 异步附件落盘后二次复核：阶段、角色会话与模型配置未漂移才允许投递 steer。
    const current = race.get(group.id);
    if (
      !current ||
      current.stage !== stageAtRequest ||
      current.interrupted ||
      current.sessions[role] !== sessionId ||
      current.roles[role] !== configAtRequest
    ) {
      throw new AppCodedError('race-invalid-state', 'race_invalid_state');
    }
    const steerOpts: RaceSendSteeringOptions | undefined =
      input.clientId || input.fromSteerId || input.mode || input.promoteSteerId
        ? {
            ...(input.clientId ? { clientId: input.clientId } : {}),
            ...(input.fromSteerId ? { replaceSteerId: input.fromSteerId } : {}),
            ...(input.mode ? { mode: input.mode } : {}),
            ...(input.promoteSteerId ? { promoteSteerId: input.promoteSteerId } : {}),
          }
        : undefined;
    try {
      return steerOpts
        ? await race.sendSteering(group.id, sessionId, text, finalPaths, steerOpts)
        : await race.sendSteering(group.id, sessionId, text, finalPaths);
    } catch (err) {
      if (err instanceof Error && (err.message === 'race_not_steerable' || err.message === 'race_steer_unsupported')) {
        throw new AppCodedError('race-invalid-state', err.message);
      }
      throw err;
    }
  }

  async sendSteering(
    raceId: string,
    sessionId: string,
    text: string,
    attachments?: string[],
    opts?: RaceSendSteeringOptions,
  ): Promise<{ delivery: RaceSteeringDelivery }> {
    const race = this.requireRace();
    const group = race.get(raceId);
    const role: RaceSteerableRole | undefined =
      group?.sessions.builder === sessionId && (group.stage === 'building' || group.stage === 'repairing')
        ? 'builder'
        : group?.stage === 'auditing'
          ? activeAuditorRoles(group).find((r) => group.sessions[r] === sessionId)
          : undefined;
    if (!group || !role || group.interrupted) {
      throw new AppCodedError('race-invalid-state', 'race_not_steerable');
    }
    try {
      return opts
        ? await race.sendSteering(raceId, sessionId, text, attachments, opts)
        : await race.sendSteering(raceId, sessionId, text, attachments);
    } catch (err) {
      if (err instanceof Error && (err.message === 'race_not_steerable' || err.message === 'race_steer_unsupported')) {
        throw new AppCodedError('race-invalid-state', err.message);
      }
      throw err;
    }
  }

  async cancelSteering(raceId: string, role: string, steerId: string): Promise<SteerCancelResult> {
    const race = this.requireRace();
    this.requireGroup(raceId);
    if (!isSteerableRole(role)) {
      throw new AppCodedError('invalid-params', 'invalid_params: role');
    }
    const id = steerId.trim();
    if (!id) throw new AppCodedError('invalid-params', 'invalid_params: steerId');
    return race.cancelSteering(raceId, role, id);
  }

  dismissSteering(raceId: string, role: string, steerId: string): boolean {
    const race = this.requireRace();
    this.requireGroup(raceId);
    if (!isSteerableRole(role)) {
      throw new AppCodedError('invalid-params', 'invalid_params: role');
    }
    const id = steerId.trim();
    if (!id) throw new AppCodedError('invalid-params', 'invalid_params: steerId');
    return race.dismissSteering(raceId, role, id);
  }

  async distillStart(req: RaceDistillStartRequest): Promise<{ taskId: string }> {
    const distill = this.deps.distill;
    if (!distill) throw new AppCodedError('internal', 'race_distill_unavailable');
    if (!req || typeof req !== 'object' || Array.isArray(req)) {
      throw new AppCodedError('invalid-params', 'invalid_params: request');
    }
    const hostId = typeof req.hostSessionId === 'string' ? req.hostSessionId.trim() : '';
    if (!hostId || hostId.length > 200) {
      throw new AppCodedError('invalid-params', 'invalid_params: hostSessionId');
    }
    if (!isRaceWorkflowMode(req.mode)) {
      throw new AppCodedError('invalid-params', 'invalid_params: mode');
    }
    const launchRunId = typeof req.launchRunId === 'string' ? req.launchRunId.trim() : '';
    if (!launchRunId || launchRunId.length > 128) {
      throw new AppCodedError('invalid-params', 'invalid_params: launchRunId');
    }
    const checkOptStr = (val: unknown, name: string, maxLen: number): string | undefined => {
      if (val === undefined) return undefined;
      if (typeof val !== 'string' || val.length > maxLen) {
        throw new AppCodedError('invalid-params', `invalid_params: ${name}`);
      }
      return val;
    };
    const contextRecipe = checkOptStr(req.contextRecipe, 'contextRecipe', 256_000);
    if (contextRecipe !== undefined && contextRecipe.trim()) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(contextRecipe);
      } catch {
        throw new AppCodedError('invalid-params', 'invalid_params: contextRecipe');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new AppCodedError('invalid-params', 'invalid_params: contextRecipe');
      }
    }
    const userPrefix = checkOptStr(req.userPrefix, 'userPrefix', 64_000);
    const previousDraft = checkOptStr(req.previousDraft, 'previousDraft', 128_000);
    const userEdits = checkOptStr(req.userEdits, 'userEdits', 128_000);
    const modelId = checkOptStr(req.modelId, 'modelId', 200);
    const effort = checkOptStr(req.effort, 'effort', 64);

    let engine: EngineId | undefined;
    if (req.engine !== undefined) {
      const normalized = typeof req.engine === 'string' ? normalizeEngineId(req.engine) : undefined;
      if (!normalized) throw new AppCodedError('invalid-params', 'invalid_params: engine');
      engine = normalized;
    }

    if (this.deps.sessions) {
      const meta = this.deps.sessions.metaOf?.(hostId);
      if (
        !this.deps.sessions.hasSession(hostId) ||
        this.deps.sessions.isArchived(hostId) ||
        (meta && (isHiddenDerivedSession(meta) || meta.sidechat))
      ) {
        throw new AppCodedError('not-found', 'host_session_unavailable');
      }
      const effectiveEngine = engine ?? meta?.engine;
      if (effectiveEngine && isCustomAcpEngine(effectiveEngine)) {
        throw new AppCodedError('invalid-params', 'spec_distill_unsupported_engine');
      }
    } else if (engine && isCustomAcpEngine(engine)) {
      throw new AppCodedError('invalid-params', 'spec_distill_unsupported_engine');
    }

    return distill.start({
      hostSessionId: hostId,
      mode: req.mode,
      launchRunId,
      ...(contextRecipe !== undefined ? { contextRecipe } : {}),
      ...(userPrefix !== undefined ? { userPrefix } : {}),
      ...(previousDraft !== undefined ? { previousDraft } : {}),
      ...(userEdits !== undefined ? { userEdits } : {}),
      ...(engine !== undefined ? { engine } : {}),
      ...(modelId !== undefined ? { modelId } : {}),
      ...(effort !== undefined ? { effort } : {}),
    });
  }

  async distillCancel(hostSessionId: string, taskId?: string): Promise<{ cancelled: boolean }> {
    const distill = this.deps.distill;
    if (!distill) throw new AppCodedError('internal', 'race_distill_unavailable');
    const hostId = typeof hostSessionId === 'string' ? hostSessionId.trim() : '';
    if (!hostId || hostId.length > 200) {
      throw new AppCodedError('invalid-params', 'invalid_params: hostSessionId');
    }
    let cleanTaskId: string | undefined;
    if (taskId !== undefined) {
      if (typeof taskId !== 'string' || !taskId.trim() || taskId.length > 200) {
        throw new AppCodedError('invalid-params', 'invalid_params: taskId');
      }
      cleanTaskId = taskId.trim();
    }
    return distill.cancel(hostId, cleanTaskId);
  }

  distillGet(hostSessionId: string): RaceDistillJobSnapshot | null {
    const distill = this.deps.distill;
    if (!distill) return null;
    const hostId = typeof hostSessionId === 'string' ? hostSessionId.trim() : '';
    if (!hostId || hostId.length > 200) return null;
    return distill.get(hostId);
  }
}
