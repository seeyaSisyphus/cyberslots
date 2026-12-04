/**
 * Locates the opencode CLI and provides the static read-only config snapshot.
 *
 * **opencode v2 迁移（2026-09-30）**：v2 把 npm 包从 `opencode-ai` 改名为
 * `@opencode/cli`（bin 仍是 `bin/opencode.exe` 原生 bun 编译产物）。旧名在
 * v2 安装后**不存在**，故只认旧名会让「已装 v2」被判成「未安装」。
 * 这里两个包名都列，取版本最高者 —— 与 npmGlobal 的「多根择优」口径一致。
 *
 * 解析顺序：显式设置路径 → npm 全局安装 exe（@opencode/cli 优先，回退
 * opencode-ai）→ PATH 真实入口 / 安全 shim 解包。
 */

import { L } from '../../i18n';
import { createCliVersionProbe, parseCliSemverToken } from '../cliVersionProbe';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';

import type { OpencodeConfigSnapshot } from '@shared/types';
import {
  isJsEntry,
  isRegularFile,
  isShimScript,
  resolveCliEntry,
  resolveCommandOnPath,
  resolveExplicitCliTarget,
  type CliResolveOptions,
} from '../../platform/cliExecutable';
import { classifyEntry } from '../cliInstallType';
import type { SpawnSpec } from '../cliSpawnSpec';
import { compareVersions, newestNpmPackage, npmNodeModulesRoots } from '../npmGlobal';
import { resolveSystemNode } from '../systemNode';
import { isOpencodeV2 } from './opencodeProtocol';

export interface OpencodeSpawnSpec extends SpawnSpec {
  env?: NodeJS.ProcessEnv;
}

/** npm 包的 bin 文件名在**所有平台**都是 `opencode.exe`（v2 包实测：
 *  Linux/macOS 下也是这个名字，只是 ELF/Mach-O 本体）。 */
const NPM_BIN = 'opencode.exe';


/**
 * npm 包名候选（v2 在前）——`newestNpmPackage` 每次只查一个包名，这里逐个查并取
 * 版本最高者，避免「v1 与 v2 同时装着」时盲选。
 */
const OPENCODE_PACKAGES = ['@opencode/cli', 'opencode-ai'] as const;

/** 所有已知 npm 全局根 + 两个包名下的 opencode 原生 exe 候选路径。 */
function globalExeCandidates(): string[] {
  const roots = npmNodeModulesRoots();
  const out: string[] = [];
  for (const root of roots) {
    for (const pkg of OPENCODE_PACKAGES) {
      out.push(join(root, ...pkg.split('/'), 'bin', NPM_BIN));
    }
  }
  return out;
}

function pickEnv(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const exact = env[key];
  if (exact !== undefined) return exact;
  const lower = key.toLowerCase();
  const hit = Object.keys(env).find((name) => name.toLowerCase() === lower);
  return hit ? env[hit] : undefined;
}

/** install script 的原生落点（不在 npm 全局根里，旧实现完全不认）。
 *  官方脚本在 POSIX 装 `~/.opencode/bin/opencode`，Windows 装
 *  `%USERPROFILE%\.opencode\bin\opencode.exe`；另兼容 `~/.local/bin` 与
 *  `%LOCALAPPDATA%\opencode\bin` 这类用户级布局。 */
function nativeExeCandidates(opts: CliResolveOptions = {}): string[] {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const ops = platform === 'win32' ? win32 : posix;
  const nativeBin = platform === 'win32' ? 'opencode.exe' : 'opencode';
  const home = (platform === 'win32' ? pickEnv(env, 'USERPROFILE') || pickEnv(env, 'HOME') : env.HOME) || homedir();
  const localAppData = platform === 'win32' ? pickEnv(env, 'LOCALAPPDATA') : undefined;
  return [
    ops.join(home, '.opencode', 'bin', nativeBin),
    localAppData ? ops.join(localAppData, 'opencode', 'bin', nativeBin) : undefined,
    ops.join(home, '.local', 'bin', nativeBin),
  ].filter((p): p is string => !!p);
}

/** 跨两个包名取版本最高的全局安装。 */
function bestManagedInstall(): { packageRoot: string; version: string } | undefined {
  let best: { packageRoot: string; version: string } | undefined;
  for (const pkg of OPENCODE_PACKAGES) {
    const hit = newestNpmPackage(pkg);
    if (!hit) continue;
    if (!best || compareVersions(hit.version, best.version) > 0) best = hit;
  }
  return best;
}

export function opencodeSpawnEnv(
  spec: Pick<OpencodeSpawnSpec, 'command' | 'env'>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...spec.env };
  if (spec.command === process.execPath) {
    env.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete env.ELECTRON_RUN_AS_NODE;
  }
  return env;
}

function resolveOpencodeEntry(entry: string, extraArgs: string[], opts: CliResolveOptions): OpencodeSpawnSpec {
  const nodeRuntime = resolveSystemNode('OPENCODE_NODE') ?? process.execPath;
  const resolved = resolveCliEntry(entry, extraArgs, {
    ...opts,
    buildJsSpec: (realPath, args) => ({
      command: nodeRuntime,
      args: [realPath, ...args],
      label: `node ${realPath}`,
      shell: false,
    }),
  });
  if (!resolved) throw new Error(`Cannot resolve opencode CLI entry: ${entry}`);
  const needsElectronEnv = resolved.command === process.execPath;
  const shouldCleanElectronEnv = !needsElectronEnv && process.env.ELECTRON_RUN_AS_NODE !== undefined;
  const env = needsElectronEnv || shouldCleanElectronEnv ? opencodeSpawnEnv(resolved) : undefined;
  return {
    command: resolved.command,
    args: resolved.args,
    label: resolved.label,
    shell: resolved.shell,
    ...(env ? { env } : {}),
    installType:
      isShimScript(resolved.realPath) && !resolved.unwrapped
        ? 'path'
        : classifyEntry(resolved.realPath),
  };
}

export function resolveOpencodeCli(
  extraArgs: string[],
  explicitEntry?: string,
  opts: CliResolveOptions = {},
): OpencodeSpawnSpec {
  const explicitTarget = resolveExplicitCliTarget(explicitEntry, opts);
  if (explicitTarget) {
    if (explicitTarget.kind === 'file') return resolveOpencodeEntry(explicitTarget.path, extraArgs, opts);
    return {
      command: explicitTarget.path,
      args: extraArgs,
      label: explicitTarget.path,
      shell: explicitTarget.bare,
      installType: 'path',
    };
  }

  // Pick the highest-version global npm install across every known npm root.
  const platform = opts.platform ?? process.platform;
  const ops = platform === 'win32' ? win32 : posix;
  const managed = bestManagedInstall();
  const exe = managed ? ops.join(managed.packageRoot, 'bin', NPM_BIN) : undefined;
  if (exe && isRegularFile(exe, opts.fileSystem)) {
    return {
      command: exe,
      args: extraArgs,
      label: `${exe} (${managed!.version})`,
      shell: false,
      installType: 'npm',
    };
  }
  // install script 的原生落点：不在 npm 全局根，旧实现会直接落到 PATH 兜底
  // （Electron 未继承 PATH 时甚至显示「未安装」）。
  for (const bin of nativeExeCandidates(opts)) {
    if (isRegularFile(bin, opts.fileSystem)) {
      return { command: bin, args: extraArgs, label: bin, shell: false, installType: 'native' };
    }
  }
  const pathHit = resolveCommandOnPath('opencode', opts);
  if (pathHit) return resolveOpencodeEntry(pathHit, extraArgs, opts);
  return { command: 'opencode', args: extraArgs, label: 'opencode (PATH)', shell: true, installType: 'path' };
}

/** CLI 是否可定位（不 spawn，纯文件存在性 + PATH 探测缓存）。 */
export function opencodeInstalled(): boolean {
  if (globalExeCandidates().some((p) => existsSync(p))) return true;
  if (nativeExeCandidates().some((p) => existsSync(p))) return true;
  return probeOpencodeVersion() !== undefined;
}

// 版本探测（缓存 / 失败 TTL / 同步异步同源）收在共享件 `../cliVersionProbe`；
// 这里只留 opencode 的协议知识：跑哪条命令、超时、版本串解析。
// 无 cacheKey：本引擎的探测不吃入参（`resolveOpencodeCli` 的显式路径目前只用于
// 会话启动，快照探测按 PATH/托管安装取版本）—— 与迁移前逐字同语义。
/**
 * `--version` 输出 → 版本串（**纯函数，导出供单测直接钉**）。
 *
 * v2 的真实输出是 `opencode v2.0.20`（带 `opencode ` 前缀，2026-10-01 真机实测），
 * 而旧解析器要求 `/^\d+\.\d+/`（整串以数字开头）→ 解析失败返回 undefined →
 * 快照 `installed` 判成 false → **设置页报「未安装」**；而会话仍能跑
 *（`resolveOpencodeCli` 按 exe 存在性选路、`rejectNonV2(undefined)` 对「版本未知」放行），
 * 于是表现为「能跑但显示未安装」这一自相矛盾的状态。
 *
 * 口径对齐其余引擎（claude `/(\d+\.\d+\.\d+)/`、dsh 同款、omp `/omp\/(\S+)/`）：
 * **在输出里取版本子串**，容忍任意前缀；只取 `x.y[.z][-pre]` 本体，前缀不进版本串
 *（`isOpencodeV2` 的 `^v?(\d+)\.` 与 UI 展示都按裸版本号消费）。
 */
export function parseOpencodeVersion(out: string): string | undefined {
  return parseCliSemverToken(out, { allowTwoPart: true });
}

const cliProbe = createCliVersionProbe<void>({
  resolve: () => resolveOpencodeCli(['--version']),
  timeoutMs: 5_000,
  parse: parseOpencodeVersion,
});

/** 同步探测（启动 / 会话路径）。 */
export function probeOpencodeVersion(): string | undefined {
  return cliProbe.version(undefined);
}

/** 异步探测（UI 快照路径；spawn 不阻塞主进程事件循环）。 */
function probeVersionAsync(): Promise<string | undefined> {
  return cliProbe.versionAsync(undefined);
}

/**
 * v2 CLI 的拒绝判据 —— **本版仅支持 v2**（v1 对接已按用户决策整体替换）。
 *
 * 为什么不静默降级：v2 对未注册路径回 **200 + SPA HTML**，若拿 v1 路径去驱动
 * v2，表现是「server 起了、请求全 200、事件一条不来」，回合会挂到 30 分钟看门狗
 * 才收尾 —— 与「引擎不支持」无法区分（红线 #1）。故在启动前显式判定并给出可
 * 行动的错误文案。
 *
 * 返回 undefined = 版本未知（探测失败/超时）→ **不拦**（宁可尝试也不误拒，
 * 探测失败本身已在别处报错）。
 */
export function rejectNonV2(version: string | undefined): string | undefined {
  if (version === undefined) return undefined;
  if (isOpencodeV2(version)) return undefined;
  return L(
    `opencode CLI 版本过低（${version}）：本程序已迁移到 opencode v2 协议，v1 不受支持。请升级：npm i -g @opencode/cli`,
    `opencode CLI version is too old (${version}): migrated to opencode v2 protocol; v1 is unsupported. Upgrade via: npm i -g @opencode/cli`,
  );
}

function opencodeCliPathFromSpec(spec: OpencodeSpawnSpec): string | undefined {
  if (spec.shell) return undefined;
  const psFileIdx = /^powershell(?:\.exe)?$/i.test(spec.command) ? spec.args.indexOf('-File') : -1;
  const psFileArg = psFileIdx >= 0 ? spec.args[psFileIdx + 1] : undefined;
  if (psFileArg) return psFileArg;
  if (
    spec.args[0] &&
    isJsEntry(spec.args[0]) &&
    (spec.command === process.execPath || /(?:^|[\\/])(?:node|nodejs|bun)(?:\.exe)?$/i.test(spec.command))
  ) {
    return spec.args[0];
  }
  return spec.command;
}

/**
 * 解析全局 opencode 配置文件路径（只读展示用，优先级对齐 opencode-v2）：
 * `OPENCODE_CONFIG` → `OPENCODE_CONFIG_DIR` → `XDG_CONFIG_HOME/opencode` → `~/.config/opencode`。
 */
export function resolveOpencodeConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  exists: (p: string) => boolean = existsSync,
): { configPath: string; configExists: boolean } {
  const explicitFile = pickEnv(env, 'OPENCODE_CONFIG')?.trim();
  if (explicitFile) {
    const configPath = resolve(explicitFile);
    return { configPath, configExists: exists(configPath) };
  }
  const explicitDir = pickEnv(env, 'OPENCODE_CONFIG_DIR')?.trim();
  const xdgConfig = pickEnv(env, 'XDG_CONFIG_HOME')?.trim();
  const cfgDir = explicitDir || (xdgConfig ? join(xdgConfig, 'opencode') : join(home, '.config', 'opencode'));
  // 上游 ConfigDiscovery 按 ['opencode.json', 'opencode.jsonc'] 加载、后者覆盖前者且写入目标为 .jsonc，
  // 因此两者并存时优先展示生效与可写的 opencode.jsonc。
  for (const name of ['opencode.jsonc', 'opencode.json']) {
    const p = join(cfgDir, name);
    if (exists(p)) return { configPath: p, configExists: true };
  }
  return { configPath: join(cfgDir, 'opencode.json'), configExists: false };
}

/** 静态只读快照（不启动 server）：CLI 安装状态/版本/全局配置文件存在性。 */
function buildOpencodeSnapshot(version: string | undefined): OpencodeConfigSnapshot {
  const snap: OpencodeConfigSnapshot = { installed: false };
  try {
    const spec = resolveOpencodeCli([]);
    // `installed` = **CLI 可定位**（托管安装的 exe 存在），而不是「版本探测成功」。
    // 二者不等价：探测要 spawn 一次（5s 超时、可能被瞬时抖动/负载顶掉），拿探测失败
    // 当「未安装」会出现自相矛盾的状态——设置页写「未安装」而用户照样能开会话跑起来
    //（会话路径 `resolveOpencodeCli` 只看 exe 存在性、`rejectNonV2(undefined)` 还放行）。
    // 版本缺失时 UI 只显示状态、不显示版本号（`setInstalled ${version ?? ''}` 本就容忍空版本）。
    snap.installed =
      version !== undefined ||
      globalExeCandidates().some((p) => existsSync(p)) ||
      nativeExeCandidates().some((p) => existsSync(p));
    snap.version = version;
    snap.cliPath = opencodeCliPathFromSpec(spec);
    // 全局 opencode.json（~/.config/opencode 或 env 覆盖）— 仅展示，永不写入。
    const resolvedCfg = resolveOpencodeConfigPath();
    snap.configPath = resolvedCfg.configPath;
    snap.configExists = resolvedCfg.configExists;
  } catch (err) {
    snap.error = err instanceof Error ? err.message : String(err);
  }
  return snap;
}

export function readOpencodeSnapshot(): OpencodeConfigSnapshot {
  return buildOpencodeSnapshot(probeOpencodeVersion());
}

/** UI 快照版：版本探测走异步 spawn，不阻塞 Electron 主进程。 */
export function readOpencodeSnapshotAsync(): Promise<OpencodeConfigSnapshot> {
  return probeVersionAsync().then(buildOpencodeSnapshot);
}
