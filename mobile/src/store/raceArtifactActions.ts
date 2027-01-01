/**
 * raceArtifactActions — 手机端赛马多路审计产物缓存与槽位控制动作。
 *
 * 独立于 `remoteStore.ts`（维持 arch-budget 阈值）与 `remoteRpc.ts`（保持其仅承载只读分页辅助）：
 * - `raceArtifactCacheKey(raceId, kind, opts?)` 统一支持单路与按 `(subRole, round)` 索引的多路审计正文缓存；
 * - 槽位名单设置、单槽位重试、故障槽位移除均复用 `applyRacePullSingle` 就地写回最新投影。
 */

import type { AuditorRole, RaceAuditRoleBinding } from '@shared/raceAuditRoles';
import {
  raceArtifactCacheKey as sharedRaceArtifactCacheKey,
  type RaceArtifactCacheKeyOptions,
} from '@shared/raceArtifactCacheKey';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { RpcClient } from '../rpc/client';
import type {
  RemoteRaceArtifact,
  RemoteRaceArtifactKind,
  RemoteRaceGroup,
  RemoteRacePreJudgeMode,
  RemoteRaceRole,
  RemoteRaceRoleConfig,
} from '../rpc/protocol';
import type { RaceSnapshotCursor } from '@shared/raceSnapshotSync';

/** 手机端发起赛马的请求载荷（roles 缺省时服务端回退桌面默认）。 */
export interface RaceFireInput {
  parentSessionId: string;
  prompt: string;
  roles: Partial<Record<RemoteRaceRole, RemoteRaceRoleConfig>>;
  racerC?: boolean;
  auditRoleBindings?: Partial<Record<AuditorRole, RaceAuditRoleBinding>>;
  maxRepairRounds?: number;
  preJudgeMode?: RemoteRacePreJudgeMode;
  designateStrategy?: string;
  designateComment?: string;
  images?: { mime: string; dataBase64: string; name?: string }[];
  documents?: { mime: string; dataBase64: string; name?: string }[];
  contextSeed?: string;
  contextRecipe?: import('@shared/raceContext').RaceContextRecipe;
  mode?: import('@shared/race').RaceWorkflowMode;
  sourcePlan?: string;
  continuation?: import('@shared/race').RaceContinuationRef;
  continuationRequestId?: string;
  auditGenericDefectOnly?: boolean;
  inputRoute?: import('@shared/race').RaceInputRoute;
  critiqueSourceMessageId?: string;
  cloneFromBundleRef?: string;
  inheritedAttachmentTurnIds?: string[];
  inheritedImageLimit?: number;
}

export type LoadRaceArtifactOptions = RaceArtifactCacheKeyOptions;

export interface RaceArtifactSliceState {
  races: RemoteRaceGroup[];
  raceViewModels: Record<string, RaceViewModel<string>>;
  raceCursors: Record<string, RaceSnapshotCursor>;
  raceArtifacts: Record<string, string>;
}

type SetSlice = (
  partial:
    | Partial<RaceArtifactSliceState>
    | ((state: RaceArtifactSliceState) => Partial<RaceArtifactSliceState> | RaceArtifactSliceState),
) => void;

type GetSlice = () => RaceArtifactSliceState;

type ApplyPullSingle = (
  state: Pick<RaceArtifactSliceState, 'races' | 'raceViewModels' | 'raceCursors'>,
  race: RemoteRaceGroup,
) => Pick<RaceArtifactSliceState, 'races' | 'raceViewModels' | 'raceCursors'>;

export function raceArtifactCacheKey(
  raceId: string,
  kind: RemoteRaceArtifactKind,
  opts?: LoadRaceArtifactOptions,
): string {
  return sharedRaceArtifactCacheKey(raceId, kind, opts);
}

export async function loadRaceArtifactAction(
  client: RpcClient,
  set: SetSlice,
  get: GetSlice,
  raceId: string,
  kind: RemoteRaceArtifactKind,
  opts?: LoadRaceArtifactOptions,
): Promise<boolean> {
  try {
    const payload: Record<string, unknown> = { raceId, kind };
    if (opts?.subRole) payload.subRole = opts.subRole;
    if (opts?.round !== undefined) payload.round = opts.round;
    const result = await client.call<RemoteRaceArtifact>('race.artifact', payload, 30_000);
    const key = raceArtifactCacheKey(raceId, kind, opts);
    set({ raceArtifacts: { ...get().raceArtifacts, [key]: result.text } });
    return true;
  } catch {
    return false;
  }
}

export interface RaceAuditorRosterEntry {
  role: AuditorRole;
  config: RemoteRaceRoleConfig;
  binding: RaceAuditRoleBinding;
}

export async function setRaceAuditorRosterAction(
  client: RpcClient,
  set: SetSlice,
  applyPullSingle: ApplyPullSingle,
  raceId: string,
  roster: readonly RaceAuditorRosterEntry[],
): Promise<boolean> {
  try {
    const race = await client.call<RemoteRaceGroup>(
      'race.setAuditorRoster',
      { raceId, auditors: roster },
      15_000,
    );
    set((s) =>
      applyPullSingle(
        { races: s.races ?? [], raceViewModels: s.raceViewModels ?? {}, raceCursors: s.raceCursors ?? {} },
        race,
      ),
    );
    return true;
  } catch {
    return false;
  }
}

export async function retryRaceAuditorAction(
  client: RpcClient,
  set: SetSlice,
  applyPullSingle: ApplyPullSingle,
  raceId: string,
  role: AuditorRole,
): Promise<boolean> {
  try {
    const race = await client.call<RemoteRaceGroup>('race.retryAuditor', { raceId, role }, 15_000);
    set((s) =>
      applyPullSingle(
        { races: s.races ?? [], raceViewModels: s.raceViewModels ?? {}, raceCursors: s.raceCursors ?? {} },
        race,
      ),
    );
    return true;
  } catch {
    return false;
  }
}

export async function eliminateRaceAuditorAction(
  client: RpcClient,
  set: SetSlice,
  applyPullSingle: ApplyPullSingle,
  raceId: string,
  role: AuditorRole,
): Promise<boolean> {
  try {
    const race = await client.call<RemoteRaceGroup>(
      'race.eliminateAuditor',
      { raceId, role },
      15_000,
    );
    set((s) =>
      applyPullSingle(
        { races: s.races ?? [], raceViewModels: s.raceViewModels ?? {}, raceCursors: s.raceCursors ?? {} },
        race,
      ),
    );
    return true;
  } catch {
    return false;
  }
}
