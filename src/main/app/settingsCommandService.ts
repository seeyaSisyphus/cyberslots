/**
 * SettingsCommandService - Shared settings write logic for desktop IPC & mobile RPC
 */

import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import type { AppSettings } from '@shared/types';
import type { SettingsWritePatch } from '@shared/remote';
import { sanitizeRemotePublicPatch } from '../remote/rpcHandler';
import { resolveHiddenModelsDeltaPatch } from '@shared/remote';


export class SettingsCommandService {
  constructor(
    private settings: SettingsStore,
    private sessions: SessionManager,
    private onDesktopSideEffects?: (next: AppSettings, before: AppSettings) => void,
  ) {}

  update(patch: SettingsWritePatch): { next: AppSettings; before: AppSettings } {
    const before = this.settings.get();
    
    // Apply sanitization and hidden models resolution (shared by both clients)
    const sanitized = sanitizeRemotePublicPatch(patch, before);
    if (!sanitized) {
      return { next: before, before };
    }
    const patchCleaned = resolveHiddenModelsDeltaPatch(before, sanitized);
    const next = this.settings.set(patchCleaned);

    // Apply desktop-only side effects (if provided)
    if (this.onDesktopSideEffects) {
      this.onDesktopSideEffects(next, before);
    }

    return { next, before };
  }
}
