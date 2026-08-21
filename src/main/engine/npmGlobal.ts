/**
 * npmGlobal — discover the same npm global package across multiple npm
 * prefixes and pick the newest installed version.
 *
 * Windows commonly ends up with several global node_modules roots:
 *   - %APPDATA%\npm\node_modules        (npm default prefix)
 *   - %LOCALAPPDATA%\nodejs\node_modules (node installer prefix)
 *   - %ProgramFiles%\nodejs\node_modules
 *   - PATH entries ending in `npm` / `nodejs`
 * The CLI shims on PATH resolve through the first matching prefix, but our
 * resolvers historically hard-coded only %APPDATA%\npm. That made the app
 * spawn an old copy even after `npm i -g` updated a different prefix.
 *
 * This module scans every known global root and returns the install with the
 * highest semver, so upgrading any one npm prefix is enough — no duplicate
 * package upgrades or explicit CLI path settings are required.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, delimiter, dirname, join, normalize } from 'node:path';

export interface NpmPackageHit {
  /** Absolute path to the installed package root (…/node_modules/<package>). */
  packageRoot: string;
  version: string;
}

function pathEntries(): string[] {
  const raw = process.env.Path ?? process.env.PATH ?? '';
  return raw.split(delimiter).map((p) => p.trim().replace(/^"|"$/g, '')).filter(Boolean);
}

/** Known global node_modules roots. PATH-derived roots come first so the
 *  PATH resolution order acts as the tie-breaker for equal versions. */
export function npmNodeModulesRoots(): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (p: string | undefined): void => {
    if (!p) return;
    const n = normalize(p);
    const key = process.platform === 'win32' ? n.toLowerCase() : n;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(n);
  };

  // 1) Roots derived from PATH entries. These reflect what the shell would
  //    actually execute first; equal versions therefore follow PATH order.
  for (const entry of pathEntries()) {
    const lower = process.platform === 'win32' ? entry.toLowerCase() : entry;
    if (basename(lower) === 'npm' || basename(lower) === 'nodejs') {
      push(join(entry, 'node_modules'));
    }
  }

  // 2) Environment-derived roots that may not be on PATH (nvm, custom prefixes).
  const env = process.env as Record<string, string | undefined>;
  push(env.APPDATA ? join(env.APPDATA, 'npm', 'node_modules') : undefined);
  push(env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'nodejs', 'node_modules') : undefined);
  // pnpm global 根形如 %LOCALAPPDATA%\pnpm\global\<store-version>\node_modules。
  const pnpmGlobal = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'pnpm', 'global') : undefined;
  if (pnpmGlobal) {
    try {
      for (const name of readdirSync(pnpmGlobal)) push(join(pnpmGlobal, name, 'node_modules'));
    } catch {
      /* pnpm 未安装/目录不可读 */
    }
  }
  push(env.ProgramFiles ? join(env.ProgramFiles, 'nodejs', 'node_modules') : undefined);
  push(env['ProgramFiles(x86)'] ? join(env['ProgramFiles(x86)']!, 'nodejs', 'node_modules') : undefined);
  push(env.NVM_SYMLINK ? join(env.NVM_SYMLINK, 'node_modules') : undefined);
  push(env.NVM_HOME ? join(env.NVM_HOME, 'node_modules') : undefined);

  // 3) Common POSIX roots.
  if (process.platform !== 'win32') {
    push('/usr/local/lib/node_modules');
    push('/usr/lib/node_modules');
    push(env.HOME ? join(env.HOME, '.npm-global', 'lib', 'node_modules') : undefined);
    // PATH entries like <prefix>/bin → common npm layout <prefix>/lib/node_modules.
    for (const entry of pathEntries()) {
      if (basename(entry) === 'bin') {
        push(join(dirname(entry), 'lib', 'node_modules'));
      }
    }
  }

  return out;
}

interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

function parseVersion(v: string): ParsedVersion | undefined {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(v.trim());
  if (!m) return undefined;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ?? null,
  };
}

/** Compare two semver-like versions. Stable releases sort above prereleases;
 *  unparseable versions fall back to localeCompare. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa && pb) {
    if (pa.major !== pb.major) return pa.major - pb.major;
    if (pa.minor !== pb.minor) return pa.minor - pb.minor;
    if (pa.patch !== pb.patch) return pa.patch - pb.patch;
    if (pa.prerelease === pb.prerelease) return 0;
    if (pa.prerelease === null) return 1;
    if (pb.prerelease === null) return -1;
    return pa.prerelease.localeCompare(pb.prerelease);
  }
  return a.localeCompare(b);
}

function readPackageVersion(packageJson: string): string | undefined {
  try {
    if (!existsSync(packageJson)) return undefined;
    const raw = readFileSync(packageJson, 'utf8').replace(/^\uFEFF/, '');
    const pkg = JSON.parse(raw) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Return the highest-version install of packageRel across all known npm
 *  global roots. packageRel is relative to node_modules, e.g.
 *  `@moonshot-ai/kimi-code` or `opencode-ai`. */
export function newestNpmPackage(packageRel: string): NpmPackageHit | undefined {
  let best: NpmPackageHit | undefined;
  for (const nodeModules of npmNodeModulesRoots()) {
    const packageRoot = join(nodeModules, packageRel);
    const version = readPackageVersion(join(packageRoot, 'package.json'));
    if (version === undefined) continue;
    if (!best || compareVersions(version, best.version) > 0) {
      best = { packageRoot, version };
    }
  }
  return best;
}
