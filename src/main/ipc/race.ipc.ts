/**
 * Multi-model race IPC domain registration.
 */

import { statSync } from 'node:fs';
import { IPC } from '@shared/ipc';
import { imageLimitForEngine, MOBILE_IMAGE_BASE64_MAX } from '@shared/mobileImagePolicy';
import type {
  RaceAdoptStrategy,
  RaceCreateRequest,
  RaceInterventionMode,
  RaceRole,
  RaceRoleConfig,
  RaceSendSteeringOptions,
  RaceSteerableRole,
} from '@shared/race';
import { inlineImageMime } from '../engine/attachments';
import { handleIpc as handle } from '../util/ipcHandle';
import type { IpcRegisterContext } from './types';

export function registerRaceIpc({ race, apps }: IpcRegisterContext): void {
  // 大模型赛马：编排层公开的动作与只读视图模型（事件走 IPC.raceEvent 主动推送）。
  handle(IPC.raceCreate, async (_e, req: RaceCreateRequest) => {
    const group = await apps.raceControl.create(req);
    return typeof race.viewModel === 'function'
      ? (race.viewModel(group.id) ?? race.viewModels().find((v) => v.id === group.id) ?? group)
      : group;
  });
  handle(IPC.raceList, () => race.viewModels());
  handle(IPC.raceGet, (_e, raceId: string) => race.viewModel(raceId));
  handle(IPC.raceAdopt, (_e, raceId: string, strategy: RaceAdoptStrategy, comment?: string) =>
    apps.raceControl.adopt(raceId, strategy, comment),
  );
  handle(IPC.raceRevise, (_e, raceId: string, annotation: string) => apps.raceControl.revise(raceId, annotation));
  handle(IPC.raceFinalize, (_e, raceId: string) => apps.raceControl.finalize(raceId));
  handle(IPC.raceResume, (_e, raceId: string) => apps.raceControl.resume(raceId));
  handle(IPC.raceOverrideAudit, (_e, raceId: string) => apps.raceControl.overrideAudit(raceId));
  handle(IPC.raceUpdateRole, (_e, raceId: string, role: RaceRole, cfg: RaceRoleConfig) =>
    apps.raceControl.updateRole(raceId, role, cfg),
  );
  handle(IPC.raceRetryRacer, (_e, raceId: string, role: RaceRole) => apps.raceControl.retryRacer(raceId, role));
  handle(IPC.raceRevokeAdopt, (_e, raceId: string) => apps.raceControl.revokeAdopt(raceId));
  handle(IPC.raceRerunJudge, (_e, raceId: string) => apps.raceControl.rerunJudge(raceId));
  handle(IPC.raceEliminate, (_e, raceId: string, role: RaceRole) => apps.raceControl.eliminateRacer(raceId, role));
  handle(IPC.raceRestartPlanning, (_e, raceId: string) => apps.raceControl.restartPlanning(raceId));
  handle(IPC.raceCancel, (_e, raceId: string) => apps.raceControl.cancel(raceId));
  handle(IPC.raceAcceptPreJudge, (_e, raceId: string) => apps.raceControl.acceptPreJudge(raceId));
  handle(IPC.raceDismissPreJudge, (_e, raceId: string) => apps.raceControl.dismissPreJudge(raceId));
  handle(
    IPC.raceSendSteering,
    (
      _e,
      raceId: string,
      sessionId: string,
      text: string,
      attachments?: string[],
      opts?: RaceSendSteeringOptions,
    ) => {
      const group = race.get(raceId);
      const role = group?.sessions.builder === sessionId && (group.stage === 'building' || group.stage === 'repairing')
        ? 'builder' : group?.sessions.auditor === sessionId && group.stage === 'auditing' ? 'auditor' : undefined;
      if (!group || !role || group.interrupted) throw new Error('race_not_steerable');
      if (attachments !== undefined) {
        if (!Array.isArray(attachments) || attachments.length > imageLimitForEngine(group.roles[role].engine)) {
          throw new Error('race_invalid_image_attachment');
        }
        let totalBytes = 0;
        for (const path of attachments) {
          if (typeof path !== 'string' || !inlineImageMime(path)) throw new Error('race_invalid_image_attachment');
          try {
            totalBytes += statSync(path).size;
          } catch {
            throw new Error('race_invalid_image_attachment');
          }
          if (totalBytes > MOBILE_IMAGE_BASE64_MAX * 0.75) throw new Error('race_invalid_image_attachment');
        }
      }
      const rawMode = opts && typeof opts === 'object' ? opts.mode : undefined;
      const mode: RaceInterventionMode | undefined =
        rawMode === 'steer' || rawMode === 'after_turn' || rawMode === 'interrupt' ? rawMode : undefined;
      if (rawMode !== undefined && !mode) throw new Error('race_invalid_intervention_mode');
      const cleanOpts: RaceSendSteeringOptions | undefined =
        opts && typeof opts === 'object'
          ? {
              ...(typeof opts.clientId === 'string' && opts.clientId.trim() ? { clientId: opts.clientId.trim().slice(0, 128) } : {}),
              ...(typeof opts.replaceSteerId === 'string' && opts.replaceSteerId.trim() ? { replaceSteerId: opts.replaceSteerId.trim().slice(0, 128) } : {}),
              ...(mode ? { mode } : {}),
              ...(typeof opts.promoteSteerId === 'string' && opts.promoteSteerId.trim() ? { promoteSteerId: opts.promoteSteerId.trim().slice(0, 128) } : {}),
            }
          : undefined;
      return apps.raceControl.sendSteering(raceId, sessionId, text, attachments, cleanOpts);
    },
  );
  handle(IPC.raceCancelSteering, (_e, raceId: string, role: RaceSteerableRole, steerId: string) =>
    apps.raceControl.cancelSteering(raceId, role, steerId),
  );
  handle(IPC.raceDismissSteering, (_e, raceId: string, role: RaceSteerableRole, steerId: string) =>
    apps.raceControl.dismissSteering(raceId, role, steerId),
  );
}
