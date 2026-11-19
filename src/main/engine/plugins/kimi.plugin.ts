import { ENGINE_CAPABILITIES, ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { defineProtocolProfile, resolveProtocolProfile } from '../ir';
import { resolveKimiCli } from '../kimi/resolveKimi';
import { buildKimiSecondaryModelConfig, defaultCwdResumeBlocked } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

export const KIMI_PLUGIN: MainEnginePlugin<'kimi'> = {
  id: 'kimi',
  tier: ENGINE_TIER.kimi,
  capability: ENGINE_CAPABILITIES.kimi,
  certification: ENGINE_CERTIFIED_VERSIONS.kimi,
  protocolProfile: defineProtocolProfile({
    kernels: { background: 'authoritative', turnSettlement: 'authoritative', usage: 'authoritative', compaction: 'authoritative', retry: 'authoritative', question: 'authoritative', subagentCard: 'authoritative' },
    background: { keyed: true, pendingChannel: true, pendingTtlMs: 30_000, retiredMax: 64, underflowPolicy: 'compensate', survivableAcrossTurnKinds: ['subagent', 'shell', 'other'], scenarioLifecycle: 'spontaneous-two-turn' },
    turnSettlement: { quietWindowMs: ENGINE_TURN_SETTLE_QUIET_MS.kimi, supportsSpontaneousTurns: true, spontaneousStopReason: 'background', continuationFlagMode: 'spontaneous', supportsNoOpReplayGuard: true, watchdogKillStopReason: 'cancelled', settleOpenQuestionsOnTurnEnd: true },
    usage: { accountingSource: 'step-snapshot', rawInputIncludesCache: false, foldSubagentIntoParent: true, allowApproxFallback: false, contextResetOnCompaction: true },
    compaction: { mode: 'rest-async', autoTriggersSpontaneousTurn: true, noopMeansCancel: true, requiresProjectionRefreshAfter: false, openCardMode: 'patch', settleCardMode: 'snapshot', allowStandaloneCompleted: false, ignoreStartedDuringActiveTurn: true },
    retry: { ownership: 'engine-frames', maxEngineAttempts: 5, supportsCancelRetry: false, retryableStopReasons: ['error'], emitsRetryFrames: true, noticeMode: 'first-per-chain', settleOpenOnTurnEnd: false, defaultMaxAttempts: 5 },
    question: { flow: 'multi-step-form', settleOpenOnTurnEnd: true, supportsBackNavigation: true, defaultSkipOptionId: 'skip', emitResolvedOnSettleOpen: false, clearFlowsOnSettleOpen: true },
    subagentCard: { cardMode: 'patch', closeDebounceMs: 0, splitCardsSupported: false, emitCancelOnInterrupt: true },
    versionGates: { supportsConversationV1: true },
    versionOverrides: [{ range: '<2.6.0', patch: { versionGates: { supportsConversationV1: false } } }],
  }),
  supportsAgentPreset: false,
  hasNativeAccountRecovery: false,
  tagsUsageRepairedOnWrite: false,
  supportsModelNotFoundHeal: false,
  stripsImplausibleContextUsed: false,
  supportsHostSubagentTranscript: false,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  cliSpec: {
    npmPackage: '@moonshot-ai/kimi-code',
    resolve: () => resolveKimiCli([]),
    selfUpdater: {
      updateArgs: ['upgrade', '--yes'],
      upToDatePattern: /already up to date/i,
      manualPattern: /to update manually|manually, run/i,
    },
  },
  trustDriver: {
    read: (d, cwd) => d.kimiBridge?.check(cwd) ?? Promise.resolve(undefined),
    write: async (d, cwd) => {
      if (!d.kimiBridge) return false;
      await d.kimiBridge.confirm(cwd);
      return true;
    },
  },
  isSharedHostRunning: ({ kapHost }) => kapHost.running,
  stopSharedHostForUpdate: async ({ kapHost }) => {
    kapHost.stop();
  },
  sharedSubagentRefreshKind: 'kimi',
  externalEngineRunning: ({ kapHost }) => Boolean(kapHost.adoptedExternal),
  stopSharedHostSync: ({ kapHost }) => {
    kapHost.stop();
  },
  restartSharedHostForSubagents: ({ kapHost }) => {
    if (kapHost.adoptedExternal) return 'external-adopted';
    kapHost.stop();
    return 'restarted';
  },
  subagentApplyDegradedReason: (settings, { kapHost }) => {
    if (buildKimiSecondaryModelConfig(settings) !== undefined) {
      return kapHost.adoptedExternal === true ? 'external' : undefined;
    }
    return kapHost.hasResidualSecondary === true ? 'residual' : undefined;
  },
  catalogProvider: {
    mode: 'cli-probe',
  },
  sharedHostLifecycle: {
    isRunning: ({ kapHost }) => kapHost.running,
    stopForUpdate: async ({ kapHost }) => {
      kapHost.stop();
    },
    stopSync: ({ kapHost }) => {
      kapHost.stop();
    },
    restartForSubagents: ({ kapHost }) => {
      if (kapHost.adoptedExternal) return 'external-adopted';
      kapHost.stop();
      return 'restarted';
    },
    externalEngineRunning: ({ kapHost }) => Boolean(kapHost.adoptedExternal),
    subagentDegradedReason: (settings, { kapHost }) => {
      if (buildKimiSecondaryModelConfig(settings) !== undefined) {
        return kapHost.adoptedExternal === true ? 'external' : undefined;
      }
      return kapHost.hasResidualSecondary === true ? 'residual' : undefined;
    },
  },
  attachConfigProviders: ({ kapHost }, getSettings, notifyApplyChange) => {
    kapHost.setSecondaryModelProvider(() => buildKimiSecondaryModelConfig(getSettings()));
    if (typeof kapHost.onServerOwnershipChange === 'function') {
      kapHost.onServerOwnershipChange(notifyApplyChange);
    }
  },
  createAdapter: async (ctx) => {
    const { meta, settings, sink, hosts, resumeSessionId, quietResumeFallback, builtinMcp, mcpEntries, runtimeWire } = ctx;
    const [{ logRegistryMcpDegraded }, { createKimiRuntimeTap }, { KimiKapAdapter }] = await Promise.all([
      import('../builtinMcp'),
      import('../runtimeWire/kimiTap'),
      import('../kimi/KimiKapAdapter'),
    ]);
    const kimiOpts = {
      cwd: meta.cwd,
      modelId: meta.modelId,
      permissionMode: meta.permissionMode,
      planMode: meta.planMode,
      resumeSessionId,
      towerRetainFromSessionId: meta.towerRetainFromEngineSessionId,
      quietResumeFallback,
      unattended: sessionPolicyFor(meta).unattended,
      turnTimeoutMin: settings.engineTurnTimeoutMin,
    };
    await hosts.kapHost.ensure();
    builtinMcp.logDegraded('kimi');
    logRegistryMcpDegraded('kimi', mcpEntries);
    return new KimiKapAdapter(
      {
        ...kimiOpts,
        host: hosts.kapHost,
        protocolProfile: resolveProtocolProfile(KIMI_PLUGIN.protocolProfile),
        ...(runtimeWire ? createKimiRuntimeTap(runtimeWire) : {}),
      },
      sink,
    );
  },
};
