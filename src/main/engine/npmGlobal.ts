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
 *
 * 平台与 env 可注入：roots 的**文本解析**按传入平台选择 win32/posix 语义
 * （路径形态判断仍走 `pathFlavor`，跨平台样本不依赖宿主），实际要执行的 shim
 * 后缀则由 `platform/npmExecutable` 按宿主平台选择。生产调用不传参，行为与
 * 旧实现逐字节一致。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';

import { resolveNpmConfigPrefix } from '../platform/loginShellPath';
import { pathEntriesFor } from '../platform/processEnv';
import { pathKeyOf, pathNameKey } from '../util/pathFlavor';
import { compareSemver } from './semver';

export interface NpmPackageHit {
  /** Absolute path to the installed package root (…/node_modules/<package>). */
  packageRoot: string;
  version: string;
}

export interface NpmGlobalRootsOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

/** Known global node_modules roots. PATH-derived roots come first so the
 *  PATH resolution order acts as the tie-breaker for equal versions. */
export function npmNodeModulesRoots(options: NpmGlobalRootsOptions = {}): string[] {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const ops = platform === 'win32' ? win32 : posix;
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (p: string | undefined): void => {
    if (!p) return;
    const n = ops.normalize(p);
    const key = pathKeyOf(n);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(n);
  };
  const entries = pathEntriesFor(env, platform);

  // 1) Roots derived from PATH entries. These reflect what the shell would
  //    actually execute first; equal versions therefore follow PATH order.
  for (const entry of entries) {
    const name = pathNameKey(entry);
    if (name === 'npm' || name === 'nodejs') {
      push(ops.join(entry, 'node_modules'));
    }
  }

  // 2) Environment-derived roots that may not be on PATH (nvm, custom prefixes).
  push(env.APPDATA ? ops.join(env.APPDATA, 'npm', 'node_modules') : undefined);
  push(env.LOCALAPPDATA ? ops.join(env.LOCALAPPDATA, 'nodejs', 'node_modules') : undefined);
  // pnpm global 根形如 %LOCALAPPDATA%\pnpm\global\<store-version>\node_modules。
  const pnpmGlobal = env.LOCALAPPDATA ? ops.join(env.LOCALAPPDATA, 'pnpm', 'global') : undefined;
  if (pnpmGlobal) {
    try {
      for (const name of readdirSync(pnpmGlobal)) push(ops.join(pnpmGlobal, name, 'node_modules'));
    } catch {
      /* pnpm 未安装/目录不可读 */
    }
  }
  push(env.ProgramFiles ? ops.join(env.ProgramFiles, 'nodejs', 'node_modules') : undefined);
  push(env['ProgramFiles(x86)'] ? ops.join(env['ProgramFiles(x86)'], 'nodejs', 'node_modules') : undefined);
  push(env.NVM_SYMLINK ? ops.join(env.NVM_SYMLINK, 'node_modules') : undefined);
  push(env.NVM_HOME ? ops.join(env.NVM_HOME, 'node_modules') : undefined);

  // 3) Common POSIX roots.
  if (platform !== 'win32') {
    if (platform === 'darwin') {
      push('/opt/homebrew/lib/node_modules');
      push('/opt/local/lib/node_modules');
      if (env.HOME) {
        const darwinPnpmGlobal = ops.join(env.HOME, 'Library', 'pnpm', 'global');
        try {
          for (const name of readdirSync(darwinPnpmGlobal)) {
            push(ops.join(darwinPnpmGlobal, name, 'node_modules'));
          }
        } catch {
          /* pnpm not installed */
        }
      }
      const fnmBases = [
        env.FNM_DIR ? ops.join(env.FNM_DIR, 'node-versions') : undefined,
        env.HOME ? ops.join(env.HOME, 'Library', 'Application Support', 'fnm', 'node-versions') : undefined,
        env.HOME ? ops.join(env.HOME, '.local', 'share', 'fnm', 'node-versions') : undefined,
      ].filter((v): v is string => Boolean(v));
      for (const fnmBase of fnmBases) {
        try {
          for (const ver of readdirSync(fnmBase)) {
            push(ops.join(fnmBase, ver, 'installation', 'lib', 'node_modules'));
          }
        } catch {
          /* fnm not installed */
        }
      }
      const nvmNodes = env.NVM_DIR
        ? ops.join(env.NVM_DIR, 'versions', 'node')
        : env.HOME
          ? ops.join(env.HOME, '.nvm', 'versions', 'node')
          : undefined;
      if (nvmNodes) {
        try {
          for (const ver of readdirSync(nvmNodes)) {
            push(ops.join(nvmNodes, ver, 'lib', 'node_modules'));
          }
        } catch {
          /* nvm not installed */
        }
      }
    }
    push('/usr/local/lib/node_modules');
    push('/usr/lib/node_modules');
    const npmPrefix = resolveNpmConfigPrefix(env.HOME, env);
    push(npmPrefix ? ops.join(npmPrefix, 'lib', 'node_modules') : undefined);
    const bunRoot = env.BUN_INSTALL || (env.HOME ? ops.join(env.HOME, '.bun') : undefined);
    push(bunRoot ? ops.join(bunRoot, 'install', 'global', 'node_modules') : undefined);
    if (env.PNPM_HOME) {
      const pnpmHomeGlobal = ops.join(env.PNPM_HOME, 'global');
      try {
        for (const name of readdirSync(pnpmHomeGlobal)) {
          push(ops.join(pnpmHomeGlobal, name, 'node_modules'));
        }
      } catch {
        /* pnpm not installed */
      }
    }
    push(env.HOME ? ops.join(env.HOME, '.npm-global', 'lib', 'node_modules') : undefined);
    push(env.HOME ? ops.join(env.HOME, '.local', 'node', 'lib', 'node_modules') : undefined);
    // PATH entries like <prefix>/bin → common npm layout <prefix>/lib/node_modules.
    for (const entry of entries) {
      if (pathNameKey(entry) === 'bin') {
        push(ops.join(ops.dirname(entry), 'lib', 'node_modules'));
      }
    }
  }

  return out;
}

/** Compare two semver-like versions. Stable releases sort above prereleases;
 *  unparseable versions fall back to localeCompare. */
export function compareVersions(a: string, b: string): number {
  return compareSemver(a, b);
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
