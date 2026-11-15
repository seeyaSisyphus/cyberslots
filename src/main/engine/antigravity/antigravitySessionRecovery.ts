import type { AntigravityAccountSlotId } from '@shared/antigravity';
import type { SessionMeta } from '@shared/types';

import type { AntigravityRecoveryPoolPort } from '../../providers/antigravity/ports';
import { AntigravityRecovery } from './antigravityRecovery';

export function createAntigravitySessionRecovery(deps: {
  accountPool: AntigravityRecoveryPoolPort;
  meta: (sessionId: string) => SessionMeta | undefined;
  enabled: (meta: SessionMeta) => boolean;
  handover: (sessionId: string, slot: AntigravityAccountSlotId, replayOriginal: boolean) => Promise<void>;
  announce: (sessionId: string, text: string) => Promise<void>;
  resume: (sessionId: string, text: string, attachments: string[] | undefined, effort: string | undefined) => Promise<void>;
  resumeGoal: (sessionId: string, objective: string, attachments: string[] | undefined) => Promise<void>;
}): AntigravityRecovery {
  return new AntigravityRecovery({
    session: (sessionId) => {
      const meta = deps.meta(sessionId);
      return meta ? { slot: meta.antigravityAccountSlot, modelId: meta.modelId } : undefined;
    },
    autoSwitchEnabled: (sessionId) => {
      const meta = deps.meta(sessionId);
      return !!meta && deps.enabled(meta) && deps.accountPool.multiAccountSupported();
    },
    multiAccountSupported: () => deps.accountPool.multiAccountSupported(),
    findFailover: (slot, modelId) => deps.accountPool.findFailover(slot, modelId),
    cancelProbe: async (slot) => {
      await deps.accountPool.cancelUsage(slot);
    },
    markRestricted: (slot) => deps.accountPool.markRestricted(slot),
    activateSlot: (slot) => {
      deps.accountPool.activateSlot(slot);
    },
    handover: (sessionId, slot, replayOriginal) => deps.handover(sessionId, slot, replayOriginal),
    announce: deps.announce,
    resume: deps.resume,
    resumeGoal: deps.resumeGoal,
  });
}
