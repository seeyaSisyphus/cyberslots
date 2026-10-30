/**
 * npmExecutable — npm 启动形态与「PATH 上实际那一份 npm」的解析策略
 * （宿主平台 → 可执行文件 / shim 后缀 / argv / npm-cli.js）。
 *
 * 为什么单独成叶子：`engine/npmGlobal.ts` 处理的是**路径文本解析**（可能读的是
 * 另一平台的会话样本），而这里回答的是「在当前宿主上实际怎么启动 npm」——
 * 两者口径不同，不能混在一条 `process.platform` 判断里（契约 202/408）。
 *
 * 解析顺序（**不得**从任意 npm 全局根挑一份，否则 prefix/registry 读数会来自
 * 一个 PATH 之外的旧 npm，进而改变升级计划）：
 *  1. 显式 prefix（升级目标）下 `<prefix>/[lib/]node_modules/npm/bin/npm-cli.js`；
 *  2. 有效的 `npm_execpath`（当前进程由 npm 启动时，它就是同一份 npm 的 CLI）；
 *  3. 按 PATH 顺序解析实际 `npm` / `npm.cmd` shim：POSIX symlink 走 realpath，
 *     文本 shim 解析 `$basedir`（POSIX/ps1）或 `%~dp0`（cmd）相对布局；
 *  4. 都找不到 → 返回 undefined，由调用方退回原有平台 shim 行为。
 *
 * 命令一律 file + args[]，绝不拼 shell 字符串：
 *  - 有 npm 自身 CLI（`<npm>/bin/npm-cli.js`）时走 `node <cli> <args...>`；
 *  - 只有找不到 CLI 时才退回 `npm`（POSIX）/ `npm.cmd` + `shell:true`
 *    （Windows 上 Node 20.12+ 不能直接 spawn `.cmd`）。该兜底只用于内部常量参数，
 *    安装路径仍优先 npm-cli.js，避免含空格 prefix 被 cmd.exe 拆分（契约 408）。
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { posix, win32, type PlatformPath } from 'node:path';

export type NpmPlatform = NodeJS.Platform;

export interface NpmCommand {
  command: string;
  args: string[];
  /** 仅 Windows 的 `.cmd` 兜底需要；node + npm-cli.js 形态恒为 undefined。 */
  shell?: boolean;
}

export interface NpmCommandOptions {
  platform?: NpmPlatform;
  /** npm 参数（不含 node/npm-cli.js 前缀）。 */
  args: readonly string[];
  /** 已定位的 `<npm 包>/bin/npm-cli.js`；存在即走 node 脚本形态。 */
  npmCliJs?: string;
  /** 执行 npm-cli.js 的 node；缺省为平台默认 `node`/`node.exe`。 */
  nodePath?: string;
}

/** npm-cli.js 解析来源（测试/诊断用；不参与命令内容）。 */
export type NpmCliSource = 'prefix' | 'npm_execpath' | 'path';

export interface NpmCliResolution {
  npmCliJs: string;
  source: NpmCliSource;
}

/** 读取 shim 文本的可注入面；默认只读普通文件且限制体积，防止把大 binary 当 shim。 */
export interface NpmCliLookupOptions {
  platform?: NpmPlatform;
  env?: NodeJS.ProcessEnv;
  /** 显式升级 prefix：优先使用该 prefix 下的 npm-cli.js。 */
  prefix?: string;
  fileExists?: (path: string) => boolean;
  readTextFile?: (path: string, maxBytes: number) => string | undefined;
  realpath?: (path: string) => string | undefined;
}

/** `.cmd` / `.ps1` shim 通常只有几百字节；上限只防误读大 binary。 */
export const NPM_SHIM_MAX_BYTES = 64 * 1024;

const NPM_CLI_BASENAME_RE = /^npm-cli\.(?:js|cjs|mjs)$/i;

/** 平台默认 npm 可执行名（仅无 npm-cli.js 时使用）。 */
export function npmBinaryName(platform: NpmPlatform = process.platform): string {
  return platform === 'win32' ? 'npm.cmd' : 'npm';
}

/** 宿主平台实际要尝试的 npm shim 后缀（Windows 含无后缀扩展名）。 */
export function npmShimSuffixes(platform: NpmPlatform = process.platform): string[] {
  return platform === 'win32' ? ['.cmd', '.ps1', '.bat', ''] : [''];
}

/** PATH 解析时实际尝试的 shim 文件名（顺序即同目录内的优先顺序）。 */
export function npmPathShimNames(platform: NpmPlatform = process.platform): string[] {
  return platform === 'win32' ? ['npm.cmd', 'npm.exe', 'npm.bat', 'npm.ps1', 'npm'] : ['npm'];
}

function pathOpsFor(platform: NpmPlatform): PlatformPath {
  return platform === 'win32' ? win32 : posix;
}

function pathEntries(env: NodeJS.ProcessEnv, platform: NpmPlatform): string[] {
  const raw = env.Path ?? env.PATH ?? '';
  const delimiter = platform === 'win32' ? ';' : ':';
  return raw
    .split(delimiter)
    .map((p) => p.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
}

function defaultReadTextFile(path: string, maxBytes: number): string | undefined {
  try {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size > maxBytes) return undefined;
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

function defaultRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/** 显式 prefix 的两种官方布局（Windows node 目录 / POSIX lib）。 */
function prefixNpmCliCandidates(prefix: string, ops: PlatformPath): string[] {
  return [
    ops.join(prefix, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ops.join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
}

/**
 * 从 shim 文本里提取 npm-cli.js 路径。
 *
 * 覆盖三种真实布局：
 *  - cmd：`"%dp0%\node_modules\npm\bin\npm-cli.js"`（`%~dp0` 同样认）；
 *  - POSIX / ps1：`"$basedir/../lib/node_modules/npm/bin/npm-cli.js"`；
 *  - 绝对路径：`/usr/lib/node_modules/npm/bin/npm-cli.js` 或 `C:\...`。
 * 变量前缀统一按「shim 所在目录」解析；含空格的路径由引号边界保护，逐字符保留。
 */
function extractNpmCliPath(text: string, shimDir: string, ops: PlatformPath): string | undefined {
  const relativeToShim = /(?:%~?dp0%?|\$\{?basedir\}?)[\\/]([^"'\r\n]*?npm-cli\.(?:js|cjs|mjs))/i.exec(text);
  if (relativeToShim?.[1]) {
    const rest = relativeToShim[1].replace(/^[\\/]+/, '');
    return ops.resolve(shimDir, rest);
  }

  const absolute = /["']?((?:[A-Za-z]:[\\/]|\\\\|\/)[^"'\r\n]*?npm-cli\.(?:js|cjs|mjs))["']?/i.exec(text);
  if (absolute?.[1]) return ops.normalize(absolute[1]);

  const relative = /["']?((?:\.{1,2}[\\/])?(?:[^"'\\/\r\n]+[\\/])*npm-cli\.(?:js|cjs|mjs))["']?/i.exec(text);
  if (relative?.[1]) return ops.resolve(shimDir, relative[1]);

  return undefined;
}

/** 从单个 PATH shim 推导 npm-cli.js：先 realpath（symlink），再读小型文本 shim。 */
function npmCliFromShim(
  shim: string,
  options: {
    ops: PlatformPath;
    fileExists: (path: string) => boolean;
    readTextFile: (path: string, maxBytes: number) => string | undefined;
    realpath: (path: string) => string | undefined;
  },
): string | undefined {
  const real = options.realpath(shim) ?? shim;
  if (NPM_CLI_BASENAME_RE.test(options.ops.basename(real))) {
    return options.fileExists(real) ? real : undefined;
  }

  const text = options.readTextFile(real, NPM_SHIM_MAX_BYTES);
  if (!text) return undefined;
  return extractNpmCliPath(text, options.ops.dirname(shim), options.ops);
}

/**
 * 按 PATH 顺序找实际要执行的那一份 npm 的 CLI。
 *
 * 一旦某个 PATH 目录里存在 npm shim，就**只认这一份**：解析失败也返回
 * undefined（让调用方回退到平台 shim），绝不跳到 PATH 更靠后的另一份安装 ——
 * 否则 prefix/registry 读的又不是用户实际执行的那个 npm。
 */
function resolveNpmCliFromPath(
  env: NodeJS.ProcessEnv,
  platform: NpmPlatform,
  options: {
    fileExists: (path: string) => boolean;
    readTextFile: (path: string, maxBytes: number) => string | undefined;
    realpath: (path: string) => string | undefined;
  },
): string | undefined {
  const ops = pathOpsFor(platform);
  for (const dir of pathEntries(env, platform)) {
    let shimFound = false;
    for (const name of npmPathShimNames(platform)) {
      const shim = ops.join(dir, name);
      if (!options.fileExists(shim)) continue;
      shimFound = true;
      const cli = npmCliFromShim(shim, { ...options, ops });
      if (cli) return cli;
    }
    if (shimFound) return undefined;
  }
  return undefined;
}

/**
 * 解析 npm 自身 CLI 的路径（不启动进程）。
 *
 * 优先级见文件头：显式 prefix → `npm_execpath` → PATH 上的实际 shim →
 * undefined（调用方退回平台 shim）。本函数**不扫描** npm 全局根。
 */
export function resolveNpmCliJs(options: NpmCliLookupOptions = {}): NpmCliResolution | undefined {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const ops = pathOpsFor(platform);
  const fileExists = options.fileExists ?? existsSync;
  const readTextFile = options.readTextFile ?? defaultReadTextFile;
  const realpath = options.realpath ?? defaultRealpath;

  if (options.prefix) {
    for (const candidate of prefixNpmCliCandidates(options.prefix, ops)) {
      if (fileExists(candidate)) return { npmCliJs: candidate, source: 'prefix' };
    }
  }

  const execPath = env.npm_execpath?.trim();
  if (execPath && NPM_CLI_BASENAME_RE.test(ops.basename(execPath)) && fileExists(execPath)) {
    return { npmCliJs: execPath, source: 'npm_execpath' };
  }

  const fromPath = resolveNpmCliFromPath(env, platform, { fileExists, readTextFile, realpath });
  if (fromPath) return { npmCliJs: fromPath, source: 'path' };

  return undefined;
}

/** 组装一次 npm 调用：优先 node + npm-cli.js（无 shell），否则平台 shim。 */
export function resolveNpmCommand(options: NpmCommandOptions): NpmCommand {
  const platform = options.platform ?? process.platform;
  const args = [...options.args];

  if (options.npmCliJs) {
    return {
      command: options.nodePath ?? (platform === 'win32' ? 'node.exe' : 'node'),
      args: [options.npmCliJs, ...args],
    };
  }

  return platform === 'win32'
    ? { command: npmBinaryName(platform), args, shell: true }
    : { command: npmBinaryName(platform), args };
}
