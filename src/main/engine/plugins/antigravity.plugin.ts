import { join } from 'node:path';

import { ENGINE_CAPABILITIES, ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { ANTIGRAVITY_BG_PENDING_TIMEOUT_MS } from '../antigravity/antigravityContinuation';
import { antigravityEffortViewForModel } from '../antigravity/antigravityCatalog';
import { antigravityCatalogSnapshotFromProbe, warmAntigravityCatalog } from '../antigravity/antigravityCatalogProbe';
import { getAntigravityWarmupService } from '../antigravity/antigravityWarmup';
import { reconcileAntigravityToolHistory } from '../antigravity/antigravityAcp';
import { resolveAntigravityCli } from '../antigravity/resolveAntigravity';
import { antigravityAccountPool } from '../../providers/antigravity/accountPool';
import { defineProtocolProfile, resolveProtocolProfile, type ProtocolProfile } from '../ir';
import { mergeSystemPrompt } from '../systemPromptSeed';
import { defaultCwdResumeBlocked, registryAcpServers } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

/**
 * Antigravity 协议 profile 的唯一真源。适配器的构造兜底（`AntigravityAdapter` 的
 * `DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE`）与本插件共用同一份定义 —— 两处各写一份会在
 * 演进时悄悄分叉（适配器直跑测试与真实插件路径拿到不同内核参数）。
 */
export const DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: { background: 'authoritative', turnSettlement: 'authoritative', usage: 'authoritative', compaction: 'authoritative', retry: 'authoritative', question: 'authoritative', subagentCard: 'authoritative', steer: 'authoritative' },
  background: { keyed: true, pendingChannel: true, pendingTtlMs: ANTIGRAVITY_BG_PENDING_TIMEOUT_MS, retiredMax: 64, underflowPolicy: 'ignore', survivableAcrossTurnKinds: ['subagent', 'command'], scenarioLifecycle: 'dispatch-pending' },
  turnSettlement: { quietWindowMs: ENGINE_TURN_SETTLE_QUIET_MS.antigravity, selfResumedQuietMs: 30_000, supportsSpontaneousTurns: true, spontaneousStopReason: 'background', continuationFlagMode: 'spontaneous', supportsNoOpReplayGuard: true, spontaneousShowStats: false, keepDurationKey: true, errorCodeFallbackToMessage: true },
  usage: { accountingSource: 'result-only', rawInputIncludesCache: false, foldSubagentIntoParent: true, allowApproxFallback: false, timing: { main: 'none', subagent: 'transcript-clock' } },
  compaction: { mode: 'prompt-command', autoTriggersSpontaneousTurn: false, noopMeansCancel: false, requiresProjectionRefreshAfter: false, emitsCard: false },
  retry: { ownership: 'client-chain', maxEngineAttempts: 0, supportsCancelRetry: false, retryableStopReasons: ['error'], emitsRetryFrames: false, noticeMode: 'none', settleOpenOnTurnEnd: false },
  // supportsBackNavigation 是 K6 的「step-back 信号受理」闸门，不是 UI 能力位：
  // Antigravity 的 elicitation 多问表单由本端逐问控制器支持 `__back__`（回上一题），
  // 故必须为 true；否则 K6 忽略 step-back，旧卡仍是 pending，重开拿不到 reopened=true。
  question: { authority: 'tool-lifecycle', flow: 'multi-step-form', settleOpenOnTurnEnd: true, supportsBackNavigation: true, defaultSkipOptionId: 'skip', emitResolvedOnSettleOpen: true, clearFlowsOnSettleOpen: true },
  subagentCard: { cardMode: 'snapshot', closeDebounceMs: 0, splitCardsSupported: false, emitCancelOnInterrupt: true },
  steer: { ackMode: 'unsupported', turnTopology: 'in-turn', cancelSupported: false, boundarySignalKind: 'none', handoffTimeoutMs: 4_000 },
});

export const ANTIGRAVITY_PLUGIN: MainEnginePlugin<'antigravity'> = {
  id: 'antigravity',
  tier: ENGINE_TIER.antigravity,
  capability: ENGINE_CAPABILITIES.antigravity,
  certification: ENGINE_CERTIFIED_VERSIONS.antigravity,
  protocolProfile: DEFAULT_ANTIGRAVITY_FALLBACK_PROFILE,
  supportsAgentPreset: false,
  hasNativeAccountRecovery: true,
  accountPoolProvider: {
    kind: 'antigravity',
    multiAccountSupported: true,
    openPool: (opts) => antigravityAccountPool(opts),
    getWarmupService: () => getAntigravityWarmupService(),
  },
  catalogProvider: {
    mode: 'cli-probe',
    fetchSnapshot: async ({ settings, userDataDir, force, slot }) => {
      const cliPath = settings.antigravityCliPath || undefined;
      const pool = antigravityAccountPool({ rootDir: join(userDataDir, 'antigravity'), cliPath });
      const target = slot ?? pool.activeSlot;
      const result = await warmAntigravityCatalog({
        cliPath,
        account: pool.account(target),
        force: Boolean(force),
      });
      return antigravityCatalogSnapshotFromProbe(result);
    },
  },
  tagsUsageRepairedOnWrite: false,
  supportsModelNotFoundHeal: false,
  stripsImplausibleContextUsed: false,
  supportsHostSubagentTranscript: false,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  effortsFor: (modelId, hosts) => antigravityEffortViewForModel(modelId, hosts.antigravityCatalogKey),
  cliSpec: {
    resolve: (settings) => resolveAntigravityCli([], settings.antigravityCliPath),
    selfUpdater: {
      updateArgs: ['update'],
      upToDatePattern: /already on the latest version|(?:already|is)\s+up to date|no updates available/i,
      manualPattern: /update manually|please upgrade manually|download interrupted/i,
    },
  },
  reconcileToolHistory: (messages, sessionId) => reconcileAntigravityToolHistory(messages, sessionId),
  createAdapter: async (ctx) => {
    const { meta, settings, userDataDir, sink, effectiveResumeSessionId, quietResumeFallback, extraRoots, builtinMcp, mcpEntries, runtimeWire } = ctx;
    const [
      { mcpInjectedToolHint },
      { resolveAntigravitySessionAccount },
      { createAntigravityRuntimeTap },
      { AntigravityAdapter },
      { createAntigravityAcpProcess },
    ] = await Promise.all([
      import('../mcpToolHints'),
      import('../../providers/antigravity/accountPool'),
      import('../runtimeWire/antigravityTap'),
      import('../antigravity/AntigravityAdapter'),
      import('../antigravity/AntigravityAcpProcess'),
    ]);
    const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
    const cliPath = settings.antigravityCliPath || undefined;
    const requestedSlot = meta.antigravityAccountSlot;
    const { account, quota } = resolveAntigravitySessionAccount({
      rootDir: join(userDataDir, 'antigravity'),
      cliPath,
      slot: requestedSlot,
      modelId: meta.modelId,
    });
    const rehomed = requestedSlot !== undefined && account.slot !== requestedSlot;
    meta.antigravityAccountSlot = account.slot;
    const antigravityMcpServers = [...builtinMcp.acpMcpServers, ...registryAcpServers(mcpEntries, 'antigravity')];
    const toolHint = mcpInjectedToolHint(builtinMcp.hintFlags);
    builtinMcp.prewarm();
    return new AntigravityAdapter({
      cwd: meta.cwd,
      modelId: meta.modelId,
      effort: meta.effort,
      permissionMode: meta.permissionMode,
      planMode: meta.planMode,
      resumeSessionId: rehomed ? undefined : effectiveResumeSessionId,
      quietResumeFallback,
      extraDirs: extraRoots,
      mcpServers: antigravityMcpServers.length ? antigravityMcpServers : undefined,
      systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
      contextWindow: meta.contextWindow,
      unattended: sessionPolicyFor(meta).unattended,
      turnTimeoutMin: settings.engineTurnTimeoutMin,
      cliPath,
      acpArgs: account.acpArgs,
      accountSlot: account.slot,
      catalogKey: account.catalogKey,
      credentialIsolated: account.credentialIsolated,
      quota,
      protocolProfile: resolveProtocolProfile(ANTIGRAVITY_PLUGIN.protocolProfile),
      ...(account.env ? { env: account.env } : {}),
      ...(runtimeWire
        ? {
            createProcess: (processOptions: Parameters<typeof createAntigravityAcpProcess>[0]) =>
              createAntigravityAcpProcess({
                ...processOptions,
                tap: createAntigravityRuntimeTap(runtimeWire),
              }),
          }
        : {}),
    }, sink);
  },
};
