/**
 * SettingsCommandService - Shared settings write logic for desktop IPC & mobile RPC
 */

import type { SettingsStore } from '../config/settings';
import type { SessionManager } from '../engine/SessionManager';
import type { AppSettings } from '@shared/types';
import type { SettingsWritePatch } from '@shared/remote';
import { resolveHiddenModelsDeltaPatch } from '@shared/remote';


export type SettingsPatchSanitizer = (
  patch: SettingsWritePatch,
  current: AppSettings,
) => SettingsWritePatch | null;

export class SettingsCommandService {
  constructor(
    private settings: SettingsStore,
    private sessions: SessionManager,
    private onDesktopSideEffects?: (next: AppSettings, before: AppSettings) => void,
    private sanitizePatch: SettingsPatchSanitizer = (patch) => patch,
  ) {}

  update(patch: SettingsWritePatch): { next: AppSettings; before: AppSettings } {
    const before = this.settings.get();

    const sanitized = this.sanitizePatch(patch, before);
    if (!sanitized) {
      return { next: before, before };
    }
    const patchCleaned = resolveHiddenModelsDeltaPatch(before, sanitized);
    const next = this.settings.set(patchCleaned);

    if (this.onDesktopSideEffects) {
      this.onDesktopSideEffects(next, before);
    }

    return { next, before };
  }
}
