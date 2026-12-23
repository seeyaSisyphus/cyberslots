/**
 * resolvePi — Pi CLI（`@earendil-works/pi-coding-agent`）的定位、版本门与 spawn 环境。
 *
 * 协议知识留在这里（红线 11「差异三分类」的**参数化注入**）：
 *   · 跑哪条版本命令（`pi --version` → 裸版本号一行）；
 *   · 最低支持版本（1.6.0；`agent_settled` / `prompt.disposition` /
 *     `get_available_thinking_levels` / delta-only `message_update` 等本适配器依赖的
 *     协议面自 1.4.0 定型后未变，1.5.2→1.6.0 的 `rpc-types.d.ts` 逐字节相同）；
 *   · 安装形态与升级目标（npm 全局包 / 官方托管安装器 / PATH 裸命令）。
 * 状态机（成功缓存 / 失败 TTL / 入参变化作废 / 同键 in-flight 去重）一律走共享件
 * `../cliVersionProbe`，本文件不写第二份。
 *
 * 运行环境：Pi 1.6.0 要求 Node ≥ 22.19.0（1.4.0→1.6.0 未变），Electron 内置 Node 版本不足 —— 与 kimi
 * 同款，npm 形态必须用**系统 Node**（`resolveSystemNode('PI_NODE')`）启动其 cli.js；
 * 找不到系统 Node 时给出可行动错误，不静默降级到内置 Node（那会在引擎里炸出
 * 语法/API 不支持，且错误看起来像「Pi 坏了」）。
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, win32 } from 'node:path';

import type { PiConfigModelView, PiConfigSnapshot } from '@shared/types';

import { L } from '../../i18n';
import { log } from '../../log/logger';
import {
  isJsEntry,
  isRegularFile,
  resolveCliEntry,
  resolveCommandOnPath,
  stripSurroundingQuotes,
  unwrapPackageShim,
  type CliResolveFileSystem,
  type CliResolveOptions,
} from '../../platform/cliExecutable';
import { isWindowsPath, pathOps } from '../../util/pathFlavor';
import { compareVersions, newestNpmPackage } from '../npmGlobal';
import { createCliVersionProbe, parseCliSemverToken } from '../cliVersionProbe';
import type { CliInstallType } from '../cliInstallType';
import { resolveSystemNode, resolveSystemNodeAsync } from '../systemNode';
import { spawnProbe } from '../spawnProbe';
import { getPiCatalog } from './piCatalog';
import type { SpawnSpec } from '../cliSpawnSpec';

/** 官方包名（1.x 起由 `@mariozechner/*` 迁到 `@earendil-works/*`；旧包已 deprecated）。 */
export const PI_NPM_PACKAGE = '@earendil-works/pi-coding-agent';

/** 最低支持版本：1.6.0。
 *
 *  为什么不是更低的 1.4.0/1.5.x：本适配器依赖的协议面（`agent_settled` / disposition /
 *  `get_available_thinking_levels` / delta-only `message_update`）自 1.4.0 起就齐全，
 *  所以「支持到多低」不是协议能力问题，而是**维护面**决定 —— 1.6.0 是当前唯一有
 *  真机录制与观察期认证的版本（`test/snapshots/pi/**` 全为 1.6.0）；更旧的版本没有
 *  证据可回溯（1.5.2 已归档 superseded：`test/snapshots/_archive/pi/1.5.2`），继续放任
 *  **显式拒绝并给可行动升级提示**（不是「静默降级成少事件」）。
 *  1.5.2→1.6.0 的 `modes/rpc/rpc-types.d.ts` 逐字节相同，抬门槛不带任何协议适配缺口。 */
export const PI_MIN_VERSION = '1.6.0';

export interface PiSpawnSpec extends SpawnSpec {
  /** 安装形态（升级定位用；与 spawn 路径同一份解析结果）。 */
  installType: CliInstallType;
  /** 实际入口（展示/诊断用）：npm 形态是 cli.js，原生形态是二进制/脚本。 */
  entry?: string;
}

/** 启动形态的解析结果（`command` + 前置 args；**永远不经 shell**）。 */
interface ResolvedEntry {
  command: string;
  args: string[];
  label: string;
  installType: CliInstallType;
  entry: string;
}

export interface PiResolveOptions extends CliResolveOptions {
  timeoutMs?: number;
}

/** Pi 1.4 的最低 Node 版本（官方 package.json engines）。 */
export const PI_MIN_NODE_VERSION = '22.19.0';

/** Node 版本是否满足 Pi 的最低要求（纯函数，供测试与启动前置校验）。 */
export function nodeVersionSupported(version: string): boolean {
  const v = version.trim().replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+/.test(v)) return false;
  return compareVersions(v, PI_MIN_NODE_VERSION) >= 0;
}

/** 已校验过的 node 路径（避免每次解析都 spawn 一次 `node --version`）。 */
const nodeVersionOk = new Map<string, boolean>();

/** Node 版本探测超出调用方预算（与「版本过低」区分：这是可重试的超时）。 */
export class NodeVersionProbeTimeout extends Error {
  readonly code = 'ETIMEDOUT';
  constructor() {
    super('Pi Node version probe timed out');
    this.name = 'NodeVersionProbeTimeout';
  }
}

/** 启动前置校验：系统 Node 版本低于 22.19 时给可行动错误（否则 Pi 会在启动期炸出
 *  难读的语法/API 错误，用户以为是「Pi 坏了」）。探测失败（拿不到版本）不阻断；
 *  但调用方给了预算且 `spawnSync` 被预算杀掉时必须抛超时，不得继续 spawn 引擎。 */
function assertNodeVersion(node: string, timeoutMs = 5_000): void {
  const cached = nodeVersionOk.get(node);
  if (cached === true) return;
  if (cached === false) {
    throw new Error(
      L(
        `Pi 需要 Node.js ≥ ${PI_MIN_NODE_VERSION}，当前 ${node} 版本过低（可用 PI_NODE 指定新版 Node）。`,
        `Pi requires Node.js ≥ ${PI_MIN_NODE_VERSION}; ${node} is too old (set PI_NODE to a newer Node).`,
      ),
    );
  }
  const timeout = Math.max(1, Math.floor(timeoutMs));
  try {
    const res = spawnSync(node, ['--version'], { encoding: 'utf8', timeout, killSignal: 'SIGKILL', windowsHide: true });
    if (res.error && (res.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') throw new NodeVersionProbeTimeout();
    const version = (res.stdout ?? '').trim();
    if (!version) return; // 探测失败不阻断（交给 Pi 自己报错）
    const ok = nodeVersionSupported(version);
    nodeVersionOk.set(node, ok);
    if (!ok) assertNodeVersion(node, timeout);
  } catch (err) {
    if (err instanceof NodeVersionProbeTimeout) throw err;
    /* 探测失败不阻断 */
  }
}

async function assertNodeVersionAsync(node: string, timeoutMs = 5_000): Promise<void> {
  if (nodeVersionOk.has(node)) {
    assertNodeVersion(node, timeoutMs);
    return;
  }
  const timeout = Math.max(1, Math.floor(timeoutMs));
  try {
    const res = await spawnProbe({ command: node, args: ['--version'] }, timeout);
    if (res.timedOut || res.aborted) throw new NodeVersionProbeTimeout();
    const version = res.stdout.trim();
    if (!version) return;
    nodeVersionOk.set(node, nodeVersionSupported(version));
    assertNodeVersion(node, timeout);
  } catch (err) {
    if (err instanceof NodeVersionProbeTimeout) throw err;
  }
}

/**
 * 从 npm / bun 与官方托管安装器生成的 shim 里解析**真实 JS 入口**。
 *
 * 为什么必须解析而不是交给 shell（契约 408）：`spawn(command, args, {shell:true})` 会把
 * args 拼成一条命令行字符串（Node DEP0190），路径里的空格、system prompt 里的换行与
 * shell 元字符都会被解释 —— 轻则起不来，重则执行注入片段。这里解析 shim 的
 * `cli.js` / 官方 `pi-launcher.js`，改用「系统 node + JS 入口 + 原始 args 数组」启动，
 * 参数边界由 `spawn` 的 argv 传递保证（与 shell 无关）。
 *
 * 识别的形态：
 *   · `"%dp0%\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js" %*`
 *   · `"%~dp0\..\node_modules\...\cli.js"`（pnpm 布局）
 *   · `"$PSScriptRoot/node_modules/.../cli.js"` / `"$basedir/.../cli.js"`（.ps1）
 *   · 官方托管安装器的 `node pi-launcher.js`（启动器自行解析 current-version，更新后路径不变）。
 * 返回绝对路径（存在才返回）；解析不出返回 undefined（调用方给可行动错误，**不回落 shell**）。
 */
export function parsePiShimEntry(shimPath: string, opts: CliResolveOptions = {}): string | undefined {
  const target = unwrapPackageShim(shimPath, opts);
  if (target) return isJsEntry(target) ? target : undefined;
  const platform = opts.platform ?? process.platform;
  const ops = platform === 'win32' || isWindowsPath(shimPath) ? win32 : pathOps(shimPath);
  return findSiblingCliJs(ops.dirname(shimPath), platform, opts.fileSystem);
}

/** 官方托管安装器的稳定入口；它通过 install/current-version 选择当前 release。 */
function findManagedLauncher(
  dir: string,
  platform: NodeJS.Platform,
  fileSystem?: CliResolveFileSystem,
): string | undefined {
  const ops = platform === 'win32' || isWindowsPath(dir) ? win32 : pathOps(dir);
  const launcher = ops.join(dir, 'pi-launcher.js');
  return isRegularFile(launcher, fileSystem) ? launcher : undefined;
}

/** shim 同目录/上级的官方启动器或 npm 包布局兜底。 */
function findSiblingCliJs(
  dir: string,
  platform: NodeJS.Platform,
  fileSystem?: CliResolveFileSystem,
): string | undefined {
  const managed = findManagedLauncher(dir, platform, fileSystem);
  if (managed) return managed;
  const ops = platform === 'win32' || isWindowsPath(dir) ? win32 : pathOps(dir);
  const pkgSegments = PI_NPM_PACKAGE.split('/');
  const candidates = [
    ops.join(dir, 'node_modules', ...pkgSegments, 'dist', 'bundle', 'cli.js'),
    ops.join(dir, '..', 'node_modules', ...pkgSegments, 'dist', 'bundle', 'cli.js'),
    ops.join(dir, '..', 'lib', 'node_modules', ...pkgSegments, 'dist', 'bundle', 'cli.js'),
  ];
  for (const candidate of candidates) {
    if (isRegularFile(candidate, fileSystem)) return candidate;
  }
  return undefined;
}

/** 系统 Node + JS 入口（Pi 1.4 要求 Node ≥22.19；Electron 内置 Node 不可用）。 */
function missingPiNodeError(startedAt: number, timeoutMs?: number): Error {
  if (timeoutMs !== undefined && Date.now() - startedAt >= timeoutMs) {
    return new NodeVersionProbeTimeout();
  }
  return new Error(
    L(
      `Pi 需要 Node.js ≥ 22.19.0，但本机未找到系统 Node（可用环境变量 PI_NODE 指定）。请安装 Node 22+ 后重试。`,
      `Pi requires Node.js ≥ 22.19.0, but no system Node was found (set PI_NODE to override). Install Node 22+ and retry.`,
    ),
  );
}

function nodeSpec(jsPath: string, entry: string, timeoutMs?: number): ResolvedEntry {
  const startedAt = Date.now();
  const node = resolveSystemNode('PI_NODE', timeoutMs);
  if (!node) throw missingPiNodeError(startedAt, timeoutMs);
  const leftMs = timeoutMs !== undefined ? Math.max(1, timeoutMs - (Date.now() - startedAt)) : undefined;
  assertNodeVersion(node, leftMs);
  return { command: node, args: [jsPath], label: `node ${jsPath}`, installType: 'npm', entry };
}

async function nodeSpecAsync(jsPath: string, entry: string, timeoutMs?: number): Promise<ResolvedEntry> {
  const startedAt = Date.now();
  const node = await resolveSystemNodeAsync('PI_NODE', timeoutMs);
  if (!node) throw missingPiNodeError(startedAt, timeoutMs);
  const leftMs = timeoutMs !== undefined ? Math.max(1, timeoutMs - (Date.now() - startedAt)) : undefined;
  await assertNodeVersionAsync(node, leftMs);
  return { command: node, args: [jsPath], label: `node ${jsPath}`, installType: 'npm', entry };
}

/** 把一个候选入口解析成**不经 shell**的启动形态。
 *
 *  · `.js/.mjs/.cjs`（含 POSIX 符号链接的真实目标）→ 系统 node + 该文件；
 *  · `.cmd/.bat/.ps1` → 解析 shim 里的 cli.js / 官方 pi-launcher.js（或同目录布局）；
 *  · Windows 官方安装器的无扩展名 `pi` → 同目录 pi-launcher.js；
 *  · 原生可执行（`.exe` / 无扩展名的二进制）→ 直接执行（argv 原样传递）。
 *  解析不出返回 undefined（调用方报可行动错误，**绝不回落 `shell:true`**）。 */
export function resolvePiEntry(
  entryPath: string,
  timeoutMs?: number,
  opts: CliResolveOptions = {},
): ResolvedEntry | undefined {
  const platform = opts.platform ?? process.platform;
  const ops = platform === 'win32' || isWindowsPath(entryPath) ? win32 : pathOps(entryPath);
  const base = ops.basename(entryPath).toLowerCase();
  // 官方 shim 会选择 Node 并处理退出码，通用纯透传解析会有意拒绝；稳定 launcher 才是入口。
  if (base === 'pi' || base === 'pi-launcher.js' || /^pi\.(?:cmd|bat|ps1)$/.test(base)) {
    const launcher = findManagedLauncher(ops.dirname(entryPath), platform, opts.fileSystem);
    if (launcher) {
      const spec = nodeSpec(launcher, entryPath, timeoutMs);
      return { ...spec, installType: 'native' };
    }
  }
  const resolved = resolveCliEntry(entryPath, [], {
    ...opts,
    unwrappedShimPolicy: 'reject',
    fallbackJsLookup: (dir) => findSiblingCliJs(dir, platform, opts.fileSystem),
    buildJsSpec: (jsPath, args) => {
      const spec = nodeSpec(jsPath, entryPath, timeoutMs);
      return { command: spec.command, args: [...spec.args, ...args], label: spec.label };
    },
  });
  if (!resolved) return undefined;
  return {
    command: resolved.command,
    args: resolved.args,
    label: resolved.label,
    installType: /[\\/]pi-launcher\.js$/i.test(resolved.realPath) ? 'native' : isJsEntry(resolved.realPath) ? 'npm' : 'native',
    entry: entryPath,
  };
}

async function resolvePiEntryAsync(
  entryPath: string,
  timeoutMs?: number,
  opts: CliResolveOptions = {},
): Promise<ResolvedEntry | undefined> {
  const platform = opts.platform ?? process.platform;
  const ops = platform === 'win32' || isWindowsPath(entryPath) ? win32 : pathOps(entryPath);
  const base = ops.basename(entryPath).toLowerCase();
  // 官方 shim 会选择 Node 并处理退出码，通用纯透传解析会有意拒绝；稳定 launcher 才是入口。
  if (base === 'pi' || base === 'pi-launcher.js' || /^pi\.(?:cmd|bat|ps1)$/.test(base)) {
    const launcher = findManagedLauncher(ops.dirname(entryPath), platform, opts.fileSystem);
    if (launcher) {
      const spec = await nodeSpecAsync(launcher, entryPath, timeoutMs);
      return { ...spec, installType: 'native' };
    }
  }
  let jsPath: string | undefined;
  const resolved = resolveCliEntry(entryPath, [], {
    ...opts,
    unwrappedShimPolicy: 'reject',
    fallbackJsLookup: (dir) => findSiblingCliJs(dir, platform, opts.fileSystem),
    buildJsSpec: (script, args) => {
      jsPath = script;
      return { command: process.execPath, args: [script, ...args], label: `node ${script}` };
    },
  });
  if (!resolved) return undefined;
  if (jsPath) {
    const spec = await nodeSpecAsync(jsPath, entryPath, timeoutMs);
    return { ...spec, installType: /[\\/]pi-launcher\.js$/i.test(jsPath) ? 'native' : 'npm' };
  }
  return {
    command: resolved.command,
    args: resolved.args,
    label: resolved.label,
    installType: isJsEntry(resolved.realPath) ? 'npm' : 'native',
    entry: entryPath,
  };
}

/** 在 PATH 里找 Pi 入口（Windows 按 PATHEXT 常见顺序；POSIX 只认 `pi`）。 */
export function findPiOnPath(
  env: NodeJS.ProcessEnv = process.env,
  opts: Omit<CliResolveOptions, 'env' | 'requireExecutable'> = {},
): string | undefined {
  return resolveCommandOnPath('pi', { ...opts, env, requireExecutable: false });
}

/** 定位 Pi CLI 并产出 spawn spec（不 spawn、**永不 shell**）。
 *
 *  顺序：显式设置路径 → npm 全局包（**取最高版本**，跨多根）→ PATH 入口。
 *  每条路径都先解析成「node + cli.js / pi-launcher.js」或原生二进制；解析不出就抛可行动错误
 *  （指向 cli.js / 重装），**绝不**用 `shell:true` 兜底（契约 408：参数边界）。
 *  官方安装器的 current-version 由启动器自己读取；本程序不直接读写用户的 `~/.pi` 配置。 */
export function resolvePiCli(extraArgs: string[], explicitPath?: string, opts?: PiResolveOptions): PiSpawnSpec {
  const explicit = explicitPath ? stripSurroundingQuotes(explicitPath) : undefined;
  if (explicit) {
    if (!isRegularFile(explicit, opts?.fileSystem)) {
      throw new Error(
        L(`Pi CLI 路径不存在或不是可执行文件：${explicit}`, `Pi CLI path does not exist or is not an executable file: ${explicit}`),
      );
    }
    const spec = resolvePiEntry(explicit, opts?.timeoutMs, opts);
    if (!spec) {
      throw new Error(
        L(
          `无法解析 Pi 启动入口：${explicit}（.cmd/.ps1 shim 里找不到 cli.js 或 pi-launcher.js）。请把路径指向 dist/bundle/cli.js、官方安装器 shim 或原生 pi 可执行文件。`,
          `Cannot resolve the Pi launch entry: ${explicit} (no cli.js or pi-launcher.js in the .cmd/.ps1 shim). Point it at dist/bundle/cli.js, the official installer shim, or the native pi executable.`,
        ),
      );
    }
    return { ...spec, args: [...spec.args, ...extraArgs] };
  }
  // **PATH 优先于 npm 全局根**：用户 shell 里实际运行的 `pi` 才是要接的那一份；
  // 只查 npm 根会让一个未被 PATH 引用的旧全局安装遮住更新的 PATH 入口（版本门误拒）。
  const onPath = findPiOnPath(opts?.env ?? process.env, opts);
  if (onPath) {
    const spec = resolvePiEntry(onPath, opts?.timeoutMs, opts);
    if (spec) {
      return {
        ...spec,
        // PATH 形态的安装归属：解析到 cli.js 说明是包管理器 shim（npm），否则原生。
        installType: spec.installType === 'npm' ? 'npm' : 'path',
        args: [...spec.args, ...extraArgs],
      };
    }
  }
  const hit = newestNpmPackage(PI_NPM_PACKAGE);
  if (hit) {
    const cliJs = join(hit.packageRoot, 'dist', 'bundle', 'cli.js');
    if (isRegularFile(cliJs, opts?.fileSystem)) {
      const spec = nodeSpec(cliJs, cliJs, opts?.timeoutMs);
      return { ...spec, args: [...spec.args, ...extraArgs] };
    }
  }
  throw new Error(
    L(
      `未找到可用的 Pi CLI（已查 PATH、npm 全局根）。请安装：npm i -g ${PI_NPM_PACKAGE}（Node ≥ 22.19），或在设置里指定 piCliPath。`,
      `No usable Pi CLI found (checked PATH and npm global roots). Install with: npm i -g ${PI_NPM_PACKAGE} (Node ≥ 22.19), or set piCliPath in settings.`,
    ),
  );
}

export async function resolvePiCliAsync(extraArgs: string[], explicitPath?: string, opts?: PiResolveOptions): Promise<PiSpawnSpec> {
  const explicit = explicitPath ? stripSurroundingQuotes(explicitPath) : undefined;
  if (explicit) {
    if (!isRegularFile(explicit, opts?.fileSystem)) {
      throw new Error(
        L(`Pi CLI 路径不存在或不是可执行文件：${explicit}`, `Pi CLI path does not exist or is not an executable file: ${explicit}`),
      );
    }
    const spec = await resolvePiEntryAsync(explicit, opts?.timeoutMs, opts);
    if (!spec) {
      throw new Error(
        L(
          `无法解析 Pi 启动入口：${explicit}（.cmd/.ps1 shim 里找不到 cli.js 或 pi-launcher.js）。请把路径指向 dist/bundle/cli.js、官方安装器 shim 或原生 pi 可执行文件。`,
          `Cannot resolve the Pi launch entry: ${explicit} (no cli.js or pi-launcher.js in the .cmd/.ps1 shim). Point it at dist/bundle/cli.js, the official installer shim, or the native pi executable.`,
        ),
      );
    }
    return { ...spec, args: [...spec.args, ...extraArgs] };
  }
  const onPath = findPiOnPath(opts?.env ?? process.env, opts);
  if (onPath) {
    const spec = await resolvePiEntryAsync(onPath, opts?.timeoutMs, opts);
    if (spec) {
      return {
        ...spec,
        installType: spec.installType === 'npm' ? 'npm' : 'path',
        args: [...spec.args, ...extraArgs],
      };
    }
  }
  const hit = newestNpmPackage(PI_NPM_PACKAGE);
  if (hit) {
    const cliJs = join(hit.packageRoot, 'dist', 'bundle', 'cli.js');
    if (isRegularFile(cliJs, opts?.fileSystem)) {
      const spec = await nodeSpecAsync(cliJs, cliJs, opts?.timeoutMs);
      return { ...spec, args: [...spec.args, ...extraArgs] };
    }
  }
  throw new Error(
    L(
      `未找到可用的 Pi CLI（已查 PATH、npm 全局根）。请安装：npm i -g ${PI_NPM_PACKAGE}（Node ≥ 22.19），或在设置里指定 piCliPath。`,
      `No usable Pi CLI found (checked PATH and npm global roots). Install with: npm i -g ${PI_NPM_PACKAGE} (Node ≥ 22.19), or set piCliPath in settings.`,
    ),
  );
}

/** 设置页快照用的可执行路径（找不到返回 undefined；不 spawn）。
 *  返回**实际入口**（npm 形态是 cli.js，原生形态是二进制），不是 node 运行时。 */
export function findPiBinary(explicitPath?: string, opts?: { timeoutMs?: number }): string | undefined {
  try {
    return resolvePiCli([], explicitPath, opts).entry;
  } catch (err) {
    if (err instanceof NodeVersionProbeTimeout) throw err;
    return undefined;
  }
}

async function findPiBinaryAsync(explicitPath?: string, opts?: { timeoutMs?: number }): Promise<string | undefined> {
  try {
    return (await resolvePiCliAsync([], explicitPath, opts)).entry;
  } catch (err) {
    if (err instanceof NodeVersionProbeTimeout) throw err;
    return undefined;
  }
}

/** 目录缓存/探针/快照共用的 CLI 身份键：**解析后的实际入口**（npm = cli.js，
 *  原生 = 二进制）。解析失败回落显式请求路径（空 = 自动探测）——绝不让
 *  「请求路径」与「解析入口」成为两个不同键。 */
export function piCliIdentity(explicitPath?: string, opts?: { timeoutMs?: number }): string {
  return findPiBinary(explicitPath, opts) ?? explicitPath?.trim() ?? '';
}

/** spawn 环境：透传用户环境（含其 Pi 凭据/配置路径）。
 *
 *  **不写、不改** `PI_CODING_AGENT_DIR`：用户自己的 `~/.pi/agent`（凭据、models.json、
 *  settings.json）由 Pi 自己读写；本程序只经 RPC 的**会话级**通道改模型/档位
 *  （会话级生效、不写用户全局设置：1.6.0 的 RPC 面 `set_thinking_level` 直接调
 *  `session.setThinkingLevel()`，没有持久化开关，`modes/rpc/rpc-mode.js` 实证）。 */
import { harnessEngineEnv } from '../../devHarness';

export function piSpawnEnv(): NodeJS.ProcessEnv {
  return harnessEngineEnv('pi', process.env);
}

/** 版本探测（共享状态机；缓存键 = 显式 CLI 路径）。 */
const cliProbe = createCliVersionProbe<string | undefined>({
  resolve: (explicitPath) => resolvePiCli(['--version'], explicitPath),
  resolveAsync: (explicitPath) => resolvePiCliAsync(['--version'], explicitPath),
  timeoutMs: 10_000,
  // `pi --version` 输出裸版本号（`1.6.0`）；容忍前后空白与 `v` 前缀，强制完整段边界。
  parse: (out) => parseCliSemverToken(out, { anchorStart: true }),
  cacheKey: (explicitPath) => explicitPath?.trim() ?? '',
});

/** 同步探测（会话启动路径）。 */
export function probePiVersion(explicitPath?: string): string | undefined {
  return cliProbe.version(explicitPath);
}

/** 异步探测（设置页快照；不阻塞主进程事件循环）。 */
export function probePiVersionAsync(explicitPath?: string): Promise<string | undefined> {
  return cliProbe.versionAsync(explicitPath);
}

/** 进程级目录缓存 → 快照投影（无活会话拉过目录时为空数组 —— 不编造）。
 *  `cliIdentity` 是**必填语义**：不传/空串一律空目录（快照必须自证所属 CLI，
 *  绝不回落 authority —— 否则旧 CLI 的模型会随新路径的错误一起回流）。
 *  导出供 `piCatalogGet` IPC 复用同一投影口径（不与 `readPiSnapshotAsync` 分叉）。 */
export function piModelViews(cliIdentity?: string): PiConfigModelView[] {
  const catalog = cliIdentity ? getPiCatalog(cliIdentity) : undefined;
  return (catalog?.models ?? []).map((m) => ({
    slug: m.slug,
    provider: m.provider,
    modelID: m.modelID,
    displayName: m.displayName,
    ...(m.baseUrl ? { baseUrl: m.baseUrl } : {}),
    contextWindow: m.contextWindow,
    reasoning: m.reasoning,
    efforts: m.thinkingLevels,
    defaultEffort: m.defaultEffort,
  }));
}

/** 只读快照（设置页「引擎版本」行 / 可用性判定 / 渲染层窗口与档位投影）。 */
export function readPiSnapshot(explicitPath?: string): PiConfigSnapshot {
  const cliPath = findPiBinary(explicitPath);
  const version = probePiVersion(explicitPath);
  const identity = cliPath ?? explicitPath?.trim() ?? '';
  const catalog = getPiCatalog(identity);
  const models = piModelViews(identity);
  return {
    installed: !!(cliPath || version),
    version,
    cliPath: cliPath ?? explicitPath?.trim() ?? undefined,
    ...(models.length ? { models } : {}),
    ...(catalog ? { modelsRevision: catalog.revision } : {}),
  };
}

export async function readPiSnapshotAsync(explicitPath?: string): Promise<PiConfigSnapshot> {
  const cliPath = await findPiBinaryAsync(explicitPath);
  const version = await probePiVersionAsync(explicitPath);
  const identity = cliPath ?? explicitPath?.trim() ?? '';
  const catalog = getPiCatalog(identity);
  const models = piModelViews(identity);
  return {
    installed: !!(cliPath || version),
    version,
    cliPath: cliPath ?? explicitPath?.trim() ?? undefined,
    ...(models.length ? { models } : {}),
    ...(catalog ? { modelsRevision: catalog.revision } : {}),
  };
}

/**
 * 版本门文案（**唯一真源**）：适配器抛错与目录探针的 `error` 都用它。
 *
 * 为什么必须共用：目录探针的错误会直接显示在设置页（`SettingsPi` 渲染 `snap.error`），
 * 只说「older than 1.6.0」用户不知道下一步做什么；带上升级命令才叫可行动。
 */
export function piVersionGateMessage(version: string): string {
  return L(
    `Pi CLI 版本过旧（${version}，最低 ${PI_MIN_VERSION}）。请升级：npm i -g ${PI_NPM_PACKAGE}（或运行 pi update self）`,
    `Pi CLI is too old (${version}, minimum ${PI_MIN_VERSION}). Upgrade with: npm i -g ${PI_NPM_PACKAGE} (or run pi update self)`,
  );
}

/** 版本门：低于 {@link PI_MIN_VERSION} 给**可行动**错误（而不是让适配器在缺事件的状态下静默跑）。
 *
 *  未知版本（探测失败但 CLI 能起）**放行**：探针失败不等于版本旧，硬拒会把
 *  「PATH 里有 pi 但 `--version` 输出格式变了」误判成不可用。 */
export function assertPiProtocolVersion(version: string | undefined): void {
  if (!version) return;
  if (compareVersions(version, PI_MIN_VERSION) >= 0) return;
  log.warn('engine.pi', 'unsupported pi CLI version', { version, min: PI_MIN_VERSION });
  throw new Error(piVersionGateMessage(version));
}

/** 会话文件根目录（本程序自持；**不落**用户的 `~/.pi/agent/sessions`）。
 *
 *  理由：会话文件含完整对话与工具输出，属于本应用数据；放 userData 既符合
 *  「程序数据归程序」，也避免与用户在终端里跑的 pi 会话互相污染（同名 id/清理策略）。
 *  Pi 的 `--session-dir` 优先级最高（高于 `PI_CODING_AGENT_SESSION_DIR` 与 settings）。 */
export function piSessionsDir(userDataDir: string): string {
  return join(userDataDir, 'pi-sessions');
}

/** Pi 的全局 agent 目录（只用于**展示/诊断**，本程序不读写其中文件）。 */
export function piAgentDir(): string {
  return join(homedir(), '.pi', 'agent');
}

// ------------------------------------------------------------- MCP 注入扩展

/** 逐会话 MCP 服务器注册（官方扩展 API `pi.registerMcpServer`）。
 *
 *  **秘密通道的诚实边界（R3 审查要求如实标注）**：配置只在首次 factory 从 env 取出、
 *  立即删除并转存进程级 `globalThis`。这解决的是「MCP 子进程继承 process.env」的
 *  主泄漏面，但**不是**同进程隔离 —— 同一 Pi 进程里用户安装的扩展（若先于本扩展
 *  load）仍可读到聚合 env，任何扩展也可读 `globalThis`。官方扩展 API 没有更窄的
 *  秘密通道；要彻底隔离需上游提供 per-extension secret 注入面（已 file finding）。
 *
 *  **未覆盖能力**：本扩展固定 `exposure:'direct'`（与其它引擎的 MCP 注入语义一致）；
 *  Pi 原生 codemode / deferred / tool_search 工具发现路径**未接入**（属显式未覆盖项）。
 *
 *  为什么走扩展而不是写配置文件：1.6.0 的 MCP 配置面只有 `~/.pi/agent/mcp.json`（1.4.0 同）
 *  （**用户全局**，本程序不写）与 `.pi/mcp.json`（项目级，需 project trust，且会在
 *  用户仓库里落文件）。官方文档明示扩展可在**当前会话**注册服务器且「不保存」
 *  （`docs/extensions.md#mcp-servers`）——这正是本程序需要的 per-session 注入面。
 *
 *  ⚠ 只注册 CyberSlots 自己的 browser/computer 工具服务；**不注入任何审批/
 *  权限扩展**（Pi 核心没有权限面，用扩展假装有会改变用户项目里 pi 的安全语义）。 */
const MCP_EXTENSION_FILE = 'cyberslots-mcp.mjs';
/** 服务器配置经环境变量传入（扩展与宿主同一进程，env 是最小通道）。 */
export const PI_MCP_ENV = 'CYBERSLOTS_PI_MCP_SERVERS';
/** 配置在 Pi 进程内的复用键（`globalThis[Symbol.for(...)]`）。
 *  为什么需要：官方要求扩展**每次 load / runtime 重建都重新注册**（clone、switch_session、
 *  /reload 都会重建 runtime），而聚合 env 必须在任何 MCP 子进程创建前删除。故首次
 *  load 从 env 取出后转存到进程级 globalThis，后续 load 直接复用（不进 env/argv/文件）。 */
export const PI_MCP_GLOBAL_KEY = 'cyberslots.pi.mcpServers.v1';

export interface PiMcpServerSpec {
  name: string;
  config: Record<string, unknown>;
}

/** 生成（覆盖写）MCP 注册扩展，返回其绝对路径。 */
export function writePiMcpExtension(dir: string): string {
  const path = join(dir, MCP_EXTENSION_FILE);
  const body = `// Generated by CyberSlots. Registers per-session MCP servers through the
// official extension API (pi.registerMcpServer). Regenerating this file is safe.
export default function cyberslotsMcp(pi) {
  const KEY = Symbol.for('${PI_MCP_GLOBAL_KEY}');
  let servers = globalThis[KEY];
  if (!servers) {
    // 首次 load：聚合载荷含**所有**服务的凭据/请求头；官方 MCP stdio 传输默认继承
    // 宿主 process.env（packages/mcp/src/transports/stdio.ts 的 {...process.env, ...env}），
    // 故必须在任何 MCP 子进程创建前把它从环境里删除，否则任一 server 都能读到
    // 其它服务的 token。删除后转存到进程级 globalThis，供后续 load 复用。
    const raw = process.env.${PI_MCP_ENV};
    delete process.env.${PI_MCP_ENV};
    if (!raw) return;
    // 载荷由本程序生成；解析失败即本程序的 bug —— 让它抛出（Pi 会报 extension_error，
    // 本端映射为系统公告 + compatAudit），不静默退化成「没有工具」。
    servers = JSON.parse(raw);
    if (!servers || typeof servers !== 'object') return;
    globalThis[KEY] = servers;
  }
  // 官方要求：registration 不保存 —— 每次 extension load / runtime 重建（clone /
  // switch_session / reload）都必须重新注册，否则原生 fork 后源会话的工具全部消失。
  // **逐条 catch**：一个非法用户条目不能让后面的内置 browser/computer 也注册不上；
  // 全部尝试后聚合抛错（Pi 报 extension_error，本端映射为系统公告 + compatAudit）。
  const failures = [];
  for (const [name, config] of Object.entries(servers)) {
    try {
      pi.registerMcpServer(name, config);
    } catch (err) {
      failures.push(name + ': ' + (err && err.message ? err.message : String(err)));
    }
  }
  if (failures.length) throw new Error('CyberSlots MCP registration failed: ' + failures.join('; '));
}
`;
  mkdirSync(dir, { recursive: true });
  // 原子写（契约 298）：多个 Pi 进程 reload/start 与主进程覆盖写并发时，读方不得
  // 看到截断的扩展文件（加载失败会让聚合 env 留在该进程里）。
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  try {
    writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* 清理尽力而为 */
    }
    throw err;
  }
  return path;
}
