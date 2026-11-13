import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { AntigravityAccountSlotId } from '@shared/antigravity';

import { antigravityCliIdentity } from '../../engine/antigravity/resolveAntigravity';

export interface AntigravityAccountEnvironment {
  slot: AntigravityAccountSlotId;
  isolated: boolean;
  credentialIsolated: boolean;
  env?: NodeJS.ProcessEnv;
  acpArgs: string[];
  catalogKey: string;
}

export function antigravityCredentialIsolated(
  slot: AntigravityAccountSlotId,
  options: { isolatedCredentialsSupported?: boolean },
): boolean {
  return slot === 1 || options.isolatedCredentialsSupported === true || (options.isolatedCredentialsSupported === undefined && process.platform === 'linux');
}

export function antigravityAccountEnvironment(
  slot: AntigravityAccountSlotId,
  options: { rootDir: string; cliPath?: string; isolatedCredentialsSupported?: boolean },
): AntigravityAccountEnvironment {
  const catalogKey = `${antigravityCliIdentity(options.cliPath)}#account-${slot}`;
  const linuxFileCredentials = process.platform === 'linux';
  const credentialIsolated = antigravityCredentialIsolated(slot, options);
  if (slot === 1) return { slot, isolated: false, credentialIsolated, acpArgs: ['acp'], catalogKey };
  const home = join(options.rootDir, 'accounts', `slot-${slot}`, 'home');
  const geminiDir = join(home, '.gemini');
  const appDataDir = 'antigravity-cli';
  const configDir = join(home, '.config');
  const appDataPath = join(geminiDir, appDataDir);
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  mkdirSync(appDataPath, { recursive: true, mode: 0o700 });
  chmodSync(configDir, 0o700);
  chmodSync(appDataPath, 0o700);
  return {
    slot,
    isolated: true,
    credentialIsolated,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      GEMINI_HOME: geminiDir,
      XDG_CONFIG_HOME: configDir,
      ...(credentialIsolated && linuxFileCredentials ? { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null', BROWSER: '/bin/true' } : {}),
    },
    acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', appDataDir],
    catalogKey,
  };
}
