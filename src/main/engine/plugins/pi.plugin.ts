import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { ENGINE_CAPABILITIES, ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { piNativeCodec } from '../codec/piCodec';
import { readPiCompaction } from '../compactionReaders';
import {
  createAuthoritativeKernelModes,
  defineProtocolProfile,
  resolveProtocolProfile,
  type ProtocolProfile,
} from '../ir';
import { piEffortsForModel } from '../pi/piCatalog';
import { piCatalogSnapshotFromProbe, warmPiCatalog } from '../pi/piCatalogProbe';
import { PI_NPM_PACKAGE, piSessionsDir, resolvePiCli, resolvePiCliAsync } from '../pi/resolvePi';
import { mergeSystemPrompt } from '../systemPromptSeed';
import { defaultCwdResumeBlocked } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

/**
 * Pi 协议档单源（插件与适配器共用）。
 *
 * 适配器必须引用本常量，禁止再内联第二份 fallback —— 两份档位漂移会让
 * `plugins`/`PiAdapter` 的 K6 行为分叉（契约 521）。
 *
 * `supportsBackNavigation: false` 是**真实能力**：Pi 的扩展 UI 是独立单对话框
 * （每个 `extension_ui_request` 一问一答），没有多问流，也没有「上一题」导航。
 */
export const DEFAULT_PI_FALLBACK_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: createAuthoritativeKernelModes(),
  background: { keyed: false, pendingChannel: false, pendingTtlMs: 0, retiredMax: 64, underflowPolicy: 'ignore', survivableAcrossTurnKinds: [], scenarioLifecycle: 'unsupported' },
  turnSettlement: { quietWindowMs: ENGINE_TURN_SETTLE_QUIET_MS.pi, supportsSpontaneousTurns: true, spontaneousStopReason: 'background', continuationFlagMode: 'spontaneous', supportsNoOpReplayGuard: false, spontaneousShowStats: false, keepDurationKey: true, keepUsageKey: true },
  usage: { accountingSource: 'delta', rawInputIncludesCache: false, foldSubagentIntoParent: false, allowApproxFallback: false, contextResetOnCompaction: true, timing: { main: 'per-call', subagent: 'none' } },
  compaction: { mode: 'control-rpc', autoTriggersSpontaneousTurn: false, noopMeansCancel: true, requiresProjectionRefreshAfter: false, emitsCard: false },
  retry: { ownership: 'engine-frames', maxEngineAttempts: 3, supportsCancelRetry: true, retryableStopReasons: ['error'], emitsRetryFrames: true, noticeMode: 'none', settleOpenOnTurnEnd: false, defaultMaxAttempts: 3, requireActiveOnEnd: false, emitsCancelOnAbort: false },
  question: { authority: 'tool-lifecycle', flow: 'single-request', settleOpenOnTurnEnd: true, supportsBackNavigation: false, defaultSkipOptionId: null, emitResolvedOnSettleOpen: true, clearFlowsOnSettleOpen: true },
  subagentCard: { cardMode: 'snapshot', closeDebounceMs: 0, splitCardsSupported: false, supportsCards: false },
  steer: { ackMode: 'boundary-emulated', turnTopology: 'in-turn', cancelSupported: false, boundarySignalKind: 'step-boundary', handoffTimeoutMs: 4_000 },
});

export const PI_PLUGIN: MainEnginePlugin<'pi'> = {
  id: 'pi',
  tier: ENGINE_TIER.pi,
  capability: ENGINE_CAPABILITIES.pi,
  certification: ENGINE_CERTIFIED_VERSIONS.pi,
  protocolProfile: DEFAULT_PI_FALLBACK_PROFILE,
  runtimePolicy: { processModel: 'per-session', idleTtlMs: 10 * 60_000, restartCost: 2 },
  supportsAgentPreset: false,
  catalogProvider: {
    mode: 'cli-probe',
    fetchSnapshot: async ({ settings, force }) => {
      const result = await warmPiCatalog({ explicitPath: settings.piCliPath, force: Boolean(force) });
      return piCatalogSnapshotFromProbe(result);
    },
  },
  hasNativeAccountRecovery: false,
  tagsUsageRepairedOnWrite: false,
  supportsModelNotFoundHeal: false,
  stripsImplausibleContextUsed: false,
  supportsHostSubagentTranscript: false,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  isMissingResumeTarget: (engineSessionId) => !engineSessionId.trim() || !existsSync(engineSessionId),
  nativeCodec: piNativeCodec,
  compactionReader: (sid) => readPiCompaction(sid),
  effortsFor: (modelId) => piEffortsForModel(modelId),
  cliSpec: {
    npmPackage: PI_NPM_PACKAGE,
    resolve: (settings) => resolvePiCli([], settings.piCliPath),
    resolveAsync: (settings) => resolvePiCliAsync([], settings.piCliPath),
    selfUpdater: {
      updateArgs: ['update', 'self'],
      upToDatePattern: /already\s+up to date|is\s+up to date/i,
      manualPattern: /cannot self-update|update manually|please upgrade manually/i,
    },
  },
  createAdapter: async (ctx) => {
    const { meta, settings, userDataDir, sink, effectiveResumeSessionId, quietResumeFallback, builtinMcp, mcpEntries, runtimeWire, readOnly } = ctx;
    const [{ projectPiMcpServers }, { mcpInjectedToolHint }, { createPiRuntimeTap }, { PiAdapter }] = await Promise.all([
      import('../builtinMcp'),
      import('../mcpToolHints'),
      import('../runtimeWire/piTap'),
      import('../pi/PiAdapter'),
    ]);
    const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
    const toolHint = readOnly ? '' : mcpInjectedToolHint(builtinMcp.hintFlags);
    const mcpServers = readOnly ? [] : projectPiMcpServers(meta.id, builtinMcp.acpMcpServers, mcpEntries);
    if (!readOnly) builtinMcp.prewarm();
    return new PiAdapter(
      {
        cwd: meta.cwd,
        modelId: meta.modelId,
        permissionMode: meta.permissionMode,
        planMode: meta.planMode,
        resumeSessionId: effectiveResumeSessionId,
        forkFromSessionPath: effectiveResumeSessionId ? undefined : meta.forkPendingFromId,
        quietResumeFallback,
        systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
        sessionDir: piSessionsDir(userDataDir),
        cliPath: settings.piCliPath || undefined,
        extensionDir: join(userDataDir, 'pi-extensions'),
        mcpServers: mcpServers.length ? mcpServers : undefined,
        unattended: sessionPolicyFor(meta).unattended,
        readOnly,
        turnTimeoutMin: settings.engineTurnTimeoutMin,
        protocolProfile: resolveProtocolProfile(PI_PLUGIN.protocolProfile),
        ...(runtimeWire ? { createChannel: createPiRuntimeTap(runtimeWire) } : {}),
      },
      sink,
    );
  },
};
