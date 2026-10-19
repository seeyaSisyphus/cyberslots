/**
 * Locates the opencode CLI and provides the static read-only config snapshot.
 *
 * **opencode v2 迁移（2026-09-30）**：v2 把 npm 包从 `opencode-ai` 改名为
 * `@opencode/cli`（bin 仍是 `bin/opencode.exe` 原生 bun 编译产物）。旧名在
 * v2 安装后**不存在**，故只认旧名会让「已装 v2」被判成「未安装」。
 * 这里两个包名都列，取版本最高者 —— 与 npmGlobal 的「多根择优」口径一致。
 *
 * 解析顺序：显式设置路径 → npm 全局安装 exe（@opencode/cli 优先，回退
 * opencode-ai）→ PATH shim（shell 解析 opencode / opencode.cmd）。
 */

import { createCliVersionProbe } from '../cliVersionProbe';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { OpencodeConfigSnapshot } from '@shared/types';
import { classifyEntry, type CliInstallType } from '../cliInstallType';
import { compareVersions, newestNpmPackage, npmNodeModulesRoots } from '../npmGlobal';
import { isOpencodeV2 } from './opencodeProtocol';

export interface OpencodeSpawnSpec {
  command: string;
  args: string[];
  label: string;
  shell?: boolean;
  /** 安装形态（升级定位用，不参与 spawn）。 */
  installType?: CliInstallType;
}

/** npm 包的 bin 文件名在**所有平台**都是 `opencode.exe`（v2 包实测：
 *  Linux/macOS 下也是这个名字，只是 ELF/Mach-O 本体）。 */
const NPM_BIN = 'opencode.exe';
/** install script 的原生二进制名：POSIX 无扩展名，Windows 带 .exe。 */
const NATIVE_BIN = process.platform === 'win32' ? 'opencode.exe' : 'opencode';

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

/** install script 的原生落点（不在 npm 全局根里，旧实现完全不认）。
 *  官方脚本在 POSIX 装 `~/.opencode/bin/opencode`，Windows 装
 *  `%USERPROFILE%\.opencode\bin\opencode.exe`；另兼容 `~/.local/bin` 与
 *  `%LOCALAPPDATA%\opencode\bin` 这类用户级布局。 */
function nativeExeCandidates(): string[] {
  const home = homedir();
  return [
    join(home, '.opencode', 'bin', NATIVE_BIN),
    process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'opencode', 'bin', NATIVE_BIN) : undefined,
    join(home, '.local', 'bin', NATIVE_BIN),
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

export function resolveOpencodeCli(extraArgs: string[], explicitEntry?: string): OpencodeSpawnSpec {
  const explicit = explicitEntry?.trim();
  if (explicit && existsSync(explicit)) {
    return { command: explicit, args: extraArgs, label: explicit, installType: classifyEntry(explicit) };
  }

  // Pick the highest-version global npm install across every known npm root.
  const managed = bestManagedInstall();
  const exe = managed ? join(managed.packageRoot, 'bin', NPM_BIN) : undefined;
  if (exe && existsSync(exe)) {
    return { command: exe, args: extraArgs, label: `${exe} (${managed!.version})`, installType: 'npm' };
  }
  // install script 的原生落点：不在 npm 全局根，旧实现会直接落到 PATH 兜底
  // （Electron 未继承 PATH 时甚至显示「未安装」）。
  for (const bin of nativeExeCandidates()) {
    if (existsSync(bin)) return { command: bin, args: extraArgs, label: bin, installType: 'native' };
  }
  // PATH 兜底（shell 解析 opencode / opencode.cmd）。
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
  const m = out.trim().match(/(\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?)/);
  return m?.[1];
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
  return (
    `opencode CLI 版本过低（${version}）：本程序已迁移到 opencode v2 协议，` +
    `v1 不受支持。请升级：npm i -g @opencode/cli`
  );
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
    snap.cliPath = spec.shell ? undefined : spec.command;
    // 全局 opencode.json（~/.config/opencode）— 仅展示，永不写入。
    // v2 仍是同一位置（`global-roots.ts`：XDG_CONFIG_HOME || ~/.config，app="opencode"），
    // 另支持 OPENCODE_CONFIG_DIR 覆盖（此处按默认路径展示，与 v1 展示口径一致）。
    const cfgDir = join(homedir(), '.config', 'opencode');
    for (const name of ['opencode.json', 'opencode.jsonc']) {
      const p = join(cfgDir, name);
      if (existsSync(p)) {
        snap.configPath = p;
        snap.configExists = true;
        break;
      }
    }
    if (!snap.configPath) {
      snap.configPath = join(cfgDir, 'opencode.json');
      snap.configExists = false;
    }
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
