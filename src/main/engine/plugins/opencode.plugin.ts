import { ENGINE_CAPABILITIES, ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { opencodeNativeCodec } from '../codec/opencodeCodec';
import { createAuthoritativeKernelModes, defineProtocolProfile, resolveProtocolProfile, type ProtocolProfile } from '../ir';
import { catalogEntryBySlug } from '../modelContextWindow';
import { resolveOpencodeCli } from '../opencode/resolveOpencode';
import { buildOpencodeGlobalSubagentConfig, defaultCwdResumeBlocked } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

/**
 * OpenCode 协议档单源（插件与适配器共用）。
 *
 * 适配器必须引用本常量，禁止再内联第二份 fallback —— 两份档位漂移会让
 * `plugins`/`OpencodeAdapter` 的 K6 行为分叉（契约 521）。
 */
export const DEFAULT_OPENCODE_FALLBACK_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: createAuthoritativeKernelModes(),
  background: { keyed: true, pendingChannel: false, pendingTtlMs: 0, retiredMax: 64, underflowPolicy: 'ignore', survivableAcrossTurnKinds: ['subagent'], scenarioLifecycle: 'spontaneous-two-turn' },
  turnSettlement: { quietWindowMs: ENGINE_TURN_SETTLE_QUIET_MS.opencode, supportsSpontaneousTurns: true, spontaneousStopReason: 'background', continuationFlagMode: 'spontaneous', supportsNoOpReplayGuard: true },
  usage: { accountingSource: 'step-snapshot', rawInputIncludesCache: false, foldSubagentIntoParent: true, allowApproxFallback: false, contextResetOnCompaction: true, supportsNegativeResetDetection: true, timing: { main: 'none', subagent: 'step-boundary' } },
  compaction: { mode: 'rest-async', autoTriggersSpontaneousTurn: true, noopMeansCancel: false, requiresProjectionRefreshAfter: true, openCardMode: 'patch', settleCardMode: 'snapshot', includeSummaryContent: true },
  retry: { ownership: 'engine-frames', maxEngineAttempts: 5, supportsCancelRetry: false, retryableStopReasons: ['error'], emitsRetryFrames: true, noticeMode: 'first-per-chain', settleOpenOnTurnEnd: true, defaultMaxAttempts: 11, requireActiveOnEnd: true, emitsCancelOnAbort: true },
  // supportsBackNavigation 是 K6 的「step-back 信号受理」闸门，不是 UI 能力位：
  // opencode Form 的多问流由本端逐问控制器支持回上一题（`__back__`），故必须为
  // true；否则 K6 忽略 step-back，旧卡仍是 pending，重开拿不到 reopened=true。
  // 回合终态（含取消/错误）由 pipeline/K6 统一结清，故 settleOpenOnTurnEnd=true。
  question: { authority: 'tool-lifecycle', flow: 'multi-step-form', settleOpenOnTurnEnd: true, supportsBackNavigation: true, defaultSkipOptionId: 'skip', emitResolvedOnSettleOpen: true, clearFlowsOnSettleOpen: true },
  subagentCard: { cardMode: 'patch', closeDebounceMs: 0, splitCardsSupported: false, emitCancelOnInterrupt: true },
  steer: { ackMode: 'confirmable', turnTopology: 'turn-splitting', cancelSupported: true, boundarySignalKind: 'protocol-ack', handoffTimeoutMs: 4_000 },
});

export const OPENCODE_PLUGIN: MainEnginePlugin<'opencode'> = {
  id: 'opencode',
  tier: ENGINE_TIER.opencode,
  capability: ENGINE_CAPABILITIES.opencode,
  certification: ENGINE_CERTIFIED_VERSIONS.opencode,
  protocolProfile: DEFAULT_OPENCODE_FALLBACK_PROFILE,
  runtimePolicy: { processModel: 'shared-host', idleTtlMs: 10 * 60_000, restartCost: 1 },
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
    const {
      meta,
      settings,
      sink,
      hosts,
      adapterEpoch = 0,
      resolveLiveMcpAccess,
      effectiveResumeSessionId,
      quietResumeFallback,
      extraRoots,
      builtinMcp,
      runtimeWire,
      readOnly,
    } = ctx;
    const [{ createOpencodeRuntimeTap }, { OpencodeAdapter }] = await Promise.all([
      import('../runtimeWire/opencodeTap'),
      import('../opencode/OpencodeAdapter'),
    ]);
    const hasSharedMcp = Boolean(hosts.sharedMcpRouter && hosts.builtinMcpGateway && resolveLiveMcpAccess);
    if (!readOnly) {
      if (hasSharedMcp) builtinMcp.prewarm();
      else builtinMcp.logDegraded('opencode');
    }
    return new OpencodeAdapter(
      {
        cwd: meta.cwd,
        modelId: meta.modelId,
        permissionMode: meta.permissionMode,
        planMode: meta.planMode,
        resumeSessionId: effectiveResumeSessionId,
        quietResumeFallback,
        unattended: sessionPolicyFor(meta).unattended,
        readOnly,
        ...(runtimeWire ? createOpencodeRuntimeTap(runtimeWire) : {}),
        turnTimeoutMin: settings.engineTurnTimeoutMin,
        extraDirs: extraRoots,
        subagentConfig: buildOpencodeGlobalSubagentConfig(settings),
        ...(hasSharedMcp
          ? {
              mcpSession: {
                cyberslotsSessionId: meta.id,
                adapterEpoch,
                router: hosts.sharedMcpRouter!,
                resolveAccess: resolveLiveMcpAccess!,
                hostMcpInventory: () => hosts.opencodeHost.mcpInventory(),
              },
            }
          : {}),
        protocolProfile: resolveProtocolProfile(OPENCODE_PLUGIN.protocolProfile),
      },
      hosts.opencodeHost,
      hosts.opencodeHub,
      sink,
    );
  },
};
