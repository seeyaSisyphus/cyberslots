import { ENGINE_CAPABILITIES, ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { dshNativeCodec } from '../codec/dshCodec';
import { readDshCompaction } from '../compactionReaders';
import { buildDshTranscript } from '../dsh/dshTranscript';
import { resolveDshCliForUpdate } from '../dsh/resolveDsh';
import { defineProtocolProfile, resolveProtocolProfile } from '../ir';
import { catalogEntryBySlug } from '../modelContextWindow';
import { DSH_TRANSCRIPT_MAX_MESSAGES, DSH_TRANSCRIPT_TAIL_ENTRIES } from '../session/sessionTypes';
import { defaultCwdResumeBlocked } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

export const DSH_PLUGIN: MainEnginePlugin<'dsh'> = {
  id: 'dsh',
  tier: ENGINE_TIER.dsh,
  capability: ENGINE_CAPABILITIES.dsh,
  certification: ENGINE_CERTIFIED_VERSIONS.dsh,
  protocolProfile: defineProtocolProfile({
    kernels: { background: 'authoritative', turnSettlement: 'authoritative', usage: 'authoritative', compaction: 'authoritative', retry: 'authoritative', question: 'authoritative', subagentCard: 'authoritative' },
    background: { keyed: true, pendingChannel: false, pendingTtlMs: 0, retiredMax: 64, underflowPolicy: 'ignore', survivableAcrossTurnKinds: ['subagent', 'workflow'], scenarioLifecycle: 'intra-or-spontaneous' },
    turnSettlement: { quietWindowMs: ENGINE_TURN_SETTLE_QUIET_MS.dsh, supportsSpontaneousTurns: true, spontaneousStopReason: 'background', continuationFlagMode: 'spontaneous', supportsNoOpReplayGuard: true },
    usage: { accountingSource: 'step-snapshot', rawInputIncludesCache: false, foldSubagentIntoParent: true, allowApproxFallback: false, contextResetOnCompaction: true },
    compaction: { mode: 'slash-execute', autoTriggersSpontaneousTurn: false, noopMeansCancel: true, requiresProjectionRefreshAfter: true, autoCardDedupMax: 16, openCardMode: 'patch', settleCardMode: 'snapshot' },
    retry: { ownership: 'engine-frames', maxEngineAttempts: 3, supportsCancelRetry: false, retryableStopReasons: ['error'], emitsRetryFrames: false, noticeMode: 'first-per-chain', settleOpenOnTurnEnd: false },
    question: { flow: 'multi-step-form', settleOpenOnTurnEnd: true, supportsBackNavigation: false, defaultSkipOptionId: 'skip', emitResolvedOnSettleOpen: false, clearFlowsOnSettleOpen: true },
    subagentCard: { cardMode: 'snapshot', closeDebounceMs: 0, splitCardsSupported: false },
    versionGates: { protocolCompatible: true, nativeHandoverAvailable: true },
    versionOverrides: [
      { range: '<0.1.3-alpha.1', patch: { versionGates: { protocolCompatible: false, nativeHandoverAvailable: false } } },
      { range: '>=0.1.3-alpha.1 <0.1.5-alpha.1', patch: { versionGates: { protocolCompatible: true, nativeHandoverAvailable: false } } },
    ],
  }),
  supportsAgentPreset: true,
  hasNativeAccountRecovery: false,
  tagsUsageRepairedOnWrite: false,
  supportsModelNotFoundHeal: false,
  stripsImplausibleContextUsed: false,
  supportsHostSubagentTranscript: true,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  nativeCodec: dshNativeCodec,
  effortsFor: async (modelId, hosts) => {
    const entry = (await hosts.dsh.get(false)).models.find((m) => m.slug === modelId);
    return entry?.efforts?.length ? { efforts: entry.efforts, defaultEffort: entry.defaultEffort } : undefined;
  },
  cliSpec: {
    npmPackage: '@deepseek-ai/dsh',
    distTag: 'next',
    allowScripts: [
      '@deepseek-ai/dsh-subprocess-local',
      'koffi',
      'node-pty',
      '@google/genai',
      'protobufjs',
    ],
    resolve: (settings) =>
      resolveDshCliForUpdate({ cliPath: settings.dshCliPath, sourceDir: settings.dshSourceDir }),
  },
  compactionReader: (sid, cwd) => readDshCompaction(cwd, sid),
  isSharedHostRunning: ({ dshHost }) => dshHost.running,
  stopSharedHostForUpdate: async ({ dshHost }) => {
    dshHost.stop();
  },
  stopSharedHostSync: ({ dshHost }) => {
    dshHost.stop();
  },
  catalogProvider: {
    mode: 'remote-catalog',
    refresh: ({ dshCatalog }, _settings, force) => dshCatalog.get(Boolean(force)),
  },
  sharedHostLifecycle: {
    isRunning: ({ dshHost }) => dshHost.running,
    stopForUpdate: async ({ dshHost }) => {
      dshHost.stop();
    },
    stopSync: ({ dshHost }) => {
      dshHost.stop();
    },
  },
  checkTargetModelIssue: async (modelId, { dshCatalog }) => {
    const catalog = dshCatalog?.get ? await dshCatalog.get(false) : undefined;
    if (!catalog || catalog.models.length === 0) return 'catalog-unavailable';
    const hit = catalogEntryBySlug(catalog.models, modelId, (m) => m.slug);
    if (!hit) return catalog.error ? 'catalog-unavailable' : 'not-in-catalog';
    return undefined;
  },
  readHostSubagentTranscript: async (dshHost, parentEngineId, agentId) => {
    const snap = await dshHost
      .readSubagentSnapshot(parentEngineId, agentId, 'unknown', 15_000, DSH_TRANSCRIPT_MAX_MESSAGES)
      .catch(() => null);
    if (!snap) return { entries: [], unavailable: true };
    const built = buildDshTranscript(snap.events);
    const clipped = built.entries.length > DSH_TRANSCRIPT_TAIL_ENTRIES
      ? built.entries.slice(-DSH_TRANSCRIPT_TAIL_ENTRIES)
      : built.entries;
    const truncated = snap.hasMore || clipped.length < built.entries.length;
    if (clipped.length === 0 && built.taskPrompt === undefined) {
      return { entries: [], unavailable: true };
    }
    return {
      entries: clipped,
      ...(built.taskPrompt === undefined ? {} : { taskPrompt: built.taskPrompt }),
      ...(truncated ? { tooLarge: true } : {}),
    };
  },
  createAdapter: async (ctx) => {
    const { meta, settings, sink, hosts, effectiveResumeSessionId, quietResumeFallback, builtinMcp } = ctx;
    const { DshAdapter } = await import('../dsh/DshAdapter');
    builtinMcp.logDegraded('dsh');
    await hosts.dshHost.ensure({ cliPath: settings.dshCliPath, sourceDir: settings.dshSourceDir });
    return new DshAdapter({
      cwd: meta.cwd,
      sessionId: meta.id,
      modelId: meta.modelId,
      permissionMode: meta.permissionMode,
      agentPreset: meta.agentPreset,
      planMode: meta.planMode,
      resumeSessionId: effectiveResumeSessionId,
      quietResumeFallback,
      unattended: sessionPolicyFor(meta).unattended,
      turnTimeoutMin: settings.engineTurnTimeoutMin,
      protocolProfile: resolveProtocolProfile(DSH_PLUGIN.protocolProfile),
    }, hosts.dshHost, sink, hosts.dshCatalog);
  },
};
