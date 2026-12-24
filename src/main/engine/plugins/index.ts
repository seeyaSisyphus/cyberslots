/**
 * 主进程引擎插件统一索引（MainEnginePlugin 的唯一编译期穷举汇流点）。
 */

import type { AntigravityCatalogSnapshot, ClaudeSkillProposalsProbeResult, PiCatalogSnapshot } from '@shared/ipc';
import type { AppSettings, EngineId, OmpCatalog } from '@shared/types';
import { ANTIGRAVITY_PLUGIN } from './antigravity.plugin';
import { CLAUDE_PLUGIN } from './claude.plugin';
import { CODEX_PLUGIN } from './codex.plugin';
import { DSH_PLUGIN } from './dsh.plugin';
import { KIMI_PLUGIN } from './kimi.plugin';
import { OMP_PLUGIN } from './omp.plugin';
import { OPENCODE_PLUGIN } from './opencode.plugin';
import { PI_PLUGIN } from './pi.plugin';
import { resolveProtocolProfile, type ResolvedProtocolProfile } from '../ir';
import type {
  EngineAccountPoolHandle,
  EngineCatalogFetchContext,
  EngineWarmupPort,
  MainEnginePlugin,
} from './types';
export type {
  CliSelfUpdater,
  DshCatalogHostPort,
  EffortProviderHosts,
  EffortView,
  EngineAccountPoolHandle,
  EngineAccountPoolPort,
  EngineAdapterBuildContext,
  EngineCatalogFetchContext,
  EngineCatalogPort,
  EngineCliSpec,
  EngineDescriptor,
  EngineEffortProvider,
  EngineHostRefs,
  EngineRuntimePolicy,
  EngineSharedHostLifecyclePort,
  EngineTrustDriver,
  EngineWarmupPort,
  FileForkHandler,
  FileLevelForkResult,
  KimiTrustBridgeLike,
  MainEnginePlugin,
  NativeCompactionExtract,
  NativeCompactionReader,
  OpencodeCatalogHostPort,
  ResolvedCliSpec,
  TrustDriverDeps,
} from './types';

export const ENGINE_PLUGINS: Readonly<Record<EngineId, MainEnginePlugin>> = {
  kimi: KIMI_PLUGIN,
  codex: CODEX_PLUGIN,
  opencode: OPENCODE_PLUGIN,
  omp: OMP_PLUGIN,
  antigravity: ANTIGRAVITY_PLUGIN,
  claude: CLAUDE_PLUGIN,
  dsh: DSH_PLUGIN,
  pi: PI_PLUGIN,
};

export function enginePlugin(engine: EngineId | string | undefined): MainEnginePlugin | undefined {
  if (!engine || !Object.hasOwn(ENGINE_PLUGINS, engine)) return undefined;
  return ENGINE_PLUGINS[engine as EngineId];
}

export function resolvePluginProtocolProfile(
  engine: EngineId | string | undefined,
  engineVersion?: string,
): ResolvedProtocolProfile | undefined {
  const plugin = enginePlugin(engine);
  return plugin ? resolveProtocolProfile(plugin.protocolProfile, engineVersion) : undefined;
}

export function fetchPluginCatalogSnapshot(
  engine: 'omp',
  ctx: EngineCatalogFetchContext,
): Promise<OmpCatalog>;
export function fetchPluginCatalogSnapshot(
  engine: 'pi',
  ctx: EngineCatalogFetchContext,
): Promise<PiCatalogSnapshot>;
export function fetchPluginCatalogSnapshot(
  engine: 'antigravity',
  ctx: EngineCatalogFetchContext,
): Promise<AntigravityCatalogSnapshot>;
export function fetchPluginCatalogSnapshot(
  engine: EngineId,
  ctx: EngineCatalogFetchContext,
): Promise<unknown>;
export function fetchPluginCatalogSnapshot(
  engine: EngineId,
  ctx: EngineCatalogFetchContext,
): Promise<unknown> {
  const fetchSnapshot = ENGINE_PLUGINS[engine].catalogProvider?.fetchSnapshot;
  if (!fetchSnapshot) {
    throw new Error(`Engine plugin "${engine}" does not expose catalogProvider.fetchSnapshot`);
  }
  return fetchSnapshot(ctx);
}

export function openPluginAccountPool(
  engine: EngineId,
  opts: { rootDir: string; cliPath?: string },
): EngineAccountPoolHandle {
  const openPool = ENGINE_PLUGINS[engine].accountPoolProvider?.openPool;
  if (!openPool) {
    throw new Error(`Engine plugin "${engine}" does not expose accountPoolProvider.openPool`);
  }
  return openPool(opts);
}

export function getPluginWarmupService(engine: EngineId): EngineWarmupPort | undefined {
  return ENGINE_PLUGINS[engine].accountPoolProvider?.getWarmupService?.();
}

/** 销毁所有引擎插件持有的温备进程池（应用退出由 SessionManager 经插件门面调用，守 D10 依赖边界）。 */
export async function disposePluginStandbyPools(): Promise<void> {
  await Promise.allSettled(
    Object.values(ENGINE_PLUGINS).map((plugin) => plugin.disposeStandbyPool?.()),
  );
}

/** 作废指定账号槽在所有引擎插件中的温备进程。 */
export async function invalidatePluginStandbySlot(
  slot: import('@shared/antigravity').AntigravityAccountSlotId,
): Promise<void> {
  await Promise.allSettled(
    Object.values(ENGINE_PLUGINS).map((plugin) => plugin.invalidateStandbySlot?.(slot)),
  );
}

export function probePluginSkillProposals(
  engine: EngineId,
  settings: AppSettings,
  force?: boolean,
): Promise<ClaudeSkillProposalsProbeResult> {
  const probe = ENGINE_PLUGINS[engine].probeSkillProposals;
  if (!probe) {
    throw new Error(`Engine plugin "${engine}" does not expose probeSkillProposals`);
  }
  return probe(settings, force);
}
