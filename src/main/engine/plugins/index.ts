/**
 * 主进程引擎插件统一索引（MainEnginePlugin 的唯一编译期穷举汇流点）。
 */

import type { EngineId } from '@shared/types';
import { ANTIGRAVITY_PLUGIN } from './antigravity.plugin';
import { CLAUDE_PLUGIN } from './claude.plugin';
import { CODEX_PLUGIN } from './codex.plugin';
import { DSH_PLUGIN } from './dsh.plugin';
import { KIMI_PLUGIN } from './kimi.plugin';
import { OMP_PLUGIN } from './omp.plugin';
import { OPENCODE_PLUGIN } from './opencode.plugin';
import { PI_PLUGIN } from './pi.plugin';
import { resolveProtocolProfile, type ResolvedProtocolProfile } from '../ir';
import type { MainEnginePlugin } from './types';
export type {
  CliSelfUpdater,
  EffortProviderHosts,
  EffortView,
  EngineAccountPoolPort,
  EngineAdapterBuildContext,
  EngineCatalogPort,
  EngineCliSpec,
  EngineDescriptor,
  EngineEffortProvider,
  EngineHostRefs,
  EngineSharedHostLifecyclePort,
  EngineTrustDriver,
  FileForkHandler,
  FileLevelForkResult,
  KimiTrustBridgeLike,
  MainEnginePlugin,
  NativeCompactionExtract,
  NativeCompactionReader,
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
