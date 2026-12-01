/**
 * autostart/darwin.ts —— macOS 开机自启后端（LaunchAgent）。
 */

import type { DarwinAutostartState } from '../darwinAutostart';
import type { AutostartBackend } from './core';

export interface DarwinAutostartBackendPorts {
  isPackaged(): boolean;
  readEnabled(): boolean;
  readState?: () => DarwinAutostartState;
  hasPlist?: () => boolean;
  setEnabled(enabled: boolean): void;
  heal(): void;
  readLegacyOpenAtLogin?: () => boolean;
  clearLegacyLoginItems?: () => void;
}

/** macOS LaunchAgent 自启后端。 */
export function createDarwinLaunchAgentBackend(
  ports: DarwinAutostartBackendPorts,
): AutostartBackend {
  return {
    id: 'darwin-launch-agent',

    readState: () => ports.readState?.() ?? (ports.readEnabled() ? 'enabled' : 'disabled'),

    readEnabled: () => {
      if (ports.readEnabled()) return true;
      const plistPresent = ports.hasPlist ? ports.hasPlist() : false;
      if (!plistPresent && ports.readLegacyOpenAtLogin?.()) return true;
      return false;
    },

    setEnabled: (enabled) => {
      if (!ports.isPackaged()) return;
      ports.setEnabled(enabled);
      // Clear any historical SMAppService / Electron login item on both disable and enable
      // so upgrading users never end up with duplicate autostart entries at next login.
      ports.clearLegacyLoginItems?.();
    },

    heal: () => {
      if (!ports.isPackaged()) return;
      const plistPresent = ports.hasPlist ? ports.hasPlist() : ports.readEnabled();
      if (!plistPresent && ports.readLegacyOpenAtLogin?.()) {
        // 迁移旧版 Electron openAtLogin 登录项 → LaunchAgent，再清理旧登录项。
        ports.setEnabled(true);
        ports.clearLegacyLoginItems?.();
        return;
      }
      if (ports.readState?.() === 'unknown') return;
      if (ports.readEnabled()) {
        ports.clearLegacyLoginItems?.();
      }
      ports.heal();
    },
  };
}
