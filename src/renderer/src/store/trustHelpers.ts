/**
 * trustHelpers — 渲染层统一的工作区 / 自定义 ACP 信任预查与兜底弹窗辅助（R-1 单源）。
 */

import { resolveTrustTargetCwd } from '@shared/customAcp';
import { isCustomAcpEngine } from '@shared/engines';
import type { SessionCreateRequest } from '@shared/ipc';
import type { AppSettings, EngineId, SessionMeta } from '@shared/types';
import { useTrustStore } from './trustStore';

export function resolveCreateSessionTrustTarget(
  req: SessionCreateRequest,
  settings: AppSettings | null,
): { cwd: string; profileId?: string; mustCheck: boolean } {
  const ws = req.workspaceId ? settings?.workspaces.find((w) => w.id === req.workspaceId) : undefined;
  const rawCwd = ws?.folders[0] ?? req.cwd ?? '';
  const isCustomAcp = isCustomAcpEngine(req.engine);
  const cwd = resolveTrustTargetCwd(req.engine, rawCwd ? 'work' : 'chat', rawCwd);
  const profileId = isCustomAcp ? req.customAcpEngineId : undefined;
  const mustCheck = Boolean((cwd || isCustomAcp) && (isCustomAcp || !settings?.workspaceAutoTrust));
  return { cwd, ...(profileId ? { profileId } : {}), mustCheck };
}

export async function precheckCreateSessionTrust(
  req: SessionCreateRequest,
  settings: AppSettings | null,
  resume: () => Promise<void>,
): Promise<{ deferred: boolean; cwd: string; profileId?: string }> {
  const target = resolveCreateSessionTrustTarget(req, settings);
  if (!target.mustCheck) return { deferred: false, cwd: target.cwd, profileId: target.profileId };
  const ws = req.workspaceId ? settings?.workspaces.find((w) => w.id === req.workspaceId) : undefined;
  const candidates =
    ws && ws.folders.length > 1
      ? [...new Set(ws.folders.map((f) => resolveTrustTargetCwd(req.engine, 'work', f)).filter(Boolean))]
      : [target.cwd];
  for (const cwd of candidates) {
    const chk = await window.cyberslots
      .trustCheck({ engine: req.engine, cwd, ...(target.profileId ? { profileId: target.profileId } : {}) })
      .catch(() => undefined);
    if (chk && !chk.trusted) {
      useTrustStore.getState().requestTrust({
        engine: req.engine,
        cwd,
        ...(target.profileId ? { profileId: target.profileId } : {}),
        resume,
      });
      return { deferred: true, cwd, profileId: target.profileId };
    }
  }
  return { deferred: false, cwd: target.cwd, profileId: target.profileId };
}

export function requestSessionTrustIfApplicable(
  meta: Pick<SessionMeta, 'engine' | 'cwd' | 'chatMode' | 'customAcpEngineId'> | undefined,
  resume: () => Promise<void> | void,
): void {
  if (!meta) return;
  const cwd = resolveTrustTargetCwd(meta.engine, meta.chatMode, meta.cwd);
  if (!cwd) return;
  useTrustStore.getState().requestTrust({
    engine: meta.engine as EngineId,
    cwd,
    ...(isCustomAcpEngine(meta.engine) && meta.customAcpEngineId ? { profileId: meta.customAcpEngineId } : {}),
    resume,
  });
}
