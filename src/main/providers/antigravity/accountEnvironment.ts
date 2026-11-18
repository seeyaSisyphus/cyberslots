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

const AMBIENT_GOOGLE_ENV_KEYS = [
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GCLOUD_PROJECT',
  'CLOUDSDK_CORE_PROJECT',
  'CLOUDSDK_CONFIG',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'ANTIGRAVITY_SOURCE_METADATA',
  'ANTIGRAVITY_APP_DATA_DIR',
] as const;

function cleanIsolatedBaseEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...source };
  for (const key of AMBIENT_GOOGLE_ENV_KEYS) delete next[key];
  return next;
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
  const cacheDir = join(home, '.cache');
  const dataDir = join(home, '.local', 'share');
  const stateDir = join(home, '.local', 'state');
  const appDataPath = join(geminiDir, appDataDir);
  for (const dir of [configDir, cacheDir, dataDir, stateDir, appDataPath]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  return {
    slot,
    isolated: true,
    credentialIsolated,
    env: {
      ...cleanIsolatedBaseEnv(process.env),
      HOME: home,
      USERPROFILE: home,
      GEMINI_HOME: geminiDir,
      XDG_CONFIG_HOME: configDir,
      XDG_CACHE_HOME: cacheDir,
      XDG_DATA_HOME: dataDir,
      XDG_STATE_HOME: stateDir,
      ...(credentialIsolated && linuxFileCredentials ? { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null', BROWSER: '/bin/true' } : {}),
    },
    acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', appDataDir],
    catalogKey,
  };
}
