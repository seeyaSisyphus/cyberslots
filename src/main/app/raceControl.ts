/**
 * RaceControlAppService — 赛马创建、状态机准入、控制动作、Artifact 读取、审计与交付的应用服务。
 *
 * 注意 D6 依赖约束：`src/main/app/**` 对 `src/main/race/**` 仅允许 `import type`。
 */

import type {
  RaceAdoptStrategy,
  RaceCreateRequest,
  RaceGroup,
  RaceInterventionMode,
  RaceRole,
  RaceRoleConfig,
  RaceSendSteeringOptions,
  RaceSteerableRole,
  RaceSteeringDelivery,
} from '@shared/race';
import { raceCommandAllowed, type RaceCommand } from '@shared/raceMachine';
import type { RemoteRaceArtifactKind } from '@shared/remote';
import type { EngineId, SteerCancelResult } from '@shared/types';
import { log } from '../log/logger';
import type { RaceManager } from '../race/RaceManager';
import { trustService } from '../trust/trustService';
import { AppCodedError } from './appResult';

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
];

export type RaceControlPort = Pick<
  RaceManager,
  | 'list'
  | 'get'
  | 'create'
  | 'adopt'
  | 'revise'
  | 'finalize'
  | 'resume'
  | 'overrideAudit'
  | 'updateRole'
  | 'retryRacer'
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
  race?: RaceControlPort;
  trust?: RaceControlTrustPort;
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
  group: Pick<RaceGroup, 'finalPlan' | 'audit' | 'preJudgeRecommendation' | 'artifacts'>,
  kind: RemoteRaceArtifactKind,
): string {
  if (kind === 'finalPlan') return group.finalPlan ?? '';
  if (kind === 'audit') {
    const body = group.audit?.body ?? '';
    return body.trim() ? body : '';
  }
  if (kind === 'preJudgeDetail') return group.preJudgeRecommendation?.detail ?? '';
  return group.artifacts?.[kind] ?? '';
}

export class RaceControlAppService {
  constructor(private readonly deps: RaceControlAppDeps) {}

  private requireRace(): RaceControlPort {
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
    const cwd = opts?.autoTrustCwd;
    if (cwd) {
      const trust = this.deps.trust ?? trustService;
      const engines = [...new Set(Object.values(req.roles).map((c) => c?.engine).filter((e): e is EngineId => !!e))];
      for (const engine of engines) {
        await trust.confirm(engine, cwd).catch((err) => {
          log.warn(SCOPE, 'race auto trust failed', { engine, cwd }, err instanceof Error ? err : undefined);
        });
      }
    }
    try {
      return race.create(req);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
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

  resume(raceId: string, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'resume' });
    }
    race.resume(raceId);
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

  finalize(raceId: string, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'finalize' });
    }
    race.finalize(raceId);
  }

  overrideAudit(raceId: string, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'overrideAudit' });
    }
    race.overrideAudit(raceId);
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

  updateRole(raceId: string, role: RaceRole, cfg: RaceRoleConfig, opts?: { checkAllowed?: boolean }): void {
    const race = this.requireRace();
    if (opts?.checkAllowed) {
      const group = this.requireGroup(raceId);
      this.assertCommandAllowed(group, { type: 'updateRole', role });
      try {
        race.updateRole(group.id, role, cfg);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new AppCodedError('race-invalid-state', msg);
      }
      return;
    }
    race.updateRole(raceId, role, cfg);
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

  readArtifact(raceId: string, kind: string): { kind: RemoteRaceArtifactKind; text: string } {
    if (!(RACE_ARTIFACT_KINDS as readonly string[]).includes(kind)) {
      throw new AppCodedError('invalid-params', 'invalid_params: kind');
    }
    const group = this.requireGroup(raceId);
    const k = kind as RemoteRaceArtifactKind;
    return { kind: k, text: readRaceArtifactBody(group, k) };
  }

  async steerRole(input: SteerRoleInput): Promise<{ delivery: RaceSteeringDelivery }> {
    const race = this.requireRace();
    const group = this.requireGroup(input.raceId);
    const role = input.role;
    if (role !== 'builder' && role !== 'auditor') {
      throw new AppCodedError('invalid-params', 'invalid_params: role');
    }
    const sessionId = group.sessions[role];
    const stageMatches =
      role === 'builder'
        ? group.stage === 'building' || group.stage === 'repairing'
        : group.stage === 'auditing';
    if (!stageMatches || group.interrupted || !sessionId) {
      throw new AppCodedError('race-invalid-state', 'race_invalid_state');
    }
    const stageAtRequest = group.stage;
    const configAtRequest = group.roles[role];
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
    const role =
      group?.sessions.builder === sessionId && (group.stage === 'building' || group.stage === 'repairing')
        ? 'builder'
        : group?.sessions.auditor === sessionId && group.stage === 'auditing'
          ? 'auditor'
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
    if (role !== 'builder' && role !== 'auditor') {
      throw new AppCodedError('invalid-params', 'invalid_params: role');
    }
    const id = steerId.trim();
    if (!id) throw new AppCodedError('invalid-params', 'invalid_params: steerId');
    return race.cancelSteering(raceId, role, id);
  }

  dismissSteering(raceId: string, role: string, steerId: string): boolean {
    const race = this.requireRace();
    this.requireGroup(raceId);
    if (role !== 'builder' && role !== 'auditor') {
      throw new AppCodedError('invalid-params', 'invalid_params: role');
    }
    const id = steerId.trim();
    if (!id) throw new AppCodedError('invalid-params', 'invalid_params: steerId');
    return race.dismissSteering(raceId, role, id);
  }
}
