/**
 * autostart/darwin.ts —— macOS 开机自启后端（LaunchAgent）。
 */

import type { AutostartBackend } from './core';

export interface DarwinAutostartBackendPorts {
  isPackaged(): boolean;
  readEnabled(): boolean;
  setEnabled(enabled: boolean): void;
  heal(): void;
  clearLegacyLoginItems?: () => void;
}

/** macOS LaunchAgent 自启后端。 */
export function createDarwinLaunchAgentBackend(
  ports: DarwinAutostartBackendPorts,
): AutostartBackend {
  return {
    id: 'darwin-launch-agent',

    readEnabled: () => ports.readEnabled(),

    setEnabled: (enabled) => {
      if (!ports.isPackaged()) return;
      ports.setEnabled(enabled);
      // Clear any historical SMAppService / Electron login item on both disable and enable
      // so upgrading users never end up with duplicate autostart entries at next login.
      ports.clearLegacyLoginItems?.();
    },

    heal: () => {
      if (!ports.isPackaged()) return;
      if (ports.readEnabled()) {
        ports.clearLegacyLoginItems?.();
      }
      ports.heal();
    },
  };
}
