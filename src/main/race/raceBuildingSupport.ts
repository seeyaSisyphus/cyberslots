/**
 * raceBuildingSupport — 赛马执行（building）、修复回环（repairing）与可介入回合（runSteerableTurn）支持模块。
 *
 * 从 `RaceOrchestrator.ts` 抽出（S0 体量腾挪，契约 448），
 * 保持 `RaceOrchestrator` 门面清晰且满足 arch-budget 400 分支政策。
 */

import { AUTOMATED_PROMPT_BLOCKED } from '@shared/types';
import {
  isAuditorRole,
  resolveRaceWorkflowMode,
  type RaceAuditResult,
  type RaceGroup,
  type RacePendingSteer,
  type RaceRepairDecision,
  type RaceRepairRound,
  type RaceRole,
  type RaceRoleConfig,
  type RaceStage,
  type RaceSteerableRole,
} from '@shared/race';
import type { RaceRuntimeState, RaceTransition, RaceTransitionResult } from '@shared/raceReducer';
import { L } from '../i18n';
import { log } from '../log/logger';
import { isNotDeliveredError, isSupersededError, RaceControlError } from './raceChainError';
import type { RaceSessionHost } from './RaceOrchestrator';
import {
  builderPrompt,
  continueBuildPrompt,
  followUpTurnPrompt,
  parseRepairDecision,
  withGuard,
} from './racePrompts';
import { isJudgeProducedPlan } from '@shared/racePlanSections';
import { countPendingConfirmItems } from '@shared/raceRequirementContext';
import { captureExternalTargetBaseline } from './raceExternalTarget';
import { computeAuditSpecHash, resolveRaceRequirementSpec } from './raceStagedInputSupport';
import {
  buildRepairRollbackTransition,
  collectBuilderHandoffContext,
  prepareRepairTurnPrompt,
} from './raceReopenSupport';
import { clipTailText, roleSessionLostError } from './raceRoleSupport';

export interface RaceBuildingSupportHost {
  readonly host: RaceSessionHost;
  nextId(): string;
  nowMs(): number;
  generationOf(raceId: string): number;
  runtimeOf(raceId: string): RaceRuntimeState;
  stale(g: RaceGroup, myGen: number): boolean;
  stageAborted(g: RaceGroup, myGen: number, expectedStage?: RaceStage): boolean;
  repairAborted(g: RaceGroup, myGen: number): boolean;
  setStage(g: RaceGroup, stage: RaceStage): void;
  settleStageTimer(g: RaceGroup): void;
  beginTrackerStage(g: RaceGroup): void;
  beginRolePreparing(g: RaceGroup, role: RaceRole, myGen: number): () => void;
  ensureRole(g: RaceGroup, role: Exclude<RaceRole, 'preJudge'>): Promise<string>;
  needsGuard(role: RaceRole, cfg: RaceRoleConfig): boolean;
  consumeInterruptTakeover(raceId: string, role: RaceSteerableRole, sessionId: string): boolean;
  dequeueAfterTurnSteers(g: RaceGroup, role: RaceSteerableRole, sessionId: string): RacePendingSteer[];
  commitTransition(
    g: RaceGroup,
    transition: RaceTransition,
    opts?: { generation?: number; persist?: boolean; emit?: boolean; forceTouch?: boolean },
  ): RaceTransitionResult;
  runTurnWithRetry(
    g: RaceGroup,
    role: RaceRole,
    sessionId: string,
    text: string,
    cfg: RaceRoleConfig,
    retryText?: string,
    attachments?: string[],
    echoMessageId?: string,
    onDispatched?: () => void,
  ): Promise<string>;
  runAuditing(g: RaceGroup): Promise<void>;
  stopForHuman(g: RaceGroup): never;
  finish?: (
    g: RaceGroup,
    outcome: import('@shared/race').RaceOutcome,
    meta?: { decisionReason?: import('@shared/race').RaceDecisionReason; unaudited?: boolean },
  ) => void;
  /** `audit_repair` 首次切入修复写盘前校验宿主忙态；返回阻断文案时落 interrupted 释放写锁。 */
  checkRepairEntryConflict?(g: RaceGroup): string | null;
}

export interface RunSteerableTurnParams {
  g: RaceGroup;
  role: RaceSteerableRole;
  stage: 'building' | 'repairing' | 'auditing';
  sessionId: string;
  cfg: RaceRoleConfig;
  initialPrompt: string;
  retryPrompt: string;
  myGen: number;
  initialAttachments?: string[];
  echoMessageId?: string;
  onFirstDispatchBlocked?: () => void;
  onFirstDispatched?: () => void;
}

async function resolveRoleManifestAttachments(
  host: RaceSessionHost,
  g: RaceGroup,
  role: RaceRole,
  sessionId: string,
  specHash: string,
): Promise<{ attachments?: string[]; shouldAck: boolean }> {
  const manifest = g.attachmentManifest;
  if (!manifest?.length || !host.resolveStagedAttachmentPath) {
    return { shouldAck: false };
  }
  const prev = g.roleDeliveredSpecs?.[role];
  if (prev && prev.sessionId === sessionId && prev.specHash === specHash && prev.attachmentsDelivered) {
    return { shouldAck: false };
  }
  const paths: string[] = [];
  for (const item of manifest) {
    const resolved = await host.resolveStagedAttachmentPath(g.stagedBundleRef ?? g.id, item.attFile);
    if (!resolved) {
      throw new Error('invalid_params: race_attachment_missing');
    }
    paths.push(resolved);
  }
  return {
    attachments: paths.length ? paths : undefined,
    shouldAck: paths.length > 0,
  };
}

/** 执行可介入角色（builder/auditor）回合，并在回合收笔或显式打断接管时消化 `queued_after_turn` 队列。 */
export async function executeSteerableTurn(
  ctx: RaceBuildingSupportHost,
  params: RunSteerableTurnParams,
): Promise<string> {
  const { g, role, stage, sessionId, cfg, retryPrompt, myGen } = params;
  let promptText = params.initialPrompt;
  let attachments: string[] | undefined = params.initialAttachments?.length
    ? params.initialAttachments
    : undefined;
  let echoId = params.echoMessageId;
  let isFirst = true;
  let activeQueued: RacePendingSteer[] | undefined;
  let lastOut = '';
  for (;;) {
    let interruptedForTakeover = false;
    let takeoverPreservedInitial = false;
    let undeliveredQueued: RacePendingSteer[] | undefined;
    try {
      lastOut = await ctx.runTurnWithRetry(
        g,
        role,
        sessionId,
        promptText,
        cfg,
        retryPrompt,
        attachments,
        echoId,
        isFirst ? params.onFirstDispatched : undefined,
      );
    } catch (err) {
      const notDelivered =
        isNotDeliveredError(err) ||
        (err instanceof RaceControlError && err.meta?.notDelivered === true) ||
        (err instanceof Error && err.message.includes(AUTOMATED_PROMPT_BLOCKED));
      const canInterruptTakeover =
        !ctx.stale(g, myGen) &&
        ((err instanceof RaceControlError && err.kind === 'user-abort') ||
          (isNotDeliveredError(err) && err.reason === 'aborted')) &&
        ctx.consumeInterruptTakeover(g.id, role, sessionId);
      if (canInterruptTakeover) {
        interruptedForTakeover = true;
        if (notDelivered) {
          if (isFirst) takeoverPreservedInitial = true;
          if (activeQueued?.length) undeliveredQueued = activeQueued;
        }
      } else {
        ctx.consumeInterruptTakeover(g.id, role, sessionId);
        if (isFirst && notDelivered) {
          params.onFirstDispatchBlocked?.();
        }
        if (activeQueued?.length && notDelivered) {
          for (const item of activeQueued) {
            ctx.commitTransition(
              g,
              {
                type: 'runtime.steerAccepted',
                role,
                item: {
                  ...item,
                  status: 'returned',
                  returnReason: 'halted',
                  elapsedMs: Math.max(0, ctx.nowMs() - item.createdAt),
                },
              },
              { persist: false },
            );
          }
        }
        if (isSupersededError(err) && !ctx.stale(g, myGen) && g.stage === stage && g.sessions[role] !== sessionId) {
          throw roleSessionLostError(role);
        }
        throw err;
      }
    }
    if (!takeoverPreservedInitial) {
      isFirst = false;
      echoId = undefined;
    }
    activeQueued = undefined;
    if (ctx.stageAborted(g, myGen, stage)) return lastOut;
    const hadInterrupt = interruptedForTakeover || ctx.consumeInterruptTakeover(g.id, role, sessionId);
    const dequeued = ctx.dequeueAfterTurnSteers(g, role, sessionId);
    const queued = undeliveredQueued?.length ? [...undeliveredQueued, ...dequeued] : dequeued;
    if (queued.length === 0) {
      if (interruptedForTakeover) {
        if (takeoverPreservedInitial) params.onFirstDispatchBlocked?.();
        throw new RaceControlError(
          'user-abort',
          L(
            '已手动停止该角色回合，可重试当前阶段（可先调整角色配置）',
            'Role turn stopped manually — retry the current stage (optionally adjust the role config first)',
          ),
        );
      }
      return lastOut;
    }
    activeQueued = queued;
    const followText = followUpTurnPrompt(role, stage, queued, { interrupted: hadInterrupt });
    promptText = takeoverPreservedInitial
      ? `${params.initialPrompt}\n\n${followText}`
      : isAuditorRole(role)
        ? withGuard(followText, ctx.needsGuard(role, cfg))
        : followText;
    const mergedAtts = queued.flatMap((q) => q.attachments ?? []);
    attachments = mergedAtts.length ? mergedAtts : undefined;
  }
}

export async function runRaceBuildingStage(ctx: RaceBuildingSupportHost, g: RaceGroup): Promise<void> {
  const myGen = ctx.generationOf(g.id);
  ctx.setStage(g, 'building');
  if (g.stage !== 'building') return;
  let builderId = '';
  const clearPreparing = ctx.beginRolePreparing(g, 'builder', myGen);
  try {
    builderId = await ctx.ensureRole(g, 'builder');
    if (ctx.stageAborted(g, myGen, 'building')) return;
    if (g.sessions.builder !== builderId) throw roleSessionLostError('builder');
    const cfg = g.roles.builder;
    const bundleRef = g.stagedBundleRef ?? g.id;
    const bundle = await ctx.host.readStagedBundle?.(bundleRef);
    if (g.stagedBundleRef && !bundle) {
      throw new RaceControlError(
        'staged-bundle-missing',
        L(
          '本场赛马的需求附件已丢失，已停摆防止盲跑（请重新发起赛马）',
          'Staged requirement bundle is missing; halted to avoid running blind (please relaunch the race)',
        ),
      );
    }
    const reqSpec = resolveRaceRequirementSpec(g, bundle);
    const specHash = computeAuditSpecHash(g);
    const prevBuilderAck = g.roleDeliveredSpecs?.builder;
    const hasManifestAttachments = Boolean(g.attachmentManifest?.length);
    const hasStagedOrManifest = Boolean(g.stagedBundleRef || g.attachmentManifest?.length);
    const ackMatches = Boolean(
      prevBuilderAck &&
        prevBuilderAck.sessionId === builderId &&
        prevBuilderAck.specHash === specHash &&
        (!hasManifestAttachments || prevBuilderAck.attachmentsDelivered),
    );
    const resuming =
      g.buildingStartedFor === builderId &&
      g.buildingAcceptedFor === builderId &&
      (!hasStagedOrManifest || ackMatches);
    const handoff = resuming
      ? undefined
      : await collectBuilderHandoffContext(ctx.host, g, builderId, 'building', myGen, (grp, gen) =>
          ctx.stageAborted(grp, gen, 'building'),
        );
    if (ctx.stageAborted(g, myGen, 'building')) return;
    if (g.sessions.builder !== builderId) throw roleSessionLostError('builder');
    const manifestAtt = resuming
      ? { shouldAck: false as const }
      : await resolveRoleManifestAttachments(ctx.host, g, 'builder', builderId, specHash);
    if (ctx.stageAborted(g, myGen, 'building')) return;
    if (g.sessions.builder !== builderId) throw roleSessionLostError('builder');
    const effectiveHandoff = resuming
      ? undefined
      : {
          ...(handoff ?? {}),
          ...(reqSpec.supplement && reqSpec.finalPlan ? { supplement: reqSpec.supplement } : {}),
          ...(reqSpec.stagedBlock ? { stagedContextBlock: reqSpec.stagedBlock } : {}),
          ...(countPendingConfirmItems(`${reqSpec.finalPlan ?? ''}\n${reqSpec.supplement ?? ''}`) > 0
            ? { hasPendingConfirm: true }
            : {}),
          ...(isJudgeProducedPlan(g) ? { fromJudgeOutput: true } : {}),
        };
    const buildSpecBody = reqSpec.finalPlan ?? reqSpec.supplement ?? '';
    if (!resuming && !g.externalTargetBaseline) {
      const extText = [reqSpec.finalPlan, reqSpec.supplement].filter(Boolean).join('\n');
      const baseline = await captureExternalTargetBaseline(g.cwd, extText, ctx.nowMs());
      if (ctx.stageAborted(g, myGen, 'building')) return;
      if (baseline) {
        ctx.commitTransition(g, { type: 'externalTargets.recordBaseline', baseline }, { generation: myGen });
      }
    }
    ctx.commitTransition(g, { type: 'building.markStarted', sessionId: builderId }, { generation: myGen });
    const turnPromise = executeSteerableTurn(ctx, {
      g,
      role: 'builder',
      stage: 'building',
      sessionId: builderId,
      cfg,
      initialPrompt: resuming ? continueBuildPrompt() : builderPrompt(buildSpecBody, effectiveHandoff),
      retryPrompt: continueBuildPrompt(),
      initialAttachments: manifestAtt.attachments,
      myGen,
      onFirstDispatched: () => {
        if (!resuming) {
          ctx.commitTransition(g, { type: 'building.markAccepted', sessionId: builderId }, { generation: myGen });
          const alreadyDelivered = Boolean(
            prevBuilderAck &&
              prevBuilderAck.sessionId === builderId &&
              prevBuilderAck.specHash === specHash &&
              prevBuilderAck.attachmentsDelivered,
          );
          ctx.commitTransition(
            g,
            {
              type: 'role.ackSpecDelivered',
              role: 'builder',
              sessionId: builderId,
              specHash,
              attachmentsDelivered: Boolean(manifestAtt.shouldAck || alreadyDelivered),
            },
            { generation: myGen },
          );
        }
      },
      onFirstDispatchBlocked: () => {
        if (!resuming) {
          ctx.commitTransition(g, { type: 'building.rollbackStarted', sessionId: builderId }, { persist: false, emit: false });
        }
      },
    });
    clearPreparing();
    await turnPromise;
  } finally {
    clearPreparing();
  }
  if (ctx.stageAborted(g, myGen, 'building')) return;
  if (g.sessions.builder !== builderId) throw roleSessionLostError('builder');
  ctx.commitTransition(g, { type: 'role.consumeHandoff' }, { generation: myGen });
  await ctx.runAuditing(g);
}

export async function runRaceRepairStage(
  ctx: RaceBuildingSupportHost,
  g: RaceGroup,
  trigger: RaceAuditResult,
): Promise<void> {
  const myGen = ctx.generationOf(g.id);
  ctx.settleStageTimer(g);
  log.info('race', 'stage transition', { raceId: g.id, from: g.stage, to: 'repairing', repairRound: g.repairRound + 1 });
  ctx.beginTrackerStage(g);
  const openRes = ctx.commitTransition(
    g,
    { type: 'repair.openRound', trigger, startedAt: ctx.nowMs() },
    { generation: myGen },
  );
  if (!openRes.changed) return;
  const entry = g.repairHistory?.[g.repairHistory.length - 1];
  if (!entry) return;
  if (resolveRaceWorkflowMode(g.mode) === 'audit_repair' && g.repairRound === 1) {
    const conflictMsg = ctx.checkRepairEntryConflict?.(g);
    if (conflictMsg) {
      ctx.commitTransition(g, { type: 'halt.markInterrupted', message: conflictMsg }, { generation: myGen });
      return;
    }
  }
  const decision = await executeRaceRepairTurn(ctx, g, entry, myGen);
  if (decision.skipped || ctx.repairAborted(g, myGen)) return;
  if (decision.rejectedAll) ctx.stopForHuman(g);
  await ctx.runAuditing(g);
}

export async function executeRaceRepairTurn(
  ctx: RaceBuildingSupportHost,
  g: RaceGroup,
  entry: RaceRepairRound,
  myGen = ctx.generationOf(g.id),
): Promise<{ rejectedAll: boolean; decision?: RaceRepairDecision; skipped?: boolean }> {
  let builderId = '';
  let out = '';
  const round = entry.round;
  const clearPreparing = ctx.beginRolePreparing(g, 'builder', myGen);
  try {
    builderId = await ctx.ensureRole(g, 'builder');
    if (ctx.repairAborted(g, myGen)) {
      return { rejectedAll: false, skipped: true };
    }
    if (g.sessions.builder !== builderId) throw roleSessionLostError('builder');
    const echoId = ctx.nextId();
    const cfg = g.roles.builder;
    const specHash = computeAuditSpecHash(g);
    const hasStagedOrManifest = Boolean(g.stagedBundleRef || g.attachmentManifest?.length);
    const prevBuilderAck = g.roleDeliveredSpecs?.builder;
    const roundAccepted = entry.builderAcceptedFor === builderId;
    const resuming =
      entry.builderStartedFor === builderId &&
      entry.decision !== 'reject_all' &&
      roundAccepted;
    const { stale, needsPlanHandoff, promptText } = await prepareRepairTurnPrompt(
      { host: ctx.host, stale: (grp, gen) => ctx.repairAborted(grp, gen) },
      g,
      entry,
      builderId,
      resuming,
      myGen,
      hasStagedOrManifest && !roundAccepted,
    );
    if (stale || ctx.repairAborted(g, myGen)) {
      return { rejectedAll: false, skipped: true };
    }
    if (g.sessions.builder !== builderId) throw roleSessionLostError('builder');
    const manifestAtt = resuming
      ? { shouldAck: false as const }
      : await resolveRoleManifestAttachments(ctx.host, g, 'builder', builderId, specHash);
    if (ctx.repairAborted(g, myGen)) return { rejectedAll: false, skipped: true };
    if (g.sessions.builder !== builderId) throw roleSessionLostError('builder');
    ctx.commitTransition(
      g,
      {
        type: 'repair.startTurn',
        round,
        builderMessageId: echoId,
        builderSessionId: builderId,
        ...(needsPlanHandoff ? { deliveredPlan: true } : {}),
      },
      { generation: myGen },
    );
    const turnPromise = executeSteerableTurn(ctx, {
      g,
      role: 'builder',
      stage: 'repairing',
      sessionId: builderId,
      cfg,
      initialPrompt: promptText,
      retryPrompt: continueBuildPrompt(),
      initialAttachments: manifestAtt.attachments,
      myGen,
      echoMessageId: echoId,
      onFirstDispatched: () => {
        ctx.commitTransition(
          g,
          { type: 'repair.ackReconciledPrompt', round, builderSessionId: builderId },
          { generation: myGen },
        );
        if (!resuming) {
          const alreadyDelivered = Boolean(
            prevBuilderAck &&
              prevBuilderAck.sessionId === builderId &&
              prevBuilderAck.specHash === specHash &&
              prevBuilderAck.attachmentsDelivered,
          );
          ctx.commitTransition(
            g,
            {
              type: 'role.ackSpecDelivered',
              role: 'builder',
              sessionId: builderId,
              specHash,
              attachmentsDelivered: Boolean(manifestAtt.shouldAck || alreadyDelivered),
            },
            { generation: myGen },
          );
        }
      },
      onFirstDispatchBlocked: () => {
        const rollback = buildRepairRollbackTransition({
          round,
          builderSessionId: builderId,
          resuming,
          needsPlanHandoff,
        });
        if (rollback) ctx.commitTransition(g, rollback, { persist: false, emit: false });
      },
    });
    clearPreparing();
    out = await turnPromise;
  } finally {
    clearPreparing();
  }
  if (ctx.repairAborted(g, myGen)) {
    return { rejectedAll: false, skipped: true };
  }
  if (g.sessions.builder !== builderId) throw roleSessionLostError('builder');
  ctx.commitTransition(g, { type: 'role.consumeHandoff' }, { generation: myGen });
  const parsed = parseRepairDecision(out);
  const builderReplySummary = clipTailText(out, 4000);
  ctx.commitTransition(
    g,
    {
      type: 'repair.finishTurn',
      round,
      decision: parsed.decision,
      endedAt: ctx.nowMs(),
      ...(builderReplySummary ? { builderReplySummary } : {}),
    },
    { generation: myGen },
  );
  return parsed;
}
