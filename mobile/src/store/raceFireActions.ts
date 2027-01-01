/**
 * raceFireActions — 手机端赛马发起、拉取与决策控制动作（从 remoteStore.ts 抽出以守住 arch-budget）。
 */

import type { RaceHandoffToHostRequest, RaceHandoffToHostResult, RaceResumeOptions } from '@shared/ipc';
import type { RaceViewModel } from '@shared/raceViewModel';
import type { RaceSnapshotCursor } from '@shared/raceSnapshotSync';
import type { RpcClient } from '../rpc/client';
import type {
  RemoteRaceAdoptStrategy,
  RemoteRaceCreateResult,
  RemoteRaceGroup,
  RemoteRaceRole,
} from '../rpc/protocol';
import { sendTimeoutMs } from '../services/images';
import type { RaceFireInput } from './raceArtifactActions';

export interface RaceFireSliceState {
  races: RemoteRaceGroup[];
  raceViewModels: Record<string, RaceViewModel<string>>;
  raceCursors: Record<string, RaceSnapshotCursor>;
  racesLoaded: boolean;
}

type SetFireSlice = (
  partial:
    | Partial<RaceFireSliceState>
    | ((state: RaceFireSliceState) => Partial<RaceFireSliceState> | RaceFireSliceState),
) => void;

type ApplyPullSingle = (
  state: Pick<RaceFireSliceState, 'races' | 'raceViewModels' | 'raceCursors'>,
  race: RemoteRaceGroup,
) => Pick<RaceFireSliceState, 'races' | 'raceViewModels' | 'raceCursors'>;

export async function fireRaceAction(
  client: RpcClient,
  set: SetFireSlice,
  applyPullSingle: ApplyPullSingle,
  input: RaceFireInput,
): Promise<RemoteRaceCreateResult | null> {
  const docs = input.documents ?? [];
  const timeout = sendTimeoutMs(
    [...(input.images ?? []), ...docs].map((im) => ({ dataBase64: im.dataBase64 })),
    30_000,
    input.prompt,
  );
  const result = await client.call<RemoteRaceCreateResult>(
    'race.create',
    {
      parentSessionId: input.parentSessionId,
      prompt: input.prompt,
      roles: input.roles,
      racerC: input.racerC,
      ...(input.auditRoleBindings ? { auditRoleBindings: input.auditRoleBindings } : {}),
      ...(input.maxRepairRounds !== undefined ? { maxRepairRounds: input.maxRepairRounds } : {}),
      preJudgeMode: input.preJudgeMode,
      designateStrategy: input.designateStrategy,
      designateComment: input.designateComment,
      images: input.images,
      ...(docs.length > 0 ? { attachments: docs } : {}),
      contextSeed: input.contextSeed,
      contextRecipe: input.contextRecipe,
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.sourcePlan ? { sourcePlan: input.sourcePlan } : {}),
      ...(input.continuation ? { continuation: input.continuation } : {}),
      ...(input.continuationRequestId ? { continuationRequestId: input.continuationRequestId } : {}),
      ...(input.auditGenericDefectOnly ? { auditGenericDefectOnly: true } : {}),
      ...(input.inputRoute ? { inputRoute: input.inputRoute } : {}),
      ...(input.critiqueSourceMessageId ? { critiqueSourceMessageId: input.critiqueSourceMessageId } : {}),
      ...(input.cloneFromBundleRef ? { cloneFromBundleRef: input.cloneFromBundleRef } : {}),
      ...(input.inheritedAttachmentTurnIds !== undefined ? { inheritedAttachmentTurnIds: input.inheritedAttachmentTurnIds } : {}),
      ...(input.inheritedImageLimit !== undefined ? { inheritedImageLimit: input.inheritedImageLimit } : {}),
    },
    timeout,
  );
  set((s) => ({
    ...applyPullSingle(
      { races: s.races ?? [], raceViewModels: s.raceViewModels ?? {}, raceCursors: s.raceCursors ?? {} },
      result.race,
    ),
    racesLoaded: true,
  }));
  return result;
}

export async function loadRaceAction(
  client: RpcClient,
  set: SetFireSlice,
  applyPullSingle: ApplyPullSingle,
  raceId: string,
): Promise<void> {
  try {
    const race = await client.call<RemoteRaceGroup>('race.get', { raceId }, 15_000);
    set((s) => ({
      ...applyPullSingle(
        { races: s.races ?? [], raceViewModels: s.raceViewModels ?? {}, raceCursors: s.raceCursors ?? {} },
        race,
      ),
      racesLoaded: true,
    }));
  } catch {
    // 页面仍可用本地 races 缓存；无缓存时页面自行展示空态。
  }
}

export async function stopRaceRoleAction(
  client: RpcClient,
  set: SetFireSlice,
  applyPullSingle: ApplyPullSingle,
  raceId: string,
  role: RemoteRaceRole,
): Promise<boolean> {
  try {
    const race = await client.call<RemoteRaceGroup>('race.stopRole', { raceId, role }, 15_000);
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

export async function adoptRaceAction(
  client: RpcClient,
  set: SetFireSlice,
  applyPullSingle: ApplyPullSingle,
  raceId: string,
  strategy: RemoteRaceAdoptStrategy,
  comment?: string,
): Promise<boolean> {
  try {
    const race = await client.call<RemoteRaceGroup>('race.adopt', { raceId, strategy, comment }, 15_000);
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

export async function reviseRaceAction(
  client: RpcClient,
  set: SetFireSlice,
  applyPullSingle: ApplyPullSingle,
  raceId: string,
  annotation: string,
): Promise<boolean> {
  try {
    const race = await client.call<RemoteRaceGroup>('race.revise', { raceId, annotation }, 15_000);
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

export async function resumeRaceAction(
  client: RpcClient,
  raceId: string,
  _opts?: RaceResumeOptions,
): Promise<void> {
  await client.call('race.resume', { raceId }, 15_000);
}

export async function handoffRaceToHostAction(
  client: RpcClient,
  req: RaceHandoffToHostRequest,
): Promise<RaceHandoffToHostResult> {
  return client.call<RaceHandoffToHostResult>('race.handoffToHost', req, 30_000);
}
