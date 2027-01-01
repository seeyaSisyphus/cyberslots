/**
 * raceAuditSupport — 多路独立只读审计（0..3 槽位）编排支撑模块。
 *
 * 承担从 `RaceOrchestrator.ts` 拆出的全部审计职责（避免编排器突破 400 分支预算）：
 *  - 统一 0..3 槽位并行屏障与 `pendingSubAudits` 断点续跑（绑定 diff 摘要哈希）；
 *  - 汇总前重读 `builderChangesDigest`，兜底契约 483 空交付（置 `subAudits: undefined`）；
 *  - 第 2+ 轮复审聚焦全盘需求与上轮问题回归（不再向审计员注入 `builderReplySummary`）；
 *  - 单槽位故障重试（仅推进 `roleRetryTokens[role]`，绝不递增全局 `generation`）；
 *  - 故障槽位永久移除（方案 A，移除后立即触发 `tryFinalizeAudit()` 防屏障死锁）；
 *  - 审计前编组原子替换（`setAuditorRoster`）。
 */

import { createHash } from 'node:crypto';
import type {
  AuditorRole,
  RaceAuditResult,
  RaceAuditRoleBinding,
  RaceGroup,
  RaceOutcome,
  RacePendingSubAudit,
  RaceRole,
  RaceRoleConfig,
  RaceSubAuditResult,
} from '@shared/race';
import type { RaceAuditSlotFaultKind } from '@shared/raceAuditRoles';
import {
  AUDITOR_ROLES,
  activeAuditorRoles,
  raceFlowSpec,
} from '@shared/race';
import {
  mergeSubAudits,
  resolveAuditRoleLabels,
  sameAuditRoleBinding,
} from '@shared/raceAuditRoles';
import { raceCommandAllowed } from '@shared/raceMachine';
import { auditIssueHasConcreteEvidence, hasExternalTargetVerification, parseAuditVerdict } from '@shared/raceAuditParser';
import { sameRaceRoleConfig } from '@shared/raceReducerSupport';
import { log } from '../log/logger';
import { L, mainLang } from '../i18n';
import type { RaceSessionHost } from './RaceOrchestrator';
import { auditPrompt, continuePrompt, withGuard } from './racePrompts';
import { builderChangesDigest, toPersistedAuditResult } from './raceReopenSupport';
import { isJudgeProducedPlan } from '@shared/racePlanSections';
import { countPendingConfirmItems } from '@shared/raceRequirementContext';
import { captureExternalTargetBaseline, verifyExternalTargetBaseline } from './raceExternalTarget';
import { computeAuditSpecHash, computeRequirementSpecHash, resolveRaceRequirementSpec } from './raceStagedInputSupport';
import { computeWorkspaceContentDigest, RACE_AUDIT_BOOT_NONCE } from './raceWorkspaceDigest';
import { RaceControlError, isSupersededError } from './raceChainError';
import { roleSessionLostError } from './raceRoleSupport';
import type { RoleTurnRunner } from './RoleTurnRunner';
import type { RaceRuntimeState, RaceTransition, RaceTransitionResult } from '@shared/raceReducer';

export const MAX_AUDIT_ATTEMPTS = 2;

export interface RaceAuditSupportHost {
  groups: Map<string, RaceGroup>;
  host: RaceSessionHost;
  roleRunner: RoleTurnRunner;
  auditEmptyDiffRecheckMs: number;
  runtimeOf(raceId: string): RaceRuntimeState;
  generationOf(raceId: string): number;
  stageAborted(g: RaceGroup, myGen: number, stage: RaceGroup['stage']): boolean;
  setStage(g: RaceGroup, stage: RaceGroup['stage']): void;
  beginRolePreparing(g: RaceGroup, role: RaceRole, myGen: number): () => void;
  ensureRole(g: RaceGroup, role: Exclude<RaceRole, 'preJudge'>): Promise<string>;
  needsGuard(role: RaceRole, cfg: RaceRoleConfig): boolean;
  commitTransition(
    g: RaceGroup,
    transition: RaceTransition,
    opts?: { generation?: number; persist?: boolean; emit?: boolean; forceTouch?: boolean },
  ): RaceTransitionResult;
  runSteerableTurn(params: {
    g: RaceGroup;
    role: AuditorRole;
    stage: 'auditing';
    sessionId: string;
    cfg: RaceRoleConfig;
    initialPrompt: string;
    retryPrompt: string;
    initialAttachments?: string[];
    onFirstDispatched?: () => void;
    myGen: number;
  }): Promise<string>;
  runRepair(g: RaceGroup, trigger: RaceAuditResult): Promise<void>;
  finish(
    g: RaceGroup,
    outcome: RaceOutcome,
    meta?: { decisionReason?: import('@shared/race').RaceDecisionReason; unaudited?: boolean },
  ): void;
  safe(raceId: string, fn: () => Promise<void>): Promise<void>;
  sleepMs(ms: number): Promise<void>;
  nowMs(): number;
  clearInterruptTakeover(raceId: string, role: AuditorRole): void;
  getSessionCompactEpoch?(sessionId: string): number;
  isLiveAuditorSpecValid?(raceId: string, role: AuditorRole, sessionId: string, requirementHash: string): boolean;
  markLiveAuditorSpecDelivered?(
    raceId: string,
    role: AuditorRole,
    sessionId: string,
    requirementHash: string,
    compactEpoch: number,
  ): void;
  settleStageTimer?(g: RaceGroup): void;
  setChainActive?(g: RaceGroup, active: boolean): void;
}

/** 按 orchestrator 实例隔离的同步单飞屏障锁（零额外微任务链，避免跨测试串扰）。 */
const barrierLocks = new WeakMap<RaceAuditSupportHost, { active: Set<string>; rerun: Set<string> }>();

function getBarrierLock(ctx: RaceAuditSupportHost): { active: Set<string>; rerun: Set<string> } {
  let lock = barrierLocks.get(ctx);
  if (!lock) {
    lock = { active: new Set(), rerun: new Set() };
    barrierLocks.set(ctx, lock);
  }
  return lock;
}

function settleAllFaultedIfIdle(ctx: RaceAuditSupportHost, g: RaceGroup, active: readonly AuditorRole[]): void {
  const pendingMap = g.pendingSubAudits ?? {};
  const faultMap = g.auditSlotFaults ?? {};
  const anyPendingOrRunning = active.some((role) => !pendingMap[role] && !faultMap[role]);
  const anyFaulted = active.some((role) => !pendingMap[role] && Boolean(faultMap[role]));
  if (!anyPendingOrRunning && anyFaulted) {
    ctx.settleStageTimer?.(g);
    ctx.setChainActive?.(g, false);
  }
}

export function auditDigestHash(digest: string): string {
  return createHash('sha256').update(digest, 'utf8').digest('hex').slice(0, 16);
}

export interface ComputedAuditRoundDigest {
  evidence: 'builder_diff' | 'workspace_review';
  digest: string;
  digestHash: string;
  wsDigest?: string;
  enforceNonEmptyDiff: boolean;
  hostChangeClue?: string;
  auditSpecHash?: string;
}

/**
 * `runRaceAuditing`、`tryFinalizeAudit`、`retryRaceAuditor` 共享的唯一审计证据/指纹函数：
 *  - `builder_diff`（full / build_audit）：复用 `builderChangesDigest` + 契约 483 空交付拒 PASS；
 *  - `workspace_review` 第 0 轮（audit_repair）：真实内容指纹 `ws:<sha256>`，不可得时用 `batch:${BOOT_NONCE}:${gen}`，不强制非空 diff；
 *  - `workspace_review` 第 1+ 轮（audit_repair 复审）：合成 `sha256(wsDigest + '\0' + builderDigest)`，保留修复空改动核验；
 *  - `auditSpecHash` 并入 `digestHash`，规格/附件/参考数据块变化自动失效旧子审计缓存。
 */
export async function computeAuditRoundDigest(
  ctx: Pick<RaceAuditSupportHost, 'host'>,
  g: RaceGroup,
  myGen: number,
): Promise<ComputedAuditRoundDigest> {
  const evidenceKind = raceFlowSpec(g.mode).auditEvidence;
  const hostChangeClue =
    evidenceKind === 'workspace_review' && g.repairRound === 0 && g.parentSessionId && ctx.host.collectHostChangeClue
      ? await ctx.host.collectHostChangeClue(g.parentSessionId)
      : undefined;
  const auditSpecHash = computeAuditSpecHash(g, hostChangeClue);
  if (evidenceKind !== 'workspace_review') {
    const digest = await builderChangesDigest(ctx.host, g);
    return {
      evidence: 'builder_diff',
      digest,
      digestHash: auditDigestHash(`${digest}\0${auditSpecHash}`),
      enforceNonEmptyDiff: true,
      auditSpecHash,
    };
  }
  if (g.repairRound === 0) {
    const [wsDigest, digest] = await Promise.all([
      computeWorkspaceContentDigest(g.cwd),
      builderChangesDigest(ctx.host, g),
    ]);
    const baseHash = wsDigest ? `ws:${wsDigest}` : `batch:${RACE_AUDIT_BOOT_NONCE}:${myGen}`;
    return {
      evidence: 'workspace_review',
      digest,
      wsDigest,
      digestHash: auditDigestHash(`${baseHash}\0${auditSpecHash}`),
      enforceNonEmptyDiff: false,
      ...(hostChangeClue ? { hostChangeClue } : {}),
      auditSpecHash,
    };
  }
  const [wsDigest, builderDigest] = await Promise.all([
    computeWorkspaceContentDigest(g.cwd),
    builderChangesDigest(ctx.host, g),
  ]);
  const baseHash = wsDigest
    ? `${wsDigest}\0${builderDigest}`
    : builderDigest;
  return {
    evidence: 'workspace_review',
    digest: builderDigest,
    wsDigest,
    digestHash: baseHash ? auditDigestHash(`${baseHash}\0${auditSpecHash}`) : '',
    enforceNonEmptyDiff: true,
    auditSpecHash,
  };
}

function emptyDeliveryVerdict(parsedBody: string | undefined): {
  passed: false;
  issues: string[];
  body: string;
  hasVerdict: true;
} {
  return {
    passed: false,
    issues: [
      L(
        '执行阶段未产生任何文件改动，不能认定最终方案已实施；请完成方案要求的改动，或明确说明无需改动的理由。',
        'The builder produced no file changes, so the final plan cannot be considered implemented. Complete the required changes or explain why no changes are necessary.',
      ),
    ],
    body: [
      L(
        '系统已驳回审计员的 PASS：执行阶段两次核对均无文件改动，不能认定最终方案已实施。',
        'The system rejected the auditor PASS: two checks found no file changes, so the final plan cannot be considered implemented.',
      ),
      parsedBody,
    ]
      .filter(Boolean)
      .join('\n\n'),
    hasVerdict: true,
  };
}

function isUserAbortErr(err: unknown): boolean {
  return err instanceof RaceControlError && err.kind === 'user-abort';
}

function slotRetryTokenOf(ctx: RaceAuditSupportHost, raceId: string, role: AuditorRole): number {
  return ctx.runtimeOf(raceId).roleRetryTokens[role] ?? 0;
}

function slotAborted(
  ctx: RaceAuditSupportHost,
  g: RaceGroup,
  myGen: number,
  role: AuditorRole,
  retryToken: number,
): boolean {
  if (ctx.stageAborted(g, myGen, 'auditing')) return true;
  if (g.eliminatedAuditors?.includes(role)) return true;
  if (!g.roles[role]) return true;
  return slotRetryTokenOf(ctx, g.id, role) !== retryToken;
}

function buildRoundReauditOptions(
  g: RaceGroup,
  role: AuditorRole,
  multiRole: boolean,
): { reauditMode?: 'prior_fail' | 'prior_pass'; priorIssues?: string[]; priorIssuesTruncated?: boolean } {
  if (g.repairRound <= 0 || !g.repairHistory?.length) return {};
  const lastRepair = g.repairHistory[g.repairHistory.length - 1];
  if (!lastRepair?.trigger) return {};
  const priorSub = lastRepair.trigger.subAudits?.find((s) => s.role === role);
  if (priorSub) {
    if (!priorSub.passed) {
      return {
        reauditMode: 'prior_fail',
        ...(priorSub.issues.length ? { priorIssues: priorSub.issues } : {}),
        ...(priorSub.issuesTruncated ? { priorIssuesTruncated: true } : {}),
      };
    }
    return multiRole ? { reauditMode: 'prior_pass' } : {};
  }
  // 单路常规审计落盘会剥离 subAudits，或换上新审计槽位时无本角色旧子报告：回落顶层 trigger 必改清单。
  if (!lastRepair.trigger.passed && lastRepair.trigger.issues.length > 0) {
    return {
      reauditMode: 'prior_fail',
      priorIssues: lastRepair.trigger.issues,
      ...(lastRepair.trigger.issuesTruncated ? { priorIssuesTruncated: true } : {}),
    };
  }
  return {};
}

async function resolveAuditorManifestAttachments(
  host: RaceSessionHost,
  g: RaceGroup,
  role: AuditorRole,
  sessionId: string,
  requirementHash: string,
  allowSkipByAck: boolean,
): Promise<{ attachments?: string[]; shouldAck: boolean }> {
  const manifest = g.attachmentManifest;
  if (!manifest?.length || !host.resolveStagedAttachmentPath) return { shouldAck: false };
  const prev = g.roleDeliveredSpecs?.[role];
  if (
    allowSkipByAck &&
    prev &&
    prev.sessionId === sessionId &&
    prev.specHash === requirementHash &&
    prev.attachmentsDelivered
  ) {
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
  return { attachments: paths.length ? paths : undefined, shouldAck: paths.length > 0 };
}

async function runSingleAuditorSlot(
  ctx: RaceAuditSupportHost,
  g: RaceGroup,
  role: AuditorRole,
  computed: ComputedAuditRoundDigest,
  myGen: number,
  retryToken: number,
  roleLabel: string,
  isMulti: boolean,
  auditAttempt = 1,
): Promise<void> {
  if (slotAborted(ctx, g, myGen, role, retryToken)) return;
  const cfg = g.roles[role];
  if (!cfg) return;
  const clearPreparing = ctx.beginRolePreparing(g, role, myGen);
  let auditorId = '';
  let out = '';
  try {
    auditorId = await ctx.ensureRole(g, role);
    if (slotAborted(ctx, g, myGen, role, retryToken)) return;
    if (g.sessions[role] !== auditorId) throw roleSessionLostError(role);
    const binding = g.auditRoleBindings?.[role];
    const auditorNotes = g.stageNotes?.[role]?.map((n) => n.text).filter(Boolean);
    const reauditOpts = buildRoundReauditOptions(g, role, isMulti);
    const hasCustomRolePersona = Boolean(binding?.focusPrompt?.trim()) || Boolean(binding?.customName);
    const bundleRef = g.stagedBundleRef ?? g.id;
    const bundle = await ctx.host.readStagedBundle?.(bundleRef);
    if (g.stagedBundleRef && !bundle) {
      throw new RaceControlError(
        'staged-bundle-missing',
        L(
          '本场赛马的需求附件已丢失，已停摆防止盲审（请重新发起赛马）',
          'Staged requirement bundle is missing; halted to avoid auditing blind (please relaunch the race)',
        ),
      );
    }
    const reqSpec = resolveRaceRequirementSpec(g, bundle);
    // 需求账本与附件跳过判据统一用无线索核哈希，避免 audit_repair 首轮 hostChangeClue 导致 round 0/1 必然失配。
    const requirementHash = computeRequirementSpecHash(g);
    const assembledCompactEpoch = ctx.getSessionCompactEpoch?.(auditorId) ?? 0;
    const liveSpecValid =
      ctx.isLiveAuditorSpecValid?.(g.id, role, auditorId, requirementHash) ?? false;
    // round 0（含自动重试/手动重试）一律不跳过冻结附件，仅 repairRound >= 1 且内存账本有效时复用。
    const allowSkipAttachmentsByAck = g.repairRound >= 1 && liveSpecValid;
    const manifestAtt = await resolveAuditorManifestAttachments(
      ctx.host,
      g,
      role,
      auditorId,
      requirementHash,
      allowSkipAttachmentsByAck,
    );
    if (slotAborted(ctx, g, myGen, role, retryToken)) return;
    if (g.sessions[role] !== auditorId) throw roleSessionLostError(role);
    const hasPendingConfirm =
      countPendingConfirmItems(`${reqSpec.finalPlan ?? ''}\n${reqSpec.supplement ?? ''}`) > 0;
    const prevAuditorAck = g.roleDeliveredSpecs?.[role];
    const hasManifestAttachments = Boolean(g.attachmentManifest?.length);
    const persistedAckMatches = Boolean(
      prevAuditorAck &&
        prevAuditorAck.sessionId === auditorId &&
        prevAuditorAck.specHash === requirementHash &&
        (!hasManifestAttachments || prevAuditorAck.attachmentsDelivered),
    );
    const omitDeliveredSpecBlocks =
      g.repairRound >= 1 && persistedAckMatches && liveSpecValid && reqSpec.hasAnySpec;
    const specFingerprint = reqSpec.hasAnySpec ? requirementHash.slice(0, 8) : undefined;
    const prompt = withGuard(
      auditPrompt(reqSpec.finalPlan ?? '', computed.digest, {
        ...(auditorNotes?.length ? { userNotes: auditorNotes } : {}),
        ...(isMulti || hasCustomRolePersona ? { roleLabel } : {}),
        ...(binding?.focusPrompt ? { roleFocusPrompt: binding.focusPrompt } : {}),
        ...reauditOpts,
        auditEvidence: computed.evidence,
        repairRound: g.repairRound,
        taskPrompt: reqSpec.supplement ?? '',
        ...(reqSpec.finalPlan && reqSpec.supplement ? { supplement: reqSpec.supplement } : {}),
        ...(reqSpec.stagedBlock ? { stagedContextBlock: reqSpec.stagedBlock } : {}),
        ...(computed.hostChangeClue ? { hostChangeClue: computed.hostChangeClue } : {}),
        ...(hasPendingConfirm ? { hasPendingConfirm: true } : {}),
        ...(isJudgeProducedPlan(g) ? { fromJudgeOutput: true } : {}),
        ...(omitDeliveredSpecBlocks ? { omitDeliveredSpecBlocks: true } : {}),
        ...(specFingerprint ? { deliveredSpecFingerprint: specFingerprint } : {}),
        ...(g.cwd?.trim() ? { workspaceCwd: g.cwd } : {}),
      }),
      ctx.needsGuard(role, cfg),
    );
    const turnPromise = ctx.runSteerableTurn({
      g,
      role,
      stage: 'auditing',
      sessionId: auditorId,
      cfg,
      initialPrompt: prompt,
      retryPrompt: continuePrompt(),
      initialAttachments: manifestAtt.attachments,
      onFirstDispatched: () => {
        const currentEpoch = ctx.getSessionCompactEpoch?.(auditorId) ?? 0;
        if (currentEpoch !== assembledCompactEpoch) return;
        ctx.markLiveAuditorSpecDelivered?.(g.id, role, auditorId, requirementHash, currentEpoch);
        const alreadyDelivered = Boolean(
          prevAuditorAck &&
            prevAuditorAck.sessionId === auditorId &&
            prevAuditorAck.specHash === requirementHash &&
            prevAuditorAck.attachmentsDelivered,
        );
        ctx.commitTransition(
          g,
          {
            type: 'role.ackSpecDelivered',
            role,
            sessionId: auditorId,
            specHash: requirementHash,
            attachmentsDelivered: Boolean(manifestAtt.shouldAck || alreadyDelivered),
          },
          { generation: myGen },
        );
      },
      myGen,
    });
    clearPreparing();
    out = await turnPromise;
  } catch (err) {
    clearPreparing();
    if (slotAborted(ctx, g, myGen, role, retryToken)) return;
    if (isSupersededError(err) && g.sessions[role] !== auditorId) {
      if (!isMulti) throw roleSessionLostError(role);
    }
    // 单路审计维持原行为：直接抛出交 safe() 置整场停摆横幅。
    if (!isMulti) throw err;
    const kind: RaceAuditSlotFaultKind = isUserAbortErr(err) ? 'stopped' : 'failed';
    const message = err instanceof Error ? err.message : String(err);
    ctx.commitTransition(
      g,
      {
        type: 'audit.slotFault',
        role,
        fault: { kind, message, at: ctx.nowMs() },
        retryToken,
      },
      { generation: myGen },
    );
    return;
  } finally {
    clearPreparing();
  }

  if (slotAborted(ctx, g, myGen, role, retryToken)) return;
  if (g.sessions[role] !== auditorId) {
    if (!isMulti) throw roleSessionLostError(role);
    ctx.commitTransition(
      g,
      {
        type: 'audit.slotFault',
        role,
        fault: { kind: 'failed', message: roleSessionLostError(role).message, at: ctx.nowMs() },
        retryToken,
      },
      { generation: myGen },
    );
    return;
  }

  const parsedVerdict = parseAuditVerdict(out);
  const auditorClaimedExternal = parsedVerdict.passed && hasExternalTargetVerification(parsedVerdict.body);
  let externallyVerified = false;
  let externalNeedsHuman = false;
  if (computed.enforceNonEmptyDiff && !isMulti && parsedVerdict.passed && !computed.digest.trim()) {
    const extCheck = await verifyExternalTargetBaseline(g.externalTargetBaseline, {
      auditorClaimedExternal,
      verifiedExternalPaths: parsedVerdict.verifiedExternalPaths,
    });
    if (slotAborted(ctx, g, myGen, role, retryToken)) return;
    if (extCheck.outcome === 'verified') {
      externallyVerified = true;
      log.info('race', 'empty workspace diff pass accepted via external target baseline snapshot', { raceId: g.id, role });
    } else if (extCheck.outcome === 'needs_human') {
      externalNeedsHuman = true;
      log.warn('race', 'external target verification requires human decision', {
        raceId: g.id,
        role,
        reason: extCheck.reason,
      });
    }
  }
  if (externalNeedsHuman) {
    const humanAudit: RaceAuditResult = {
      passed: false,
      issues: [
        L(
          '工作区无改动，且外部目标无法由机器完成核验（或存在混合/模糊目标），已停下转人工裁决。',
          'No workspace diff and the external target could not be machine-verified (or appears mixed/ambiguous); halted for human decision.',
        ),
      ],
      ...(parsedVerdict.body ? { body: parsedVerdict.body } : {}),
    };
    ctx.commitTransition(g, { type: 'audit.record', audit: humanAudit }, { generation: myGen });
    ctx.finish(g, 'undelivered', { decisionReason: 'external_target_unverified' });
    return;
  }
  const emptyDeliveryPass =
    computed.enforceNonEmptyDiff && !isMulti && parsedVerdict.passed && !computed.digest.trim() && !externallyVerified;
  if (emptyDeliveryPass) {
    log.warn('race', 'empty delivery audit pass rejected', { raceId: g.id, role, attempt: auditAttempt });
  }
  let verdict = emptyDeliveryPass ? emptyDeliveryVerdict(parsedVerdict.body) : parsedVerdict;
  if (!emptyDeliveryPass && !verdict.passed && verdict.issues.length > 0) {
    const concreteIssues = verdict.issues.filter((issue) => auditIssueHasConcreteEvidence(issue));
    const unverifiedCount = verdict.issues.length - concreteIssues.length;
    if (concreteIssues.length > 0 && unverifiedCount > 0) {
      const note = L(
        `（注：另有 ${unverifiedCount} 条缺少路径:行号或触发路径的意见已降级为参考项，仅修上述实锤条目。）`,
        `(Note: ${unverifiedCount} item(s) lacking path:line or trigger evidence were downgraded to informational notes; fix only the evidenced items above.)`,
      );
      verdict = {
        ...verdict,
        issues: concreteIssues,
        body: verdict.body ? `${verdict.body}\n\n${note}` : note,
      };
    } else if (concreteIssues.length === 0) {
      verdict = { ...verdict, issues: [] };
    }
  }
  const lacksConcreteEvidence = !emptyDeliveryPass && !verdict.passed && parsedVerdict.issues.length > 0 && verdict.issues.length === 0;
  const actionable = verdict.passed || (verdict.hasVerdict && verdict.issues.length > 0);
  if (!actionable) {
    const reason = lacksConcreteEvidence
      ? L('审计员的 Must-Fix 缺少路径:行号或真实触发路径/反例', 'Must-Fix items lack path:line evidence or a real trigger/counterexample')
      : verdict.hasVerdict
        ? L('审计员给出了 FAIL 但未列出任何必须修复的问题', 'Auditor returned FAIL without listing any must-fix issue')
        : L('审计员未输出裁决行（疑似中途收笔）', 'Auditor produced no VERDICT line (likely stopped mid-check)');
    log.warn('race', 'audit verdict not actionable', {
      raceId: g.id,
      role,
      attempt: auditAttempt,
      hasVerdict: verdict.hasVerdict,
      bodyChars: verdict.body.length,
    });
    if (auditAttempt < MAX_AUDIT_ATTEMPTS) {
      return runSingleAuditorSlot(
        ctx,
        g,
        role,
        computed,
        myGen,
        retryToken,
        roleLabel,
        isMulti,
        auditAttempt + 1,
      );
    }
    const stalledMsg = L(
      `${reason}，连续 ${auditAttempt} 次未产出可执行裁决，已停下等你处理（可调整/更换审计角色后点「重试当前阶段」）`,
      `${reason}; no actionable verdict after ${auditAttempt} attempts — stopped for manual review (adjust or replace the auditor role, then retry the current stage)`,
    );
    if (!isMulti) {
      throw new RaceControlError('audit-stalled', stalledMsg);
    }
    ctx.commitTransition(
      g,
      {
        type: 'audit.slotFault',
        role,
        fault: { kind: 'no-verdict', message: stalledMsg, at: ctx.nowMs() },
        retryToken,
      },
      { generation: myGen },
    );
    return;
  }

  const persisted = toPersistedAuditResult(verdict);
  const sub: RacePendingSubAudit = {
    role,
    ...(g.auditRoleBindings?.[role]?.presetId ? { presetId: g.auditRoleBindings[role]!.presetId } : {}),
    label: roleLabel,
    passed: persisted.passed,
    issues: persisted.issues,
    ...(persisted.issuesTruncated ? { issuesTruncated: true } : {}),
    ...(persisted.body !== undefined ? { body: persisted.body } : {}),
    ...(parsedVerdict.verifiedExternalPaths?.length ? { verifiedExternalPaths: parsedVerdict.verifiedExternalPaths } : {}),
    digestHash: computed.digestHash,
  };
  ctx.commitTransition(
    g,
    { type: 'audit.subRecorded', role, result: sub, retryToken },
    { generation: myGen },
  );
}

/**
 * 集中屏障收口（供 `runRaceAuditing` 结束、`eliminateRaceAuditor`、单槽位 `retryRaceAuditor` 共用）：
 * - 汇总前重读统一证据指纹 `computeAuditRoundDigest`，防空交付通过（契约 483）与中途文件变化；
 * - `workspace_review` 第 0 轮检出外部改动时同轮最多重跑 1 次，二次仍变则确定收口并置 `auditWorkspaceMoved: true`；
 * - 校验已收集 `subAudits` 键集合 === 当前未移除活跃槽位集合；
 * - 单槽位兼容原形状，多槽位走公平配额 `mergeSubAudits`（无跨角色文本去重）。
 */
export async function tryFinalizeAudit(
  ctx: RaceAuditSupportHost,
  g: RaceGroup,
  myGen: number,
  initialComputed?: ComputedAuditRoundDigest,
): Promise<boolean> {
  const lock = getBarrierLock(ctx);
  if (lock.active.has(g.id)) {
    lock.rerun.add(g.id);
    return false;
  }
  lock.active.add(g.id);
  let lastResult = false;
  try {
    let curComputed: ComputedAuditRoundDigest | undefined = initialComputed;
    do {
      lock.rerun.delete(g.id);
      lastResult = await runFinalizeAuditOnce(ctx, g, myGen, curComputed);
      // 重入复核时重读最新状态；若已推进终态/下一阶段直接停止。
      curComputed = undefined;
    } while (lock.rerun.has(g.id) && !ctx.stageAborted(g, myGen, 'auditing'));
    return lastResult;
  } finally {
    lock.rerun.delete(g.id);
    lock.active.delete(g.id);
  }
}

async function runFinalizeAuditOnce(
  ctx: RaceAuditSupportHost,
  g: RaceGroup,
  myGen: number,
  initialComputed?: ComputedAuditRoundDigest,
): Promise<boolean> {
  if (ctx.stageAborted(g, myGen, 'auditing')) return false;
  const active = activeAuditorRoles(g);
  if (active.length === 0) {
    if (!AUDITOR_ROLES.some((r) => Boolean(g.roles[r]))) {
      ctx.finish(g, 'delivered', { unaudited: true });
      return true;
    }
    const exhaustedAudit: RaceAuditResult = {
      passed: false,
      issues: [
        L(
          '全部已配置的审计角色均已失效或被移除，无法完成独立审计，已停下转人工裁决。',
          'All configured auditor roles failed or were removed; halted for human decision.',
        ),
      ],
    };
    ctx.commitTransition(g, { type: 'audit.record', audit: exhaustedAudit }, { generation: myGen });
    ctx.finish(g, 'undelivered', { decisionReason: 'auditors_exhausted' });
    return true;
  }
  const pendingMap = g.pendingSubAudits ?? {};
  for (const role of active) {
    if (!pendingMap[role]) {
      settleAllFaultedIfIdle(ctx, g, active);
      return false;
    }
  }

  const isWorkspaceRound0 = raceFlowSpec(g.mode).auditEvidence === 'workspace_review' && g.repairRound === 0;
  // 多路模式、未传入 initialComputed、或 workspace_review 第 0 轮（须检测外部变动）强校验最新证据指纹。
  const latest =
    active.length > 1 || initialComputed === undefined || isWorkspaceRound0
      ? await computeAuditRoundDigest(ctx, g, myGen)
      : initialComputed;
  if (ctx.stageAborted(g, myGen, 'auditing')) return false;

  const allPass = active.every((r) => Boolean(pendingMap[r]?.passed));
  if (latest.enforceNonEmptyDiff && !latest.digest.trim() && allPass) {
    const anyClaimedExternal = active.some((r) => hasExternalTargetVerification(pendingMap[r]?.body ?? ''));
    const allVerifiedPaths = active.flatMap((r) => pendingMap[r]?.verifiedExternalPaths ?? []);
    const extCheck = await verifyExternalTargetBaseline(g.externalTargetBaseline, {
      auditorClaimedExternal: anyClaimedExternal,
      ...(allVerifiedPaths.length > 0 ? { verifiedExternalPaths: [...new Set(allVerifiedPaths)] } : {}),
    });
    if (ctx.stageAborted(g, myGen, 'auditing')) return false;
    if (extCheck.outcome === 'needs_human') {
      const humanAudit: RaceAuditResult = {
        passed: false,
        issues: [
          L(
            '工作区无改动，且外部目标无法由机器完成核验（或存在混合/模糊目标），已停下转人工裁决。',
            'No workspace diff and the external target could not be machine-verified (or appears mixed/ambiguous); halted for human decision.',
          ),
        ],
      };
      ctx.commitTransition(g, { type: 'audit.record', audit: humanAudit }, { generation: myGen });
      ctx.finish(g, 'undelivered', { decisionReason: 'external_target_unverified' });
      return true;
    }
    if (extCheck.outcome !== 'verified') {
      // 契约 483：空交付绝不允许 PASS；仅经主进程外部目标快照确认实质变更时豁免。
      log.warn('race', 'empty delivery audit pass rejected at barrier', { raceId: g.id });
      const rejected = toPersistedAuditResult(emptyDeliveryVerdict(undefined));
      const res = ctx.commitTransition(g, { type: 'audit.record', audit: rejected }, { generation: myGen });
      if (!res.changed) return false;
      if (g.repairRound >= g.maxRepairRounds) {
        ctx.finish(g, 'undelivered');
        return true;
      }
      await ctx.runRepair(g, rejected);
      return true;
    }
  }

  let auditWorkspaceMoved = false;
  const shouldCheckMismatch =
    isWorkspaceRound0
      ? latest.wsDigest !== undefined
      : active.length > 1;

  if (shouldCheckMismatch) {
    const mismatched = active.filter((r) => pendingMap[r]?.digestHash !== latest.digestHash);
    if (mismatched.length > 0) {
      log.info('race', 'audit digest changed during review; rerunning mismatched slots', {
        raceId: g.id,
        mismatched,
        isWorkspaceRound0,
      });
      const labels = resolveAuditRoleLabels(active, g.auditRoleBindings, mainLang());
      const isMulti = active.length > 1;
      const settled = await Promise.allSettled(
        mismatched.map((role) => {
          ctx.commitTransition(g, { type: 'audit.clearSlotForRetry', role }, { generation: myGen });
          const token = slotRetryTokenOf(ctx, g.id, role);
          return runSingleAuditorSlot(
            ctx,
            g,
            role,
            latest,
            myGen,
            token,
            labels[role],
            isMulti,
          );
        }),
      );
      if (!isMulti && settled[0]?.status === 'rejected') {
        throw settled[0].reason;
      }
      if (ctx.stageAborted(g, myGen, 'auditing')) return false;
      const stillPending = active.every((r) => Boolean(g.pendingSubAudits?.[r]?.digestHash === latest.digestHash));
      if (!stillPending) return false;
      // workspace_review 第 0 轮最多重跑 1 次：若重跑期间工作区仍继续外部变更，确定收口采纳重跑结果并标 auditWorkspaceMoved。
      if (isWorkspaceRound0) {
        const afterRerun = await computeAuditRoundDigest(ctx, g, myGen);
        if (ctx.stageAborted(g, myGen, 'auditing')) return false;
        if (afterRerun.wsDigest !== undefined && afterRerun.digestHash !== latest.digestHash) {
          auditWorkspaceMoved = true;
          log.warn('race', 'workspace changed again during audit_repair rerun; accepting rerun results with moved flag', {
            raceId: g.id,
          });
        }
      }
    }
  }

  // 再次断言键集严格等于当前活跃未移除槽位集合。
  const finalActive = activeAuditorRoles(g);
  const finalPending = g.pendingSubAudits ?? {};
  const finalSubs: RaceSubAuditResult[] = [];
  const labels = resolveAuditRoleLabels(finalActive, g.auditRoleBindings, mainLang());
  for (const role of finalActive) {
    const entry = finalPending[role];
    if (!entry) return false;
    const { digestHash: _hash, ...rest } = entry;
    finalSubs.push({ ...rest, label: rest.label || labels[role] });
  }

  const isLegacySingle =
    finalSubs.length === 1 && finalSubs[0]!.role === 'auditor' && !g.eliminatedAuditors?.length;
  const audit: RaceAuditResult = isLegacySingle
    ? {
        passed: finalSubs[0]!.passed,
        issues: finalSubs[0]!.issues,
        ...(finalSubs[0]!.issuesTruncated ? { issuesTruncated: true } : {}),
        ...(finalSubs[0]!.body !== undefined ? { body: finalSubs[0]!.body } : {}),
      }
    : mergeSubAudits(finalSubs, { lang: mainLang() });

  const res = ctx.commitTransition(
    g,
    { type: 'audit.record', audit, ...(auditWorkspaceMoved ? { auditWorkspaceMoved: true } : {}) },
    { generation: myGen },
  );
  if (!res.changed) return false;
  if (audit.passed) {
    ctx.finish(g, 'delivered');
    return true;
  }
  if (g.repairRound >= g.maxRepairRounds) {
    ctx.finish(g, 'undelivered');
    return true;
  }
  await ctx.runRepair(g, audit);
  return true;
}

/** 统一 0..3 路独立审计入口（供 `runBuilding`、`runRepair`、`resume`、`create(audit_repair)` 调用）。 */
export async function runRaceAuditing(
  ctx: RaceAuditSupportHost,
  g: RaceGroup,
  auditAttempt = 1,
): Promise<void> {
  const myGen = ctx.generationOf(g.id);
  ctx.setStage(g, 'auditing');
  if (g.stage !== 'auditing') return;

  const active = activeAuditorRoles(g);
  if (active.length === 0) {
    if (!AUDITOR_ROLES.some((r) => Boolean(g.roles[r]))) {
      ctx.finish(g, 'delivered', { unaudited: true });
      return;
    }
    const exhaustedAudit: RaceAuditResult = {
      passed: false,
      issues: [
        L(
          '全部已配置的审计角色均已失效或被移除，无法完成独立审计，已停下转人工裁决。',
          'All configured auditor roles failed or were removed; halted for human decision.',
        ),
      ],
    };
    ctx.commitTransition(g, { type: 'audit.record', audit: exhaustedAudit }, { generation: myGen });
    ctx.finish(g, 'undelivered', { decisionReason: 'auditors_exhausted' });
    return;
  }
  if (raceFlowSpec(g.mode).auditEvidence === 'workspace_review' && g.repairRound === 0 && !g.externalTargetBaseline) {
    const bundleRef = g.stagedBundleRef ?? g.id;
    const bundle = await ctx.host.readStagedBundle?.(bundleRef);
    const reqSpec = resolveRaceRequirementSpec(g, bundle);
    const extText = [reqSpec.finalPlan, reqSpec.supplement].filter(Boolean).join('\n');
    const baseline = await captureExternalTargetBaseline(g.cwd, extText, ctx.nowMs());
    if (baseline && !ctx.stageAborted(g, myGen, 'auditing')) {
      ctx.commitTransition(g, { type: 'externalTargets.recordBaseline', baseline }, { generation: myGen });
    }
  }

  const isMulti = active.length > 1;
  let computed: ComputedAuditRoundDigest;
  const clearInitialPreparing = isMulti ? undefined : ctx.beginRolePreparing(g, active[0]!, myGen);
  try {
    computed = await computeAuditRoundDigest(ctx, g, myGen);
    if (ctx.stageAborted(g, myGen, 'auditing')) return;
    if (computed.enforceNonEmptyDiff && !computed.digest.trim()) {
      log.info('race', 'empty changes digest before audit; rechecking after a settle window', { raceId: g.id });
      await ctx.sleepMs(ctx.auditEmptyDiffRecheckMs);
      if (ctx.stageAborted(g, myGen, 'auditing')) return;
      computed = await computeAuditRoundDigest(ctx, g, myGen);
      if (ctx.stageAborted(g, myGen, 'auditing')) return;
    }
  } finally {
    clearInitialPreparing?.();
  }

  const labels = resolveAuditRoleLabels(active, g.auditRoleBindings, mainLang());

  // 断点续跑仅重跑缺失、故障或摘要失配的槽位；若已全部有效则直接收口。
  const toRun = active.filter((role) => {
    const cached = g.pendingSubAudits?.[role];
    return !cached || cached.digestHash !== computed.digestHash;
  });
  if (toRun.length === 0) {
    await tryFinalizeAudit(ctx, g, myGen, computed);
    return;
  }

  const settled = await Promise.allSettled(
    toRun.map((role) => {
      const token = slotRetryTokenOf(ctx, g.id, role);
      return runSingleAuditorSlot(
        ctx,
        g,
        role,
        computed,
        myGen,
        token,
        labels[role],
        isMulti,
        auditAttempt,
      );
    }),
  );
  if (!isMulti) {
    const first = settled[0];
    if (first?.status === 'rejected') throw first.reason;
  }
  await tryFinalizeAudit(ctx, g, myGen, computed);
}

/** 单槽位审计重试：仅中断/清理目标槽位并推进其 `roleRetryTokens[role]`，绝不动全局 `generation`。 */
export function retryRaceAuditor(ctx: RaceAuditSupportHost, raceId: string, role: AuditorRole): void {
  const g = ctx.groups.get(raceId);
  if (!g || !raceCommandAllowed(g, { type: 'retryAuditor', role }).ok) return;
  ctx.clearInterruptTakeover(raceId, role);
  ctx.roleRunner.abortRoleTurn(raceId, role, 'supersede', { cancelIfIdle: true });
  ctx.commitTransition(g, { type: 'audit.clearSlotForRetry', role });

  const myGen = ctx.generationOf(raceId);
  const retryToken = slotRetryTokenOf(ctx, raceId, role);
  const active = activeAuditorRoles(g);
  const isMulti = active.length > 1;
  const labels = resolveAuditRoleLabels(active, g.auditRoleBindings, mainLang());

  const runBody = async (): Promise<void> => {
    const computed = await computeAuditRoundDigest(ctx, g, myGen);
    if (slotAborted(ctx, g, myGen, role, retryToken)) return;
    await runSingleAuditorSlot(
      ctx,
      g,
      role,
      computed,
      myGen,
      retryToken,
      labels[role],
      isMulti,
    );
    await tryFinalizeAudit(ctx, g, myGen, computed);
  };

  if (!isMulti) {
    void ctx.safe(raceId, runBody);
    return;
  }
  // 多路单槽位重试严格隔离故障：任何未预期异常仅标记目标槽位 fault，绝不拉垮整场或其他健康并行槽位。
  void runBody().catch((err) => {
    if (slotAborted(ctx, g, myGen, role, retryToken)) return;
    const message = err instanceof Error ? err.message : String(err);
    ctx.commitTransition(
      g,
      {
        type: 'audit.slotFault',
        role,
        fault: { kind: isUserAbortErr(err) ? 'stopped' : 'failed', message, at: ctx.nowMs() },
        retryToken,
      },
      { generation: myGen },
    );
    settleAllFaultedIfIdle(ctx, g, activeAuditorRoles(g));
  });
}

/** 方案 A：永久移除当轮无有效裁决的故障审计槽位，先原子提交状态锁住重试竞态，再退役会话并收口屏障。 */
export function eliminateRaceAuditor(ctx: RaceAuditSupportHost, raceId: string, role: AuditorRole): void {
  const g = ctx.groups.get(raceId);
  if (!g || !raceCommandAllowed(g, { type: 'eliminateAuditor', role }).ok) return;
  ctx.clearInterruptTakeover(raceId, role);
  const res = ctx.commitTransition(g, { type: 'audit.eliminateRole', role });
  if (!res.changed) return;
  ctx.roleRunner.abortRoleTurn(raceId, role, 'retire-session', { cancelIfIdle: false });
  log.info('race', 'faulted auditor slot eliminated', { raceId, role });
  const myGen = ctx.generationOf(raceId);
  void tryFinalizeAudit(ctx, g, myGen).catch((err) => {
    log.warn('race', 'finalize audit after elimination failed', {
      raceId,
      role,
      err: err instanceof Error ? err.message : String(err),
    });
  });
}

/** 审计前编组原子替换（仅 planning/rebuttal/judging/building 开放）。 */
export function setRaceAuditorRoster(
  ctx: RaceAuditSupportHost,
  raceId: string,
  auditors: Array<{ role: AuditorRole; config: RaceRoleConfig; binding: RaceAuditRoleBinding }>,
): void {
  const g = ctx.groups.get(raceId);
  if (!g || !raceCommandAllowed(g, { type: 'setAuditorRoster' }).ok) return;
  if (!Array.isArray(auditors) || auditors.length === 0 || auditors.length > AUDITOR_ROLES.length) return;
  const expectedRoles = AUDITOR_ROLES.slice(0, auditors.length);
  const nextRoles: Partial<Record<AuditorRole, RaceRoleConfig>> = {};
  const nextBindings: Partial<Record<AuditorRole, RaceAuditRoleBinding>> = {};
  const retireRoles: AuditorRole[] = [];

  for (let i = 0; i < expectedRoles.length; i++) {
    const slot = expectedRoles[i]!;
    const item = auditors[i]!;
    if (item.role !== slot) return;
    nextRoles[slot] = item.config;
    nextBindings[slot] = item.binding;
    const prevCfg = g.roles[slot];
    const prevBinding = g.auditRoleBindings?.[slot];
    if (!sameRaceRoleConfig(prevCfg, item.config) || !sameAuditRoleBinding(prevBinding, item.binding)) {
      retireRoles.push(slot);
    }
  }
  for (const slot of AUDITOR_ROLES) {
    if (!nextRoles[slot] && g.sessions[slot]) {
      retireRoles.push(slot);
    }
  }
  for (const slot of retireRoles) {
    ctx.roleRunner.abortRoleTurn(raceId, slot, 'retire-session', { cancelIfIdle: false });
  }
  ctx.commitTransition(g, {
    type: 'audit.setRoster',
    roles: nextRoles,
    bindings: nextBindings,
    ...(retireRoles.length > 0 ? { retireRoles } : {}),
  });
}
