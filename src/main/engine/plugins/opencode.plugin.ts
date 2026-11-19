import { ENGINE_CAPABILITIES, ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { opencodeNativeCodec } from '../codec/opencodeCodec';
import { defineProtocolProfile, resolveProtocolProfile } from '../ir';
import { catalogEntryBySlug } from '../modelContextWindow';
import { resolveOpencodeCli } from '../opencode/resolveOpencode';
import { buildOpencodeGlobalSubagentConfig, defaultCwdResumeBlocked } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

export const OPENCODE_PLUGIN: MainEnginePlugin<'opencode'> = {
  id: 'opencode',
  tier: ENGINE_TIER.opencode,
  capability: ENGINE_CAPABILITIES.opencode,
  certification: ENGINE_CERTIFIED_VERSIONS.opencode,
  protocolProfile: defineProtocolProfile({
    kernels: { background: 'authoritative', turnSettlement: 'authoritative', usage: 'authoritative', compaction: 'authoritative', retry: 'authoritative', question: 'authoritative', subagentCard: 'authoritative' },
    background: { keyed: true, pendingChannel: false, pendingTtlMs: 0, retiredMax: 64, underflowPolicy: 'ignore', survivableAcrossTurnKinds: ['subagent'], scenarioLifecycle: 'spontaneous-two-turn' },
    turnSettlement: { quietWindowMs: ENGINE_TURN_SETTLE_QUIET_MS.opencode, supportsSpontaneousTurns: true, spontaneousStopReason: 'background', continuationFlagMode: 'spontaneous', supportsNoOpReplayGuard: true },
    usage: { accountingSource: 'step-snapshot', rawInputIncludesCache: false, foldSubagentIntoParent: true, allowApproxFallback: false, contextResetOnCompaction: true, supportsNegativeResetDetection: true },
    compaction: { mode: 'rest-async', autoTriggersSpontaneousTurn: true, noopMeansCancel: false, requiresProjectionRefreshAfter: true, openCardMode: 'patch', settleCardMode: 'snapshot', includeSummaryContent: true },
    retry: { ownership: 'engine-frames', maxEngineAttempts: 5, supportsCancelRetry: false, retryableStopReasons: ['error'], emitsRetryFrames: true, noticeMode: 'first-per-chain', settleOpenOnTurnEnd: true, defaultMaxAttempts: 11, requireActiveOnEnd: true, emitsCancelOnAbort: true },
    question: { flow: 'multi-step-form', settleOpenOnTurnEnd: false, supportsBackNavigation: true, defaultSkipOptionId: 'skip', emitResolvedOnSettleOpen: false, clearFlowsOnSettleOpen: true },
    subagentCard: { cardMode: 'patch', closeDebounceMs: 0, splitCardsSupported: false, emitCancelOnInterrupt: true },
  }),
  supportsAgentPreset: false,
  hasNativeAccountRecovery: false,
  tagsUsageRepairedOnWrite: false,
  supportsModelNotFoundHeal: false,
  stripsImplausibleContextUsed: true,
  supportsHostSubagentTranscript: false,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  nativeCodec: opencodeNativeCodec,
  effortsFor: async (modelId, hosts) => {
    const entry = (await hosts.opencode.getCatalog(false)).models.find((m) => m.slug === modelId);
    return entry?.efforts?.length ? { efforts: entry.efforts, defaultEffort: entry.defaultEffort } : undefined;
  },
  cliSpec: {
    npmPackage: '@opencode/cli',
    resolve: () => resolveOpencodeCli([]),
    selfUpdater: {
      updateArgs: ['upgrade'],
      upToDatePattern: /(?:already|is)\s+up to date/i,
      manualPattern: /please upgrade manually|update manually/i,
    },
  },
  isSharedHostRunning: ({ opencodeHost }) => opencodeHost.running,
  stopSharedHostForUpdate: async ({ opencodeHost }) => {
    opencodeHost.stop();
  },
  sharedSubagentRefreshKind: 'opencode',
  stopSharedHostSync: ({ opencodeHost }) => {
    opencodeHost.stop();
  },
  restartSharedHostForSubagents: ({ opencodeHost }) => {
    opencodeHost.stop();
    return 'restarted';
  },
  catalogProvider: {
    mode: 'remote-catalog',
    refresh: ({ opencodeHost }, _settings, force) => opencodeHost.getCatalog(Boolean(force)),
  },
  sharedHostLifecycle: {
    isRunning: ({ opencodeHost }) => opencodeHost.running,
    stopForUpdate: async ({ opencodeHost }) => {
      opencodeHost.stop();
    },
    stopSync: ({ opencodeHost }) => {
      opencodeHost.stop();
    },
    restartForSubagents: ({ opencodeHost }) => {
      opencodeHost.stop();
      return 'restarted';
    },
  },
  attachConfigProviders: ({ opencodeHost }, getSettings) => {
    opencodeHost.setSubagentConfigProvider(() => buildOpencodeGlobalSubagentConfig(getSettings()));
  },
  checkTargetModelIssue: async (modelId, { opencodeHost }) => {
    const catalog = opencodeHost?.getCatalog ? await opencodeHost.getCatalog(false) : undefined;
    if (!catalog || catalog.models.length === 0) return 'catalog-unavailable';
    const hit = catalogEntryBySlug(catalog.models, modelId, (m) => m.slug);
    if (!hit) return catalog.settled === false || catalog.error ? 'catalog-unavailable' : 'not-in-catalog';
    return hit.entry.contextWindow === undefined ? 'window-not-declared' : undefined;
  },
  createAdapter: async (ctx) => {
    const { meta, settings, sink, hosts, effectiveResumeSessionId, quietResumeFallback, extraRoots, builtinMcp, runtimeWire } = ctx;
    const [{ createOpencodeRuntimeTap }, { OpencodeAdapter }] = await Promise.all([
      import('../runtimeWire/opencodeTap'),
      import('../opencode/OpencodeAdapter'),
    ]);
    builtinMcp.logDegraded('opencode');
    return new OpencodeAdapter(
      {
        cwd: meta.cwd,
        modelId: meta.modelId,
        permissionMode: meta.permissionMode,
        planMode: meta.planMode,
        resumeSessionId: effectiveResumeSessionId,
        quietResumeFallback,
        unattended: sessionPolicyFor(meta).unattended,
        ...(runtimeWire ? createOpencodeRuntimeTap(runtimeWire) : {}),
        turnTimeoutMin: settings.engineTurnTimeoutMin,
        extraDirs: extraRoots,
        subagentConfig: buildOpencodeGlobalSubagentConfig(settings),
        protocolProfile: resolveProtocolProfile(OPENCODE_PLUGIN.protocolProfile),
      },
      hosts.opencodeHost,
      hosts.opencodeHub,
      sink,
    );
  },
};
