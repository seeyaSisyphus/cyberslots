/**
 * raceProjection — 远程 RPC（race.list / race.get / race.updated）对 `buildRaceViewModel` 的薄包装。
 *
 * 保留既有 `RemoteRaceGroup` 字段以保持跨版本中继兼容与 `rpc-wire-parity-guard` 一致，
 * 同源消费 `src/main/race/raceViewModel.ts` 的摘要 LRU 缓存、算价门卫、时钟采样与匿名投影
 * （`includeBodies: false` 不外发方案全文/审计全文/本地路径），并增量附带 `viewModel` 与 `(producerEpoch, seq, revision)`。
 */

import type { RaceGroup } from '@shared/race';
import { RACE_ROLES } from '@shared/race';
import type { RaceRoleViewModel, RaceViewEnvelopeHead, RaceViewModel } from '@shared/raceViewModel';
import { buildSeedItems, serializeContextSeed } from '@shared/raceSeed';
import type { RemoteRaceGroup, RemoteRaceRoleView } from '@shared/remote';
import type { UnifiedMessage } from '@shared/types';

import type { SessionQueryPort } from '../app/sessionPort';
import { readClaudeAliasModelMap } from '../engine/claude/resolveClaude';
import {
  buildRaceViewModel,
  clearRaceViewModelCacheForTest,
  raceRoleMessages,
  type ReadClaudeAliasesFn,
} from '../race/raceViewModel';

export function clearRaceProjectionCacheForTest(): void {
  clearRaceViewModelCacheForTest();
}

export { raceRoleMessages };

export function buildRaceContextSeed(messages: readonly UnifiedMessage[]): string {
  if (!messages.length) return '';
  return serializeContextSeed(buildSeedItems(messages, ''), 'zh');
}

function toLegacyRoleView(rv: RaceRoleViewModel): RemoteRaceRoleView {
  return {
    status: rv.status,
    ...(rv.backgroundPending ? { backgroundPending: true } : {}),
    ...(rv.preparing ? { preparing: true } : {}),
    activity: rv.activity,
    finished: rv.finished,
    active: rv.active,
    ...(rv.failed ? { failed: true } : {}),
    contextHandover: rv.contextHandover,
    ...(rv.turnElapsedMs !== undefined ? { turnElapsedMs: rv.turnElapsedMs, turnClockId: rv.turnClockId } : {}),
    ...(rv.stageRoleDurationMs !== undefined ? { stageRoleDurationMs: rv.stageRoleDurationMs } : {}),
    ...(rv.pendingSteers?.length ? { pendingSteers: rv.pendingSteers } : {}),
    ...(rv.steerNative !== undefined ? { steerNative: rv.steerNative } : {}),
    inputTokens: rv.inputTokens,
    outputTokens: rv.outputTokens,
    ...(rv.costUsd !== undefined
      ? { costUsd: rv.costUsd, ...(rv.costPartial ? { costPartial: true } : {}) }
      : {}),
  };
}

/** 将权威 `RaceViewModel`（无正文远程模式）折叠为 `RemoteRaceGroup` 兼容线格式。 */
export function viewModelToRemoteRaceGroup(vm: RaceViewModel): RemoteRaceGroup {
  const roles: RemoteRaceGroup['roles'] = {};
  const roleViews: RemoteRaceGroup['roleViews'] = {};

  for (const role of RACE_ROLES) {
    const cfg = vm.roles[role];
    if (cfg) {
      roles[role] = {
        engine: cfg.engine,
        modelId: cfg.modelId,
        effort: cfg.effort,
        agentPreset: cfg.agentPreset,
      };
    }
    const rv = vm.roleViews[role];
    if (rv) roleViews[role] = toLegacyRoleView(rv);
  }
  const preCfg = vm.roles.preJudge;
  if (preCfg) {
    roles.preJudge = {
      engine: preCfg.engine,
      modelId: preCfg.modelId,
      effort: preCfg.effort,
      agentPreset: preCfg.agentPreset,
    };
  }
  const preRv = vm.roleViews.preJudge;
  if (preRv) roleViews.preJudge = toLegacyRoleView(preRv);

  return {
    id: vm.id,
    prompt: vm.prompt,
    stage: vm.stage,
    stageAt: vm.stageAt,
    ...(vm.stageElapsedMs !== undefined ? { stageElapsedMs: vm.stageElapsedMs, stageClockId: vm.stageClockId } : {}),
    interrupted: vm.interrupted,
    error: vm.error,
    repairRound: vm.repairRound,
    parentSessionId: vm.parentSessionId,
    eliminated: vm.eliminated.length > 0 ? vm.eliminated : undefined,
    roles,
    sessions: { ...vm.sessions },
    roleViews,
    artifacts: { ...vm.artifacts },
    finalPlanVersion: vm.finalPlanVersion,
    hasFinalPlan: vm.hasFinalPlan,
    awaitingDecision: vm.awaitingDecision,
    awaitingFinalize: vm.awaitingFinalize,
    preJudgeReviewing: vm.preJudgeReviewing,
    adoptStrategy: vm.adoptStrategy,
    lastAnnotation: vm.lastAnnotation,
    audit: vm.audit,
    auditOverridden: vm.auditOverridden,
    ...(vm.modelLabels ? { modelLabels: vm.modelLabels } : {}),
    stats: vm.stats,
    preJudgeRecommendation: vm.preJudgeRecommendation
      ? { strategy: vm.preJudgeRecommendation.strategy, summary: vm.preJudgeRecommendation.summary }
      : undefined,
    maxRepairRounds: vm.maxRepairRounds,
    delivered: vm.delivered,
    outcome: vm.outcomeKind,
    createdAt: vm.createdAt,
    updatedAt: vm.updatedAt,
    activeAt: vm.activeAt,
    viewModel: vm,
    producerEpoch: vm.head.producerEpoch,
    seq: vm.head.seq,
    revision: vm.head.revision,
  };
}

export function toRemoteRaceGroup(
  g: RaceGroup,
  sessions: Partial<SessionQueryPort>,
  isAwaitingBgDrain?: (sessionId: string) => boolean,
  readAliases?: ReadClaudeAliasesFn,
  head?: RaceViewEnvelopeHead,
): RemoteRaceGroup {
  const vm = buildRaceViewModel(g, sessions, {
    isAwaitingBgDrain,
    readClaudeAliases: readAliases ?? readClaudeAliasModelMap,
    includeBodies: false,
    head,
  });
  return viewModelToRemoteRaceGroup(vm);
}
