import { ENGINE_CAPABILITIES } from '@shared/engineCapabilities';
import { ENGINE_CERTIFIED_VERSIONS } from '@shared/engineCertification';
import { ENGINE_TIER } from '@shared/engineTiers';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { dshNativeCodec } from '../codec/dshCodec';
import { readDshCompaction } from '../compactionReaders';
import { buildDshTranscript } from '../dsh/dshTranscript';
import { resolveDshCliForUpdate } from '../dsh/resolveDsh';
import { catalogEntryBySlug } from '../modelContextWindow';
import { DSH_TRANSCRIPT_MAX_MESSAGES, DSH_TRANSCRIPT_TAIL_ENTRIES } from '../session/sessionTypes';
import { defaultCwdResumeBlocked } from './subagentHelpers';
import type { MainEnginePlugin } from './types';

export const DSH_PLUGIN: MainEnginePlugin<'dsh'> = {
  id: 'dsh',
  tier: ENGINE_TIER.dsh,
  capability: ENGINE_CAPABILITIES.dsh,
  certification: ENGINE_CERTIFIED_VERSIONS.dsh,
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
    }, hosts.dshHost, sink, hosts.dshCatalog);
  },
};
