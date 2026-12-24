import { ENGINE_CAPABILITIES, ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { dshNativeCodec } from '../codec/dshCodec';
import { readDshCompaction } from '../compactionReaders';
import { buildDshTranscript } from '../dsh/dshTranscript';
import { dshResolveInput, resolveDshCliForUpdate } from '../dsh/resolveDsh';
import { defineProtocolProfile, resolveProtocolProfile, type ProtocolProfile } from '../ir';
import { catalogEntryBySlug } from '../modelContextWindow';
import { DSH_TRANSCRIPT_MAX_MESSAGES, DSH_TRANSCRIPT_TAIL_ENTRIES } from '../session/sessionTypes';
import { defaultCwdResumeBlocked } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

/**
 * DSH 协议 profile 的唯一真源。适配器的构造兜底（`DshAdapter` 的
 * `DEFAULT_DSH_FALLBACK_PROFILE`）与本插件共用同一份定义 —— 两处各写一份会在
 * 演进时悄悄分叉（适配器直跑测试与真实插件路径拿到不同内核参数）。
 */
export const DEFAULT_DSH_FALLBACK_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: { background: 'authoritative', turnSettlement: 'authoritative', usage: 'authoritative', compaction: 'authoritative', retry: 'authoritative', question: 'authoritative', subagentCard: 'authoritative', steer: 'authoritative' },
  background: { keyed: true, pendingChannel: false, pendingTtlMs: 0, retiredMax: 64, underflowPolicy: 'ignore', survivableAcrossTurnKinds: ['subagent', 'workflow'], scenarioLifecycle: 'intra-or-spontaneous' },
  turnSettlement: { quietWindowMs: ENGINE_TURN_SETTLE_QUIET_MS.dsh, supportsSpontaneousTurns: true, spontaneousStopReason: 'background', continuationFlagMode: 'spontaneous', supportsNoOpReplayGuard: true },
  usage: { accountingSource: 'step-snapshot', rawInputIncludesCache: false, foldSubagentIntoParent: true, allowApproxFallback: false, contextResetOnCompaction: true, timing: { main: 'none', subagent: 'none' } },
  compaction: { mode: 'slash-execute', autoTriggersSpontaneousTurn: false, noopMeansCancel: true, requiresProjectionRefreshAfter: true, autoCardDedupMax: 16, openCardMode: 'patch', settleCardMode: 'snapshot' },
  retry: { ownership: 'engine-frames', maxEngineAttempts: 3, supportsCancelRetry: false, retryableStopReasons: ['error'], emitsRetryFrames: false, noticeMode: 'first-per-chain', settleOpenOnTurnEnd: false },
  // supportsBackNavigation 是 K6 的「step-back 信号受理」闸门，不是 UI 能力位：
  // DSH 的逐问流控制器支持 __back__（多问流回上一题），故必须为 true；否则
  // K6 忽略 step-back，旧卡仍是 pending，重开时拿不到 reopened=true。
  question: { authority: 'tool-lifecycle', flow: 'multi-step-form', settleOpenOnTurnEnd: true, supportsBackNavigation: true, defaultSkipOptionId: 'skip', emitResolvedOnSettleOpen: true, clearFlowsOnSettleOpen: true },
  subagentCard: { cardMode: 'snapshot', closeDebounceMs: 0, splitCardsSupported: false },
  steer: { ackMode: 'confirmable', turnTopology: 'in-turn', cancelSupported: true, boundarySignalKind: 'protocol-ack', handoffTimeoutMs: 4_000 },
  versionGates: { protocolCompatible: true, nativeHandoverAvailable: true },
  versionOverrides: [
    { range: '<0.1.3-alpha.1', patch: { versionGates: { protocolCompatible: false, nativeHandoverAvailable: false } } },
    { range: '>=0.1.3-alpha.1 <0.1.5-alpha.1', patch: { versionGates: { protocolCompatible: true, nativeHandoverAvailable: false } } },
  ],
});

export const DSH_PLUGIN: MainEnginePlugin<'dsh'> = {
  id: 'dsh',
  tier: ENGINE_TIER.dsh,
  capability: ENGINE_CAPABILITIES.dsh,
  certification: ENGINE_CERTIFIED_VERSIONS.dsh,
  protocolProfile: DEFAULT_DSH_FALLBACK_PROFILE,
  runtimePolicy: { processModel: 'shared-host', idleTtlMs: 10 * 60_000, restartCost: 2 },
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
    const built = buildDshTranscript(snap.events, {
      parentSessionId: parentEngineId,
      truncated: snap.hasMore,
    });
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
    const {
      meta,
      settings,
      userDataDir,
      sink,
      hosts,
      adapterEpoch = 0,
      resolveLiveMcpAccess,
      effectiveResumeSessionId,
      quietResumeFallback,
      builtinMcp,
      readOnly,
    } = ctx;
    const { DshAdapter } = await import('../dsh/DshAdapter');
    const hasSharedMcp = Boolean(hosts.sharedMcpRouter && hosts.builtinMcpGateway && resolveLiveMcpAccess);
    if (!readOnly) {
      if (hasSharedMcp) builtinMcp.prewarm();
      else builtinMcp.logDegraded('dsh');
    }
    await hosts.dshHost.ensure(dshResolveInput(settings, userDataDir));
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
      readOnly,
      turnTimeoutMin: settings.engineTurnTimeoutMin,
      ...(hasSharedMcp
        ? {
            mcpSession: {
              cyberslotsSessionId: meta.id,
              adapterEpoch,
              router: hosts.sharedMcpRouter!,
              gateway: hosts.builtinMcpGateway!,
              resolveAccess: resolveLiveMcpAccess!,
              isBridgeReady: () => hosts.dshHost.isMcpBridgeReady(),
            },
          }
        : {}),
      protocolProfile: resolveProtocolProfile(DSH_PLUGIN.protocolProfile),
    }, hosts.dshHost, sink, hosts.dshCatalog);
  },
};
