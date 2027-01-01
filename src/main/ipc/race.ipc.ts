/**
 * Multi-model race IPC domain registration.
 */

import { app, BrowserWindow, dialog } from 'electron';
import { promises as fsp, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  IPC,
  type RaceArtifactRequest,
  type RaceHandoffToHostRequest,
  type RaceResumeOptions,
} from '@shared/ipc';
import {
  MOBILE_ATTACHMENT_BASE64_TOTAL_MAX,
  MOBILE_DOCUMENT_BASE64_MAX,
  MOBILE_DOCUMENT_COUNT_DEFAULT,
  MOBILE_DOCUMENT_SINGLE_MAX_BYTES,
  attachmentKindFor,
} from '@shared/mobileAttachmentPolicy';
import { imageLimitForEngine, MOBILE_IMAGE_BASE64_MAX } from '@shared/mobileImagePolicy';
import type {
  AuditorRole,
  RaceAdoptStrategy,
  RaceAuditRoleBinding,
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
import type { RaceDistillStartRequest } from '@shared/raceDistill';
import { activeAuditorRoles } from '@shared/raceAuditRoles';
import { DialogDirKey, rememberDirFrom, rememberedDir } from '../dialogDir';
import { log } from '../log/logger';
import { handleIpc as handle } from '../util/ipcHandle';
import type { IpcRegisterContext } from './types';

const MAX_BATTLE_REPORT_EXPORT_BYTES = 32 * 1024 * 1024;
let battleReportSaveInFlight = false;

function sanitizeBattleReportFilename(raw: unknown, ext: 'png' | 'md'): string {
  const base = typeof raw === 'string' ? basename(raw) : '';
  const cleaned = base
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  const suffix = `.${ext}`;
  if (!cleaned) return `cyberslots-race${suffix}`;
  return cleaned.toLowerCase().endsWith(suffix) ? cleaned : `${cleaned}${suffix}`;
}

export function registerRaceIpc({ race, apps }: IpcRegisterContext): void {
  // 大模型赛马：编排层公开的动作与只读视图模型（事件走 IPC.raceEvent 主动推送）。
  handle(IPC.raceCreate, async (_e, req: RaceCreateRequest) => {
    const group = await apps.raceControl.create(req);
    if (typeof race.viewModel === 'function') {
      const vm = race.viewModel(group.id) ?? race.viewModels().find((v) => v.id === group.id);
      if (vm) return vm;
    }
    // 绝不向渲染层兜底返回含 `externalTargetBaseline` 等主进程私有字段的裸 `RaceGroup`。
    throw new Error('race_view_model_unavailable');
  });
  handle(IPC.raceList, () => race.viewModels());
  handle(IPC.raceGet, (_e, raceId: string) => race.viewModel(raceId));
  handle(IPC.raceArtifact, (_e, req: RaceArtifactRequest) =>
    apps.raceControl.readArtifact(req.raceId, req.kind, {
      ...(req.subRole !== undefined ? { subRole: req.subRole } : {}),
      ...(req.round !== undefined ? { round: req.round } : {}),
    }),
  );
  handle(IPC.raceHandoffToHost, (_e, req: RaceHandoffToHostRequest) => apps.raceControl.handoffToHost(req));
  handle(IPC.raceAdopt, (_e, raceId: string, strategy: RaceAdoptStrategy, comment?: string) =>
    apps.raceControl.adopt(raceId, strategy, comment),
  );
  handle(IPC.raceRevise, (_e, raceId: string, annotation: string) => apps.raceControl.revise(raceId, annotation));
  handle(IPC.raceFinalize, (_e, raceId: string, opts?: RaceFinalizeOptions) => apps.raceControl.finalize(raceId, opts));
  handle(IPC.raceReopen, (_e, raceId: string, opts?: RaceReopenOptions) => apps.raceControl.reopen(raceId, opts));
  handle(IPC.raceSetPreJudgeMode, (_e, raceId: string, opts: RaceSetPreJudgeModeOptions) =>
    apps.raceControl.setPreJudgeMode(raceId, { ...(opts ?? {}), checkAllowed: true }),
  );
  handle(IPC.raceResume, (_e, raceId: string, opts?: RaceResumeOptions) => apps.raceControl.resume(raceId, opts));
  handle(IPC.raceOverrideAudit, (_e, raceId: string) => apps.raceControl.overrideAudit(raceId));
  handle(IPC.raceUpdateRole, (_e, raceId: string, role: RaceRole, cfg: RaceRoleConfig, opts?: RaceUpdateRoleOptions) =>
    apps.raceControl.updateRole(raceId, role, cfg, { ...(opts ?? {}), checkAllowed: true }),
  );
  handle(IPC.raceStopRole, (_e, raceId: string, role: RaceRole) => apps.raceControl.stopRole(raceId, role));
  handle(IPC.raceRetryRacer, (_e, raceId: string, role: RaceRole) => apps.raceControl.retryRacer(raceId, role));
  handle(
    IPC.raceSetAuditorRoster,
    (
      _e,
      raceId: string,
      auditors: Array<{ role: AuditorRole; config: RaceRoleConfig; binding: RaceAuditRoleBinding }>,
    ) => apps.raceControl.setAuditorRoster(raceId, auditors, { checkAllowed: true }),
  );
  handle(IPC.raceRetryAuditor, (_e, raceId: string, role: AuditorRole) =>
    apps.raceControl.retryAuditor(raceId, role, { checkAllowed: true }),
  );
  handle(IPC.raceEliminateAuditor, (_e, raceId: string, role: AuditorRole) =>
    apps.raceControl.eliminateAuditor(raceId, role, { checkAllowed: true }),
  );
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
      const role: RaceSteerableRole | undefined =
        group?.sessions.builder === sessionId && (group.stage === 'building' || group.stage === 'repairing')
          ? 'builder'
          : group?.stage === 'auditing'
            ? activeAuditorRoles(group).find((r) => group.sessions[r] === sessionId)
            : undefined;
      if (!group || !role || group.interrupted) throw new Error('race_not_steerable');
      const roleCfg = group.roles[role];
      if (!roleCfg) throw new Error('race_not_steerable');
      if (attachments !== undefined) {
        if (!Array.isArray(attachments)) throw new Error('race_invalid_attachment');
        const imgLimit = imageLimitForEngine(roleCfg.engine);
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
  handle(IPC.raceDistillStart, (_e, req: RaceDistillStartRequest) => apps.raceControl.distillStart(req));
  handle(IPC.raceDistillCancel, (_e, hostSessionId: string, taskId?: string) =>
    apps.raceControl.distillCancel(hostSessionId, taskId),
  );
  handle(IPC.raceDistillGet, (_e, hostSessionId: string, taskId?: string) =>
    apps.raceControl.distillGet(hostSessionId, taskId),
  );
  handle(
    IPC.raceBattleReportSave,
    async (
      e,
      req: { filename?: unknown; ext?: unknown; data?: unknown },
    ): Promise<{ canceled: boolean; path?: string; error?: string }> => {
      if (battleReportSaveInFlight) return { canceled: true };
      const ext = req?.ext === 'png' || req?.ext === 'md' ? req.ext : null;
      const data = req?.data;
      if (
        !ext ||
        !(data instanceof Uint8Array) ||
        data.byteLength === 0 ||
        data.byteLength > MAX_BATTLE_REPORT_EXPORT_BYTES
      ) {
        return { canceled: false, error: 'invalid_export_payload' };
      }
      battleReportSaveInFlight = true;
      try {
        const safeName = sanitizeBattleReportFilename(req.filename, ext);
        let fallbackDir: string | undefined;
        try {
          fallbackDir = app.getPath('documents');
        } catch {
          fallbackDir = undefined;
        }
        const dir = rememberedDir(DialogDirKey.ExportBattleReport) ?? fallbackDir;
        const defaultPath = dir ? join(dir, safeName) : safeName;
        const opts: Electron.SaveDialogOptions = {
          defaultPath,
          filters: [
            ext === 'png'
              ? { name: 'PNG Image', extensions: ['png'] }
              : { name: 'Markdown', extensions: ['md'] },
          ],
        };
        const win = BrowserWindow.fromWebContents(e.sender) ?? BrowserWindow.getFocusedWindow() ?? undefined;
        const picked = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
        if (picked.canceled || !picked.filePath) return { canceled: true };
        rememberDirFrom(DialogDirKey.ExportBattleReport, picked);
        const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        await fsp.writeFile(picked.filePath, buf);
        return { canceled: false, path: picked.filePath };
      } catch (err) {
        log.warn('race.export', 'save battle report failed', { ext }, err);
        return { canceled: false, error: err instanceof Error ? err.message : String(err) };
      } finally {
        battleReportSaveInFlight = false;
      }
    },
  );
}
