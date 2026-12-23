/**
 * 引擎声明式元数据总注册表（双端 + 主进程共享唯一真源）。
 */

import type { EngineId } from '../types';
import { ANTIGRAVITY_MANIFEST } from './antigravity.manifest';
import { CLAUDE_MANIFEST } from './claude.manifest';
import { CODEX_MANIFEST } from './codex.manifest';
import { DSH_MANIFEST } from './dsh.manifest';
import { KIMI_MANIFEST } from './kimi.manifest';

export {
  kimiKapCatalogAvailable,
  kimiProviderAuthed,
  kimiProviderAuthKind,
  kimiSnapshotAuthed,
  type KimiProviderAuthKind,
} from './kimi.manifest';
import type {
  EffortControlVariant,
  EffortSelectionStrategy,
  EngineManifest,
  PlanReviewNoteStrategy,
  SubagentModelCatalogKind,
  SystemPromptInjectionKind,
} from './manifest';
import { OMP_MANIFEST } from './omp.manifest';
import { OPENCODE_MANIFEST } from './opencode.manifest';
import { PI_MANIFEST } from './pi.manifest';

export type {
  EffortControlVariant,
  EffortSelectionStrategy,
  EngineManifest,
  EngineModelCatalogSource,
  EngineOnboardingReading,
  EngineOnboardingSpec,
  EngineReadOnlySpec,
  NativeSlashTrailingSeedMode,
  OnboardingEngineStatus,
  PlanReviewNoteStrategy,
  SlashEnginePolicy,
  SubagentModelCatalogKind,
  SubagentModelSyntaxKind,
  SystemPromptInjectionKind,
} from './manifest';

export const ENGINE_MANIFESTS = {
  kimi: KIMI_MANIFEST,
  codex: CODEX_MANIFEST,
  opencode: OPENCODE_MANIFEST,
  omp: OMP_MANIFEST,
  antigravity: ANTIGRAVITY_MANIFEST,
  claude: CLAUDE_MANIFEST,
  dsh: DSH_MANIFEST,
  pi: PI_MANIFEST,
} as const satisfies Record<EngineId, EngineManifest>;

export const ENGINE_IDS: readonly EngineId[] = Object.keys(ENGINE_MANIFESTS) as EngineId[];

export function mapEngineManifests<T>(pick: (m: EngineManifest) => T): Record<EngineId, T> {
  const out = {} as Record<EngineId, T>;
  for (const id of ENGINE_IDS) out[id] = pick(ENGINE_MANIFESTS[id]);
  return out;
}

export function mapPartialEngineManifests<T>(pick: (m: EngineManifest) => T | undefined): Partial<Record<EngineId, T>> {
  const out: Partial<Record<EngineId, T>> = {};
  for (const id of ENGINE_IDS) {
    const val = pick(ENGINE_MANIFESTS[id]);
    if (val !== undefined) out[id] = val;
  }
  return out;
}

export function engineManifest(engine: EngineId | string | undefined): EngineManifest | undefined {
  if (!engine || !Object.hasOwn(ENGINE_MANIFESTS, engine)) return undefined;
  return ENGINE_MANIFESTS[engine as EngineId];
}

export function engineUsesOmpCatalog(engine: EngineId | string | undefined): boolean {
  return engineManifest(engine)?.usesOmpCatalog === true;
}

export function engineUsesOpencodeCatalog(engine: EngineId | string | undefined): boolean {
  return engineManifest(engine)?.usesOpencodeCatalog === true;
}

export function enginePlanReviewNoteStrategy(engine: EngineId | string | undefined): PlanReviewNoteStrategy {
  return engineManifest(engine)?.planReviewNoteStrategy ?? 'none';
}

export function engineSystemPromptInjection(engine: EngineId | string | undefined): SystemPromptInjectionKind {
  return engineManifest(engine)?.systemPromptInjection ?? 'append';
}

export function engineSubagentModelCatalog(engine: EngineId | string | undefined): SubagentModelCatalogKind | undefined {
  return engineManifest(engine)?.subagentModelCatalog;
}

export function engineEffortStrategy(engine: EngineId | string | undefined): EffortSelectionStrategy | undefined {
  return engineManifest(engine)?.effortStrategy;
}

export function engineEffortControl(engine: EngineId | string | undefined): EffortControlVariant {
  return engineManifest(engine)?.effortControl ?? 'pill-follow-default';
}

export function engineAcpEffortCatalog(engine: EngineId | string | undefined): 'antigravity' | undefined {
  return engineManifest(engine)?.acpEffortCatalog;
}

export function engineSupportsOverflowCompact(engine: EngineId | string | undefined): boolean {
  return engineManifest(engine)?.overflowCompactSupported === true;
}

export type CatalogHydrationMode = 'remote-catalog' | 'shared-runtime' | 'cli-probe' | 'static';

export function catalogHydrationMode(engine: EngineId | string | undefined): CatalogHydrationMode {
  const m = engineManifest(engine);
  if (!m) return 'static';
  if (m.sharesOmpRuntimeCatalog) return 'shared-runtime';
  if (m.usesPiProbeCatalog || m.usesAntigravityProbeCatalog || m.usesCatalogProvider) return 'cli-probe';
  if (m.hydratesRemoteCatalog) return 'remote-catalog';
  return 'static';
}

export type AccountPoolKind = 'antigravity' | 'none';

export function accountPoolKind(engine: EngineId | string | undefined): AccountPoolKind {
  return engineManifest(engine)?.antigravityAccountPool === true ? 'antigravity' : 'none';
}

export type LocalArtifactScheme = 'kap-attachment' | 'pdf-inline' | 'file-path';

export function localArtifactScheme(engine: EngineId | string | undefined): LocalArtifactScheme {
  const ch = engineManifest(engine)?.documentChannel;
  if (ch === 'kimiKap') return 'kap-attachment';
  if (ch === 'opencodePdf') return 'pdf-inline';
  return 'file-path';
}
