/**
 * customAcpRuntime — 自定义 ACP 引擎的 Node.js 运行时解析器（零子进程）。
 *
 * 解决原生模块 ABI 失配（如 MiniMax Code 随附 Node 22 ABI 127 的 `better-sqlite3`，
 * 在 Electron 内置 Node 24 ABI 149 或 PATH Node ABI 137 下加载失败）：
 *  1. 显式配置 `profile.nodeRuntime`（用户手动指定，失败即 fail-closed 绝不静默降级）；
 *  2. 随附 / 同目录运行时（shim 锚定解释器 → shim 同目录 `node(.exe)` → 私有安装根下随附目录）；
 *  3. 系统 PATH 上的原生 `node(.exe)`（排除 `.cmd`/`.ps1` shim 与 Electron 自身）；
 *  4. Electron 内置运行时兜底（`process.execPath` + `ELECTRON_RUN_AS_NODE=1`）。
 *
 * 严格约束：
 *  - 零子进程执行（不触发 `spawnSync` 阻塞主进程或破坏只读自动发现红线）；
 *  - 拒绝 UNC 路径、`.asar` 路径与套娃脚本 shim 作为运行时；
 *  - 私有安装根子目录扫描有界（每层最多 64 项、跳过 `node_modules`、排除系统/共享全局目录）。
 */

import { access, readdir, readFile, stat } from 'node:fs/promises';
import { constants, existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, posix, win32 } from 'node:path';

import {
  extractShimBundledInterpreters,
  extractShimNpmPackageHint,
  findCommandOnPath,
  isBareCommand,
  isExecutableFile,
  isShimScript,
  isUncPath,
  stripSurroundingQuotes,
} from '../platform/cliExecutable';
import { isWindowsPath, pathKeyOf } from '../util/pathFlavor';

export type CustomAcpRuntimeSource = 'explicit' | 'bundled' | 'system' | 'electron' | 'direct';

export interface CustomAcpRuntimeLookupOptions {
  readonly entryPath: string;
  readonly shimPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly execPath?: string;
  readonly homeDir?: string;
}

export type ExplicitNodeRuntimeResult =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly message: string };

const MAX_RUNTIME_DIR_ENTRIES = 64;
const VERSIONED_NODE_DIR_RE = /^(?:node(?:js)?[-_.]v?\d|v?\d+\.\d+)/i;

function pathOpsFor(filePath: string, platform: NodeJS.Platform): typeof win32 | typeof posix {
  if (isWindowsPath(filePath)) return win32;
  return platform === 'win32' && !posix.isAbsolute(filePath) ? win32 : posix;
}

function canonicalRealpathSync(filePath: string): string {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(filePath) : realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function comparablePath(filePath: string, platform: NodeJS.Platform): string {
  if (platform === 'win32' || isWindowsPath(filePath)) {
    return pathKeyOf(filePath);
  }
  const cleaned = filePath.replace(/\/+$/, '') || '/';
  return cleaned.startsWith('/') ? posix.resolve(cleaned) : posix.normalize(cleaned);
}

export function sameExecutablePath(
  a: string,
  b: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!a || !b) return false;
  if ((process.platform === 'win32') === (platform === 'win32')) {
    return comparablePath(canonicalRealpathSync(a), platform) === comparablePath(canonicalRealpathSync(b), platform);
  }
  return comparablePath(a, platform) === comparablePath(b, platform);
}

function isSafeRuntimeBinaryPath(candidate: string): boolean {
  if (!candidate || candidate.includes('\0')) return false;
  if (isUncPath(candidate)) return false;
  if (/\.asar(?:[\\/]|$)/i.test(candidate)) return false;
  if (isShimScript(candidate)) return false;
  return true;
}

function isUsableRuntimeSync(
  candidate: string,
  platform: NodeJS.Platform,
  execPath: string,
  allowSelf = false,
): string | undefined {
  if (!isSafeRuntimeBinaryPath(candidate)) return undefined;
  if (!isExecutableFile(candidate, platform)) return undefined;
  const real = canonicalRealpathSync(candidate);
  if (!isSafeRuntimeBinaryPath(real) || !existsSync(real)) return undefined;
  if (!allowSelf && sameExecutablePath(real, execPath, platform)) return undefined;
  return real;
}

async function isUsableRuntimeAsync(
  candidate: string,
  platform: NodeJS.Platform,
  execPath: string,
): Promise<string | undefined> {
  if (!isSafeRuntimeBinaryPath(candidate)) return undefined;
  try {
    const st = await stat(candidate);
    if (!st.isFile()) return undefined;
    if (platform !== 'win32') {
      await access(candidate, constants.X_OK);
    }
  } catch {
    return undefined;
  }
  const real = canonicalRealpathSync(candidate);
  if (!isSafeRuntimeBinaryPath(real)) return undefined;
  if (sameExecutablePath(real, execPath, platform)) return undefined;
  return real;
}

/** 解析并强校验用户显式配置的 `profile.nodeRuntime`（失败即 fail-closed）。 */
export function resolveExplicitNodeRuntime(
  rawRuntime: string,
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): ExplicitNodeRuntimeResult {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const trimmed = stripSurroundingQuotes(rawRuntime);
  if (!trimmed || trimmed.includes('\0')) {
    return { ok: false, message: 'Configured Node.js runtime path is empty or invalid.' };
  }
  if (isUncPath(trimmed)) {
    return { ok: false, message: 'Network UNC paths are not allowed for Node.js runtime.' };
  }
  if (isShimScript(trimmed)) {
    return {
      ok: false,
      message: `Node.js runtime must be a direct binary (e.g. node / node.exe), not a wrapper script: ${trimmed}`,
    };
  }
  if (/\.asar(?:[\\/]|$)/i.test(trimmed)) {
    return { ok: false, message: `Invalid Node.js runtime path: ${trimmed}` };
  }

  let candidate: string | undefined;
  if (isBareCommand(trimmed)) {
    candidate = findCommandOnPath(
      trimmed,
      { env, platform },
      (hit) => isSafeRuntimeBinaryPath(hit),
    );
    if (!candidate) {
      return { ok: false, message: `Configured Node.js runtime not found on PATH: ${trimmed}` };
    }
  } else if (isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    if (isExecutableFile(trimmed, platform)) {
      candidate = trimmed;
    } else if (platform === 'win32' && !/\.(?:exe|com|cmd|bat|ps1)$/i.test(trimmed)) {
      for (const ext of ['.exe', '.com']) {
        const withExt = `${trimmed}${ext}`;
        if (isExecutableFile(withExt, platform)) {
          candidate = withExt;
          break;
        }
      }
    }
    if (!candidate) {
      return { ok: false, message: `Configured Node.js runtime not found or not executable: ${trimmed}` };
    }
  } else {
    return { ok: false, message: `Configured Node.js runtime must be an absolute path or PATH command: ${trimmed}` };
  }

  const real = canonicalRealpathSync(candidate);
  if (!isSafeRuntimeBinaryPath(real) || !existsSync(real)) {
    return { ok: false, message: `Configured Node.js runtime could not be resolved: ${trimmed}` };
  }
  return { ok: true, path: real };
}

function isGenericSharedDir(
  dir: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): boolean {
  const ops = pathOpsFor(dir, platform);
  const normalized = ops.normalize(dir).replace(/[\\/]+$/, '');
  if (!normalized || normalized === '/' || /^[A-Za-z]:$/i.test(normalized)) return true;

  const key = comparablePath(normalized, platform);
  const home = homeDir.trim();
  const addSet = new Set<string>();
  const add = (p: string | undefined): void => {
    if (!p?.trim()) return;
    addSet.add(comparablePath(p, platform));
  };

  add(home);

  if (platform === 'win32' || isWindowsPath(dir)) {
    const localAppData = env.LOCALAPPDATA?.trim() || (home ? win32.join(home, 'AppData', 'Local') : '');
    const appData = env.APPDATA?.trim() || (home ? win32.join(home, 'AppData', 'Roaming') : '');
    const pf = env.ProgramFiles?.trim() || 'C:\\Program Files';
    const pf86 = env['ProgramFiles(x86)']?.trim() || 'C:\\Program Files (x86)';
    const winDir = env.SystemRoot?.trim() || 'C:\\Windows';
    add(winDir);
    add(pf);
    add(pf86);
    if (home) {
      add(win32.join(home, 'AppData'));
      add(win32.join(home, 'scoop'));
      add(win32.join(home, 'scoop', 'shims'));
      add(win32.join(home, '.local'));
      add(win32.join(home, '.local', 'bin'));
      // 通用全局 npm / yarn 前缀同样是共享目录：其下 `runtime/` 不得当成私有随附运行时
      // （与 POSIX 清单对齐，避免 win32 分支漏排除导致同一布局在两平台结论相反）。
      add(win32.join(home, '.npm-global'));
      add(win32.join(home, '.npm-global', 'bin'));
      add(win32.join(home, '.yarn'));
      add(win32.join(home, '.yarn', 'bin'));
      add(win32.join(home, '.bun'));
      add(win32.join(home, '.bun', 'bin'));
      add(win32.join(home, '.volta'));
      add(win32.join(home, '.volta', 'bin'));
      add(win32.join(home, '.asdf'));
      add(win32.join(home, '.asdf', 'shims'));
    }
    add(localAppData);
    add(appData);
    if (appData) add(win32.join(appData, 'npm'));
    if (localAppData) {
      add(win32.join(localAppData, 'pnpm'));
      add(win32.join(localAppData, 'Yarn'));
      add(win32.join(localAppData, 'Programs'));
      add(win32.join(localAppData, 'Microsoft'));
      add(win32.join(localAppData, 'Microsoft', 'WinGet', 'Links'));
    }
    return addSet.has(key);
  }

  for (const sysDir of [
    '/usr',
    '/usr/local',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/sbin',
    '/opt',
    '/opt/homebrew',
    '/opt/homebrew/bin',
    '/opt/local',
    '/opt/local/bin',
    '/snap',
    '/snap/bin',
    '/nix',
    '/tmp',
    '/var',
    '/etc',
  ]) {
    add(sysDir);
  }
  if (home) {
    for (const rel of [
      '.local',
      '.local/bin',
      '.local/share',
      '.local/share/pnpm',
      '.local/share/mise',
      '.local/share/mise/shims',
      '.npm-global',
      '.npm-global/bin',
      '.yarn',
      '.yarn/bin',
      '.bun',
      '.bun/bin',
      '.volta',
      '.volta/bin',
      '.asdf',
      '.asdf/shims',
      '.nix-profile',
      '.nix-profile/bin',
      'Library/pnpm',
    ]) {
      add(posix.join(home, rel));
    }
  }
  return addSet.has(key);
}

/** 提取 `entryPath` 最外层 `node_modules` 之上的安装根目录（例如 `~/.minimax-code`）。 */
function deriveInstallRoots(
  entryPath: string,
  shimPath: string | undefined,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homeDir: string,
): string[] {
  const ops = pathOpsFor(shimPath ?? entryPath, platform);
  const rawRoots: string[] = [];

  if (shimPath) {
    const shimDir = ops.dirname(shimPath);
    rawRoots.push(shimDir);
    if (ops.basename(shimDir).toLowerCase() === 'bin') {
      rawRoots.push(ops.dirname(shimDir));
    }
  }

  const normalizedEntry = ops.normalize(entryPath);
  const nmMatch = /^(.*?)[\\/]node_modules[\\/]/i.exec(normalizedEntry);
  if (nmMatch?.[1]) {
    const nmParent = nmMatch[1];
    rawRoots.push(nmParent);
    const parentBase = ops.basename(nmParent).toLowerCase();
    if (parentBase === 'lib' || parentBase === 'bin') {
      rawRoots.push(ops.dirname(nmParent));
    }
  }

  const seen = new Set<string>();
  const roots: string[] = [];
  for (const root of rawRoots) {
    if (!root || isGenericSharedDir(root, platform, env, homeDir)) continue;
    const key = comparablePath(root, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(root);
  }
  return roots;
}

function directBundledNodeCandidates(root: string, platform: NodeJS.Platform): string[] {
  const ops = pathOpsFor(root, platform);
  if (platform === 'win32') {
    return [
      ops.join(root, 'node.exe'),
      ops.join(root, 'bin', 'node.exe'),
      ops.join(root, 'node', 'node.exe'),
      ops.join(root, 'runtime', 'node.exe'),
      ops.join(root, 'runtime', 'node', 'node.exe'),
      ops.join(root, 'runtime', 'bin', 'node.exe'),
      ops.join(root, 'nodejs', 'node.exe'),
      ops.join(root, 'vendor', 'node', 'node.exe'),
      ops.join(root, 'tools', 'node', 'node.exe'),
    ];
  }
  return [
    ops.join(root, 'node'),
    ops.join(root, 'bin', 'node'),
    ops.join(root, 'node', 'bin', 'node'),
    ops.join(root, 'node', 'node'),
    ops.join(root, 'runtime', 'bin', 'node'),
    ops.join(root, 'runtime', 'node'),
    ops.join(root, 'runtime', 'node', 'bin', 'node'),
    ops.join(root, 'nodejs', 'bin', 'node'),
    ops.join(root, 'vendor', 'node', 'bin', 'node'),
    ops.join(root, 'tools', 'node', 'bin', 'node'),
  ];
}

function versionedContainerDirs(root: string, platform: NodeJS.Platform): string[] {
  const ops = pathOpsFor(root, platform);
  return [
    root,
    ops.join(root, 'runtime'),
    ops.join(root, 'runtime', 'node'),
    ops.join(root, 'runtime', 'nodejs'),
    ops.join(root, 'runtimes'),
    ops.join(root, 'node'),
    ops.join(root, 'nodejs'),
    ops.join(root, 'vendor'),
    ops.join(root, 'tools'),
  ];
}

function versionedSubdirBinaries(container: string, entryName: string, platform: NodeJS.Platform): string[] {
  const ops = pathOpsFor(container, platform);
  const sub = ops.join(container, entryName);
  return platform === 'win32'
    ? [ops.join(sub, 'node.exe'), ops.join(sub, 'bin', 'node.exe')]
    : [ops.join(sub, 'bin', 'node'), ops.join(sub, 'node')];
}

function filterVersionedDirEntries(entries: readonly string[]): string[] {
  return entries
    .slice(0, MAX_RUNTIME_DIR_ENTRIES)
    .filter((name) => name.toLowerCase() !== 'node_modules' && VERSIONED_NODE_DIR_RE.test(name))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true, sensitivity: 'base' }));
}

/** 同步只读探测与目标 CLI 随附/同目录的私有 Node.js 运行时（零子进程）。 */
export function findBundledNodeRuntimeSync(opts: CustomAcpRuntimeLookupOptions): string | undefined {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const execPath = opts.execPath ?? process.execPath;
  const homeDir = opts.homeDir ?? env.HOME?.trim() ?? env.USERPROFILE?.trim() ?? homedir();

  // 1) shim 文本显式引用的随附解释器（如 `%dp0%\node.exe`、`$basedir/node$exe`）
  if (opts.shimPath && isShimScript(opts.shimPath)) {
    const shimInterps = extractShimBundledInterpreters(opts.shimPath, { platform, env, rejectUnc: true });
    for (const candidate of shimInterps) {
      const ok = isUsableRuntimeSync(candidate, platform, execPath);
      if (ok) return ok;
    }
  }

  // 2) 私有安装根（如 `~/.minimax-code`）下的随附运行目录与单层版本目录（优先于通用 `/usr/local/bin` 同目录 node）
  const roots = deriveInstallRoots(opts.entryPath, opts.shimPath, platform, env, homeDir);
  for (const root of roots) {
    for (const candidate of directBundledNodeCandidates(root, platform)) {
      const ok = isUsableRuntimeSync(candidate, platform, execPath);
      if (ok) return ok;
    }
    for (const container of versionedContainerDirs(root, platform)) {
      let entries: string[];
      try {
        entries = readdirSync(container);
      } catch {
        continue;
      }
      for (const entryName of filterVersionedDirEntries(entries)) {
        for (const candidate of versionedSubdirBinaries(container, entryName, platform)) {
          const ok = isUsableRuntimeSync(candidate, platform, execPath);
          if (ok) return ok;
        }
      }
    }
  }

  // 3) shim/入口同目录直邻 `node(.exe)`（覆盖 nvm/fnm/nodejs 同目录安装，如 AppData\Local\nodejs\）
  if (opts.shimPath) {
    const ops = pathOpsFor(opts.shimPath, platform);
    const sibling = ops.join(ops.dirname(opts.shimPath), platform === 'win32' ? 'node.exe' : 'node');
    const ok = isUsableRuntimeSync(sibling, platform, execPath);
    if (ok) return ok;
  }

  return undefined;
}

/** 异步只读探测与目标 CLI 随附/同目录的私有 Node.js 运行时（供自动发现用，零子进程、零同步 fs 阻塞）。 */
export async function findBundledNodeRuntimeAsync(opts: CustomAcpRuntimeLookupOptions): Promise<string | undefined> {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const execPath = opts.execPath ?? process.execPath;
  const homeDir = opts.homeDir ?? env.HOME?.trim() ?? env.USERPROFILE?.trim() ?? homedir();

  if (opts.shimPath && isShimScript(opts.shimPath)) {
    const shimInterps = extractShimBundledInterpreters(opts.shimPath, { platform, env, rejectUnc: true });
    for (const candidate of shimInterps) {
      const ok = await isUsableRuntimeAsync(candidate, platform, execPath);
      if (ok) return ok;
    }
  }

  const roots = deriveInstallRoots(opts.entryPath, opts.shimPath, platform, env, homeDir);
  for (const root of roots) {
    for (const candidate of directBundledNodeCandidates(root, platform)) {
      const ok = await isUsableRuntimeAsync(candidate, platform, execPath);
      if (ok) return ok;
    }
    for (const container of versionedContainerDirs(root, platform)) {
      let entries: string[];
      try {
        entries = await readdir(container);
      } catch {
        continue;
      }
      for (const entryName of filterVersionedDirEntries(entries)) {
        for (const candidate of versionedSubdirBinaries(container, entryName, platform)) {
          const ok = await isUsableRuntimeAsync(candidate, platform, execPath);
          if (ok) return ok;
        }
      }
    }
  }

  if (opts.shimPath) {
    const ops = pathOpsFor(opts.shimPath, platform);
    const sibling = ops.join(ops.dirname(opts.shimPath), platform === 'win32' ? 'node.exe' : 'node');
    const ok = await isUsableRuntimeAsync(sibling, platform, execPath);
    if (ok) return ok;
  }

  return undefined;
}

/**
 * 零子进程定位系统已安装的原生 `node(.exe)`（排除 `.cmd`/`.ps1` shim 与 Electron 自身）。
 * 用于全局 npm 安装的无随附运行时 CLI，避免 Electron ABI 与系统 npm 编译的原生模块失配。
 */
export function findSystemNodeOnPathSync(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
} = {}): string | undefined {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const execPath = opts.execPath ?? process.execPath;

  const onPath = findCommandOnPath(
    'node',
    { env, platform },
    (candidate) => isUsableRuntimeSync(candidate, platform, execPath) !== undefined,
  );
  if (onPath) {
    const resolved = isUsableRuntimeSync(onPath, platform, execPath);
    if (resolved) return resolved;
  }

  const fallbacks: string[] = [];
  if (platform === 'win32') {
    fallbacks.push(
      win32.join(env.ProgramFiles ?? 'C:\\Program Files', 'nodejs', 'node.exe'),
      win32.join(env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'nodejs', 'node.exe'),
    );
  } else if (platform === 'darwin') {
    fallbacks.push('/opt/homebrew/bin/node', '/usr/local/bin/node');
  }

  for (const candidate of fallbacks) {
    const resolved = isUsableRuntimeSync(candidate, platform, execPath);
    if (resolved) return resolved;
  }
  return undefined;
}

const MAX_PKG_JSON_BYTES = 64 * 1024;
const MAX_PKG_WALK_DEPTH = 6;
const NODE_MODULES_PKG_RE = /[\\/]node_modules[\\/](@[a-z0-9._-]+[\\/][a-z0-9._-]+|[a-z0-9._-]+)(?:[\\/]|$)/gi;

export interface NpmPackagePathInfo {
  readonly name: string;
  readonly root: string;
}

function isValidNpmPackageName(pkg: string): boolean {
  const segments = pkg.split('/');
  if (segments.length === 0 || segments.length > 2) return false;
  return segments.every((seg) => seg.length > 0 && !seg.startsWith('.'));
}

/** 从路径中提取最内层合法 npm 包名及其 `node_modules/<pkg>` 根目录（跳过 `.bin` / `.pnpm` 等点目录）。 */
export function extractNpmPackageInfoFromPath(filePath: string): NpmPackagePathInfo | undefined {
  let last: NpmPackagePathInfo | undefined;
  for (const match of filePath.matchAll(NODE_MODULES_PKG_RE)) {
    const rawPkg = match[1];
    if (!rawPkg || match.index === undefined) continue;
    const name = rawPkg.replace(/\\/g, '/').toLowerCase();
    if (!isValidNpmPackageName(name)) continue;
    const root = filePath.slice(0, match.index + match[0].length).replace(/[\\/]+$/, '');
    last = { name, root };
  }
  return last;
}

async function readPackageJsonName(pkgFile: string): Promise<string | undefined> {
  try {
    const st = await stat(pkgFile);
    if (st.isFile() && st.size > 0 && st.size <= MAX_PKG_JSON_BYTES) {
      const parsed = JSON.parse(await readFile(pkgFile, 'utf8')) as { name?: unknown };
      if (typeof parsed.name === 'string' && parsed.name.trim()) {
        const name = parsed.name.trim().toLowerCase();
        return isValidNpmPackageName(name) ? name : undefined;
      }
    }
  } catch {
    /* ignore missing/invalid package.json */
  }
  return undefined;
}

/**
 * 异步只读探测候选入口所属的 npm 包名（仅当路径位于 `node_modules` 或 shim 指向 `node_modules` 时返回）。
 * 原生独立二进制（如 `~/.grok/bin/grok`）返回 `undefined`，避免误杀官方独立安装。
 */
export async function inspectNpmPackageNameAsync(
  candidatePath: string,
  resolvedPath: string | undefined,
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {},
): Promise<string | undefined> {
  const platform = opts.platform ?? process.platform;
  const target = resolvedPath ?? candidatePath;
  const pkgInfo = extractNpmPackageInfoFromPath(target);
  if (pkgInfo) {
    const ops = pathOpsFor(target, platform);
    // 优先读取路径定位的包根目录 package.json，避免 dist/package.json 或 bin/package.json 覆盖真实包名。
    const rootName = await readPackageJsonName(ops.join(pkgInfo.root, 'package.json'));
    if (rootName) return rootName;
    let dir = ops.dirname(target);
    for (let depth = 0; depth < MAX_PKG_WALK_DEPTH; depth += 1) {
      if (!/[\\/]node_modules(?:[\\/]|$)/i.test(dir) || /[\\/]node_modules$/i.test(dir)) break;
      const walkedName = await readPackageJsonName(ops.join(dir, 'package.json'));
      if (walkedName) return walkedName;
      const parent = ops.dirname(dir);
      if (!parent || parent === dir) break;
      dir = parent;
    }
    return pkgInfo.name;
  }
  if (isShimScript(candidatePath)) {
    return extractShimNpmPackageHint(candidatePath, { env: opts.env ?? process.env, platform });
  }
  return undefined;
}
