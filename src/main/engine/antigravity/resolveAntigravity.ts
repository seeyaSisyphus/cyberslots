import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

import { harnessControlEnv, harnessEnabled, harnessEngineEnv, harnessProfileDirOf } from '../../devHarness';
import { L } from '../../i18n';
import { log } from '../../log/logger';
import { isPathWithinPhysical } from '../../util/pathIdentity';
import { withLoopbackNoProxy } from '../../util/loopbackProxyEnv';
import {
  isRegularFile,
  isShimScript,
  resolveCliEntry,
  resolveCommandOnPath,
  resolveExplicitCliTarget,
  type CliResolveOptions,
} from '../../platform/cliExecutable';
import { createCliVersionProbe, parseCliSemverToken } from '../cliVersionProbe';
import { classifyEntry, type CliInstallType } from '../cliInstallType';
import type { SpawnSpec } from '../cliSpawnSpec';
import { resolveSystemNode, resolveSystemNodeAsync } from '../systemNode';

export const ANTIGRAVITY_ACP_VERIFIED_VERSION = '1.5.3';

export interface AntigravitySpawnSpec extends SpawnSpec {
  entry?: string;
  installType: CliInstallType;
  env?: NodeJS.ProcessEnv;
  /** 定位不到 agy（PATH/托管目录/显式路径全落空）：`command` 只是占位，**调用方不得 spawn**，
   *  必须改用 {@link antigravityCliMissingMessage} 给可读的「未安装」文案。 */
  missing?: boolean;
}

export interface AntigravityCliSnapshot {
  installed: boolean;
  version?: string;
  cliPath?: string;
}

function binaryNames(platform: NodeJS.Platform): string[] {
  return platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy'];
}

function pickEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const exact = env[key];
  if (exact !== undefined) return exact;
  const lower = key.toLowerCase();
  const hit = Object.keys(env).find((name) => name.toLowerCase() === lower);
  return hit ? env[hit] : undefined;
}

function homeCandidates(opts: CliResolveOptions): string[] {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const ops = platform === 'win32' ? win32 : posix;
  const home = (platform === 'win32' ? pickEnv(env, 'USERPROFILE') || pickEnv(env, 'HOME') : env.HOME) || homedir();
  const out = binaryNames(platform).map((name) => ops.join(home, '.local', 'bin', name));
  if (platform === 'darwin') {
    out.push(
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      ops.join(home, '.antigravity', 'bin', 'agy'),
      ops.join(home, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin', 'agy'),
      '/Applications/Antigravity.app/Contents/Resources/app/bin/agy',
      ops.join(home, 'Applications', 'Antigravity IDE.app', 'Contents', 'Resources', 'app', 'bin', 'agy'),
      '/Applications/Antigravity IDE.app/Contents/Resources/app/bin/agy',
    );
  }
  if (platform === 'win32') {
    // 官方 install.ps1 落 `%LOCALAPPDATA%\agy\bin\agy.exe`；Antigravity 桌面版自带的
    // agy 落 `%USERPROFILE%\.gemini\bin\agy.exe`（安装器不把它加进 PATH）。两处都不在
    // `.local\bin` / `%APPDATA%\npm` 里 —— 只靠 PATH 兜底时，安装器写进用户 PATH 的
    // 未展开 `%LOCALAPPDATA%\agy\bin`（REG_SZ 字面量）会被 `resolveCommandOnPath`
    // 原样拼成不存在的路径，已安装的 agy 就被误报成「未安装」。
    const localAppData = pickEnv(env, 'LOCALAPPDATA') || ops.join(home, 'AppData', 'Local');
    out.push(
      ...binaryNames(platform).map((name) => ops.join(localAppData, 'agy', 'bin', name)),
      ...binaryNames(platform).map((name) => ops.join(home, '.gemini', 'bin', name)),
      ops.join(pickEnv(env, 'APPDATA') ?? ops.join(home, 'AppData', 'Roaming'), 'npm', 'agy.cmd'),
    );
  }
  return out;
}

/**
 * 「agy 未安装」的可读文案。显式配置了路径时的说法不同：那时用户在找一个自己填的
 * 文件，指路到 `antigravityCliPath` 比让他去装 CLI 更准。
 */
export function antigravityCliMissingMessage(explicitPath?: string): string {
  const explicit = explicitPath?.trim();
  if (explicit) {
    return L(
      `未找到 agy 可执行文件：请确认设置中的路径「${explicit}」有效，或清空该设置改用 PATH`,
      `agy executable not found: check the path "${explicit}" in Settings, or clear it to use PATH`,
    );
  }
  // 措辞留余地：判定来自 PATH / 托管目录的有限扫描（GUI 进程可能没继承用户 shell 的 PATH），
  // 所以是「未找到」而不是断言「未安装」（契约 336：探测失败不得伪装成确定结论）。
  return L(
    '未找到 agy（可能未安装或不在 PATH）：请安装 Antigravity CLI，或在设置中填写 agy 可执行文件路径',
    'agy not found (not installed, or not on PATH): install the Antigravity CLI, or set the agy executable path in Settings',
  );
}

/** 定位结果的短 TTL 缓存：`hasStoredCredentials` / `snapshot()` 每帧都会问「本机有没有 agy」，
 *  而一次定位要扫 PATH × 候选名（Windows 上可达上百次 stat）。15s 足以让刚装好的 CLI 生效。 */
const CLI_PRESENCE_TTL_MS = 15_000;
let presenceCache: { at: number; missing: boolean } | undefined;

/** 本机是否**确定**找不到 agy（纯文件定位，不 spawn）。
 *  显式配置了路径/命令名时一律返回 false —— 那是用户的意思，能不能跑交给 spawn 报真因。 */
export function antigravityCliMissing(explicitPath?: string): boolean {
  if (explicitPath?.trim()) return false;
  const now = Date.now();
  if (presenceCache && now - presenceCache.at < CLI_PRESENCE_TTL_MS) return presenceCache.missing;
  const missing = findAntigravityBinary() === undefined;
  presenceCache = { at: now, missing };
  return missing;
}

const cliPresenceInvalidators = new Set<(reason?: string) => void>();

/** 注册 CLI 路径/安装状态作废钩子（供温备池等在 CLI 变更时立即销毁旧进程，零环依赖）。 */
export function onAntigravityCliPresenceInvalidated(listener: (reason?: string) => void): () => void {
  cliPresenceInvalidators.add(listener);
  return () => cliPresenceInvalidators.delete(listener);
}

/** 仅清空 CLI 存在性定位缓存（供额度刷新重探新装 `agy` 用），不作废温备池代际也不打断并发启动。 */
export function clearAntigravityCliPresenceCache(): void {
  presenceCache = undefined;
}

/** 作废定位缓存并通知订阅方销毁旧 CLI 温备进程（仅用于设置/路径变更、CLI 升级、环境水合与单测）。 */
export function invalidateAntigravityCliPresence(reason?: string): void {
  presenceCache = undefined;
  if (cliPresenceInvalidators.size > 0) {
    log.info('engine.antigravity', 'CLI presence invalidated', {
      reason: reason ?? 'unspecified',
      listeners: cliPresenceInvalidators.size,
    });
  }
  for (const listener of cliPresenceInvalidators) {
    try {
      listener(reason);
    } catch {
      /* ignore invalidator failure */
    }
  }
}
export function antigravitySpawnEnv(
  spec: Pick<AntigravitySpawnSpec, 'command'>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  let env: NodeJS.ProcessEnv;
  if (harnessEnabled()) {
    const isolated = harnessEngineEnv('antigravity', { ...baseEnv, ...harnessControlEnv() });
    const profileDir = harnessProfileDirOf(isolated);
    if (baseEnv !== process.env && profileDir) {
      for (const key of [
        'HOME', 'USERPROFILE', 'GEMINI_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME',
        'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'APPDATA', 'LOCALAPPDATA',
      ]) {
        const value = baseEnv[key];
        if (typeof value === 'string' && value !== process.env[key] && isPathWithinPhysical(value, profileDir)) {
          isolated[key] = value;
        }
      }
    }
    env = isolated;
  } else {
    env = { ...baseEnv };
  }
  if (spec.command === process.execPath) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  return withLoopbackNoProxy(env);
}

export function findAntigravityBinary(explicitPath?: string, opts: CliResolveOptions = {}): string | undefined {
  const explicitTarget = resolveExplicitCliTarget(explicitPath, opts);
  if (explicitTarget) {
    if (explicitTarget.kind === 'file') return explicitTarget.path;
    return explicitTarget.bare ? explicitTarget.path : undefined;
  }
  for (const candidate of homeCandidates(opts)) {
    if (isRegularFile(candidate, opts.fileSystem)) return candidate;
  }
  return resolveCommandOnPath('agy', opts);
}

export function resolveAntigravityCli(
  extraArgs: string[],
  explicitPath?: string,
  opts: CliResolveOptions = {},
): AntigravitySpawnSpec {
  const entry = findAntigravityBinary(explicitPath, opts);
  if (!entry) {
    // 定位不到 agy：**绝不**回落成 `agy.cmd` 直接 spawn —— Node ≥20 在 Windows 上
    // 拒绝直接起 `.cmd`/`.bat`（同步抛 `spawn EINVAL`），会把「未安装」伪装成
    // 「非法参数」（契约 408：脚本形态必须走 `node <脚本>`，不得退回 shell 拼接）。
    // 这里只标记 `missing`：调用方据此给「未安装」文案且不 spawn。
    return {
      command: 'agy',
      args: extraArgs,
      label: explicitPath?.trim() || 'agy',
      installType: 'path',
      missing: true,
    };
  }
  const resolved = resolveCliEntry(entry, extraArgs, {
    ...opts,
    unwrappedShimPolicy: 'reject',
    buildJsSpec: (script, args) => ({
      command: resolveSystemNode('AGY_NODE') ?? process.execPath,
      args: [script, ...args],
      label: `node ${entry}`,
    }),
  });
  if (!resolved) {
    throw new Error(`Cannot resolve the JavaScript entry from ${entry}; configure agy.exe or the CLI JavaScript entry instead`);
  }
  const needsElectronEnv = resolved.command === process.execPath;
  const shouldCleanElectronEnv = !needsElectronEnv && process.env.ELECTRON_RUN_AS_NODE !== undefined;
  const env = needsElectronEnv || shouldCleanElectronEnv ? antigravitySpawnEnv(resolved) : undefined;
  return {
    command: resolved.command,
    args: resolved.args,
    label: resolved.label,
    entry,
    ...(env ? { env } : {}),
    installType:
      isShimScript(resolved.realPath) && !resolved.unwrapped
        ? 'path'
        : classifyEntry(resolved.realPath),
  };
}

/** 异步解析 Antigravity CLI spawn 规格（先异步预热系统 Node 缓存，避免冷启动路径触发 `spawnSync`）。 */
export async function resolveAntigravityCliAsync(
  extraArgs: string[],
  explicitPath?: string,
  options?: CliResolveOptions,
): Promise<AntigravitySpawnSpec> {
  if (!options) await resolveSystemNodeAsync('AGY_NODE');
  return resolveAntigravityCli(extraArgs, explicitPath, options);
}

const cliProbe = createCliVersionProbe<string | undefined>({
  resolve: (explicitPath) => {
    const spec = resolveAntigravityCli(['--version'], explicitPath);
    return { ...spec, env: antigravitySpawnEnv(spec) };
  },
  resolveAsync: async (explicitPath) => {
    const spec = await resolveAntigravityCliAsync(['--version'], explicitPath);
    return { ...spec, env: antigravitySpawnEnv(spec) };
  },
  timeoutMs: 10_000,
  parse: (stdout) => parseCliSemverToken(stdout, { anchorStart: true, anchorEnd: true }),
  cacheKey: (explicitPath) => explicitPath?.trim() ?? '',
});

const versionByPath = new Map<string, string>();

function rememberVersion(explicitPath: string | undefined, version: string | undefined): string | undefined {
  if (cliProbe.peek() === undefined) versionByPath.clear();
  if (version) versionByPath.set(explicitPath?.trim() ?? '', version);
  return version;
}

/** 返回该 cliPath 已探测缓存的版本号（零子进程开销，随 cliProbe 一起作废）。 */
export function cachedAntigravityVersion(explicitPath?: string): string | undefined {
  if (cliProbe.peek() === undefined) {
    versionByPath.clear();
    return undefined;
  }
  return versionByPath.get(explicitPath?.trim() ?? '');
}

export function probeAntigravityVersion(explicitPath?: string): string | undefined {
  return rememberVersion(explicitPath, cliProbe.version(explicitPath));
}

export async function probeAntigravityVersionAsync(explicitPath?: string): Promise<string | undefined> {
  await resolveSystemNodeAsync('AGY_NODE');
  return rememberVersion(explicitPath, await cliProbe.versionAsync(explicitPath));
}

export function antigravityVersionAtLeast(version: string | undefined, minimum: string): boolean {
  if (!version) return true;
  const left = version.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  const right = minimum.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    if (a !== b) return a > b;
  }
  return true;
}

export function normalizeAntigravityCliPath(cliPath?: string): string | undefined {
  const trimmed = cliPath?.trim();
  return trimmed ? trimmed : undefined;
}

export function antigravityCliIdentity(explicitPath?: string): string {
  return findAntigravityBinary(explicitPath) ?? explicitPath?.trim() ?? '';
}

export function readAntigravityCliSnapshot(explicitPath?: string): AntigravityCliSnapshot {
  const cliPath = findAntigravityBinary(explicitPath);
  const version = probeAntigravityVersion(explicitPath);
  return {
    installed: Boolean(cliPath || version),
    ...(version ? { version } : {}),
    ...((cliPath ?? explicitPath?.trim()) ? { cliPath: cliPath ?? explicitPath?.trim() } : {}),
  };
}

export async function readAntigravityCliSnapshotAsync(explicitPath?: string): Promise<AntigravityCliSnapshot> {
  const cliPath = findAntigravityBinary(explicitPath);
  const version = await probeAntigravityVersionAsync(explicitPath);
  return {
    installed: Boolean(cliPath || version),
    ...(version ? { version } : {}),
    ...((cliPath ?? explicitPath?.trim()) ? { cliPath: cliPath ?? explicitPath?.trim() } : {}),
  };
}
