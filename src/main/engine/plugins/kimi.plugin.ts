import { ENGINE_CAPABILITIES } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { resolveKimiCli } from '../kimi/resolveKimi';
import { buildKimiSecondaryModelConfig, defaultCwdResumeBlocked } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

export const KIMI_PLUGIN: MainEnginePlugin<'kimi'> = {
  id: 'kimi',
  tier: ENGINE_TIER.kimi,
  capability: ENGINE_CAPABILITIES.kimi,
  certification: ENGINE_CERTIFIED_VERSIONS.kimi,
  supportsAgentPreset: false,
  hasNativeAccountRecovery: false,
  tagsUsageRepairedOnWrite: false,
  supportsModelNotFoundHeal: false,
  stripsImplausibleContextUsed: false,
  supportsHostSubagentTranscript: false,
  isResumeBlockedByCwd: defaultCwdResumeBlocked,
  cliSpec: {
    npmPackage: '@moonshot-ai/kimi-code',
    resolve: () => resolveKimiCli([]),
    selfUpdater: {
      updateArgs: ['upgrade', '--yes'],
      upToDatePattern: /already up to date/i,
      manualPattern: /to update manually|manually, run/i,
    },
  },
  trustDriver: {
    read: (d, cwd) => d.kimiBridge?.check(cwd) ?? Promise.resolve(undefined),
    write: async (d, cwd) => {
      if (!d.kimiBridge) return false;
      await d.kimiBridge.confirm(cwd);
      return true;
    },
  },
  isSharedHostRunning: ({ kapHost }) => kapHost.running,
  stopSharedHostForUpdate: async ({ kapHost }) => {
    kapHost.stop();
  },
  sharedSubagentRefreshKind: 'kimi',
  externalEngineRunning: ({ kapHost }) => Boolean(kapHost.adoptedExternal),
  stopSharedHostSync: ({ kapHost }) => {
    kapHost.stop();
  },
  restartSharedHostForSubagents: ({ kapHost }) => {
    if (kapHost.adoptedExternal) return 'external-adopted';
    kapHost.stop();
    return 'restarted';
  },
  subagentApplyDegradedReason: (settings, { kapHost }) => {
    if (buildKimiSecondaryModelConfig(settings) !== undefined) {
      return kapHost.adoptedExternal === true ? 'external' : undefined;
    }
    return kapHost.hasResidualSecondary === true ? 'residual' : undefined;
  },
  attachConfigProviders: ({ kapHost }, getSettings, notifyApplyChange) => {
    kapHost.setSecondaryModelProvider(() => buildKimiSecondaryModelConfig(getSettings()));
    if (typeof kapHost.onServerOwnershipChange === 'function') {
      kapHost.onServerOwnershipChange(notifyApplyChange);
    }
  },
  createAdapter: async (ctx) => {
    const { meta, settings, sink, hosts, resumeSessionId, quietResumeFallback, builtinMcp, mcpEntries, runtimeWire } = ctx;
    const [{ logRegistryMcpDegraded }, { createKimiRuntimeTap }, { KimiKapAdapter }] = await Promise.all([
      import('../builtinMcp'),
      import('../runtimeWire/kimiTap'),
      import('../kimi/KimiKapAdapter'),
    ]);
    const kimiOpts = {
      cwd: meta.cwd,
      modelId: meta.modelId,
      permissionMode: meta.permissionMode,
      planMode: meta.planMode,
      resumeSessionId,
      towerRetainFromSessionId: meta.towerRetainFromEngineSessionId,
      quietResumeFallback,
      unattended: sessionPolicyFor(meta).unattended,
      turnTimeoutMin: settings.engineTurnTimeoutMin,
    };
    await hosts.kapHost.ensure();
    builtinMcp.logDegraded('kimi');
    logRegistryMcpDegraded('kimi', mcpEntries);
    return new KimiKapAdapter(
      {
        ...kimiOpts,
        host: hosts.kapHost,
        ...(runtimeWire ? createKimiRuntimeTap(runtimeWire) : {}),
      },
      sink,
    );
  },
};
