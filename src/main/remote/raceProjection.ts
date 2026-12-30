/**
 * raceProjection — 远程 RPC（race.list / race.get / race.updated）对 `buildRaceViewModel` 的薄包装。
 *
 * 保留既有 `RemoteRaceGroup` 字段以保持跨版本中继兼容与 `rpc-wire-parity-guard` 一致，
 * 同源消费 `src/main/race/raceViewModel.ts` 的摘要 LRU 缓存、算价门卫、时钟采样与匿名投影
 * （`includeBodies: false` 不外发方案全文/审计全文/本地路径），并增量附带 `viewModel` 与 `(producerEpoch, seq, revision)`。
 */

import type { RaceGroup } from '@shared/race';
import type { RaceViewEnvelopeHead } from '@shared/raceViewModel';
import { buildSeedItems, serializeContextSeed, type SeedLang } from '@shared/raceSeed';
import { mainLang } from '../i18n';
import { viewModelToRemoteRaceGroup } from '@shared/raceSnapshotSync';
import type { RemoteRaceGroup } from '@shared/remote';
import type { UnifiedMessage } from '@shared/types';

import type { SessionQueryPort } from '../app/sessionPort';
import { readClaudeAliasModelMap } from '../engine/claude/resolveClaude';
import { peekCachedModelDisplayLabel } from '../engine/engineCatalogFacade';
import {
  buildRaceViewModel,
  clearRaceViewModelCacheForTest,
  raceRoleMessages,
  type ReadClaudeAliasesFn,
  type ResolveModelLabelFn,
} from '../race/raceViewModel';

export function clearRaceProjectionCacheForTest(): void {
  clearRaceViewModelCacheForTest();
}

export { raceRoleMessages, viewModelToRemoteRaceGroup };

export function buildRaceContextSeed(messages: readonly UnifiedMessage[], lang: SeedLang = mainLang()): string {
  if (!messages.length) return '';
  return serializeContextSeed(buildSeedItems(messages, ''), lang);
}

export function toRemoteRaceGroup(
  g: RaceGroup,
  sessions: Partial<SessionQueryPort>,
  isAwaitingBgDrain?: (sessionId: string) => boolean,
  readAliases?: ReadClaudeAliasesFn,
  head?: RaceViewEnvelopeHead,
  resolveModelLabel?: ResolveModelLabelFn,
): RemoteRaceGroup {
  const vm = buildRaceViewModel(g, sessions, {
    isAwaitingBgDrain,
    readClaudeAliases: readAliases ?? readClaudeAliasModelMap,
    resolveModelLabel: resolveModelLabel ?? peekCachedModelDisplayLabel,
    includeBodies: false,
    head,
  });
  return viewModelToRemoteRaceGroup(vm);
}
