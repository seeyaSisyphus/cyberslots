import type { AntigravityAccountSlotId } from '@shared/antigravity';
import type { SessionMeta } from '@shared/types';

import { antigravityAccountPool } from './accountPool';
import { AntigravityRecovery } from './antigravityRecovery';

export function createAntigravitySessionRecovery(deps: {
  rootDir: () => string;
  cliPath: () => string | undefined;
  meta: (sessionId: string) => SessionMeta | undefined;
  enabled: (meta: SessionMeta) => boolean;
  handover: (sessionId: string, slot: AntigravityAccountSlotId, replayOriginal: boolean) => Promise<void>;
  announce: (sessionId: string, text: string) => Promise<void>;
  resume: (sessionId: string, text: string, attachments: string[] | undefined, effort: string | undefined) => Promise<void>;
  resumeGoal: (sessionId: string, objective: string, attachments: string[] | undefined) => Promise<void>;
}): AntigravityRecovery {
  const pool = () => antigravityAccountPool({ rootDir: deps.rootDir(), cliPath: deps.cliPath() });
  return new AntigravityRecovery({
    session: (sessionId) => {
      const meta = deps.meta(sessionId);
      return meta ? { slot: meta.antigravityAccountSlot, modelId: meta.modelId } : undefined;
    },
    autoSwitchEnabled: (sessionId) => {
      const meta = deps.meta(sessionId);
      return !!meta && deps.enabled(meta) && pool().snapshot().multiAccountSupported === true;
    },
    multiAccountSupported: () => pool().snapshot().multiAccountSupported === true,
    findFailover: (slot, modelId) => pool().findFailover(slot, modelId),
    cancelProbe: (slot) => pool().cancelUsage(slot),
    markRestricted: (slot) => pool().markRestricted(slot),
    activateSlot: (slot) => { pool().setActiveSlot(slot); },
    handover: (sessionId, slot, replayOriginal) => deps.handover(sessionId, slot, replayOriginal),
    announce: deps.announce,
    resume: deps.resume,
    resumeGoal: deps.resumeGoal,
  });
}
