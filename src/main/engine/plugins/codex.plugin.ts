import { ENGINE_CAPABILITIES, ENGINE_TURN_SETTLE_QUIET_MS } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { codexTrusted, codexTrustWrite } from '../../trust/trustDrivers';
import { codexNativeCodec } from '../codec/codexCodec';
import { resolveCodexCli } from '../codex/resolveCodex';
import { readCodexCompaction } from '../compactionReaders';
import { defineProtocolProfile, resolveProtocolProfile, type ProtocolProfile } from '../ir';
import { codexSubagentOverrideArgsForDir, defaultCwdResumeBlocked } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

/**
 * Codex 协议档单源（插件与适配器共用）。
 *
 * 适配器必须引用本常量，禁止再内联第二份 fallback —— 两份档位漂移会让
 * `plugins`/`CodexAdapter` 的 K6 行为分叉（契约 521）。
 */
export const DEFAULT_CODEX_FALLBACK_PROFILE: ProtocolProfile = defineProtocolProfile({
  kernels: { background: 'authoritative', turnSettlement: 'authoritative', usage: 'authoritative', compaction: 'authoritative', retry: 'authoritative', question: 'authoritative', subagentCard: 'authoritative', steer: 'authoritative' },
  background: { keyed: true, pendingChannel: false, pendingTtlMs: 0, retiredMax: 0, underflowPolicy: 'ignore', survivableAcrossTurnKinds: ['subagent'], scenarioLifecycle: 'subagent-intra-turn' },
  turnSettlement: { quietWindowMs: ENGINE_TURN_SETTLE_QUIET_MS.codex, supportsSpontaneousTurns: true, spontaneousStopReason: 'background', continuationFlagMode: 'spontaneous', supportsNoOpReplayGuard: true },
  usage: { accountingSource: 'delta', rawInputIncludesCache: true, foldSubagentIntoParent: true, allowApproxFallback: false, supportsNegativeResetDetection: true, timing: { main: 'wall-minus-busy', subagent: 'none' } },
  compaction: { mode: 'control-rpc', autoTriggersSpontaneousTurn: false, noopMeansCancel: false, requiresProjectionRefreshAfter: false, openCardMode: 'snapshot', settleCardMode: 'patch', requestPendingWindowMs: 120_000, enrichTitleOnTokenDrop: true },
  retry: { ownership: 'hybrid', maxEngineAttempts: 3, supportsCancelRetry: false, retryableStopReasons: ['error'], emitsRetryFrames: false, noticeMode: 'first-per-chain', settleOpenOnTurnEnd: false },
  // supportsBackNavigation 是 K6 的「step-back 信号受理」闸门，不是 UI 能力位：
  // codex request_user_input 的多问流由本端逐问控制器支持回上一题（`__back__`），
  // 故必须为 true；否则 K6 忽略 step-back，旧卡仍是 pending，重开拿不到 reopened=true。
  question: { authority: 'tool-lifecycle', flow: 'multi-step-form', settleOpenOnTurnEnd: true, supportsBackNavigation: true, defaultSkipOptionId: 'skip', emitResolvedOnSettleOpen: true, clearFlowsOnSettleOpen: true },
  subagentCard: { cardMode: 'patch', closeDebounceMs: 0, splitCardsSupported: false, defaultBackground: true },
  steer: { ackMode: 'confirmable', turnTopology: 'in-turn', cancelSupported: false, boundarySignalKind: 'protocol-ack', handoffTimeoutMs: 4_000 },
});

export const CODEX_PLUGIN: MainEnginePlugin<'codex'> = {
  id: 'codex',
  tier: ENGINE_TIER.codex,
  capability: ENGINE_CAPABILITIES.codex,
  certification: ENGINE_CERTIFIED_VERSIONS.codex,
  protocolProfile: DEFAULT_CODEX_FALLBACK_PROFILE,
  supportsAgentPreset: false,
  hasNativeAccountRecovery: false,
  tagsUsageRepairedOnWrite: false,
  supportsModelNotFoundHeal: false,
  usesRuntimeForkSource: true,
  stripsImplausibleContextUsed: false,
  supportsHostSubagentTranscript: false,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  nativeCodec: codexNativeCodec,
  cliSpec: {
    npmPackage: '@openai/codex',
    resolve: () => resolveCodexCli([]),
    selfUpdater: {
      updateArgs: ['update'],
      upToDatePattern: /(?:already|is)\s+up to date/i,
      manualPattern: /please upgrade manually|update manually/i,
    },
  },
  trustDriver: {
    read: (_d, cwd) => codexTrusted(cwd),
    write: async (_d, cwd) => {
      await codexTrustWrite(cwd);
      return true;
    },
  },
  compactionReader: (sid) => readCodexCompaction(sid),
  createAdapter: async (ctx) => {
    const {
      meta,
      settings,
      userDataDir,
      sink,
      resumeSessionId,
      quietResumeFallback,
      extraRoots,
      builtinMcp,
      mcpEntries,
      runtimeWire,
      subagentDefs,
    } = ctx;
    const [
      { spawn },
      { readCodexConfigAsync },
      { mcpInjectedToolHint },
      { codexDeveloperInstructionsArgs },
      { createRuntimeRecordingProcess },
      { CodexAdapter },
      { codexDirectCatalogArgs },
      { registryCodexArgsSafe },
    ] = await Promise.all([
      import('node:child_process'),
      import('../../config/engineConfigs'),
      import('../mcpToolHints'),
      import('../mcpToolHints'),
      import('../runtimeWire/processTap'),
      import('../codex/CodexAdapter'),
      import('../codex/directExposureCatalog'),
      import('../claude/claudeMcpConfig'),
    ]);
    const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
    let availableModels: string[] = [];
    const codexCfg = await readCodexConfigAsync();
    const catalog = codexCfg.catalogModels ?? [];
    if (catalog.length) availableModels = catalog.map((m) => m.slug);
    else if (codexCfg.model) availableModels = [codexCfg.model];
    if (codexCfg.model && !availableModels.includes(codexCfg.model)) availableModels.unshift(codexCfg.model);
    const catalogDefaultModel = catalog.find((m) => m.isDefault)?.slug;
    const configuredModelId = meta.modelId || codexCfg.model || catalogDefaultModel || '';
    const codexModelInputModalities = codexCfg.catalogModels?.find((m) => m.slug === configuredModelId)?.inputModalities;
    const toolHint = mcpInjectedToolHint(builtinMcp.hintFlags);
    const mcpOverrideArgs = [
      ...builtinMcp.codexConfigArgs,
      ...registryCodexArgsSafe(mcpEntries),
    ];
    builtinMcp.prewarm();
    return new CodexAdapter(
      {
        ...(runtimeWire ? { createProcess: createRuntimeRecordingProcess(spawn, runtimeWire) } : {}),
        cwd: meta.cwd,
        modelId: configuredModelId,
        permissionMode: meta.permissionMode,
        planMode: meta.planMode,
        resumeThreadId: resumeSessionId,
        quietResumeFallback,
        forkFromThreadId: resumeSessionId ? undefined : meta.forkPendingFromId,
        forkFromLastTurnId: resumeSessionId ? undefined : meta.forkPendingLastTurnId,
        unattended: sessionPolicyFor(meta).unattended,
        configOverrideArgs: [
          ...mcpOverrideArgs,
          ...(mcpOverrideArgs.length ? codexDirectCatalogArgs(codexCfg, userDataDir) : []),
          ...codexDeveloperInstructionsArgs(codexCfg, mergeSystemPromptSafe(engineSysPrompt, toolHint)),
          ...codexSubagentOverrideArgsForDir(subagentDefs, userDataDir),
        ],
        extraWritableRoots: extraRoots,
        availableModels,
        subagentRoleModels: Object.fromEntries(
          subagentDefs.filter((d) => d.model).map((d) => [d.slug, d.model as string]),
        ),
        modelInputModalities: codexModelInputModalities,
        turnTimeoutMin: settings.engineTurnTimeoutMin,
        protocolProfile: resolveProtocolProfile(CODEX_PLUGIN.protocolProfile),
      },
      sink,
    );
  },
};

function mergeSystemPromptSafe(userPrompt: string | undefined, toolHint: string): string {
  const parts = [userPrompt?.trim(), toolHint.trim()].filter(Boolean) as string[];
  return parts.length ? parts.join('\n\n') : '';
}
