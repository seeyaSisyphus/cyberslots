/**
 * remoteStoreRaceM3 — 手机端 M3 赛马控制动作辅助（keep `remoteStore.ts` 低于体量阈值）。
 */
import type {
  RaceFinalizeOptions,
  RaceReopenOptions,
  RaceSetPreJudgeModeOptions,
  RaceUpdateRoleOptions,
} from '@shared/race';
import { isRaceCwdConflictError } from '@shared/raceM3Ui';
import type { RpcClient } from '../rpc/client';
import type { RemoteRaceGroup, RemoteRaceRole, RemoteRaceRoleConfig } from '../rpc/protocol';

export interface RaceCwdConflictState {
  raceId: string;
  action: 'finalize' | 'reopen';
  seq: number;
}

/** 手机端传出的 builderConfig 允许 `RemoteRaceRoleConfig` 宽 `engine: string`（与 `updateRaceRole` 一致，主进程再 coerce）。 */
export type MobileRaceReopenOptions = Omit<RaceReopenOptions, 'builderConfig'> & {
  builderConfig?: RemoteRaceRoleConfig;
};

/** 手机端 `race.setPreJudgeMode` 允许附带 `RemoteRaceRoleConfig`（切入 suggest/auto 原子更新 preJudge，P0-1）。 */
export type MobileRaceSetPreJudgeModeOptions = Omit<RaceSetPreJudgeModeOptions, 'preJudgeConfig'> & {
  preJudgeConfig?: RemoteRaceRoleConfig;
};

export async function callRaceFinalizeAction(
  client: RpcClient,
  raceId: string,
  opts?: RaceFinalizeOptions,
): Promise<{ race?: RemoteRaceGroup; cwdConflict: boolean }> {
  try {
    const payload = opts?.forceConcurrentWrite ? { raceId, forceConcurrentWrite: true } : { raceId };
    const race = await client.call<RemoteRaceGroup>('race.finalize', payload, 15_000);
    return { race, cwdConflict: false };
  } catch (err) {
    return { cwdConflict: isRaceCwdConflictError(err) };
  }
}

export async function callRaceReopenAction(
  client: RpcClient,
  raceId: string,
  opts?: MobileRaceReopenOptions,
): Promise<{ race?: RemoteRaceGroup; cwdConflict: boolean }> {
  try {
    const payload: Record<string, unknown> = { raceId };
    if (opts?.addRounds !== undefined) payload.addRounds = opts.addRounds;
    if (opts?.builderConfig) payload.builderConfig = opts.builderConfig;
    if (opts?.revertBuilderChanges) payload.revertBuilderChanges = true;
    if (opts?.forceConcurrentWrite) payload.forceConcurrentWrite = true;
    const race = await client.call<RemoteRaceGroup>('race.reopen', payload, 15_000);
    return { race, cwdConflict: false };
  } catch (err) {
    return { cwdConflict: isRaceCwdConflictError(err) };
  }
}

export async function callRaceSetPreJudgeModeAction(
  client: RpcClient,
  raceId: string,
  opts: MobileRaceSetPreJudgeModeOptions,
): Promise<RemoteRaceGroup | null> {
  try {
    return await client.call<RemoteRaceGroup>(
      'race.setPreJudgeMode',
      {
        raceId,
        mode: opts.mode,
        ...(opts.designateStrategy ? { designateStrategy: opts.designateStrategy } : {}),
        ...(opts.designateComment !== undefined ? { designateComment: opts.designateComment } : {}),
        ...(opts.preJudgeConfig ? { preJudgeConfig: opts.preJudgeConfig } : {}),
      },
      15_000,
    );
  } catch {
    return null;
  }
}

export async function callRaceUpdateRoleAction(
  client: RpcClient,
  raceId: string,
  role: RemoteRaceRole,
  cfg: RemoteRaceRoleConfig,
  opts?: RaceUpdateRoleOptions,
): Promise<RemoteRaceGroup | null> {
  try {
    const payload: Record<string, unknown> = { raceId, role, cfg };
    if (opts?.revertBuilderChanges) payload.revertBuilderChanges = true;
    if (opts?.deferResume) payload.deferResume = true;
    return await client.call<RemoteRaceGroup>('race.updateRole', payload, 15_000);
  } catch {
    return null;
  }
}
