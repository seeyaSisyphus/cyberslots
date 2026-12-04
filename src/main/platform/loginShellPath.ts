import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, posix } from 'node:path';

import { log } from '../log/logger';

export const LOGIN_SHELL_ENV_START = '__CYBERSLOTS_LOGIN_ENV_START__';
export const LOGIN_SHELL_ENV_END = '__CYBERSLOTS_LOGIN_ENV_END__';

const ALLOWED_LOGIN_ENV_KEYS = new Set([
  'PATH',
  'HOMEBREW_PREFIX',
  'NVM_DIR',
  'FNM_DIR',
  'VOLTA_HOME',
  'PNPM_HOME',
  'BUN_INSTALL',
  'CARGO_HOME',
  'NPM_CONFIG_PREFIX',
  'npm_config_prefix',
  'LANG',
]);

const DEFAULT_TIMEOUT_MS = 6000;
const POSIX_SUPPORTED_SHELLS = new Set(['zsh', 'bash', 'sh', 'ksh', 'dash']);

export interface DarwinPathPorts {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  dirExists: (path: string) => boolean;
  fileExists: (path: string) => boolean;
  readDir: (path: string) => string[];
  readFile?: (path: string) => string | undefined;
  execFile: (
    file: string,
    args: string[],
    options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; shell: false },
  ) => Promise<{ stdout: string; stderr: string }>;
}

function defaultReadFile(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

/** 轻量同步读取 `~/.npmrc` 中的 `prefix=` 配置（零子进程，支持引号与 `~/` 展开）。 */
export function readUserNpmrcPrefix(
  homeDir: string | undefined,
  readFile: (path: string) => string | undefined = defaultReadFile,
): string | undefined {
  const home = homeDir?.trim();
  if (!home) return undefined;
  const content = readFile(posix.join(home, '.npmrc'));
  if (!content) return undefined;
  let found: string | undefined;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const match = /^prefix\s*=\s*(.+?)\s*$/.exec(line);
    if (!match?.[1]) continue;
    let value = match[1].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1).trim();
    }
    if (!value) continue;
    if (value === '~') value = home;
    else if (value.startsWith('~/')) value = posix.join(home, value.slice(2));
    if (value.startsWith('/')) found = value;
  }
  return found;
}

/** 解析用户自定义 npm 全局 prefix（大小写环境变量 + `~/.npmrc` 兜底，零子进程）。 */
export function resolveNpmConfigPrefix(
  homeDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  readFile: (path: string) => string | undefined = defaultReadFile,
): string | undefined {
  const raw = env.NPM_CONFIG_PREFIX?.trim() || env.npm_config_prefix?.trim();
  if (raw) {
    const home = homeDir?.trim();
    if (home && raw === '~') return home;
    if (home && raw.startsWith('~/')) return posix.join(home, raw.slice(2));
    return raw;
  }
  return readUserNpmrcPrefix(homeDir, readFile);
}

function defaultDirExists(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function defaultReadDir(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

function defaultExecFile(
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; maxBuffer: number; shell: false },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      env: options.env,
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let sigkillTimer: ReturnType<typeof setTimeout> | undefined;

    const killGroup = (signal: NodeJS.Signals): void => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          /* ignore ESRCH */
        }
      }
    };

    const finish = (err: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      if (err) reject(err);
      else {
        resolve({
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      }
    };

    const timeoutTimer = setTimeout(() => {
      killGroup('SIGTERM');
      sigkillTimer = setTimeout(() => {
        killGroup('SIGKILL');
        finish(new Error('ETIMEDOUT'));
      }, 250);
      sigkillTimer.unref?.();
    }, options.timeout);
    timeoutTimer.unref?.();

    const pushChunk = (target: Buffer[], chunk: Buffer): void => {
      totalBytes += chunk.length;
      if (totalBytes <= options.maxBuffer) target.push(chunk);
    };

    child.stdout?.on('data', (chunk: Buffer) => pushChunk(stdoutChunks, chunk));
    child.stderr?.on('data', (chunk: Buffer) => pushChunk(stderrChunks, chunk));
    child.once('error', (err) => finish(err));
    child.once('close', (code) => {
      if (code === 0) finish(null);
      else finish(new Error(`login shell exited with code ${code ?? 'null'}`));
    });
  });
}

function defaultPorts(): DarwinPathPorts {
  return {
    platform: process.platform,
    env: process.env,
    homeDir: homedir(),
    dirExists: defaultDirExists,
    fileExists: (path) => existsSync(path),
    readDir: defaultReadDir,
    execFile: defaultExecFile,
  };
}

function parseSemverTuple(name: string): [number, number, number] {
  const clean = name.replace(/^v/, '');
  const parts = clean.split('.').map((part) => Number.parseInt(part, 10));
  const p0 = parts[0] ?? 0;
  const p1 = parts[1] ?? 0;
  const p2 = parts[2] ?? 0;
  return [
    Number.isFinite(p0) ? p0 : 0,
    Number.isFinite(p1) ? p1 : 0,
    Number.isFinite(p2) ? p2 : 0,
  ];
}

function compareSemverDesc(a: string, b: string): number {
  const va = parseSemverTuple(a);
  const vb = parseSemverTuple(b);
  for (let i = 0; i < 3; i += 1) {
    const ai = va[i] ?? 0;
    const bi = vb[i] ?? 0;
    if (ai !== bi) return bi - ai;
  }
  return b.localeCompare(a);
}

/** Enumerate sorted macOS nvm & fnm node version bin dirs (`<dir>/bin`), newest semver first. */
export function darwinManagedNodeBinDirs(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
  readDir: (path: string) => string[] = defaultReadDir,
): string[] {
  if (!homeDir) return [];
  const out: string[] = [];
  const fnmDir = env.FNM_DIR?.trim();
  if (fnmDir) out.push(posix.join(fnmDir, 'aliases', 'default', 'bin'));
  out.push(
    posix.join(homeDir, 'Library', 'Application Support', 'fnm', 'aliases', 'default', 'bin'),
    posix.join(homeDir, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
    posix.join(homeDir, '.fnm', 'aliases', 'default', 'bin'),
  );
  const fnmBases = [
    fnmDir ? posix.join(fnmDir, 'node-versions') : undefined,
    posix.join(homeDir, 'Library', 'Application Support', 'fnm', 'node-versions'),
    posix.join(homeDir, '.local', 'share', 'fnm', 'node-versions'),
  ].filter((v): v is string => Boolean(v));
  for (const base of fnmBases) {
    const vers = readDir(base)
      .filter((entry) => /^v?\d+/.test(entry))
      .sort(compareSemverDesc);
    for (const version of vers) {
      out.push(posix.join(base, version, 'installation', 'bin'));
    }
  }
  const nvmDir = env.NVM_DIR?.trim() || posix.join(homeDir, '.nvm');
  const nvmNodesDir = posix.join(nvmDir, 'versions', 'node');
  const versions = readDir(nvmNodesDir)
    .filter((entry) => /^v?\d+/.test(entry))
    .sort(compareSemverDesc);
  for (const version of versions) {
    out.push(posix.join(nvmNodesDir, version, 'bin'));
  }
  return out;
}

/** Enumerate static candidate binary directories commonly populated by macOS toolchains. */
export function darwinStaticBinDirs(
  homeDir: string,
  env: NodeJS.ProcessEnv = process.env,
  ports: Pick<DarwinPathPorts, 'dirExists' | 'readDir' | 'readFile'> = {
    dirExists: defaultDirExists,
    readDir: defaultReadDir,
    readFile: defaultReadFile,
  },
): string[] {
  const candidates: string[] = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    '/opt/local/bin',
    '/opt/local/sbin',
  ];

  if (homeDir) {
    const bunInstall = env.BUN_INSTALL?.trim() || posix.join(homeDir, '.bun');
    const cargoHome = env.CARGO_HOME?.trim() || posix.join(homeDir, '.cargo');
    const voltaHome = env.VOLTA_HOME?.trim() || posix.join(homeDir, '.volta');
    const pnpmHome = env.PNPM_HOME?.trim();
    const npmPrefix = resolveNpmConfigPrefix(homeDir, env, ports.readFile);

    candidates.push(
      posix.join(homeDir, '.local', 'bin'),
      posix.join(homeDir, '.local', 'node', 'bin'),
      posix.join(homeDir, '.local', 'node', 'lib', 'node_modules', '.bin'),
      posix.join(homeDir, '.opencode', 'bin'),
      posix.join(bunInstall, 'bin'),
      posix.join(cargoHome, 'bin'),
      posix.join(voltaHome, 'bin'),
    );
    if (npmPrefix) {
      candidates.push(
        posix.join(npmPrefix, 'bin'),
        posix.join(npmPrefix, 'lib', 'node_modules', '.bin'),
      );
    }
    if (pnpmHome) candidates.push(pnpmHome);
    candidates.push(
      posix.join(homeDir, 'Library', 'pnpm'),
      posix.join(homeDir, '.local', 'share', 'pnpm'),
      posix.join(homeDir, '.npm-global', 'bin'),
      posix.join(homeDir, '.asdf', 'shims'),
      posix.join(homeDir, '.local', 'share', 'mise', 'shims'),
      ...darwinManagedNodeBinDirs(homeDir, env, ports.readDir),
    );
  }

  candidates.push('/usr/bin', '/bin', '/usr/sbin', '/sbin');

  const seen = new Set<string>();
  const existing: string[] = [];
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    if (ports.dirExists(dir)) existing.push(dir);
  }
  return existing;
}

/** Merge `:`-separated POSIX PATH segments while preserving first-seen order. */
export function mergeDarwinPath(primaryPath: string | undefined, extraPaths: Array<string | undefined>): string {
  const seen = new Set<string>();
  const merged: string[] = [];
  const pushAll = (raw: string | undefined): void => {
    if (!raw) return;
    for (const part of raw.split(':')) {
      const trimmed = part.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      merged.push(trimmed);
    }
  };
  pushAll(primaryPath);
  for (const extra of extraPaths) {
    pushAll(extra);
  }
  return merged.join(':');
}

/** Extract allowlisted env vars enclosed by `__CYBERSLOTS_LOGIN_ENV_START__` / `_END__`. */
export function parseLoginShellEnvMarker(stdout: string): Record<string, string> {
  const startIdx = stdout.indexOf(LOGIN_SHELL_ENV_START);
  if (startIdx < 0) return {};
  const afterStart = startIdx + LOGIN_SHELL_ENV_START.length;
  const endIdx = stdout.indexOf(LOGIN_SHELL_ENV_END, afterStart);
  if (endIdx < 0) return {};

  const block = stdout.slice(afterStart, endIdx);
  const parsed: Record<string, string> = {};
  for (const rawLine of block.split(/\r?\n/)) {
    const eq = rawLine.indexOf('=');
    if (eq <= 0) continue;
    const key = rawLine.slice(0, eq).trim();
    if (!ALLOWED_LOGIN_ENV_KEYS.has(key)) continue;
    const value = rawLine.slice(eq + 1).trim();
    if (value) parsed[key] = value;
  }
  return parsed;
}

/** Synchronously append existing macOS toolchain bin directories missing from `env.PATH`. */
export function applyDarwinStaticPathFallback(overrides: Partial<DarwinPathPorts> = {}): string {
  const ports = { ...defaultPorts(), ...overrides };
  if (ports.platform !== 'darwin') return ports.env.PATH ?? '';
  const staticDirs = darwinStaticBinDirs(ports.homeDir, ports.env, ports);
  const merged = mergeDarwinPath(ports.env.PATH, staticDirs);
  if (merged) ports.env.PATH = merged;
  return merged;
}

export function resolveLoginShellCommand(
  ports: Pick<DarwinPathPorts, 'env' | 'fileExists'>,
): { shell: string; args: string[] } | null {
  // Parameter expansion `${VAR-}` prevents `set -u` / `setopt nounset` from aborting printf on unset vars.
  const printfCmd =
    `printf '${LOGIN_SHELL_ENV_START}\\n` +
    'PATH=%s\\nHOMEBREW_PREFIX=%s\\nNVM_DIR=%s\\nFNM_DIR=%s\\nVOLTA_HOME=%s\\nPNPM_HOME=%s\\nBUN_INSTALL=%s\\nCARGO_HOME=%s\\nNPM_CONFIG_PREFIX=%s\\nnpm_config_prefix=%s\\nLANG=%s\\n' +
    `${LOGIN_SHELL_ENV_END}\\n' ` +
    '"${PATH-}" "${HOMEBREW_PREFIX-}" "${NVM_DIR-}" "${FNM_DIR-}" "${VOLTA_HOME-}" "${PNPM_HOME-}" "${BUN_INSTALL-}" "${CARGO_HOME-}" "${NPM_CONFIG_PREFIX-}" "${npm_config_prefix-}" "${LANG-}"';

  const configured = ports.env.SHELL?.trim();
  if (configured && ports.fileExists(configured)) {
    const name = basename(configured);
    if (POSIX_SUPPORTED_SHELLS.has(name)) {
      return { shell: configured, args: ['-ilc', printfCmd] };
    }
    if (name === 'fish') {
      const fishCmd =
        `printf '${LOGIN_SHELL_ENV_START}\\nPATH=%s\\n${LOGIN_SHELL_ENV_END}\\n' (string join : $PATH)`;
      return { shell: configured, args: ['-ilc', fishCmd] };
    }
  }
  for (const fallback of ['/bin/zsh', '/bin/bash', '/bin/sh']) {
    if (ports.fileExists(fallback)) {
      return { shell: fallback, args: ['-ilc', printfCmd] };
    }
  }
  return null;
}

/**
 * Hydrate `env` on macOS from the user's interactive login shell (`$SHELL -ilc`) with a hard timeout.
 * Falls back silently to static PATH entries when the probe fails or times out.
 */
let sharedLoginEnvReady: Promise<unknown> | undefined;

export function setDarwinLoginShellEnvReady(ready: Promise<unknown>): void {
  sharedLoginEnvReady = ready;
}

export async function waitForDarwinLoginShellEnv(): Promise<void> {
  await sharedLoginEnvReady;
}

export async function hydrateDarwinLoginShellEnv(
  overrides: Partial<DarwinPathPorts> & { timeoutMs?: number } = {},
): Promise<{ applied: boolean; path: string; extractedKeys: string[] }> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, ...rest } = overrides;
  const ports = { ...defaultPorts(), ...rest };
  if (ports.platform !== 'darwin') {
    return { applied: false, path: ports.env.PATH ?? '', extractedKeys: [] };
  }

  const cmd = resolveLoginShellCommand(ports);
  if (!cmd) {
    const path = applyDarwinStaticPathFallback(ports);
    return { applied: false, path, extractedKeys: [] };
  }

  try {
    const { stdout } = await ports.execFile(cmd.shell, cmd.args, {
      env: ports.env,
      timeout: timeoutMs,
      maxBuffer: 256 * 1024,
      shell: false,
    });
    const extracted = parseLoginShellEnvMarker(stdout);
    const extractedKeys = Object.keys(extracted);
    if (extractedKeys.length === 0) {
      log.warn('app.startup', 'darwin login shell produced no env markers; falling back to static PATH', {
        shell: cmd.shell,
      });
      const path = applyDarwinStaticPathFallback(ports);
      return { applied: false, path, extractedKeys: [] };
    }

    for (const [key, value] of Object.entries(extracted)) {
      if (key === 'PATH') continue;
      if (!ports.env[key]) {
        ports.env[key] = value;
      }
    }

    // 在应用登录 shell 导出的环境变量（NPM_CONFIG_PREFIX / NVM_DIR / VOLTA_HOME 等）之后再计算静态目录。
    const staticDirs = darwinStaticBinDirs(ports.homeDir, ports.env, ports);
    const mergedPath = mergeDarwinPath(extracted.PATH, [ports.env.PATH, ...staticDirs]);
    if (mergedPath) ports.env.PATH = mergedPath;
    return { applied: true, path: mergedPath, extractedKeys };
  } catch (err) {
    log.warn('app.startup', 'darwin login shell hydration failed; falling back to static PATH', {
      shell: cmd.shell,
      reason: err instanceof Error ? err.message : String(err),
    });
    const path = applyDarwinStaticPathFallback(ports);
    return { applied: false, path, extractedKeys: [] };
  }
}
