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

export type AntigravityFailoverResult =
  | { kind: 'switch'; slot: AntigravityAccountSlotId }
  | { kind: 'unconfirmed' | 'exhausted' | 'restricted' };

export interface AntigravityRecoveryPoolPort {
  multiAccountSupported(): boolean;
  findFailover(slot: AntigravityAccountSlotId, modelId: string): Promise<AntigravityFailoverResult>;
  cancelUsage(slot: AntigravityAccountSlotId): void;
  markRestricted(slot: AntigravityAccountSlotId): void;
  activateSlot(slot: AntigravityAccountSlotId): void;
}
