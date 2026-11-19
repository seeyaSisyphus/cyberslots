import { ENGINE_CAPABILITIES, ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { OMP_BASE_EFFORTS } from '@shared/types';
import { ompNativeCodec } from '../codec/ompCodec';
import { forkOmpTranscript, readOmpCompaction } from '../compactionReaders';
import { defineProtocolProfile, resolveProtocolProfile } from '../ir';
import { resolveOmpResumeTarget, sameOmpSessionRef } from '../omp/resumeTarget';
import { lastOmpVersionError, fetchOmpCatalogCached, resolveOmpCli } from '../ompShared/resolveOmp';
import { parseOmpUpdateCheck } from '../engineCliUpdateParsers';
import { mergeSystemPrompt } from '../systemPromptSeed';
import { defaultCwdResumeBlocked, ompConfigFilesFor } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

export const OMP_PLUGIN: MainEnginePlugin<'omp'> = {
  id: 'omp',
  tier: ENGINE_TIER.omp,
  capability: ENGINE_CAPABILITIES.omp,
  certification: ENGINE_CERTIFIED_VERSIONS.omp,
  protocolProfile: defineProtocolProfile({
    kernels: { background: 'authoritative', turnSettlement: 'authoritative', usage: 'authoritative', compaction: 'authoritative', retry: 'authoritative', question: 'authoritative', subagentCard: 'authoritative' },
    background: { keyed: true, pendingChannel: false, pendingTtlMs: 0, retiredMax: 64, underflowPolicy: 'ignore', exemptTaskKinds: ['task'], perJobCeilingMs: 30 * 60_000, survivableAcrossTurnKinds: ['subagent', 'bash', 'eval'], scenarioLifecycle: 'spontaneous-two-turn' },
    turnSettlement: { quietWindowMs: ENGINE_TURN_SETTLE_QUIET_MS.omp, supportsSpontaneousTurns: true, spontaneousStopReason: 'background', continuationFlagMode: 'spontaneous', supportsNoOpReplayGuard: false },
    usage: { accountingSource: 'delta', rawInputIncludesCache: false, foldSubagentIntoParent: true, allowApproxFallback: true, contextResetOnCompaction: true },
    compaction: { mode: 'control-rpc', autoTriggersSpontaneousTurn: false, noopMeansCancel: true, requiresProjectionRefreshAfter: true, openCardMode: 'patch', settleCardMode: 'snapshot' },
    retry: { ownership: 'engine-frames', maxEngineAttempts: 3, supportsCancelRetry: true, retryableStopReasons: ['error'], emitsRetryFrames: true, noticeMode: 'none', settleOpenOnTurnEnd: true, defaultMaxAttempts: 10, requireActiveOnEnd: true, emitsCancelOnAbort: true },
    question: { flow: 'single-request', settleOpenOnTurnEnd: false, supportsBackNavigation: true, defaultSkipOptionId: 'skip', emitResolvedOnSettleOpen: false, clearFlowsOnSettleOpen: false },
    subagentCard: { cardMode: 'patch', closeDebounceMs: 0, splitCardsSupported: true },
  }),
  supportsAgentPreset: false,
  catalogProvider: {
    mode: 'shared-runtime',
    refresh: (_hosts, _settings, force) => fetchOmpCatalogCached(Boolean(force)),
    fetchSnapshot: ({ force }) => fetchOmpCatalogCached(Boolean(force)),
  },
  hasNativeAccountRecovery: false,
  tagsUsageRepairedOnWrite: false,
  supportsModelNotFoundHeal: true,
  stripsImplausibleContextUsed: false,
  supportsHostSubagentTranscript: false,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  nativeCodec: ompNativeCodec,
  effortsFor: async (modelId) => {
    const entry = (await fetchOmpCatalogCached()).models.find((m) => m.slug === modelId);
    if (entry?.reasoning === false) return undefined;
    const efforts = entry?.efforts?.length ? [...OMP_BASE_EFFORTS, ...entry.efforts] : [...OMP_BASE_EFFORTS];
    return { efforts, defaultEffort: efforts[efforts.length - 1] };
  },
  cliSpec: {
    npmPackage: '@oh-my-pi/pi-coding-agent',
    resolve: () => resolveOmpCli([]),
    versionError: () => lastOmpVersionError(),
    selfUpdater: {
      updateArgs: ['update'],
      checkArgs: ['update', '--check'],
      parseCheck: (out) => parseOmpUpdateCheck(out),
      timeoutMs: 15 * 60_000 - 10_000,
      checkTimeoutMs: 15_000,
      prependCommandDir: true,
      upToDatePattern: /already\s+up to date/i,
      manualPattern: /kept up to date by|managed by|update manually|manually/i,
      resumable: {
        repo: 'can1357/oh-my-pi',
        assetName: (platform, arch) => {
          if (platform === 'win32') return arch === 'arm64' ? 'omp-windows-arm64.exe' : 'omp-windows-x64.exe';
          if (platform === 'darwin') return arch === 'arm64' ? 'omp-darwin-arm64' : 'omp-darwin-x64';
          if (platform === 'linux') return arch === 'arm64' ? 'omp-linux-arm64' : 'omp-linux-x64';
          return undefined;
        },
        tagOf: (version) => `v${version.replace(/^v/i, '')}`,
        updaterTimeoutMs: 15 * 60_000,
      },
    },
  },
  compactionReader: (sid, cwd) => readOmpCompaction(cwd, sid),
  fileForkHandler: (meta, sid, targetCwd) => {
    const copied = forkOmpTranscript(meta.cwd, targetCwd, sid);
    return copied ? { parentOverflowing: false, engineSessionId: copied, claudeForkKind: false, ompForkFile: true } : undefined;
  },
  matchesLiveSessionRef: (cwd, priorId, newId) => sameOmpSessionRef(cwd, priorId, newId),
  stripLegacyStaleCapabilities: (meta) => {
    if (meta.capabilities && !meta.capabilities.goal && !meta.capabilities.steer) {
      delete meta.capabilities;
      return true;
    }
    return false;
  },
  createAdapter: async (ctx) => {
    const { meta, settings, userDataDir, sink, effectiveResumeSessionId, extraRoots, builtinMcp, mcpEntries, runtimeWire, subagentDefs } = ctx;
    const [{ projectOmpHostMcpServers }, { mcpInjectedToolHint }, { createRuntimeRecordingOmpTransport }, { OmpAdapter, OMP_GOAL_OVERLAY_YAML }, { OmpTransport }] =
      await Promise.all([
        import('../builtinMcp'),
        import('../mcpToolHints'),
        import('../runtimeWire/ompTap'),
        import('../omp/OmpAdapter'),
        import('../omp/rpcTransport'),
      ]);
    const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
    const hostMcpServers = projectOmpHostMcpServers(meta.id, builtinMcp.acpMcpServers, mcpEntries);
    const toolHint = mcpInjectedToolHint(builtinMcp.hintFlags);
    builtinMcp.prewarm();
    return new OmpAdapter(
      {
        ...(runtimeWire ? { createTransport: createRuntimeRecordingOmpTransport(OmpTransport, runtimeWire) } : {}),
        cwd: meta.cwd,
        modelId: meta.modelId,
        permissionMode: meta.permissionMode,
        resumeSessionId: resolveOmpResumeTarget(meta.cwd, effectiveResumeSessionId),
        systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
        extraDirs: extraRoots,
        unattended: sessionPolicyFor(meta).unattended,
        configFiles: ompConfigFilesFor(userDataDir, subagentDefs, OMP_GOAL_OVERLAY_YAML),
        hostMcpServers: hostMcpServers.length ? hostMcpServers : undefined,
        turnTimeoutMin: settings.engineTurnTimeoutMin,
        protocolProfile: resolveProtocolProfile(OMP_PLUGIN.protocolProfile),
      },
      sink,
    );
  },
};
