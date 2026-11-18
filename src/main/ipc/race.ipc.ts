/**
 * Multi-model race IPC domain registration.
 */

import { statSync } from 'node:fs';
import { IPC } from '@shared/ipc';
import { imageLimitForEngine, MOBILE_IMAGE_BASE64_MAX } from '@shared/mobileImagePolicy';
import type { RaceAdoptStrategy, RaceCreateRequest, RaceRole, RaceRoleConfig } from '@shared/race';
import { inlineImageMime } from '../engine/attachments';
import { handleIpc as handle } from '../util/ipcHandle';
import type { IpcRegisterContext } from './types';

export function registerRaceIpc({ race }: IpcRegisterContext): void {
  // 大模型赛马：编排层公开的动作与只读视图模型（事件走 IPC.raceEvent 主动推送）。
  handle(IPC.raceCreate, (_e, req: RaceCreateRequest) => {
    const group = race.create(req);
    return race.viewModel(group.id) ?? race.viewModels().find((v) => v.id === group.id)!;
  });
  handle(IPC.raceList, () => race.viewModels());
  handle(IPC.raceGet, (_e, raceId: string) => race.viewModel(raceId));
  handle(IPC.raceAdopt, (_e, raceId: string, strategy: RaceAdoptStrategy, comment?: string) =>
    race.adopt(raceId, strategy, comment),
  );
  handle(IPC.raceRevise, (_e, raceId: string, annotation: string) => race.revise(raceId, annotation));
  handle(IPC.raceFinalize, (_e, raceId: string) => race.finalize(raceId));
  handle(IPC.raceResume, (_e, raceId: string) => race.resume(raceId));
  handle(IPC.raceOverrideAudit, (_e, raceId: string) => race.overrideAudit(raceId));
  handle(IPC.raceUpdateRole, (_e, raceId: string, role: RaceRole, cfg: RaceRoleConfig) =>
    race.updateRole(raceId, role, cfg),
  );
  handle(IPC.raceRetryRacer, (_e, raceId: string, role: RaceRole) => race.retryRacer(raceId, role));
  handle(IPC.raceRevokeAdopt, (_e, raceId: string) => race.revokeAdopt(raceId));
  handle(IPC.raceRerunJudge, (_e, raceId: string) => race.rerunJudge(raceId));
  handle(IPC.raceEliminate, (_e, raceId: string, role: RaceRole) => race.eliminateRacer(raceId, role));
  handle(IPC.raceRestartPlanning, (_e, raceId: string) => race.restartPlanning(raceId));
  handle(IPC.raceCancel, (_e, raceId: string) => race.cancel(raceId));
  handle(IPC.raceAcceptPreJudge, (_e, raceId: string) => race.acceptPreJudge(raceId));
  handle(IPC.raceDismissPreJudge, (_e, raceId: string) => race.dismissPreJudge(raceId));
  handle(IPC.raceSendSteering, (_e, raceId: string, sessionId: string, text: string, attachments?: string[]) => {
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
    return race.sendSteering(raceId, sessionId, text, attachments);
  });
}
