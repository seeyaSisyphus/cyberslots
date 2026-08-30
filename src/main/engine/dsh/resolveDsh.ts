/**
 * resolveDsh — DSH（deepseek-harness）启动形态解析与只读快照。
 *
 * 探测顺序（对齐 resolveOpencode 的 readOpencodeSnapshotAsync 模式）：
 *   1. settings 覆盖的 cliPath（显式 dsh CLI 路径，existsSync 直用）；
 *   2. 本机源码树 sourceDir（<dir>/apps/cli/src/bin.ts 存在 →
 *      `node --import tsx/esm <bin.ts>` 形态，node = 系统 Node（resolveSystemNode：
 *      DSH_NODE > PATH > 常见安装位；engines 要求 ^22.19 || >=24，Electron
 *      自带 Node 20.x 跑不起来，仅作找不到系统 Node 时的回退），spawn 前过
 *      assertDshNodeRuntime 版本闸口；cwd 钉在 sourceDir 让 tsx 依赖解析命中
 *      源码树的 node_modules）；
 *   3. PATH 上的 `dsh`（shell 解析 .cmd shim）。
 *
 * 永不写 DSH_HOME；snapshot 的 home 字段仅展示（env DSH_HOME > ~/.dsh）。
 * 源码树形态只在显式配置 sourceDir 时启用（开发期），不做任何隐式猜测。
 *
 * 协议版本闸口：0.1.2-alpha.1 重构了 web 协议全部 wire 面（apiproxy 移除 →
 * 斜杠端点 + {args} 载荷 + 强制 Cookie 认证 + /api/remote.mux 单 WS 复用），
 * 旧版 server（≤0.1.1）对本程序的一切调用只会 404/401 —— 启动前按探测到的
 * 版本号提前拒绝（assertDshProtocolVersion；版本未知不证否，放行后由协议
 * 调用自然失败）。
 */

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import type { DshConfigSnapshot } from '@shared/types';
import { L } from '../../i18n';
import { spawnProbe } from '../spawnProbe';

/** dsh 启动解析的输入（接线任务把 settings 字段映射进来；全部可选）。 */
export interface DshResolveInput {
  /** settings 覆盖的 dsh CLI 路径（最高优先）。 */
  cliPath?: string;
  /** 本机 deepseek-harness 源码树根（开发期形态；存在 apps/cli/src/bin.ts 才生效）。 */
  sourceDir?: string;
}

/** 托管 spawn 的启动规格。 */
export interface DshLaunchSpec {
  command: string;
  args: string[];
  label: string;
  shell?: boolean;
  /** spawn cwd（源码树形态 = 源码根；CLI 形态 = undefined 由调用方定）。 */
  cwd?: string;
  /** 需要注入的环境变量（源码树形态回退 Electron 运行时 = ELECTRON_RUN_AS_NODE）。 */
  env?: NodeJS.ProcessEnv;
  /** 源码树形态 = true：spawn 前需过 assertDshNodeRuntime 版本闸口。 */
  requiresNodeCheck?: boolean;
}

// dsh 源码树形态跑在系统 Node 上（engines: ^22.19 || >=24）——Electron 自带
// Node（20.x）缺 createZstdDecompress / stripTypeScriptTypes，boot 直接崩。
const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 19;

/** 协议版本下限：0.1.2-alpha.1 起的新 wire 面（斜杠端点/{args}/认证/remote.mux）。 */
export const MIN_DSH_VERSION = '0.1.2-alpha.1';

/** 简易 semver 比较（含 prerelease 点段逐段数值/字典序）；a<b 返回负数。 */
function compareSemver(a: string, b: string): number {
  const parse = (v: string): number[] & { pre?: string[] } => {
    const m = v.match(/^(\d+)\.(\d+)\.(\d+)(?:-([\w.]+))?/);
    const out = [Number(m?.[1] ?? 0), Number(m?.[2] ?? 0), Number(m?.[3] ?? 0)] as number[] & { pre?: string[] };
    if (m?.[4]) out.pre = m[4].split('.');
    return out;
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  }
  // 同主版本：无 prerelease > 有 prerelease；都有则逐段比（数值段按数值）。
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const sa = pa.pre[i];
    const sb = pb.pre[i];
    if (sa === undefined) return -1;
    if (sb === undefined) return 1;
    const na = Number(sa);
    const nb = Number(sb);
    if (!Number.isNaN(na) && !Number.isNaN(nb)) {
      if (na !== nb) return na - nb;
    } else if (sa !== sb) return sa < sb ? -1 : 1;
  }
  return 0;
}

/** 版本是否满足新协议下限。 */
export function isDshProtocolCompatible(version: string): boolean {
  return compareSemver(version, MIN_DSH_VERSION) >= 0;
}

/**
 * 协议版本闸口（spawn 前调用）：探测到的版本低于下限抛可读错误；
 * 探测失败（版本未知）不证否 —— 放行后由协议调用自然失败。
 */
export async function assertDshProtocolVersion(input: DshResolveInput): Promise<void> {
  const version = await probeVersionAsync(input);
  if (!version || isDshProtocolCompatible(version)) return;
  // 来源标签与 resolveDshLaunch 同优先级（显式 CLI > 源码树 > PATH），
  // 报错里点名旧版本来自哪里、修哪里（PATH 上的旧全局安装是最常见的坑）。
  const cli = input.cliPath?.trim();
  const src = input.sourceDir?.trim();
  const from = cli && existsSync(cli)
    ? cli
    : src && existsSync(join(src, 'apps', 'cli', 'src', 'bin.ts'))
      ? L(`源码目录 ${src}`, `source dir ${src}`)
      : 'PATH';
  throw new Error(L(
    `dsh 版本 ${version} 过旧（来源：${from}）：0.1.2-alpha.1 起 web 协议重构（认证/端点全变）。请升级该 dsh，或在设置页把「CLI 路径 / 源码目录」指向 ≥${MIN_DSH_VERSION} 的安装`,
    `dsh ${version} is too old (from: ${from}): the web protocol was rebuilt in 0.1.2-alpha.1 (auth/endpoints changed). Upgrade it, or point Settings → CLI path / source dir at a ≥${MIN_DSH_VERSION} install`,
  ));
}

let cachedNode: string | null | undefined; // undefined = 未扫描；null = 未找到

/**
 * 解析系统 Node 运行时绝对路径（进程级缓存）。
 * 顺序：DSH_NODE 环境变量（显式逃生门）→ PATH 扫描 → Windows 常见安装位。
 */
export function resolveSystemNode(): string | undefined {
  if (cachedNode === undefined) cachedNode = findSystemNode();
  return cachedNode ?? undefined;
}

function findSystemNode(): string | null {
  const fromEnv = process.env.DSH_NODE?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, exe);
    if (existsSync(p)) return p;
  }
  if (process.platform === 'win32') {
    const pf = 'C:\\Program Files\\nodejs\\node.exe';
    if (existsSync(pf)) return pf;
  }
  return null;
}

// 版本闸口结果按 runtime 路径缓存（成功常驻；失败不缓存，用户装好 Node 后
// 下次操作即重探，无需重启应用）。
const nodeCheckCache = new Map<string, Promise<void>>();

/** 源码树形态 spawn 前的 Node 版本闸口；不达标抛可读错误（指 DSH_NODE 逃生门）。 */
export function assertDshNodeRuntime(command: string): Promise<void> {
  let p = nodeCheckCache.get(command);
  if (!p) {
    p = doAssertNodeRuntime(command);
    p.catch(() => nodeCheckCache.delete(command));
    nodeCheckCache.set(command, p);
  }
  return p;
}

async function doAssertNodeRuntime(command: string): Promise<void> {
  let version = '';
  try {
    const res = await spawnProbe({ command, args: ['--version'], shell: false }, 8_000);
    version = res.stdout.trim();
  } catch {
    version = '';
  }
  const m = version.match(/v?(\d+)\.(\d+)\./);
  const ok = !!m && (Number(m[1]) > MIN_NODE_MAJOR || (Number(m[1]) === MIN_NODE_MAJOR && Number(m[2]) >= MIN_NODE_MINOR));
  if (!ok) {
    throw new Error(L(
      `dsh 源码树形态需要系统 Node ≥${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}（当前: ${version || '未找到系统 Node'}）。请安装 Node ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+ 或设 DSH_NODE 环境变量指向它`,
      `dsh source-tree mode requires system Node ≥${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} (found: ${version || 'no system Node'}). Install Node ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+ or point the DSH_NODE env var at it`,
    ));
  }
}

/** 解析启动形态：extraArgs 为 `web --port … --no-open` 等 CLI 实参。 */
export function resolveDshLaunch(input: DshResolveInput, extraArgs: string[]): DshLaunchSpec {
  // 1) 显式 CLI 路径。
  const cli = input.cliPath?.trim();
  if (cli && existsSync(cli)) {
    return { command: cli, args: extraArgs, label: cli };
  }
  // 2) 源码树形态（仅显式配置且 bin.ts 存在时）。跑系统 Node（Electron 自带
  // Node 版本不够）；找不到系统 Node 时回退 Electron 运行时，由版本闸口报可读错。
  const src = input.sourceDir?.trim();
  if (src) {
    const binTs = join(src, 'apps', 'cli', 'src', 'bin.ts');
    if (existsSync(binTs)) {
      const node = resolveSystemNode();
      if (node) {
        return {
          command: node,
          args: ['--import', 'tsx/esm', binTs, ...extraArgs],
          label: `dsh source (${src})`,
          cwd: src,
          requiresNodeCheck: true,
        };
      }
      return {
        command: process.execPath,
        args: ['--import', 'tsx/esm', binTs, ...extraArgs],
        label: `dsh source (${src})`,
        cwd: src,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        requiresNodeCheck: true,
      };
    }
  }
  // 3) PATH 兜底（shell 解析 dsh / dsh.cmd）。
  return { command: 'dsh', args: extraArgs, label: 'dsh (PATH)', shell: true };
}

/** 解析到的 DSH_HOME（仅展示，永不写入）。 */
export function dshHome(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.dsh');
}

// 版本探测：成功结果进程级缓存一次；失败缓存 5 分钟（对齐 resolveOpencode —
// 应用先启动、CLI 后安装时 5 分钟内重新探测）。探测输入变化（cliPath/sourceDir
// 改动）自动作废缓存。
let cachedVersion: string | null | undefined; // undefined = 未探测；null = 探测失败
let failedAt = 0;
let probedKey: string | undefined;
const PROBE_FAIL_TTL = 300_000;

function inputKey(input: DshResolveInput): string {
  return `${input.cliPath?.trim() ?? ''}|${input.sourceDir?.trim() ?? ''}`;
}

/** 版本探测：CLI 形态跑 `dsh --version`；源码树形态读根 package.json。 */
async function probeVersionAsync(input: DshResolveInput): Promise<string | undefined> {
  const key = inputKey(input);
  if (key !== probedKey) {
    cachedVersion = undefined;
    failedAt = 0;
    probedKey = key;
  }
  if (typeof cachedVersion === 'string') return cachedVersion;
  if (cachedVersion === null && Date.now() - failedAt < PROBE_FAIL_TTL) return undefined;

  // 源码树形态：直接读 package.json（跑 bin.ts --version 要整棵依赖树冷启动，太贵）。
  const src = input.sourceDir?.trim();
  const fromSource = src && existsSync(join(src, 'apps', 'cli', 'src', 'bin.ts'))
    ? readSourceVersion(src)
    : undefined;
  if (fromSource) {
    cachedVersion = fromSource;
    return cachedVersion;
  }

  const spec = resolveDshLaunch(input, ['--version']);
  try {
    const res = await spawnProbe({ command: spec.command, args: spec.args, shell: spec.shell ?? false, env: spec.env }, 8_000);
    const m = res.stdout.trim().match(/(\d+\.\d+\.\d+(?:-[\w.]+)?)/);
    cachedVersion = m ? m[1]! : null;
  } catch {
    cachedVersion = null;
  }
  if (cachedVersion === null) failedAt = Date.now();
  return cachedVersion ?? undefined;
}

function readSourceVersion(src: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(src, 'apps', 'cli', 'package.json'), 'utf8')) as { version?: string };
    return typeof pkg.version === 'string' && pkg.version ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

/** CLI 可定位性（不 spawn 的纯静态判定：显式路径 / 源码树 / PATH 未证否）。 */
export function dshInstalledStatic(input: DshResolveInput): boolean {
  const cli = input.cliPath?.trim();
  if (cli) return existsSync(cli);
  const src = input.sourceDir?.trim();
  if (src && existsSync(join(src, 'apps', 'cli', 'src', 'bin.ts'))) return true;
  return cachedVersion != null; // PATH 形态以版本探测结果为准（未探测时不证否）
}

/** 静态只读快照（异步版本探测，不阻塞主进程；不启动 server）。 */
export async function readDshSnapshotAsync(input: DshResolveInput): Promise<DshConfigSnapshot> {
  const snap: DshConfigSnapshot = { installed: false, home: dshHome() };
  try {
    const version = await probeVersionAsync(input);
    snap.version = version;
    const cli = input.cliPath?.trim();
    const src = input.sourceDir?.trim();
    if (cli && existsSync(cli)) {
      snap.cliPath = cli;
      snap.installed = true; // 显式路径存在即视为已安装（版本探测失败不否决）
    } else if (src && existsSync(join(src, 'apps', 'cli', 'src', 'bin.ts'))) {
      snap.cliPath = join(src, 'apps', 'cli', 'src', 'bin.ts');
      snap.installed = true;
    } else {
      snap.installed = version !== undefined;
    }
  } catch (err) {
    snap.error = err instanceof Error ? err.message : String(err);
  }
  return snap;
}
