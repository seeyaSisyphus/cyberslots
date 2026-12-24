import { ENGINE_CAPABILITIES, ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { claudeTrusted, claudeTrustWrite } from '../../trust/trustDrivers';
import { probeClaudeSkillProposals } from '../claude/claudeSkillProposalProbe';
import { resolveClaudeCli } from '../claude/resolveClaude';
import { claudeNativeCodec } from '../codec/claudeCodec';
import { findClaudeTranscript, forkClaudeTranscript, readClaudeCompaction } from '../compactionReaders';
import { defineProtocolProfile, resolveProtocolProfile, type ProtocolProfile } from '../ir';
import { mergeSystemPrompt } from '../systemPromptSeed';
import { defaultCwdResumeBlocked } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

/** Claude 协议面单一真源：适配器缺省档直接复用本常量（禁止在适配器内再抄一份）。 */
export const CLAUDE_PROTOCOL_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: { background: 'authoritative', turnSettlement: 'authoritative', usage: 'authoritative', compaction: 'authoritative', retry: 'authoritative', question: 'authoritative', subagentCard: 'authoritative', steer: 'authoritative' },
  background: { keyed: true, pendingChannel: true, pendingTtlMs: 30_000, retiredMax: 64, underflowPolicy: 'compensate', survivableAcrossTurnKinds: ['subagent', 'monitor', 'local_bash'], scenarioLifecycle: 'held-single-turn' },
  turnSettlement: { quietWindowMs: ENGINE_TURN_SETTLE_QUIET_MS.claude, supportsSpontaneousTurns: true, spontaneousStopReason: 'background', continuationFlagMode: 'held', supportsNoOpReplayGuard: true, settleOpenQuestionsOnTurnEnd: true },
  usage: { accountingSource: 'cumulative', rawInputIncludesCache: false, foldSubagentIntoParent: true, allowApproxFallback: true, contextResetOnCompaction: true, supportsNegativeResetDetection: true, timing: { main: 'none', subagent: 'none' } },
  compaction: { mode: 'prompt-command', autoTriggersSpontaneousTurn: false, noopMeansCancel: true, requiresProjectionRefreshAfter: false, openCardMode: 'snapshot', settleCardMode: 'patch', reuseCardWithinTurn: true },
  retry: { ownership: 'hybrid', maxEngineAttempts: 3, supportsCancelRetry: false, retryableStopReasons: ['error'], emitsRetryFrames: false, noticeMode: 'threshold', noticeThreshold: 3, settleOpenOnTurnEnd: false },
  question: { authority: 'tool-lifecycle', flow: 'multi-step-form', settleOpenOnTurnEnd: true, supportsBackNavigation: true, defaultSkipOptionId: 'skip', emitResolvedOnSettleOpen: true, clearFlowsOnSettleOpen: true },
  subagentCard: { cardMode: 'patch', closeDebounceMs: 500, splitCardsSupported: false, emitCancelOnInterrupt: true },
  steer: { ackMode: 'confirmable', turnTopology: 'hybrid', cancelSupported: true, boundarySignalKind: 'protocol-ack', handoffTimeoutMs: 4_000 },
  versionGates: { goalCommand: true, forwardSubagentText: true, subagentModelOverridesAll: true },
  versionOverrides: [
    { range: '<2.1.0', patch: { versionGates: { goalCommand: false } } },
    { range: '<2.1.220', patch: { versionGates: { forwardSubagentText: false } } },
    { range: '>=2.1.251', patch: { versionGates: { subagentModelOverridesAll: false } } },
  ],
});

export const CLAUDE_PLUGIN: MainEnginePlugin<'claude'> = {
  id: 'claude',
  tier: ENGINE_TIER.claude,
  capability: ENGINE_CAPABILITIES.claude,
  certification: ENGINE_CERTIFIED_VERSIONS.claude,
  protocolProfile: CLAUDE_PROTOCOL_PROFILE,
  runtimePolicy: { processModel: 'per-session', idleTtlMs: 10 * 60_000, restartCost: 1 },
  supportsAgentPreset: false,
  hasNativeAccountRecovery: false,
  tagsUsageRepairedOnWrite: true,
  supportsModelNotFoundHeal: false,
  stripsImplausibleContextUsed: false,
  supportsHostSubagentTranscript: false,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  isMissingResumeTarget: (engineSessionId) => !findClaudeTranscript(engineSessionId),
  nativeCodec: claudeNativeCodec,
  cliSpec: {
    npmPackage: '@anthropic-ai/claude-code',
    resolve: (settings) => resolveClaudeCli([], settings.claudeCliPath),
    selfUpdater: {
      updateArgs: ['update'],
      upToDatePattern: /(?:already|is)\s+up to date/i,
      manualPattern: /please upgrade manually|update manually|updates are disabled/i,
    },
  },
  trustDriver: {
    read: (_d, cwd) => claudeTrusted(cwd),
    write: async (_d, cwd) => {
      await claudeTrustWrite(cwd);
      return true;
    },
  },
  compactionReader: (sid, cwd) => readClaudeCompaction(sid, cwd),
  probeSkillProposals: (settings, force) =>
    probeClaudeSkillProposals(settings.claudeCliPath, Boolean(force), settings.engineDefaults?.claude?.modelId),
  fileForkHandler: (meta, sid, targetCwd) => {
    const copied = forkClaudeTranscript(sid, targetCwd !== meta.cwd ? targetCwd : undefined);
    return copied
      ? { parentOverflowing: false, engineSessionId: copied, claudeForkKind: 'file', ompForkFile: false }
      : { parentOverflowing: false, forkPendingFromId: sid, claudeForkKind: 'lazy', ompForkFile: false };
  },
  createAdapter: async (ctx) => {
    const { meta, settings, userDataDir, sink, resumeSessionId, quietResumeFallback, extraRoots, builtinMcp, mcpEntries, runtimeWire, subagentDefs, readOnly } = ctx;
    const [{ spawn }, { mergeClaudeMcpConfigs }, { mcpInjectedToolHint }, { createRuntimeRecordingProcess }, { ClaudeAdapter }] =
      await Promise.all([
        import('node:child_process'),
        import('../builtinMcp'),
        import('../mcpToolHints'),
        import('../runtimeWire/processTap'),
        import('../claude/ClaudeAdapter'),
      ]);
    const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
    const toolHint = readOnly ? '' : mcpInjectedToolHint(builtinMcp.hintFlags);
    const claudeMcp = readOnly
      ? { path: undefined, serverNames: undefined }
      : mergeClaudeMcpConfigs({
          sessionId: meta.id,
          providers: builtinMcp.active,
          mcpEntries,
          legacyPath: settings.claudeMcpConfig || undefined,
          userDataDir,
        });
    if (!readOnly) builtinMcp.prewarm();
    return new ClaudeAdapter({
      ...(runtimeWire ? { createProcess: createRuntimeRecordingProcess(spawn, runtimeWire) } : {}),
      cwd: meta.cwd,
      modelId: meta.modelId,
      effort: meta.effort,
      permissionMode: meta.permissionMode,
      planMode: meta.planMode,
      resumeSessionId,
      quietResumeFallback,
      extraDirs: extraRoots,
      unattended: sessionPolicyFor(meta).unattended,
      readOnly,
      subagentRoles: readOnly ? [] : subagentDefs,
      builtinAgentSwitches: settings.builtinAgentSwitches,
      builtinAgentTakeovers: settings.builtinAgentTakeovers,
      skillProposals: !readOnly && settings.claudeSkillProposals === true,
      forkFromSessionId: meta.forkPendingFromId,
      mcpConfigPath: claudeMcp.path,
      mcpServerNames: claudeMcp.serverNames,
      systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
      cliEntry: settings.claudeCliPath || undefined,
      turnTimeoutMin: settings.engineTurnTimeoutMin,
      protocolProfile: resolveProtocolProfile(CLAUDE_PLUGIN.protocolProfile),
    }, sink);
  },
};
