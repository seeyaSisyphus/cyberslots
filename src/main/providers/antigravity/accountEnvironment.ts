import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { AntigravityAccountSlotId } from '@shared/antigravity';

import { antigravityCliIdentity } from '../../engine/antigravity/resolveAntigravity';
import { harnessEnabled } from '../../devHarness';

export interface AntigravityAccountEnvironment {
  slot: AntigravityAccountSlotId;
  isolated: boolean;
  credentialIsolated: boolean;
  env?: NodeJS.ProcessEnv;
  acpArgs: string[];
  catalogKey: string;
}

export interface AntigravityAccountEnvironmentOptions {
  rootDir: string;
  cliPath?: string;
  isolatedCredentialsSupported?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export function antigravityCredentialIsolated(
  slot: AntigravityAccountSlotId,
  options: { isolatedCredentialsSupported?: boolean; platform?: NodeJS.Platform },
): boolean {
  const platform = options.platform ?? process.platform;
  return slot === 1 || options.isolatedCredentialsSupported === true || (options.isolatedCredentialsSupported === undefined && platform === 'linux');
}

/**
 * 隔离槽环境变量白名单（按大写键匹配，保留原始大小写）：
 * 仅透传子进程运行 `agy` 与工作区工具所需的 OS / 终端 / 代理 / CA / 显示 / 工具链变量，
 * 绝不整包展开 `...process.env`，从根源阻断宿主 GCP / API / Antigravity / Keyring / XDG 泄露。
 */
const ISOLATED_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  // OS / shell / terminal / locale / temp / identity
  'PATH',
  'SHELL',
  'TERM',
  'COLORTERM',
  'FORCE_COLOR',
  'NO_COLOR',
  'CLICOLOR',
  'CLICOLOR_FORCE',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'LANG',
  'LANGUAGE',
  'TZ',
  'TMPDIR',
  'TEMP',
  'TMP',
  'USER',
  'LOGNAME',
  'USERNAME',
  'HOSTNAME',
  'COMPUTERNAME',
  'EDITOR',
  'VISUAL',
  'PAGER',
  // Windows OS runtime essentials
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'OS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_ARCHITEW6432',
  'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION',
  'NUMBER_OF_PROCESSORS',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'COMMONPROGRAMW6432',
  'PROGRAMDATA',
  'ALLUSERSPROFILE',
  'PUBLIC',
  'USERDOMAIN',
  'USERDOMAIN_ROAMINGPROFILE',
  'PSMODULEPATH',
  'DRIVERDATA',
  // Proxy & TLS / CA roots
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'FTP_PROXY',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS',
  'REQUESTS_CA_BUNDLE',
  'CURL_CA_BUNDLE',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'GRPC_DEFAULT_SSL_ROOTS_FILE_PATH',
  // Display / desktop IME (non-keyring)
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'XAUTHORITY',
  'GTK_IM_MODULE',
  'QT_IM_MODULE',
  'XMODIFIERS',
  'GLFW_IM_MODULE',
  'SDL_IM_MODULE',
  'QT_QPA_PLATFORM',
  'QT_QPA_PLATFORMTHEME',
  'ELECTRON_OZONE_PLATFORM_HINT',
  // SSH agent & non-credential Git overrides
  'SSH_AUTH_SOCK',
  'SSH_AGENT_PID',
  'GIT_EXEC_PATH',
  'GIT_TEMPLATE_DIR',
  'GIT_OPTIONAL_LOCKS',
  'GIT_EDITOR',
  'GIT_PAGER',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_SSL_CAINFO',
  'GIT_SSL_CAPATH',
  // Common developer toolchains (non-credential paths & registries)
  'NVM_DIR',
  'NVM_BIN',
  'NVM_INC',
  'FNM_DIR',
  'FNM_MULTISHELL_PATH',
  'VOLTA_HOME',
  'PNPM_HOME',
  'COREPACK_HOME',
  'BUN_INSTALL',
  'DENO_INSTALL',
  'DENO_DIR',
  'CARGO_HOME',
  'RUSTUP_HOME',
  'RUST_BACKTRACE',
  'RUST_LOG',
  'GOPATH',
  'GOROOT',
  'GOMODCACHE',
  'GOBIN',
  'GOCACHE',
  'GOPROXY',
  'GONOPROXY',
  'GONOSUMDB',
  'GOSUMDB',
  'JAVA_HOME',
  'JDK_HOME',
  'MAVEN_HOME',
  'GRADLE_USER_HOME',
  'ANDROID_HOME',
  'ANDROID_SDK_ROOT',
  'PYENV_ROOT',
  'VIRTUAL_ENV',
  'CONDA_PREFIX',
  'CONDA_EXE',
  'PYTHONUTF8',
  'PYTHONIOENCODING',
  'UV_INDEX_URL',
  'UV_DEFAULT_INDEX',
  'PIP_INDEX_URL',
  'PIP_EXTRA_INDEX_URL',
  'DOTNET_ROOT',
  'FLUTTER_ROOT',
  'PUB_HOSTED_URL',
  'FLUTTER_STORAGE_BASE_URL',
  'LD_LIBRARY_PATH',
  'DYLD_LIBRARY_PATH',
  'DYLD_FRAMEWORK_PATH',
  'DYLD_FALLBACK_LIBRARY_PATH',
  'PKG_CONFIG_PATH',
  'CC',
  'CXX',
  'MAKE',
  'DOCKER_HOST',
  'DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH',
]);

const ISOLATED_ENV_ALLOW_PREFIXES = ['LC_', 'NIX_'] as const;

/** 纵深防御黑名单：即便白名单被误改也不得透传宿主凭据 / GCP / 共享目录 / Keyring 变量。 */
const BLOCKED_ENV_EXACT: ReadonlySet<string> = new Set([
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'HOMEDRIVE',
  'HOMEPATH',
  'BROWSER',
]);

const BLOCKED_ENV_PREFIXES = [
  'GOOGLE_',
  'GCLOUD_',
  'CLOUDSDK_',
  'GEMINI_',
  'ANTIGRAVITY_',
  'VERTEX_',
  'CLOUD_CODE',
  'CODE_ASSIST',
  'GCP_',
  'XDG_',
  'GNOME_KEYRING_',
  'SECRET_SERVICE_',
  'KWALLET',
  'DBUS_',
] as const;

function isAllowedIsolatedEnvKey(upperKey: string): boolean {
  if (BLOCKED_ENV_EXACT.has(upperKey)) return false;
  if (BLOCKED_ENV_PREFIXES.some((prefix) => upperKey.startsWith(prefix))) return false;
  if (ISOLATED_ENV_ALLOWLIST.has(upperKey)) return true;
  return ISOLATED_ENV_ALLOW_PREFIXES.some((prefix) => upperKey.startsWith(prefix));
}

function buildIsolatedBaseEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (!isAllowedIsolatedEnvKey(upper)) continue;
    if (upper === 'PATH') {
      if (next.PATH === undefined || (!next.PATH && value) || (key === 'PATH' && value)) next.PATH = value;
      continue;
    }
    next[key] = value;
  }
  return next;
}

function windowsIsolatedEnv(home: string, platform: NodeJS.Platform): { dirs: string[]; env: NodeJS.ProcessEnv } {
  if (platform !== 'win32') return { dirs: [], env: {} };
  const appDataRoaming = join(home, 'AppData', 'Roaming');
  const appDataLocal = join(home, 'AppData', 'Local');
  const driveMatch = /^([A-Za-z]:)([\\/].*)$/.exec(home);
  return {
    dirs: [appDataRoaming, appDataLocal],
    env: {
      APPDATA: appDataRoaming,
      LOCALAPPDATA: appDataLocal,
      ...(driveMatch ? { HOMEDRIVE: driveMatch[1], HOMEPATH: driveMatch[2] } : {}),
    },
  };
}

export function antigravityAccountEnvironment(
  slot: AntigravityAccountSlotId,
  options: AntigravityAccountEnvironmentOptions,
): AntigravityAccountEnvironment {
  const catalogKey = `${antigravityCliIdentity(options.cliPath)}#account-${slot}`;
  const platform = options.platform ?? process.platform;
  const linuxFileCredentials = platform === 'linux';
  const credentialIsolated = antigravityCredentialIsolated(slot, {
    isolatedCredentialsSupported: options.isolatedCredentialsSupported,
    platform,
  });
  if (slot === 1) {
    if (harnessEnabled()) throw new Error('Antigravity shared account slot 1 is forbidden in Harness mode');
    return { slot, isolated: false, credentialIsolated, acpArgs: ['acp'], catalogKey };
  }
  const home = join(options.rootDir, 'accounts', `slot-${slot}`, 'home');
  const geminiDir = join(home, '.gemini');
  const appDataDir = 'antigravity-cli';
  const configDir = join(home, '.config');
  const cacheDir = join(home, '.cache');
  const dataDir = join(home, '.local', 'share');
  const stateDir = join(home, '.local', 'state');
  const appDataPath = join(geminiDir, appDataDir);
  const windowsIsolation = windowsIsolatedEnv(home, platform);
  for (const dir of [configDir, cacheDir, dataDir, stateDir, appDataPath, ...windowsIsolation.dirs]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  return {
    slot,
    isolated: true,
    credentialIsolated,
    env: {
      ...buildIsolatedBaseEnv(options.env ?? process.env),
      HOME: home,
      USERPROFILE: home,
      GEMINI_HOME: geminiDir,
      XDG_CONFIG_HOME: configDir,
      XDG_CACHE_HOME: cacheDir,
      XDG_DATA_HOME: dataDir,
      XDG_STATE_HOME: stateDir,
      ...windowsIsolation.env,
      ...(credentialIsolated && linuxFileCredentials ? { DBUS_SESSION_BUS_ADDRESS: 'unix:path=/dev/null', BROWSER: '/bin/true' } : {}),
    },
    acpArgs: ['acp', '--gemini-dir', geminiDir, '--app-data-dir', appDataDir],
    catalogKey,
  };
}
