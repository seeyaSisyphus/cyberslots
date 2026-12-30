/**
 * remoteStoreRaceM3 — 手机端 M3 赛马控制动作辅助（keep `remoteStore.ts` 低于体量阈值）。
 */
import type {
  RaceFinalizeOptions,
  RaceReopenOptions,
  RaceSetPreJudgeModeOptions,
  RaceUpdateRoleOptions,
  RaceUpdateRoleResult,
} from '@shared/race';
import { RACE_OVERRIDE_BLOCKED_BY_REPAIR } from '@shared/raceMachine';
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
): Promise<({ race: RemoteRaceGroup } & RaceUpdateRoleResult) | null> {
  try {
    const payload: Record<string, unknown> = { raceId, role, cfg };
    if (opts?.revertBuilderChanges) payload.revertBuilderChanges = true;
    if (opts?.deferResume) payload.deferResume = true;
    if (opts?.auditRoleBinding) payload.auditRoleBinding = opts.auditRoleBinding;
    const raw = await client.call<RemoteRaceGroup & RaceUpdateRoleResult>('race.updateRole', payload, 15_000);
    if (!raw) return null;
    const { effortEffect, effortRerun, effortPendingStart, ...race } = raw;
    return {
      race,
      ...(effortEffect ? { effortEffect } : {}),
      ...(effortRerun ? { effortRerun: true } : {}),
      ...(effortPendingStart ? { effortPendingStart: true } : {}),
    };
  } catch {
    return null;
  }
}

export async function callRaceOverrideAuditAction(
  client: RpcClient,
  raceId: string,
): Promise<{ ok: true; race: RemoteRaceGroup } | { ok: false; kind: 'blocked' | 'error'; shouldReload: boolean }> {
  try {
    const race = await client.call<RemoteRaceGroup>('race.overrideAudit', { raceId }, 15_000);
    return { ok: true, race };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const rpcCode = (err as { code?: number })?.code;
    const isBlocked = msg.includes(RACE_OVERRIDE_BLOCKED_BY_REPAIR);
    const tag = `${rpcCode ?? ''}\u0000${msg}`;
    const shouldReload = /^(?:4009\u0000|\u0000[\s\S]*(?:race_override_blocked_by_repair|race_invalid_state))/.test(tag);
    return { ok: false, kind: isBlocked ? 'blocked' : 'error', shouldReload };
  }
}
