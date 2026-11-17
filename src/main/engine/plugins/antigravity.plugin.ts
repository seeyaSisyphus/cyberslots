import { join } from 'node:path';

import { ENGINE_CAPABILITIES } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { antigravityEffortViewForModel } from '../antigravity/antigravityCatalog';
import { reconcileAntigravityToolHistory } from '../antigravity/antigravityAcp';
import { resolveAntigravityCli } from '../antigravity/resolveAntigravity';
import { mergeSystemPrompt } from '../systemPromptSeed';
import { defaultCwdResumeBlocked, registryAcpServers } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

export const ANTIGRAVITY_PLUGIN: MainEnginePlugin<'antigravity'> = {
  id: 'antigravity',
  tier: ENGINE_TIER.antigravity,
  capability: ENGINE_CAPABILITIES.antigravity,
  certification: ENGINE_CERTIFIED_VERSIONS.antigravity,
  supportsAgentPreset: false,
  hasNativeAccountRecovery: true,
  tagsUsageRepairedOnWrite: false,
  supportsModelNotFoundHeal: false,
  stripsImplausibleContextUsed: false,
  supportsHostSubagentTranscript: false,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  effortsFor: (modelId, hosts) => antigravityEffortViewForModel(modelId, hosts.antigravityCatalogKey),
  cliSpec: {
    resolve: (settings) => resolveAntigravityCli([], settings.antigravityCliPath),
    selfUpdater: {
      updateArgs: ['update'],
      upToDatePattern: /already on the latest version|(?:already|is)\s+up to date|no updates available/i,
      manualPattern: /update manually|please upgrade manually|download interrupted/i,
    },
  },
  reconcileToolHistory: (messages, sessionId) => reconcileAntigravityToolHistory(messages, sessionId),
  createAdapter: async (ctx) => {
    const { meta, settings, userDataDir, sink, effectiveResumeSessionId, quietResumeFallback, extraRoots, builtinMcp, mcpEntries, runtimeWire } = ctx;
    const [
      { mcpInjectedToolHint },
      { resolveAntigravitySessionAccount },
      { createAntigravityRuntimeTap },
      { AntigravityAdapter },
      { createAntigravityAcpProcess },
    ] = await Promise.all([
      import('../mcpToolHints'),
      import('../../providers/antigravity/accountPool'),
      import('../runtimeWire/antigravityTap'),
      import('../antigravity/AntigravityAdapter'),
      import('../antigravity/AntigravityAcpProcess'),
    ]);
    const engineSysPrompt = settings.engineDefaults?.[meta.engine]?.systemPrompt;
    const cliPath = settings.antigravityCliPath || undefined;
    const requestedSlot = meta.antigravityAccountSlot;
    const { account, quota } = resolveAntigravitySessionAccount({
      rootDir: join(userDataDir, 'antigravity'),
      cliPath,
      slot: requestedSlot,
      modelId: meta.modelId,
    });
    const rehomed = requestedSlot !== undefined && account.slot !== requestedSlot;
    meta.antigravityAccountSlot = account.slot;
    const antigravityMcpServers = [...builtinMcp.acpMcpServers, ...registryAcpServers(mcpEntries, 'antigravity')];
    const toolHint = mcpInjectedToolHint(builtinMcp.hintFlags);
    builtinMcp.prewarm();
    return new AntigravityAdapter({
      cwd: meta.cwd,
      modelId: meta.modelId,
      effort: meta.effort,
      permissionMode: meta.permissionMode,
      planMode: meta.planMode,
      resumeSessionId: rehomed ? undefined : effectiveResumeSessionId,
      quietResumeFallback,
      extraDirs: extraRoots,
      mcpServers: antigravityMcpServers.length ? antigravityMcpServers : undefined,
      systemPrompt: mergeSystemPrompt(engineSysPrompt, toolHint),
      contextWindow: meta.contextWindow,
      unattended: sessionPolicyFor(meta).unattended,
      turnTimeoutMin: settings.engineTurnTimeoutMin,
      cliPath,
      acpArgs: account.acpArgs,
      accountSlot: account.slot,
      credentialIsolated: account.credentialIsolated,
      quota,
      ...(account.env ? { env: account.env } : {}),
      ...(runtimeWire
        ? {
            createProcess: (processOptions: Parameters<typeof createAntigravityAcpProcess>[0]) =>
              createAntigravityAcpProcess({
                ...processOptions,
                tap: createAntigravityRuntimeTap(runtimeWire),
              }),
          }
        : {}),
    }, sink);
  },
};
