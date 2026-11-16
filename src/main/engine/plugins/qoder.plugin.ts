import { ENGINE_CAPABILITIES } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { parseQoderUpdateCheck } from '../engineCliUpdateParsers';
import { qoderEffortsForModel } from '../qoder/qoderCatalog';
import { QODER_NPM_PACKAGE, resolveQoderCli } from '../qoder/resolveQoder';
import { defaultCwdResumeBlocked, registryAcpServers } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

export const QODER_PLUGIN: MainEnginePlugin<'qoder'> = {
  id: 'qoder',
  tier: ENGINE_TIER.qoder,
  capability: ENGINE_CAPABILITIES.qoder,
  certification: ENGINE_CERTIFIED_VERSIONS.qoder,
  supportsAgentPreset: false,
  hasNativeAccountRecovery: false,
  tagsUsageRepairedOnWrite: false,
  supportsModelNotFoundHeal: false,
  stripsImplausibleContextUsed: false,
  supportsHostSubagentTranscript: false,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  effortsFor: (modelId) => qoderEffortsForModel(modelId),
  cliSpec: {
    npmPackage: QODER_NPM_PACKAGE,
    resolve: (settings) => resolveQoderCli([], settings.qoderCliPath),
    selfUpdater: {
      updateArgs: ['update'],
      checkArgs: ['update', '--check'],
      parseCheck: (out) => parseQoderUpdateCheck(out),
      upToDatePattern: /already at the latest version|(?:already|is)\s+up to date/i,
      manualPattern: /update manually|please upgrade manually|auto-?upgrade is disabled/i,
    },
  },
  createAdapter: async (ctx) => {
    const { meta, settings, sink, effectiveResumeSessionId, quietResumeFallback, extraRoots, builtinMcp, mcpEntries, runtimeWire } = ctx;
    const [{ createQoderRuntimeTap }, { QoderAdapter }] = await Promise.all([
      import('../runtimeWire/qoderTap'),
      import('../qoder/QoderAdapter'),
    ]);
    const qoderMcpServers = [...builtinMcp.acpMcpServers, ...registryAcpServers(mcpEntries, 'qoder')];
    builtinMcp.prewarm();
    return new QoderAdapter({
      cwd: meta.cwd,
      modelId: meta.modelId,
      effort: meta.effort,
      permissionMode: meta.permissionMode,
      planMode: meta.planMode,
      resumeSessionId: effectiveResumeSessionId,
      forkFromSessionId: meta.forkPendingFromId,
      quietResumeFallback,
      extraDirs: extraRoots,
      mcpServers: qoderMcpServers.length ? qoderMcpServers : undefined,
      unattended: sessionPolicyFor(meta).unattended,
      turnTimeoutMin: settings.engineTurnTimeoutMin,
      cliPath: settings.qoderCliPath || undefined,
      ...(runtimeWire ? { createChannel: createQoderRuntimeTap(runtimeWire) } : {}),
    }, sink);
  },
};
