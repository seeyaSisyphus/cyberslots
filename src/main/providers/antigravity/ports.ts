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

export interface AntigravityFailoverContext {
  quotaResetMs?: number;
  reason?: AntigravityFailoverReason;
}

export type AntigravityFailoverResult =
  | { kind: 'switch'; slot: AntigravityAccountSlotId }
  | { kind: 'unconfirmed' | 'candidates-unconfirmed' | 'exhausted' | 'restricted' | 'model-unavailable' };

export interface AntigravityRecoveryPoolPort {
  multiAccountSupported(): boolean;
  findFailover(
    slot: AntigravityAccountSlotId,
    modelId: string,
    context?: AntigravityFailoverContext,
  ): Promise<AntigravityFailoverResult>;
  hasSlot?(slot: AntigravityAccountSlotId): boolean;
  isLoggedOut?(slot: AntigravityAccountSlotId): boolean;
  isSlotUsable?(slot: AntigravityAccountSlotId): boolean;
  pickUsableSlot?(options?: {
    excludeSlot?: AntigravityAccountSlotId;
    modelId?: string;
  }): AntigravityAccountSlotId | undefined;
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
