/**
 * Read-only provider interfaces separating Antigravity account pool & login UI state
 * from the Antigravity conversation adapter.
 */
import type { AntigravityAccountSlotId } from '@shared/antigravity';

export interface AntigravityCredentialSpec {
  slot: AntigravityAccountSlotId;
  isolated: boolean;
  credentialIsolated: boolean;
  env?: NodeJS.ProcessEnv;
  acpArgs: string[];
  catalogKey: string;
}

export interface AntigravityQuotaClassifier {
  quotaNotice(text: string): string | undefined;
  classifyAccountError(message: string): 'auth-required' | 'restricted' | 'unavailable';
}

export interface AntigravityCredentialProvider {
  activeSlot(): AntigravityAccountSlotId;
  credential(slot?: AntigravityAccountSlotId): AntigravityCredentialSpec;
}

export type AntigravityFailoverReason = 'quota' | 'model-unavailable';

export interface AntigravityActiveSessionHint {
  sessionId: string;
  slot: AntigravityAccountSlotId;
  modelId: string;
}

export interface AntigravityFailoverContext {
  quotaResetMs?: number;
  reason?: AntigravityFailoverReason;
  /** 建议传入稳定 sessionId 以与 activeSessions 去重；省略时租约按保守匿名计数。 */
  sessionId?: string;
  activeSessions?: readonly AntigravityActiveSessionHint[];
}

export type AntigravityFailoverResult =
  | { kind: 'switch'; slot: AntigravityAccountSlotId }
  | { kind: 'unconfirmed' | 'candidates-unconfirmed' | 'exhausted' | 'restricted' | 'model-unavailable' };

export type AntigravityPreTurnSwitchReason = 'cached-quota' | 'recent-healthy';

export type AntigravityPreTurnDecision =
  | { kind: 'stay' }
  | {
      kind: 'switch';
      fromSlot: AntigravityAccountSlotId;
      toSlot: AntigravityAccountSlotId;
      reason: AntigravityPreTurnSwitchReason;
    };

export interface AntigravityPreTurnContext {
  /** 建议传入稳定 sessionId 以与 activeSessions 去重；省略时租约按保守匿名计数。 */
  sessionId?: string;
  activeSessions?: readonly AntigravityActiveSessionHint[];
}

export interface AntigravityBalancedSlotOptions {
  modelId?: string;
  preferredSlot?: AntigravityAccountSlotId;
  sessionId?: string;
  activeSessions?: readonly AntigravityActiveSessionHint[];
}

export interface AntigravityRecoveryPoolPort {
  multiAccountSupported(): boolean;
  findFailover(
    slot: AntigravityAccountSlotId,
    modelId: string,
    context?: AntigravityFailoverContext,
  ): Promise<AntigravityFailoverResult>;
  pickPreTurnFailover?(
    current: AntigravityAccountSlotId | undefined,
    modelId: string,
    context?: AntigravityPreTurnContext,
  ): AntigravityPreTurnDecision;
  markSlotChannelHealthy?(slot: AntigravityAccountSlotId, modelId: string): void;
  noteQuotaSuspect?(slot: AntigravityAccountSlotId, modelId: string): void;
  hasSlot?(slot: AntigravityAccountSlotId): boolean;
  isLoggedOut?(slot: AntigravityAccountSlotId): boolean;
  isSlotUsable?(slot: AntigravityAccountSlotId): boolean;
  pickUsableSlot?(options?: {
    excludeSlot?: AntigravityAccountSlotId;
    modelId?: string;
  }): AntigravityAccountSlotId | undefined;
  pickBalancedSlot?(options?: AntigravityBalancedSlotOptions): AntigravityAccountSlotId | undefined;
  noteModelUnavailable?(slot: AntigravityAccountSlotId, modelId: string): void;
  isSlotModelUnavailable?(slot: AntigravityAccountSlotId, modelId: string): boolean;
  slotEmail?(slot: AntigravityAccountSlotId): string | undefined;
  onSlotInvalidated?(
    listener: (slot: AntigravityAccountSlotId, reason: 'removed' | 'logged-out') => void,
  ): () => void;
  cancelUsage(slot: AntigravityAccountSlotId): void;
  markRestricted(slot: AntigravityAccountSlotId): void;
  activateSlot(slot: AntigravityAccountSlotId): void;
}
