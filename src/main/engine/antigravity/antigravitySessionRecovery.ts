import { antigravityAccountPoolSupported, type AntigravityAccountSlotId } from '@shared/antigravity';
import type { SessionMeta } from '@shared/types';

import type { AntigravityActiveSessionHint, AntigravityRecoveryPoolPort } from '../../providers/antigravity/ports';
import { AntigravityRecovery, type AntigravityRecoveryReplayExtras } from './antigravityRecovery';

export function createAntigravitySessionRecovery(deps: {
  accountPool: AntigravityRecoveryPoolPort;
  meta: (sessionId: string) => SessionMeta | undefined;
  enabled: (meta: SessionMeta) => boolean;
  handover: (
    sessionId: string,
    slot: AntigravityAccountSlotId,
    replayOriginal: boolean,
    options?: { activateSlot?: boolean; skipSeed?: boolean },
  ) => Promise<void>;
  announce: (sessionId: string, text: string) => Promise<void>;
  resume: (
    sessionId: string,
    text: string,
    attachments: string[] | undefined,
    effort: string | undefined,
    commandId?: string,
    extras?: AntigravityRecoveryReplayExtras,
  ) => Promise<void>;
  resumeGoal: (
    sessionId: string,
    objective: string,
    attachments: string[] | undefined,
    commandId?: string,
  ) => Promise<void>;
  onRecoveryAborted?: (sessionId: string, reason: 'error' | 'cancelled', commandId?: string) => void;
  activeSessions?: () => readonly AntigravityActiveSessionHint[];
}): AntigravityRecovery {
  return new AntigravityRecovery({
    session: (sessionId) => {
      const meta = deps.meta(sessionId);
      return meta && antigravityAccountPoolSupported(meta.engine)
        ? {
            slot: meta.antigravityAccountSlot,
            modelId: meta.modelId,
            ...(meta.effort !== undefined ? { effort: meta.effort } : {}),
          }
        : undefined;
    },
    autoSwitchEnabled: (sessionId) => {
      const meta = deps.meta(sessionId);
      return !!meta && deps.enabled(meta) && deps.accountPool.multiAccountSupported();
    },
    multiAccountSupported: () => deps.accountPool.multiAccountSupported(),
    findFailover: (slot, modelId, context) => deps.accountPool.findFailover(slot, modelId, context),
    ...(deps.accountPool.pickPreTurnFailover
      ? { pickPreTurnFailover: (current, modelId, context) => deps.accountPool.pickPreTurnFailover!(current, modelId, context) }
      : {}),
    ...(deps.accountPool.markSlotChannelHealthy
      ? { markSlotChannelHealthy: (slot, modelId) => deps.accountPool.markSlotChannelHealthy!(slot, modelId) }
      : {}),
    ...(deps.accountPool.noteQuotaSuspect
      ? { noteQuotaSuspect: (slot, modelId) => deps.accountPool.noteQuotaSuspect!(slot, modelId) }
      : {}),
    ...(deps.activeSessions ? { activeSessions: deps.activeSessions } : {}),
    ...(deps.accountPool.hasSlot ? { hasSlot: (slot) => deps.accountPool.hasSlot!(slot) } : {}),
    ...(deps.accountPool.isLoggedOut ? { isLoggedOut: (slot) => deps.accountPool.isLoggedOut!(slot) } : {}),
    ...(deps.accountPool.isAuthBlocked ? { isAuthBlocked: (slot) => deps.accountPool.isAuthBlocked!(slot) } : {}),
    ...(deps.accountPool.isSlotUsable ? { isSlotUsable: (slot) => deps.accountPool.isSlotUsable!(slot) } : {}),
    ...(deps.accountPool.hasRestrictedSlot ? { hasRestrictedSlot: () => deps.accountPool.hasRestrictedSlot!() } : {}),
    ...(deps.accountPool.pickUsableSlot ? { pickUsableSlot: (options) => deps.accountPool.pickUsableSlot!(options) } : {}),
    ...(deps.accountPool.pickBalancedSlot ? { pickBalancedSlot: (options) => deps.accountPool.pickBalancedSlot!(options) } : {}),
    ...(deps.accountPool.noteModelUnavailable ? { noteModelUnavailable: (slot, modelId) => deps.accountPool.noteModelUnavailable!(slot, modelId) } : {}),
    ...(deps.accountPool.isSlotModelUnavailable
      ? { isSlotModelUnavailable: (slot, modelId) => deps.accountPool.isSlotModelUnavailable!(slot, modelId) }
      : {}),
    ...(deps.accountPool.catalogSupportForSlot
      ? { catalogSupportForSlot: (slot, modelId) => deps.accountPool.catalogSupportForSlot!(slot, modelId) }
      : {}),
    ...(deps.accountPool.hasConfirmedModelSlot
      ? { hasConfirmedModelSlot: (modelId, excludeSlot) => deps.accountPool.hasConfirmedModelSlot!(modelId, excludeSlot) }
      : {}),
    ...(deps.accountPool.slotEffortsForModel
      ? { slotEffortsForModel: (slot, modelId) => deps.accountPool.slotEffortsForModel!(slot, modelId) }
      : {}),
    ...(deps.accountPool.slotEmail ? { slotEmail: (slot) => deps.accountPool.slotEmail!(slot) } : {}),
    ...(deps.accountPool.onSlotInvalidated ? { onSlotInvalidated: (listener) => deps.accountPool.onSlotInvalidated!(listener) } : {}),
    ...(deps.accountPool.onSlotCredentialsChanged
      ? { onSlotCredentialsChanged: (listener) => deps.accountPool.onSlotCredentialsChanged!(listener) }
      : {}),
    cancelProbe: async (slot) => {
      await deps.accountPool.cancelUsage(slot);
    },
    markRestricted: (slot) => deps.accountPool.markRestricted(slot),
    activateSlot: (slot) => {
      deps.accountPool.activateSlot(slot);
    },
    handover: (sessionId, slot, replayOriginal, options) => deps.handover(sessionId, slot, replayOriginal, options),
    announce: deps.announce,
    resume: deps.resume,
    resumeGoal: deps.resumeGoal,
    ...(deps.onRecoveryAborted ? { onRecoveryAborted: deps.onRecoveryAborted } : {}),
  });
}
