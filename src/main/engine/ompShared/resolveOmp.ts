/**
 * Locates the omp (oh-my-pi) CLI and produces a spawn spec.
 *
 * omp on Windows is a native single exe (installer puts it at
 * %LOCALAPPDATA%\omp\omp.exe and adds it to PATH) — no bun/node
 * runtime needed, so unlike kimi we never route through our own
 * Node binary (probe-omp-findings §1).
 *
 * Resolution order: explicit settings path → installer default → PATH.
 */

import { spawn } from 'node:child_process';

import { createCliVersionProbe, parseCliSemverToken } from '../cliVersionProbe';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, win32 } from 'node:path';

import { optBool as bool, optNum as num, optStr as str } from '@shared/jsonNarrow';
import { sanitizePublicEndpointUrl } from '@shared/modelCatalog';
import type { OmpCatalog, OmpConfigSnapshot, OmpModelEntry } from '@shared/types';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { readOmpProviderBaseUrls } from '../../usage/engineConfigCredentials';
import { ompSessionStorage } from './ompHome';
import {
  hasCustomShimEnvironment,
  isJsEntry,
  isRegularFile,
  isShimScript,
  resolveCliEntry,
  resolveCommandOnPath,
  resolveExplicitCliTarget,
  unwrapPackageShim,
  type CliResolveFileSystem,
  type CliResolveOptions,
} from '../../platform/cliExecutable';
import { isWindowsPath } from '../../util/pathFlavor';
import { classifyEntry, type CliInstallType } from '../cliInstallType';
import type { SpawnSpec } from '../cliSpawnSpec';

/** omp 安装形态：原生 exe（走自带更新器）/ npm+bun shim / PATH shell —— 升级目标定位用。 */
export type OmpInstallType = CliInstallType;

/** resolveOmpCli 产物：SpawnSpec + 安装形态。 */
export interface OmpSpawnSpec extends SpawnSpec {
  installType: OmpInstallType;
  /** npm+bun 托管包根（…/@oh-my-pi/pi-coding-agent）— 防止 bun.exe 抢走升级锚点。 */
  managedRoot?: string;
}

const BUN_SHIM_READ_LIMIT = 64 * 1024;

function readCandidateText(filePath: string, fileSystem?: CliResolveFileSystem): string | undefined {
  try {
    const buf = fileSystem ? fileSystem.readFile(filePath) : readFileSync(filePath);
    return buf.subarray(0, BUN_SHIM_READ_LIMIT).toString('utf8').replace(/^\uFEFF/, '');
  } catch {
    return undefined;
  }
}

function resolveCandidateRealPath(candidate: string, fileSystem?: CliResolveFileSystem): string {
  try {
    return fileSystem ? fileSystem.realpath(candidate) : realpathSync(candidate);
  } catch {
    return candidate;
  }
}

function inspectBunCandidate(
  candidate: string | undefined,
  opts: CliResolveOptions,
): { exe?: string; customEnv?: boolean } {
  if (!candidate) return {};
  const platform = opts.platform ?? process.platform;
  const realCandidate = resolveCandidateRealPath(candidate, opts.fileSystem);
  if (!isShimScript(realCandidate)) {
    if ((platform !== 'win32' || /\.exe$/i.test(realCandidate)) && isRegularFile(candidate, opts.fileSystem)) {
      return { exe: candidate };
    }
    return {};
  }
  if (!isRegularFile(realCandidate, opts.fileSystem)) return {};
  const text = readCandidateText(realCandidate, opts.fileSystem);
  if (text !== undefined && hasCustomShimEnvironment(text)) {
    return { customEnv: true };
  }
  const target = unwrapPackageShim(realCandidate, opts);
  if (target && /\.exe$/i.test(target)) return { exe: target };
  if (/\.ps1$/i.test(realCandidate)) {
    const psResolved = resolveCliEntry(realCandidate, [], { ...opts, unwrappedShimPolicy: 'reject' });
    if (psResolved && !psResolved.shell && /\.exe$/i.test(psResolved.command)) {
      return { exe: psResolved.command };
    }
    return {};
  }
  const ops = isWindowsPath(realCandidate) || (platform === 'win32' && !posix.isAbsolute(realCandidate)) ? win32 : posix;
  const sibling = ops.join(ops.dirname(realCandidate), 'bun.exe');
  return isRegularFile(sibling, opts.fileSystem) ? { exe: sibling } : {};
}

function findRealBunExe(opts: CliResolveOptions, preferredShim?: string): string | undefined {
  if (preferredShim) {
    const preferred = inspectBunCandidate(preferredShim, opts);
    if (preferred.customEnv) return undefined;
  }
  const env = opts.env ?? process.env;
  const ops = (opts.platform ?? process.platform) === 'win32' ? win32 : posix;
  const npmBunCmd = env.APPDATA ? ops.join(env.APPDATA, 'npm', 'bun.cmd') : undefined;
  const pathHit = resolveCommandOnPath('bun', opts);
  const seen = new Set<string>();
  for (const candidate of [pathHit, preferredShim, npmBunCmd]) {
    if (!candidate) continue;
    const key = ops === win32 ? candidate.toLowerCase() : candidate;
    if (seen.has(key)) continue;
    seen.add(key);
    const result = inspectBunCandidate(candidate, opts);
    if (result.customEnv) return undefined;
    if (result.exe) return result.exe;
  }
  return undefined;
}

function ompManagedRootFromEntry(entryPath: string, platform: NodeJS.Platform): string | undefined {
  const ops = isWindowsPath(entryPath) || platform === 'win32' ? win32 : posix;
  const normalized = ops.normalize(entryPath);
  const match = /^(.*[/\\]node_modules)[/\\](@[^/\\]+[/\\][^/\\]+|[^/\\]+)(?:[/\\]|$)/i.exec(normalized);
  if (!match) return undefined;
  return ops.join(match[1]!, match[2]!);
}

function resolveOmpEntry(
  entry: string,
  extraArgs: string[],
  opts: CliResolveOptions,
): OmpSpawnSpec {
  const platform = opts.platform ?? process.platform;
  const resolved = resolveCliEntry(entry, extraArgs, {
    ...opts,
    buildJsSpec: (realPath, args) => {
      const bunExe = findRealBunExe(opts);
      if (!bunExe) return undefined;
      return {
        command: bunExe,
        args: [realPath, ...args],
        label: `bun ${realPath}`,
        shell: false,
      };
    },
  });
  if (!resolved) {
    return {
      command: entry,
      args: extraArgs,
      label: entry,
      shell: false,
      installType: isShimScript(entry) ? 'path' : classifyEntry(entry),
    };
  }
  const managedRoot = isJsEntry(resolved.realPath)
    ? ompManagedRootFromEntry(resolved.realPath, platform)
    : undefined;
  return {
    command: resolved.command,
    args: resolved.args,
    label: resolved.label,
    shell: resolved.shell,
    ...(managedRoot ? { managedRoot } : {}),
    installType: isShimScript(resolved.realPath) && !resolved.unwrapped ? 'path' : classifyEntry(resolved.realPath),
  };
}

export function resolveOmpCli(
  extraArgs: string[],
  explicitPath?: string,
  opts: CliResolveOptions = {},
): OmpSpawnSpec {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const ops = platform === 'win32' ? win32 : posix;
  const explicitTarget = resolveExplicitCliTarget(explicitPath, opts);
  if (explicitTarget) {
    if (explicitTarget.kind === 'file') return resolveOmpEntry(explicitTarget.path, extraArgs, opts);
    return {
      command: explicitTarget.path,
      args: extraArgs,
      label: `${explicitTarget.path} (custom)`,
      shell: explicitTarget.bare,
      installType: 'path',
    };
  }
  const home = (platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME) || homedir();
  const userBin = ops.join(home, '.local', 'bin', platform === 'win32' ? 'omp.exe' : 'omp');
  const candidates = [
    env.LOCALAPPDATA ? ops.join(env.LOCALAPPDATA, 'omp', 'omp.exe') : undefined,
    // 用 homedir() 而不是 HOME：Windows 上 HOME 常缺失（或来自 Git Bash 的 POSIX 路径）。
    userBin,
  ].filter((p): p is string => !!p);
  for (const bin of candidates) {
    if (isRegularFile(bin, opts.fileSystem)) return resolveOmpEntry(bin, extraArgs, opts);
  }
  // npm 安装形态（本机实测）：omp.cmd 依赖 bun.exe，Electron 环境只解析到
  // bun.cmd/bun.ps1；能找到真实 bun.exe 时直接启动 package 的 cli.js。
  if (platform === 'win32' && env.APPDATA) {
    const npmDir = ops.join(env.APPDATA, 'npm');
    const bunCmd = ops.join(npmDir, 'bun.cmd');
    const cliJs = ops.join(npmDir, 'node_modules', '@oh-my-pi', 'pi-coding-agent', 'dist', 'cli.js');
    const managedRoot = ops.join(npmDir, 'node_modules', '@oh-my-pi', 'pi-coding-agent');
    if (isRegularFile(cliJs, opts.fileSystem)) {
      const bunExe = findRealBunExe(opts, bunCmd);
      if (bunExe) {
        return {
          command: bunExe,
          args: [cliJs, ...extraArgs],
          label: 'bun pi-coding-agent (npm)',
          shell: false,
          installType: 'npm',
          managedRoot,
        };
      }
      if (isRegularFile(bunCmd, opts.fileSystem)) {
        return {
          command: bunCmd,
          args: [cliJs, ...extraArgs],
          label: 'bun pi-coding-agent (npm)',
          shell: true,
          installType: 'npm',
          managedRoot,
        };
      }
    }
  }
  const pathHit = resolveCommandOnPath('omp', opts);
  if (pathHit) return resolveOmpEntry(pathHit, extraArgs, opts);
  return { command: 'omp', args: extraArgs, label: 'omp (PATH)', shell: true, installType: 'path' };
}

function isBunCommand(command: string): boolean {
  const ops = isWindowsPath(command) ? win32 : posix;
  const base = ops.basename(command).toLowerCase();
  return base === 'bun' || base === 'bun.exe' || base === 'bun.cmd' || base === 'bun.bat';
}

function ompCliPathFromSpec(spec: OmpSpawnSpec): string | undefined {
  if (spec.command === 'omp' && spec.shell) return undefined;
  if (spec.command === 'powershell.exe' && spec.args[0] === '-NoProfile' && spec.args[3] === '-File' && spec.args[4]) {
    return spec.args[4];
  }
  if (spec.args[0] && isJsEntry(spec.args[0]) && (spec.managedRoot || isBunCommand(spec.command))) {
    return spec.args[0];
  }
  return spec.command;
}

/** omp CLI 安装位置探测（设置页快照用；找不到返回 undefined）。 */
export function findOmpBinary(explicitPath?: string, opts?: CliResolveOptions): string | undefined {
  return ompCliPathFromSpec(resolveOmpCli([], explicitPath, opts));
}

const OMP_USER_ENV_KEYS = ['CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_INTERNET_ENVIRONMENT'] as const;
const OMP_USER_ENV_CACHE_TTL_MS = 30_000;
const OMP_USER_ENV_FAIL_TTL_MS = 15_000;
const OMP_USER_ENV_TIMEOUT_MS = 5_000;
const OMP_USER_ENV_PS_SCRIPT =
  "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);$h=@{};foreach($k in @('CODEBUDDY_AUTH_TOKEN','CODEBUDDY_INTERNET_ENVIRONMENT')){$h[$k]=[Environment]::GetEnvironmentVariable($k,'User')};$h|ConvertTo-Json -Compress";

let ompUserEnvCache: { at: number; ok: boolean; values: Record<string, string> } | undefined;
let ompUserEnvInflight: Promise<Record<string, string>> | undefined;
let ompUserEnvGen = 0;

/** 仅测试：重置 Windows 用户级环境变量异步缓存。 */
export function resetOmpUserEnvCacheForTest(): void {
  ompUserEnvGen += 1;
  ompUserEnvCache = undefined;
  ompUserEnvInflight = undefined;
}

function overlayOmpUserEnv(cached: Record<string, string> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (cached) {
    for (const name of OMP_USER_ENV_KEYS) {
      const v = cached[name];
      if (v) env[name] = v;
    }
  }
  return env;
}

/**
 * Windows 下异步单次批量读取 User 级环境变量（注册表 HKCU\Environment）。
 * 桌面应用（Electron）从 explorer 继承启动快照，登录后写入注册表的变量
 * （如 codebuddy 的 CODEBUDDY_AUTH_TOKEN）不会自动进入已运行进程。
 * 改为单次异步 PowerShell JSON 导出 + TTL 缓存 + 单飞，消除原来两次同步
 * spawnSync('powershell.exe', timeout: 5s) 冻结主进程事件循环的问题。
 */
function fetchOmpUserEnvWin32(gen: number): Promise<Record<string, string>> {
  const { promise, resolve } = Promise.withResolvers<Record<string, string>>();
  let settled = false;
  let out = '';
  let timer: NodeJS.Timeout | undefined;
  const finish = (ok: boolean, values: Record<string, string>): void => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    const merged = ok ? values : (gen === ompUserEnvGen ? (ompUserEnvCache?.values ?? {}) : {});
    if (gen === ompUserEnvGen) {
      ompUserEnvCache = { at: Date.now(), ok, values: merged };
    }
    resolve(merged);
  };
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', OMP_USER_ENV_PS_SCRIPT], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    finish(false, {});
    return promise;
  }
  timer = setTimeout(() => {
    try { child.kill(); } catch { /* ignore */ }
    finish(false, {});
  }, OMP_USER_ENV_TIMEOUT_MS);
  timer.unref?.();
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    if (out.length < 64 * 1024) out += chunk;
  });
  child.on('error', () => finish(false, {}));
  child.on('close', (code) => {
    if (code !== 0) {
      finish(false, {});
      return;
    }
    try {
      const parsed = JSON.parse(out.trim()) as Record<string, unknown>;
      const values: Record<string, string> = {};
      for (const name of OMP_USER_ENV_KEYS) {
        const raw = parsed?.[name];
        if (typeof raw === 'string' && raw.trim()) values[name] = raw.trim();
      }
      finish(true, values);
    } catch {
      finish(false, {});
    }
  });
  return promise;
}

/** 异步取得 spawn omp 的最新 env（Win32 走缓存 + 单次异步 PowerShell 批量读，非 Win32 零开销直返）。 */
import { harnessEngineEnv, harnessEnabled, harnessOffline } from '../../devHarness';

export async function ompSpawnEnvAsync(): Promise<NodeJS.ProcessEnv> {
  if (harnessOffline()) return harnessEngineEnv('omp', process.env);
  if (process.platform !== 'win32') return harnessEngineEnv('omp', process.env);
  if (ompUserEnvCache) {
    const ttl = ompUserEnvCache.ok ? OMP_USER_ENV_CACHE_TTL_MS : OMP_USER_ENV_FAIL_TTL_MS;
    if (Date.now() - ompUserEnvCache.at < ttl) return harnessEngineEnv('omp', overlayOmpUserEnv(ompUserEnvCache.values));
  }
  if (!ompUserEnvInflight) {
    const gen = ompUserEnvGen;
    let tracked!: Promise<Record<string, string>>;
    tracked = fetchOmpUserEnvWin32(gen).finally(() => {
      if (ompUserEnvInflight === tracked) ompUserEnvInflight = undefined;
    });
    ompUserEnvInflight = tracked;
  }
  return harnessEngineEnv('omp', overlayOmpUserEnv(await ompUserEnvInflight));
}

/** 同步读取已缓存的 omp env（绝不执行阻塞式 spawnSync；调用方在异步路径应优先使用 `ompSpawnEnvAsync`）。 */
export function ompSpawnEnv(): NodeJS.ProcessEnv {
  if (harnessEnabled()) return harnessEngineEnv('omp', process.env);
  return overlayOmpUserEnv(process.platform === 'win32' ? ompUserEnvCache?.values : undefined);
}

// 版本探测（缓存 / 失败 TTL / 入参变化作废 / 同步异步同源）收在共享件
// `../cliVersionProbe`；这里只留 omp 的协议知识：跑哪条命令、超时、版本串解析。
const cliProbe = createCliVersionProbe<string | undefined>({
  resolve: (explicitPath) => resolveOmpCli(['--version'], explicitPath),
  timeoutMs: 8_000,
  // 输出形如 `omp/17.1.8`（probe-omp-findings §1），强制完整段边界防四段前缀截断。
  parse: (out) => parseCliSemverToken(out, { prefix: 'omp\\/' }),
  // 入参 = 设置里的自定义 CLI 路径：变化即作废旧缓存（迁移前漏了这条 ——
  // 改了路径版本读数不动，以版本为闸的能力门跟着错）。
  cacheKey: (explicitPath) => explicitPath?.trim() ?? '',
  // 18.14.0 起 omp 在启动前校验 Bun 运行时（engines.bun >= 1.4.4）。旧 Bun 下
  // `omp --version` 退出码 1、stdout 为空、根因只在 stderr —— 只读 stdout 会把
  // 「装上了但起不来」误判成「未安装」。这里把根因留下来供设置页如实展示。
  errorOf: ({ stdout, stderr }) => {
    const text = stderr.trim() || stdout.trim();
    if (!text) return undefined;
    return extractOmpErrorLine(text) || text.split(/\r?\n/)[0]?.trim().slice(0, 600) || undefined;
  },
});

/** 同步探测（会话 / 启动路径）。 */
function probeVersion(explicitPath?: string): string | undefined {
  return cliProbe.version(explicitPath);
}

/** 异步探测（UI 快照路径；spawn 不阻塞主进程事件循环）。 */
function probeVersionAsync(explicitPath?: string): Promise<string | undefined> {
  return cliProbe.versionAsync(explicitPath);
}

/** 最近一次版本探测失败的原因（只读；`undefined` = 没失败过/已作废）。
 *  版本表用它把「CLI 装上了但起不来」与「未安装」区分开。 */
export function lastOmpVersionError(): string | undefined {
  return cliProbe.lastError();
}

/** 静态只读快照（不进会话）：CLI 安装状态/版本/~/.omp 存在性。永不写入。 */
function buildOmpSnapshot(explicitPath: string | undefined, version: string | undefined): OmpConfigSnapshot {
  const snap: OmpConfigSnapshot = { installed: false };
  try {
    const spec = resolveOmpCli([], explicitPath);
    snap.installed = version !== undefined;
    snap.version = version;
    snap.cliPath = ompCliPathFromSpec(spec);
    // 探不到版本时附上根因（典型：omp 18.14.0 要求 Bun >= 1.4.4）。只作展示，
    // 不改 installed 语义 —— 引擎可用性仍以「能起 CLI」为准。
    if (snap.installed === false) {
      if (cliProbe.wasInconclusive(explicitPath)) {
        snap.probeState = 'unknown';
      }
      const probeError = cliProbe.lastError();
      if (probeError) snap.error = probeError;
    }
    const agentDir = join(homedir(), '.omp', 'agent');
    snap.configPath = agentDir;
    snap.configExists = existsSync(agentDir);
  } catch (err) {
    snap.error = err instanceof Error ? err.message : String(err);
  }
  return snap;
}

export function readOmpSnapshot(explicitPath?: string): OmpConfigSnapshot {
  return buildOmpSnapshot(explicitPath, probeVersion(explicitPath));
}

/** UI 快照版：版本探测走异步 spawn，不阻塞 Electron 主进程。 */
export function readOmpSnapshotAsync(explicitPath?: string): Promise<OmpConfigSnapshot> {
  return probeVersionAsync(explicitPath).then((version) => buildOmpSnapshot(explicitPath, version));
}

/** 从 OMP stderr 提取根因行：前 7 行常是 Bun 压缩源码/栈，真正的 `error:` 在后面。
 *  只保留事实行，避免把整段源码 dump 塞进错误卡或日志。 */
export function extractOmpErrorLine(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^\d+\s*\|/.test(line) && !line.startsWith('file://') && !line.startsWith('at ') && !line.startsWith('Node.js'));
  const root = lines.find((line) => /^(?:error:|Warning:|Schema error:|Failed to load config file)/i.test(line));
  const picked = root ?? lines[lines.length - 1] ?? '';
  return picked.slice(0, 1_000);
}

/** 拉取模型目录（`omp models --json --no-extensions`）并归一化。
 *  无凭据时目录为空（probe-omp-findings §4）— 调用方用「引擎默认」兑底。
 *  兼容多种输出形态（数组 / {models} / {providers:{models}}），字段宽松解析。
 *
 *  直接走 --no-extensions，跳过 codebuddy 扩展发现（冷启动可达 ~60s×2）。 */
export async function fetchOmpCatalog(explicitPath?: string): Promise<OmpCatalog> {
	const env = await ompSpawnEnvAsync();
	const { promise, resolve } = Promise.withResolvers<OmpCatalog>();
	const spec = resolveOmpCli(['models', '--json', '--no-extensions'], explicitPath);
	const child = spawn(spec.command, spec.args, {
		shell: spec.shell ?? false,
		windowsHide: true,
		env,
		stdio: ['ignore', 'pipe', 'pipe'],
	});
	let out = '';
	let err = '';
	child.stdout.setEncoding('utf8');
	child.stdout.on('data', (d: string) => (out += d));
	child.stderr.setEncoding('utf8');
	child.stderr.on('data', (d: string) => (err += d));
	const done = (r: { models: OmpModelEntry[] } | { error: string }) => {
		clearTimeout(timer);
		if ('models' in r) resolve({ models: r.models });
		else {
			log.warn('engine.omp', 'fetch model catalog failed', { detail: r.error });
			resolve({ models: [], error: r.error });
		}
	};
	const timer = setTimeout(() => {
		try { child.kill(); } catch { /* ignore */ }
		done({ error: L('omp models --json 超时', 'omp models --json timed out') });
	}, 15_000);
	child.on('error', (e) => {
		done({ error: `${L('无法运行 omp CLI', 'Failed to run the omp CLI')}: ${e.message}` });
	});
	child.on('close', () => {
		try {
			const providerBaseUrls = readOmpProviderBaseUrls(ompSessionStorage().agentDir);
			done({ models: normalizeCatalog(JSON.parse(out), providerBaseUrls) });
		} catch {
			done({ error: extractOmpErrorLine(err) || L('模型目录解析失败（可能未登录/无凭据）', 'Failed to parse the model catalog (possibly not logged in / no credentials)') });
		}
	});
	return promise;
}


/** 进程级目录缓存 —— IPC（桌面设置页）与远程 RPC（手机端设置页）共用同一份：
 *  避免每次请求都 spawn omp models --json。成功与失败结果分开记账：成功缓存 60s，
 *  失败/空目录短期冷却 60s（对齐 piCatalogProbe，避免无凭据时反复 spawn + warn）；
 *  并发调用单飞；force = 显式重拉并绕过冷却；代数隔离防迟到旧请求倒灌。 */
let ompCatalogCache: { at: number; data: OmpCatalog } | undefined;
let ompCatalogFailCache: { at: number; data: OmpCatalog } | undefined;
let ompCatalogInflight: Promise<OmpCatalog> | undefined;
let ompCatalogGen = 0;
const OMP_CATALOG_TTL_MS = 60_000; // 60 秒新鲜窗口，运行期间新增模型可见
export const OMP_CATALOG_FAIL_TTL_MS = 60_000; // 失败/空结果短期冷却，防止无凭据反复重探

/** 作废 omp 模型目录失败冷却（如 login shell PATH 水合应用后触发重探）。 */
export function invalidateOmpCatalogFailureCache(): void {
  ompCatalogFailCache = undefined;
}

/** 仅单测：重置进程级 omp 模型目录缓存与冷却状态。 */
export function resetOmpCatalogCacheForTest(): void {
  ompCatalogCache = undefined;
  ompCatalogFailCache = undefined;
  ompCatalogInflight = undefined;
  ompCatalogGen += 1;
}

/** 只读窥视进程级目录缓存（含 SWR 过期副本；无可用成功目录返回 undefined）。 */
export function peekOmpCatalogCached(): { readonly data: OmpCatalog; readonly stale: boolean } | undefined {
  if (!ompCatalogCache || ompCatalogCache.data.error || ompCatalogCache.data.models.length === 0) {
    return undefined;
  }
  return {
    data: ompCatalogCache.data,
    stale: Date.now() - ompCatalogCache.at >= OMP_CATALOG_TTL_MS,
  };
}

export function fetchOmpCatalogCached(force = false): Promise<OmpCatalog> {
  if (!force && ompCatalogCache && !ompCatalogCache.data.error && ompCatalogCache.data.models.length > 0) {
    const age = Date.now() - ompCatalogCache.at;
    if (age < OMP_CATALOG_TTL_MS) {
      return Promise.resolve(ompCatalogCache.data);
    }
  }
  if (!force && ompCatalogInflight) return ompCatalogInflight;
  if (!force && ompCatalogFailCache && Date.now() - ompCatalogFailCache.at < OMP_CATALOG_FAIL_TTL_MS) {
    return Promise.resolve(ompCatalogFailCache.data);
  }
  const gen = ++ompCatalogGen;
  const load = fetchOmpCatalog().then((catalog) => {
    if (gen === ompCatalogGen) {
      if (!catalog.error && catalog.models.length > 0) {
        ompCatalogCache = { at: Date.now(), data: catalog };
        ompCatalogFailCache = undefined;
      } else {
        // 最新一次刷新失败/空目录时清除旧成功缓存，避免后续非 force 读取复活陈旧目录与旧 Host
        ompCatalogCache = undefined;
        ompCatalogFailCache = { at: Date.now(), data: catalog };
      }
    }
    return catalog;
  });
  let tracked: Promise<OmpCatalog>;
  tracked = load.finally(() => {
    if (ompCatalogInflight === tracked) ompCatalogInflight = undefined;
  });
  ompCatalogInflight = tracked;
  return tracked;
}

type Json = Record<string, unknown>;

/** 禁止通过非官方第三方引擎借用 Google Antigravity OAuth 凭据（违反 ToS，仅允许走官方 agy 引擎）。 */
export function isBlockedOmpProvider(provider: string | undefined, slug?: string): boolean {
  if (provider?.trim().toLowerCase() === 'google-antigravity') return true;
  return Boolean(slug && slug.trim().toLowerCase().startsWith('google-antigravity/'));
}

export function normalizeCatalog(
  parsed: unknown,
  providerBaseUrls?: Readonly<Record<string, string>>,
): OmpModelEntry[] {
  const out: OmpModelEntry[] = [];
  const push = (m: Json, providerHint?: string, providerBaseUrlHint?: string): void => {
    // 实测字段（17.1.8）：provider/id/selector/name/contextWindow/reasoning/
    // thinking[]/cost{input,output}；selector 即 spawn --model 参数值。
    const selector = str(m.selector);
    const rawId = selector ?? str(m.id) ?? str(m.slug) ?? str(m.model) ?? '';
    if (!rawId) return;
    const provider =
      str(m.provider) ?? str(m.providerID) ?? providerHint ?? (rawId.includes('/') ? rawId.split('/')[0] ?? '' : '');
    const bareId = str(m.id) ?? (rawId.includes('/') ? rawId.slice(rawId.indexOf('/') + 1) : rawId);
    const slug = selector ?? (rawId.includes('/') ? rawId : provider ? `${provider}/${rawId}` : rawId);
    if (isBlockedOmpProvider(provider, slug)) return;
    const cost = m.cost as Json | undefined;
    const thinking = Array.isArray(m.thinking) ? (m.thinking as unknown[]).map(String).filter(Boolean) : undefined;
    const rawBaseUrl =
      str(m.baseUrl) ??
      str(m.base_url) ??
      providerBaseUrlHint ??
      (provider ? providerBaseUrls?.[provider] : undefined);
    const baseUrl = sanitizePublicEndpointUrl(rawBaseUrl) || undefined;
    out.push({
      slug,
      provider,
      providerName: str(m.providerName) ?? str(m.providerLabel),
      modelID: bareId,
      displayName: str(m.name) ?? str(m.displayName),
      ...(baseUrl ? { baseUrl } : {}),
      contextWindow: num(m.contextWindow) ?? num(m.context_window),
      reasoning: bool(m.reasoning),
      efforts: thinking?.length ? thinking : undefined,
      subscription: bool(m.subscription) ?? bool(m.plan),
      costInput: num(cost?.input) ?? num(m.costInput),
      costOutput: num(cost?.output) ?? num(m.costOutput),
    });
  };
  if (Array.isArray(parsed)) {
    for (const m of parsed as Json[]) push(m);
  } else if (parsed && typeof parsed === 'object') {
    const doc = parsed as Json;
    if (Array.isArray(doc.models)) {
      for (const m of doc.models as Json[]) push(m);
    } else if (doc.providers && typeof doc.providers === 'object') {
      for (const [pid, p] of Object.entries(doc.providers as Record<string, Json>)) {
        const providerBaseUrl = str(p.baseUrl) ?? str(p.base_url);
        const models = (p.models ?? {}) as Record<string, Json> | Json[];
        if (Array.isArray(models)) {
          for (const m of models) push(m, pid, providerBaseUrl);
        } else {
          for (const [mid, m] of Object.entries(models)) push({ id: mid, ...m }, pid, providerBaseUrl);
        }
      }
    }
  }
  return out;
}
