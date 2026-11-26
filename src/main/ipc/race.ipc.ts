/**
 * Multi-model race IPC domain registration.
 */

import { statSync } from 'node:fs';
import { IPC } from '@shared/ipc';
import {
  MOBILE_ATTACHMENT_BASE64_TOTAL_MAX,
  MOBILE_DOCUMENT_BASE64_MAX,
  MOBILE_DOCUMENT_COUNT_DEFAULT,
  MOBILE_DOCUMENT_SINGLE_MAX_BYTES,
  attachmentKindFor,
} from '@shared/mobileAttachmentPolicy';
import { imageLimitForEngine, MOBILE_IMAGE_BASE64_MAX } from '@shared/mobileImagePolicy';
import type {
  RaceAdoptStrategy,
  RaceCreateRequest,
  RaceFinalizeOptions,
  RaceInterventionMode,
  RaceReopenOptions,
  RaceRole,
  RaceRoleConfig,
  RaceSendSteeringOptions,
  RaceSetPreJudgeModeOptions,
  RaceSteerableRole,
  RaceUpdateRoleOptions,
} from '@shared/race';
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
  handle(IPC.raceFinalize, (_e, raceId: string, opts?: RaceFinalizeOptions) => apps.raceControl.finalize(raceId, opts));
  handle(IPC.raceReopen, (_e, raceId: string, opts?: RaceReopenOptions) => apps.raceControl.reopen(raceId, opts));
  handle(IPC.raceSetPreJudgeMode, (_e, raceId: string, opts: RaceSetPreJudgeModeOptions) =>
    apps.raceControl.setPreJudgeMode(raceId, { ...(opts ?? {}), checkAllowed: true }),
  );
  handle(IPC.raceResume, (_e, raceId: string) => apps.raceControl.resume(raceId));
  handle(IPC.raceOverrideAudit, (_e, raceId: string) => apps.raceControl.overrideAudit(raceId));
  handle(IPC.raceUpdateRole, (_e, raceId: string, role: RaceRole, cfg: RaceRoleConfig, opts?: RaceUpdateRoleOptions) =>
    apps.raceControl.updateRole(raceId, role, cfg, { ...(opts ?? {}), checkAllowed: true }),
  );
  handle(IPC.raceStopRole, (_e, raceId: string, role: RaceRole) => apps.raceControl.stopRole(raceId, role));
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
        if (!Array.isArray(attachments)) throw new Error('race_invalid_attachment');
        const imgLimit = imageLimitForEngine(group.roles[role].engine);
        let imgCount = 0;
        let docCount = 0;
        let imgBytes = 0;
        let docBytes = 0;
        for (const path of attachments) {
          if (typeof path !== 'string') throw new Error('race_invalid_attachment');
          const kind = attachmentKindFor('', path);
          if (!kind) throw new Error('race_invalid_attachment');
          let size: number;
          try {
            const st = statSync(path);
            if (!st.isFile()) throw new Error('race_invalid_attachment');
            size = st.size;
          } catch {
            throw new Error(kind === 'image' ? 'race_invalid_image_attachment' : 'race_invalid_attachment');
          }
          if (kind === 'image') {
            imgCount += 1;
            imgBytes += size;
            if (imgCount > imgLimit || imgBytes > MOBILE_IMAGE_BASE64_MAX * 0.75) {
              throw new Error('race_invalid_image_attachment');
            }
          } else {
            docCount += 1;
            docBytes += size;
            if (
              docCount > MOBILE_DOCUMENT_COUNT_DEFAULT ||
              size > MOBILE_DOCUMENT_SINGLE_MAX_BYTES ||
              docBytes > MOBILE_DOCUMENT_BASE64_MAX * 0.75
            ) {
              throw new Error('race_invalid_attachment');
            }
          }
          if (imgBytes + docBytes > MOBILE_ATTACHMENT_BASE64_TOTAL_MAX * 0.75) {
            throw new Error('race_invalid_attachment');
          }
        }
      }
      const rawMode = opts && typeof opts === 'object' ? opts.mode : undefined;
      const mode: RaceInterventionMode | undefined =
        rawMode === 'steer' || rawMode === 'after_turn' || rawMode === 'interrupt' ? rawMode : undefined;
      if (rawMode !== undefined && !mode) throw new Error('race_invalid_intervention_mode');
      const clientId =
        opts && typeof opts === 'object' && typeof opts.clientId === 'string' && opts.clientId.trim()
          ? opts.clientId.trim().slice(0, 128)
          : undefined;
      const replaceSteerId =
        opts && typeof opts === 'object' && typeof opts.replaceSteerId === 'string' && opts.replaceSteerId.trim()
          ? opts.replaceSteerId.trim().slice(0, 128)
          : undefined;
      const promoteSteerId =
        opts && typeof opts === 'object' && typeof opts.promoteSteerId === 'string' && opts.promoteSteerId.trim()
          ? opts.promoteSteerId.trim().slice(0, 128)
          : undefined;
      const validAttachments = attachments?.length ? attachments : undefined;
      return apps.raceControl.steerRole({
        raceId,
        role,
        text,
        hasAttachments: Boolean(validAttachments),
        ...(clientId ? { clientId } : {}),
        ...(replaceSteerId ? { fromSteerId: replaceSteerId } : {}),
        ...(mode ? { mode } : {}),
        ...(promoteSteerId ? { promoteSteerId } : {}),
        ...(validAttachments ? { ingestAttachments: async () => validAttachments } : {}),
      });
    },
  );
  handle(IPC.raceCancelSteering, (_e, raceId: string, role: RaceSteerableRole, steerId: string) =>
    apps.raceControl.cancelSteering(raceId, role, steerId),
  );
  handle(IPC.raceDismissSteering, (_e, raceId: string, role: RaceSteerableRole, steerId: string) =>
    apps.raceControl.dismissSteering(raceId, role, steerId),
  );
}
