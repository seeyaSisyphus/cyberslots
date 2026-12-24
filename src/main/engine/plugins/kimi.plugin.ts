import { ENGINE_CAPABILITIES } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import {
  createAuthoritativeKernelModes,
  defineProtocolProfile,
  resolveProtocolProfile,
  type ProtocolProfile,
} from '../ir';
import { resolveKimiCli } from '../kimi/resolveKimi';
import { buildKimiSecondaryModelConfig, defaultCwdResumeBlocked } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

/**
 * Kimi 协议档单源（插件与适配器共用）。
 *
 * 适配器必须引用本常量，禁止再内联第二份 fallback —— 两份档位漂移会让
 * `plugins`/`KimiKapAdapter` 的 K6 行为分叉（契约 521）。
 */
export const DEFAULT_KIMI_FALLBACK_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: createAuthoritativeKernelModes(),
  background: {
    keyed: true,
    pendingChannel: true,
    pendingTtlMs: 30_000,
    retiredMax: 64,
    underflowPolicy: 'compensate',
    survivableAcrossTurnKinds: ['subagent', 'shell', 'other'],
    scenarioLifecycle: 'spontaneous-two-turn',
  },
  turnSettlement: {
    supportsSpontaneousTurns: true,
    spontaneousStopReason: 'background',
    continuationFlagMode: 'spontaneous',
    supportsNoOpReplayGuard: true,
    watchdogKillStopReason: 'cancelled',
    settleOpenQuestionsOnTurnEnd: true,
  },
  usage: {
    accountingSource: 'step-snapshot',
    rawInputIncludesCache: false,
    foldSubagentIntoParent: true,
    allowApproxFallback: false,
    contextResetOnCompaction: true,
    timing: { main: 'none', subagent: 'none' },
  },
  compaction: {
    mode: 'rest-async',
    autoTriggersSpontaneousTurn: true,
    noopMeansCancel: true,
    requiresProjectionRefreshAfter: false,
    openCardMode: 'patch',
    settleCardMode: 'snapshot',
    allowStandaloneCompleted: false,
    ignoreStartedDuringActiveTurn: true,
  },
  retry: {
    ownership: 'engine-frames',
    maxEngineAttempts: 5,
    supportsCancelRetry: false,
    retryableStopReasons: ['error'],
    emitsRetryFrames: true,
    noticeMode: 'first-per-chain',
    settleOpenOnTurnEnd: false,
    defaultMaxAttempts: 5,
  },
  question: {
    authority: 'interaction-channel',
    flow: 'multi-step-form',
    settleOpenOnTurnEnd: true,
    supportsBackNavigation: true,
    defaultSkipOptionId: 'skip',
    emitResolvedOnSettleOpen: true,
    clearFlowsOnSettleOpen: true,
  },
  subagentCard: {
    cardMode: 'patch',
    closeDebounceMs: 0,
    splitCardsSupported: false,
    emitCancelOnInterrupt: true,
  },
  steer: { ackMode: 'confirmable', turnTopology: 'hybrid', cancelSupported: false, boundarySignalKind: 'protocol-ack', handoffTimeoutMs: 4_000 },
});

export const KIMI_PLUGIN: MainEnginePlugin<'kimi'> = {
  id: 'kimi',
  tier: ENGINE_TIER.kimi,
  capability: ENGINE_CAPABILITIES.kimi,
  certification: ENGINE_CERTIFIED_VERSIONS.kimi,
  protocolProfile: DEFAULT_KIMI_FALLBACK_PROFILE,
  runtimePolicy: { processModel: 'shared-host', idleTtlMs: 10 * 60_000, restartCost: 1 },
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
    const { meta, settings, sink, hosts, resumeSessionId, quietResumeFallback, builtinMcp, mcpEntries, runtimeWire, readOnly } = ctx;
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
      readOnly,
      turnTimeoutMin: settings.engineTurnTimeoutMin,
    };
    await hosts.kapHost.ensure();
    if (!readOnly) {
      builtinMcp.logDegraded('kimi');
      logRegistryMcpDegraded('kimi', mcpEntries);
    }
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
