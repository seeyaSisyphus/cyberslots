/**
 * engineCliUpdate — 引擎 CLI「版本检测 + 一键升级已装引擎」的主进程唯一实现。
 *
 * ## 覆盖范围（重要）
 * 只管**已发布稳定版、且经 npm 全局安装**的引擎：kimi / codex / opencode / omp / claude。
 * 刻意**不纳入**：
 *   · **dsh** —— 尚未发布稳定版（npm 上仍是 rc），且用户常以源码树形态运行自己的
 *     git checkout（`settings.dshSourceDir`）。对 rc 包做「一键升到 latest」＝ 替用户
 *     追预发布通道；而源码树形态下升全局包是假动作，代管用户检出更越过了本项目
 *     「永不写用户领地」的红线。见 ENGINE_CLI_SPECS 内注释。
 *   · **antigravity** —— 原生安装分发且已按用户决策冻结。
 * 两者的设置页快照 / 版本展示 / 各自的版本闸门照常工作，只是不提供升级动作。
 *
 * ## 为什么需要它
 * 本程序早就有版本探测（`cliVersionProbe` / `engineConfigs`）与**以版本为闸的能力门**
 * （`rejectNonV2` 拒 opencode v1、`assertDshProtocolVersion` 拒旧 dsh、claude 的
 * `/goal` 与 `--forward-subagent-text` 版本门），但闸门拒绝时只抛一句
 * 「请升级：npm i -g @opencode/cli」—— 程序自己判定不可用，却把用户赶去终端。
 * 本模块把这条死胡同接上：**检测 → 定位真正生效的那一份 → 停引擎 → 升级 → 校验**。
 *
 * ## 三条设计红线
 *
 * **① 只升级「本程序实际在用的那一份」。** 引擎解析走 `newestNpmPackage`（跨所有
 * npm 全局根取最高版本），而 `npm i -g` 装进 PATH 最靠前的 prefix —— 两者在 Windows
 * 上经常不是同一处（`npmGlobal.ts` 模块注释整段在讲这件事）。所以升级目标必须
 * **从解析结果反推**（哪个 node_modules 根、哪个包名），而**不是**硬编码包名 + 裸
 * `npm i -g`：后者要么另装一份被遮蔽（版本号不动，用户以为升级失败），要么反过来
 * 顶替掉原来那份（更糟）。
 *
 * **② 只在「npm 全局根」这一处动手。** 锚定到的 prefix 必须等于 `npm prefix -g`
 * 的输出。pnpm global / nvm / 原生安装（omp 的 `%LOCALAPPDATA%\omp\omp.exe`、
 * claude 的原生安装、agy）一律判 `unmanaged` **拒绝执行**，只如实展示安装位置与
 * 升级方式。理由同 cc-switch 的 `UpdateCommand::Unmanaged`：那些地方不归 npm 管，
 * 用 `--prefix` 硬塞会造出第二个安装点。
 *
 * **③ 忙则拒绝，不排队。** 升级要先杀掉该引擎全部进程（Windows 上引擎持有 exe
 * 句柄时 npm 写不进去），在跑的回合会被打断。v1 采取「引擎全空闲才允许、忙则明确
 * 拒绝并告知挡着的对话数」，**刻意不做静默排队**：排队会在用户走开后的某个回合
 * 收尾时刻突然杀进程 + 跑几分钟 npm，比「等空闲了再点一次」更意外。
 *
 * ## 与既有缓存的关系
 * `current` 复用 `engineConfigs` 快照（设置页本就在读，10s TTL）；`latest` 走本模块
 * 自己的 registry 缓存（TTL 10 分钟，显式刷新可 force）。**升级成功后必须作废版本
 * 探测缓存** —— `cliVersionProbe` 的成功结果是永久缓存（见其 `usable()`），不作废
 * 就会「升级成功但界面版本号永远不变」，这正是 cc-switch #4701 的原始 bug。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

import { join } from 'node:path';

import type { AppSettings, EngineCliUpdatePlan, EngineCliVersionInfo, EngineId } from '@shared/types';
import { L } from '../i18n';
import { log } from '../log/logger';
import { invalidateAllCliVersionProbes } from './cliVersionProbe';
import { invalidateEngineConfigVersionCache } from '../config/engineConfigs';
import { compareVersions, newestNpmPackage, npmNodeModulesRoots } from './npmGlobal';
import { spawnProbe, type SpawnProbeResult } from './spawnProbe';
import { resolveSystemNode } from './systemNode';
import { resolveClaudeCli } from './claude/resolveClaude';
import { resolveCodexCli } from './codex/resolveCodex';
import { resolveKimiCli } from './kimi/resolveKimi';
import { resolveOmpCli, type OmpInstallType } from './omp/resolveOmp';
import { resolveOpencodeCli } from './opencode/resolveOpencode';

// --------------------------------------------------------------- 引擎声明表

/** 解析产物里我们关心的字段（各 `resolve*Cli` 的公共子集）。 */
interface ResolvedSpec {
  command: string;
  args: string[];
  /** codex 直启 vendor exe 时回写：npm 托管包根（…/@openai/codex）。 */
  managedRoot?: string;
  /** omp 解析产物带的安装形态（native-exe / npm-bun / path-shell）；其它引擎不带。 */
  installType?: OmpInstallType;
}

interface EngineCliSpec {
  /** 声明的 npm 包名。锚定失败（PATH shim 形态）时用于兜底定位，并用于取 latest。
   *  原生安装引擎（antigravity）为 undefined —— 它一律不可自动升级。 */
  npmPackage?: string;
  /** 解析当前生效的 CLI 启动形态（**不 spawn**，纯路径判定）。 */
  resolve: (settings: AppSettings) => ResolvedSpec;
  /** 声明「本引擎只用原生分发，永不走 npm」——直接判 unmanaged，不做任何探测。 */
  nativeOnly?: boolean;
}

const ENGINE_CLI_SPECS: Partial<Record<EngineId, EngineCliSpec>> = {
  kimi: {
    npmPackage: '@moonshot-ai/kimi-code',
    resolve: () => resolveKimiCli([]),
  },
  codex: {
    npmPackage: '@openai/codex',
    resolve: () => resolveCodexCli([]),
  },
  opencode: {
    // v2 起包名是 @opencode/cli（旧名 opencode-ai）。**不写死**：锚定路径反推出的
    // 包名才是这台机器上真正装着的那一个（两个都装着时也各归各）。
    npmPackage: '@opencode/cli',
    resolve: () => resolveOpencodeCli([]),
  },
  omp: {
    npmPackage: '@oh-my-pi/pi-coding-agent',
    // omp 的解析器接受显式路径参数，但 settings 里**没有** ompCliPath 字段
    // （只有 claude / dsh 有路径覆盖）—— 故这里不传，与 SessionManager 的
    // spawn 路径逐字一致（`resolveOmpCli(args, this.opts.cliPath)`，opts 恒空）。
    resolve: () => resolveOmpCli([]),
  },
  claude: {
    npmPackage: '@anthropic-ai/claude-code',
    resolve: (settings) => resolveClaudeCli([], settings.claudeCliPath),
  },
  // dsh **刻意不纳入**：尚未发布稳定版（本机 npm 上是 0.1.1-rc.2 / 上游 latest 仍是
  // 0.2.0-rc.2 这类 rc），且用户常以源码树形态运行（settings.dshSourceDir 指向自己的
  // git checkout，版本读的是源码树的 package.json）。
  // 两条理由各自都足以排除自动升级：
  //   · 对 rc 包做「一键升级到 latest」＝ 让程序替用户追预发布通道，语义不稳；
  //   · 源码树形态下升全局包是**假动作**（版本读数根本不变），而「代管用户的 git 检出」
  //     越过了本项目「永不写用户领地」的红线（同 ~/.codex、~/.claude 的处理）。
  // dsh 自身的版本闸门（assertDshProtocolVersion / dshNativeHandoverRefusal）与设置页
  // 的 CLI 路径 / 源码目录覆盖照常工作 —— 只是不提供自动升级动作。
  // antigravity（agy）是原生安装且已按用户决策冻结：既无 npm 包也无升级面。
  antigravity: { nativeOnly: true, resolve: () => ({ command: 'agy', args: [] }) },
};

// ------------------------------------------------------------- 锚定（核心）

interface NpmAnchor {
  /** npm prefix（node_modules 的父目录）—— `npm i -g --prefix` 的目标。 */
  prefix: string;
  /** 反推出的包名（@scope/name 或 name）。 */
  packageName: string;
  /** 包根绝对路径（…/node_modules/<packageName>）。 */
  packageRoot: string;
  /** 触发锚定的那个绝对路径（展示用）。 */
  entry: string;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '');
}

/** 把候选绝对路径逐个映射回「哪个 npm 全局根的 node_modules 下的哪个包」。
 *  取**第一个命中**（调用方按可信度排序：managedRoot 优先于 command）。 */
function locateNpmAnchor(candidates: ReadonlyArray<string | undefined>): NpmAnchor | undefined {
  const roots = npmNodeModulesRoots().map((r) => normalizePath(r));
  for (const raw of candidates) {
    if (!raw) continue;
    const norm = normalizePath(raw);
    const lower = norm.toLowerCase();
    for (const nodeModules of roots) {
      const prefix = `${nodeModules.toLowerCase()}/`;
      if (!lower.startsWith(prefix)) continue;
      const rest = norm.slice(nodeModules.length + 1).split('/');
      if (!rest[0]) continue;
      // 作用域包占两段（@scope/name）。
      const packageName = rest[0].startsWith('@') ? `${rest[0]}/${rest[1] ?? ''}` : rest[0];
      if (!packageName || packageName.endsWith('/')) continue;
      return {
        prefix: nodeModules.slice(0, nodeModules.length - '/node_modules'.length),
        packageName,
        packageRoot: `${nodeModules}/${packageName}`,
        entry: norm,
      };
    }
  }
  return undefined;
}

/** 从解析产物里挑出「可锚定的绝对路径」候选，按可信度排序。
 *  - `managedRoot`（codex 直启 vendor exe 时给出）指向**包根**，比 vendor exe 精确；
 *  - 再扫 command + args：`command` 是 electron/node 或 bun shim 时，真正的包路径在
 *    args 里（kimi/codex/claude 的 `node <cli.js>` 形态、omp 的 `bun.cmd <cli.js>` 形态）。 */
function anchorCandidates(spec: ResolvedSpec): string[] {
  const out: string[] = [];
  if (spec.managedRoot) out.push(spec.managedRoot);
  for (const p of [spec.command, ...spec.args]) {
    if (!p) continue;
    // 只看绝对路径（相对/裸命令名交给 PATH，不可锚定）。
    if (!/^[a-zA-Z]:[\\/]/.test(p) && !p.startsWith('/')) continue;
    out.push(p);
  }
  return out;
}

/** 裸命令名（PATH 形态）的候选路径：在各 npm 全局根的 bin 位找同名 shim。
 *
 *  为什么需要它：引擎解析器的 PATH 兜底给的是**裸命令名**（`resolveKimiCli` /
 *  `resolveCodexCli` / `resolveOmpCli` 等的最后一档 `{ command: '<name>', shell: true }`），
 *  但它**确实**可能是 npm 全局安装（如 `%APPDATA%\npm\node_modules\@deepseek-ai\dsh`）。
 *  只看解析产物会把它误判成 unmanaged「无法确定升级目标」—— dsh 上实测踩到
 *  （探针 ②；dsh 现虽不纳入本功能，该兜底对同样走 PATH 的其它引擎依然成立）。
 *  npm 全局 prefix 的 bin 位在 Windows 就是 prefix 自身（`<prefix>\<name>.cmd`），
 *  POSIX 是 `<prefix>/bin`。shim 内容里写着真实包路径，读它比按包名猜更准
 *  （同一 prefix 下装了 v1/v2 两个包名时也能分清）。 */
function pathShimCandidates(command: string): string[] {
  // 只在裸命令名（不含路径分隔符）时启用。
  if (!command || /[\\/]/.test(command)) return [];
  const name = command.replace(/\.(cmd|bat|ps1|exe)$/i, '');
  const out: string[] = [];
  for (const nodeModules of npmNodeModulesRoots()) {
    const prefix = nodeModules.slice(0, nodeModules.length - '/node_modules'.length);
    for (const ext of process.platform === 'win32' ? ['.cmd', '.ps1', '.bat', ''] : ['']) {
      out.push(`${prefix}/${name}${ext}`);
      out.push(`${prefix}/bin/${name}${ext}`);
    }
  }
  return out;
}

/** 从 npm shim 文本里抠出它真正启动的包路径（`node_modules\<pkg>\...`）。
 *  Windows `.cmd` / `.ps1` 与 POSIX shim 都写成绝对/`%dp0%` 相对形式，统一按
 *  `node_modules/<pkg>/` 子串提取（提取不到返回 undefined，退回按声明包名定位）。 */
export function packageFromShimText(text: string): string | undefined {
  const m = /node_modules[\\/](@[^\\/\s"']+[\\/][^\\/\s"']+|[^\\/\s"']+)/.exec(text);
  const hit = m?.[1];
  return hit ? hit.replace(/\\/g, '/') : undefined;
}

/** PATH 形态的锚定：读 shim 文本 → 包名 → 在该 prefix 下定位包根。 */
function locateAnchorViaShim(command: string, declaredPackage?: string): NpmAnchor | undefined {
  for (const shim of pathShimCandidates(command)) {
    let text: string;
    try {
      if (!existsSync(shim)) continue;
      text = readFileSync(shim, 'utf8');
    } catch {
      continue;
    }
    // shim 里的包名优先；读不到再用声明包名（shim 只写 node_modules\<pkg> 的相对片段
    // 时也能落地）。两者都没有就跳过这个 shim。
    const pkg = packageFromShimText(text) ?? declaredPackage;
    if (!pkg) continue;
    const norm = normalizePath(shim);
    for (const nodeModules of npmNodeModulesRoots().map((r) => normalizePath(r))) {
      const prefix = nodeModules.slice(0, nodeModules.length - '/node_modules'.length);
      if (!norm.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)) continue;
      const packageRoot = `${nodeModules}/${pkg}`;
      if (!existsSync(packageRoot)) continue;
      return { prefix, packageName: pkg, packageRoot, entry: norm };
    }
  }
  return undefined;
}

// ------------------------------------------------------- npm 全局 prefix

let npmGlobalPrefixCache: string | null | undefined;

/** `npm prefix -g` 的结果（缓存）。undefined = 尚未探测；null = 探测失败。
 *  探测失败时**一律判不可升级** —— 我们连 npm 都跑不起来，自然也装不了。 */
function npmGlobalPrefix(): string | undefined {
  if (npmGlobalPrefixCache !== undefined) return npmGlobalPrefixCache ?? undefined;
  try {
    const res = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['prefix', '-g'], {
      shell: process.platform === 'win32',
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15_000,
    });
    const line = (res.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    npmGlobalPrefixCache = line ? normalizePath(line) : null;
  } catch {
    npmGlobalPrefixCache = null;
  }
  return npmGlobalPrefixCache ?? undefined;
}

/** 测试/诊断用：清 npm prefix 缓存。 */
export function resetNpmGlobalPrefixCache(): void {
  npmGlobalPrefixCache = undefined;
}

/** 定位 npm 自身的 CLI 脚本（`<npm 包>/bin/npm-cli.js`）：以 `node <cli>` 形态执行
 *  npm，绕开 Windows shell 的参数拆分 —— `npm.cmd` + `shell:true` 下 cmd.exe 会把含
 *  空格参数拆成多个 argv slot（`--prefix C:/Program Files/nodejs` →
 *  `["C:/Program", "Files/nodejs"]`），多出的裸词被 npm 当 GitHub 仓库解析
 *  （`git ls-remote ssh://…` → exit 128，2026-10-14 实测）。
 *  候选：prefix 的两种官方布局（Windows node 目录 / POSIX lib）+ 全部已知全局根
 *  （prefix 可能不指向装 npm 自身的那一份，如自定义 prefix / nvm）。 */
function findNpmCliJs(prefix: string): string | undefined {
  const candidates = [
    join(prefix, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(prefix, 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ...npmNodeModulesRoots().map((root) => join(root, 'npm', 'bin', 'npm-cli.js')),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return undefined;
}

// --------------------------------------------------------- latest 版本查询

/** npm registry 查询缓存 TTL（10 分钟）：版本检查是低频动作，但用户会反复点开
 *  设置页；每次开页都打 registry 既慢又不礼貌。显式「检查更新」走 force。 */
const LATEST_TTL_MS = 10 * 60_000;
/** 单次 registry 请求超时。 */
const LATEST_TIMEOUT_MS = 12_000;

interface LatestEntry {
  value?: string;
  failedAt?: number;
}
const latestCache = new Map<string, LatestEntry>();
const latestInFlight = new Map<string, Promise<string | undefined>>();

/** 本机 npm registry。查询与安装必须同源 —— 用 npmjs.org 查到「有新版」而实际
 *  装的是镜像（或反之）会得到自相矛盾的结论。本机实测 `registry.npmmirror.com`。 */
let registryCache: string | undefined;
function npmRegistry(): string {
  if (registryCache !== undefined) return registryCache;
  let value = 'https://registry.npmjs.org';
  try {
    const res = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['config', 'get', 'registry'], {
      shell: process.platform === 'win32',
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15_000,
    });
    const line = (res.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop();
    if (line && /^https?:\/\//.test(line)) value = line.replace(/\/+$/, '');
  } catch {
    /* 读不到就用官方源 */
  }
  registryCache = value;
  return value;
}

/** 测试/诊断用：清 registry 缓存。 */
export function resetNpmRegistryCache(): void {
  registryCache = undefined;
}

/** scoped 包名要编码 `/` 为 `%2F`（registry 的 URL 约定）。 */
function registryUrl(packageName: string): string {
  const base = npmRegistry();
  // 非 scoped 直接拼；scoped 保留 @scope 原样、只编码斜杠（与 npm 自身行为一致）。
  const path = packageName.startsWith('@') ? packageName.replace('/', '%2F') : packageName;
  return `${base}/${path}`;
}

async function fetchLatest(packageName: string): Promise<string | undefined> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), LATEST_TIMEOUT_MS);
  try {
    const res = await fetch(registryUrl(packageName), {
      signal: ctrl.signal,
      headers: { accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { 'dist-tags'?: { latest?: unknown } };
    const latest = data['dist-tags']?.latest;
    return typeof latest === 'string' && latest.trim() ? latest.trim() : undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** latest 查询（缓存 + 失败 TTL + 同键去重）。失败按 `LATEST_TTL_MS` 缓存 ——
 *  离线时不该每次开页都等一轮超时。 */
function latestFor(packageName: string, force: boolean): Promise<string | undefined> {
  const cached = latestCache.get(packageName);
  if (!force && cached) {
    if (cached.value) return Promise.resolve(cached.value);
    if (cached.failedAt && Date.now() - cached.failedAt < LATEST_TTL_MS) return Promise.resolve(undefined);
  }
  const running = latestInFlight.get(packageName);
  if (running) return running;
  const p = fetchLatest(packageName)
    .then((value) => {
      latestCache.set(packageName, value ? { value } : { failedAt: Date.now() });
      return value;
    })
    .catch((err) => {
      latestCache.set(packageName, { failedAt: Date.now() });
      log.warn('engine.update', 'latest version lookup failed', { packageName, registry: npmRegistry() }, err);
      return undefined;
    })
    .finally(() => {
      if (latestInFlight.get(packageName) === p) latestInFlight.delete(packageName);
    });
  latestInFlight.set(packageName, p);
  return p;
}

/** 测试/诊断用：清 latest 缓存。 */
export function resetLatestCache(): void {
  latestCache.clear();
  latestInFlight.clear();
}

// ---------------------------------------------------------------- 计划计算

export interface PlanInput {
  engine: EngineId;
  settings: AppSettings;
  /** 快照里的当前版本（来自 engineConfigs；undefined = 未探到/未安装）。 */
  currentVersion?: string;
  force: boolean;
}

/** 单引擎升级计划（内部形态：含锚定细节，不下发渲染层）。 */
export interface EngineCliPlanInternal {
  info: EngineCliVersionInfo;
  plan?: EngineCliUpdatePlan;
}

export async function computeEngineCliPlan(input: PlanInput): Promise<EngineCliPlanInternal> {
  const { engine, settings, currentVersion, force } = input;
  const spec = ENGINE_CLI_SPECS[engine];
  const base: EngineCliVersionInfo = {
    engine,
    current: currentVersion,
    state: 'unknown',
    channel: 'unknown',
  };

  // 无 spec = 本功能**不覆盖**该引擎（如 dsh：未发稳定版 + 常以源码树运行）。
  // 与 nativeOnly（antigravity：原生安装分发、已冻结）刻意分开报 —— 两者都不给升级
  // 动作，但原因不同，文案必须如实，不能都推给「原生安装」。
  if (!spec) {
    return {
      info: {
        ...base,
        state: 'unmanaged',
        channel: 'native',
        reason: L('本程序不代为升级该引擎', 'This app does not upgrade this engine'),
      },
    };
  }
  if (spec.nativeOnly) {
    return {
      info: {
        ...base,
        state: 'unmanaged',
        channel: 'native',
        reason: L('原生安装分发，本程序不代为升级', 'Native distribution; not upgraded by this app'),
      },
    };
  }

  // 解析当前生效形态（纯路径判定，不 spawn）。
  let resolved: ResolvedSpec;
  try {
    resolved = spec.resolve(settings);
  } catch {
    return { info: base };
  }

  // omp 原生分发（%LOCALAPPDATA%\omp\omp.exe 等）：不走 npm，升级通道是 omp 自带的
  // 更新器 —— 如实判 unmanaged/native，绝不落进「经 PATH 解析」的误导文案。
  // latest 仍照查 registry（同项目的 npm 分发版本），让用户看到「有新版、需手动升」。
  if (engine === 'omp' && resolved.installType === 'native-exe') {
    const latest = spec.npmPackage ? await latestFor(spec.npmPackage, force) : undefined;
    return {
      info: {
        ...base,
        latest,
        state: 'unmanaged',
        channel: 'native',
        package: spec.npmPackage,
        reason: L(
          '原生安装（由 omp 自带更新器升级），本程序不代为升级',
          "Native install (upgraded by omp's own updater); not upgraded by this app",
        ),
      },
    };
  }

  // 锚定顺序：解析产物里的绝对路径 → PATH shim 反查（裸命令名形态，如 kimi/dsh 的
  // PATH 兜底 —— dsh 现已不纳入本功能，但该兜底对其它引擎同样成立）。
  const anchor =
    locateNpmAnchor(anchorCandidates(resolved)) ?? locateAnchorViaShim(resolved.command, spec.npmPackage);
  const packageName = anchor?.packageName ?? spec.npmPackage;
  if (!packageName) {
    return { info: { ...base, state: 'unmanaged', channel: 'native' } };
  }

  const latest = await latestFor(packageName, force);

  // 锚定失败（PATH shim 形态）：用声明包名兜底看看这台机器上装没装，
  // 但**不据此执行** —— 没有锚点就说不清 npm 会动哪一份。
  if (!anchor) {
    const fallback = newestNpmPackage(packageName);
    return {
      info: {
        ...base,
        latest,
        state: 'unmanaged',
        channel: 'path',
        package: packageName,
        anchorEntry: fallback?.packageRoot,
        reason: L('未定位到 npm 全局安装（当前经 PATH 解析），无法确定升级目标', 'No npm global install located (resolved via PATH); the upgrade target cannot be determined'),
      },
    };
  }

  const globalPrefix = npmGlobalPrefix();
  const isNpmGlobal = !!globalPrefix && normalizePath(globalPrefix).toLowerCase() === anchor.prefix.toLowerCase();

  // 状态判定：**先判可执行性，再判版本** —— 不可升级的位置即便落后也不该显示
  // 「可更新 + 升级按钮」（点了必然失败）。
  const versionState: EngineCliVersionInfo['state'] =
    !latest || !currentVersion
      ? latest && !currentVersion
        ? 'not-installed'
        : 'unknown'
      : compareVersions(latest, currentVersion) > 0
        ? 'outdated'
        : compareVersions(latest, currentVersion) < 0
          ? 'ahead'
          : 'current';

  if (!isNpmGlobal) {
    return {
      info: {
        ...base,
        latest,
        state: 'unmanaged',
        channel: 'npm-external',
        package: packageName,
        anchorRoot: anchor.prefix,
        anchorEntry: anchor.entry,
        reason: L(
          `安装位置不在 npm 全局根（${anchor.prefix}），本程序不代为升级`,
          `Installed outside the npm global root (${anchor.prefix}); not upgraded by this app`,
        ),
      },
    };
  }

  const info: EngineCliVersionInfo = {
    ...base,
    latest,
    state: versionState,
    channel: packageName === '@oh-my-pi/pi-coding-agent' ? 'npm-bun' : 'npm',
    package: packageName,
    anchorRoot: anchor.prefix,
    anchorEntry: anchor.entry,
  };

  if (versionState !== 'outdated') return { info };

  return {
    info,
    plan: {
      engine,
      package: packageName,
      from: currentVersion,
      to: latest!,
      prefix: anchor.prefix,
      packageRoot: anchor.packageRoot,
      // 仅展示：真正执行时主进程会重新解析一遍，不信任渲染层回传（防命令注入面扩大）。
      command: `npm install -g --prefix "${anchor.prefix}" ${packageName}@latest`,
    },
  };
}

// ------------------------------------------------------------------ 执行

/** 忙闸 + 停引擎：由 SessionManager 注入（避免 engine 层反向依赖）。 */
export interface EngineCliUpdateGate {
  /** 该引擎此刻挡着换代的会话数（0 = 可安全停进程）。 */
  busySessions: (engine: EngineId) => number;
  /** 停掉该引擎全部进程并等死透（调用方已确认 busySessions === 0）。 */
  stopEngine: (engine: EngineId) => Promise<void>;
}

/** 升级结果。用**单一形状**（而非 ok 判别联合）是因为消费端几乎总要读
 *  `code`/`message` 做提示，判别联合会逼出满屏 `if (!res.ok)` 缩窄；
 *  `ok` 只表达成败，细节字段在成功时缺席。
 *  `queued: true` = 引擎忙，已入队等空闲（既非成功也非失败）。 */
export interface EngineCliUpdateOutcome {
  ok: boolean;
  engine: EngineId;
  from?: string;
  to?: string;
  code?: EngineCliUpdateErrorCode;
  message?: string;
  /** 已入队等空闲（引擎忙，回合收尾后自动执行）。 */
  queued?: boolean;
  /** 入队时挡着的会话数。 */
  blockers?: number;
}

export type EngineCliUpdateErrorCode =
  | 'busy'
  | 'not-upgradable'
  | 'not-outdated'
  | 'npm-failed'
  | 'version-unchanged';

/** 排队态结果（忙时入队，等引擎回到空闲再执行）。与 `EngineCliUpdateOutcome`
 *  同形状（`queued: true`），消费端只需看一个字段分流。 */
export type EngineCliUpdateQueued = EngineCliUpdateOutcome & { queued: true; blockers: number };

export interface EngineCliUpdateDeps {
  gate: EngineCliUpdateGate;
  /** 重新读取当前版本（升级后校验用；注入以便单测）。 */
  readCurrent: (engine: EngineId) => Promise<string | undefined>;
}

/** 升级执行期的引擎占用集（并发保护 + UI「进行中」态）。 */
const running = new Set<EngineId>();

export function engineCliUpdateRunning(): EngineId[] {
  return [...running];
}

/**
 * 排队账本：引擎忙时**入队等空闲**，而不是让用户反复回来点。
 *
 * 为什么排队而不是拒绝：升级要停该引擎全部进程，忙时确实不能动手；但「等回合收尾」
 * 是用户点下按钮那一刻就已表达的意图，让他盯着对话结束再手动点一次是把调度责任
 * 推给用户。这与既有的子代理配置生效账本（`subagentApplyPending`）同构 ——
 * 空闲即落地、忙则挂着，回合收尾时统一 flush。
 *
 * 与子代理账本的差异：那个是**会话级/全局配置**的隐式副作用（用户改设置即产生），
 * 这个是**用户显式点按的一次性动作**，故必须可取消（`cancelQueuedEngineCliUpdate`）
 * 且完成后要主动告知（`onQueuedOutcome`）—— 排队期用户可能早已离开设置页。
 */
const queued = new Map<EngineId, { requestedAt: number; blockers: number }>();

export function engineCliUpdateQueued(): EngineId[] {
  return [...queued.keys()];
}

/** 排队结果通知出口（组合根接线：推渲染层 + 落通知中心）。 */
export let onQueuedOutcome: ((outcome: EngineCliUpdateOutcome) => void) | undefined;
export function setEngineCliUpdateOutcomeListener(
  fn: ((outcome: EngineCliUpdateOutcome) => void) | undefined,
): void {
  onQueuedOutcome = fn;
}

/** 入队（已排队则幂等更新 blockers）。 */
function enqueue(engine: EngineId, blockers: number): EngineCliUpdateQueued {
  queued.set(engine, { requestedAt: Date.now(), blockers });
  log.info('engine.update', 'engine CLI upgrade queued (engine busy)', { engine, blockers });
  return { ok: false, queued: true, engine, blockers };
}

/** 取消排队（用户在 UI 上反悔）。返回是否确有排队项被取消。 */
export function cancelQueuedEngineCliUpdate(engine: EngineId): boolean {
  const removed = queued.delete(engine);
  if (removed) log.info('engine.update', 'queued engine CLI upgrade cancelled', { engine });
  return removed;
}

/** 测试/诊断：清空排队账本。 */
export function resetEngineCliUpdateQueue(): void {
  queued.clear();
}

/** npm 安装超时：镜像慢时几分钟是常态，给足。 */
const NPM_INSTALL_TIMEOUT_MS = 5 * 60_000;
/** 失败详情只回传末尾若干行（npm 的报错在尾部，整段日志塞进 UI 没意义）。 */
const FAILURE_TAIL_LINES = 12;

function tail(text: string, n: number): string {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  return lines.slice(Math.max(0, lines.length - n)).join('\n');
}

/**
 * 以 `node <npm-cli.js> install -g …` 形态执行 npm（**不经 shell**）。
 *
 * Windows 上 `npm.cmd` + `shell:true` 会让 cmd.exe 拼接参数：含空格的 prefix
 * （node 官方安装器的默认布局 `C:/Program Files/nodejs`）被拆成多个 argv slot，
 * 多出的裸词被 npm 当 GitHub 仓库解析 → `git ls-remote` → exit 128（2026-10-14
 * 实测）。数组参数直传 spawn 则由 Node 保证一元素一 slot，与路径内容无关。
 *
 * node 运行时优先系统 Node（Electron 跑脚本需 ELECTRON_RUN_AS_NODE，且内置
 * Node 版本可能过老 —— 同 resolveKimi 的 node 策略）；npm 自身 CLI 定位不到
 * （非常规分发，如 corepack）时退回 shell 形态兜底。
 *
 * 失败诊断：自定义 registry（国内镜像等）可能缺包或未同步，安装失败时把 registry
 * 与 npm 错误尾部一并落日志 —— 否则只剩一句 ETARGET，无法区分「版本不存在」与
 * 「镜像没同步」。
 */
function spawnNpmInstall(plan: EngineCliUpdatePlan): Promise<SpawnProbeResult> {
  // `--allow-scripts=<pkg>` 必须是**单个** `=` 形式参数：写成 `--allow-scripts <pkg>`
  // 会把包名当成该 flag 的值吞掉，安装目标随之丢失。`--prefix` 锚定到解析出的
  // 那一份；`--allow-scripts` 兜住 npm 11.19+/12 默认拦截依赖 install 脚本的行为
  // （实测 claude-code 带 postinstall，被拦会装出一个「在但跑不起来」的壳）。

  // 先读取 registry，用于失败时的诊断和友好提示
  const registry = npmRegistry();
  const isOfficialRegistry = registry === 'https://registry.npmjs.org';

  const args = [
    'install',
    '-g',
    '--prefix',
    plan.prefix,
    `--allow-scripts=${plan.package}`,
    `${plan.package}@latest`,
  ];
  const npmCliJs = findNpmCliJs(plan.prefix);
  if (npmCliJs) {
    const systemNode = resolveSystemNode();
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (systemNode) delete env.ELECTRON_RUN_AS_NODE;
    else env.ELECTRON_RUN_AS_NODE = '1';

    return spawnProbe(
      { command: systemNode ?? process.execPath, args: [npmCliJs, ...args], env },
      NPM_INSTALL_TIMEOUT_MS,
    ).then((res) => {
      // 如果失败且不是官方 registry，记录警告以便上层给出友好提示
      if (res.status !== 0 && !isOfficialRegistry) {
        const detail = res.stderr || res.stdout;
        log.warn('engine.update', 'npm install failed; custom registry may lack package', {
          engine: plan.engine,
          package: plan.package,
          registry,
          detail: detail?.slice(0, 500),
        });
      }
      return res;
    });
  }
  // 兜底：找不到 npm 自身的 CLI（非常规分发）→ 退回 shell 形态。
  // 注意：Windows 上含空格的 prefix 在此路径仍会被 cmd.exe 拆分（仅兜底）。
  return spawnProbe(
    {
      command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
      args,
      shell: process.platform === 'win32',
    },
    NPM_INSTALL_TIMEOUT_MS,
  ).then((res) => {
    if (res.status !== 0 && !isOfficialRegistry) {
      const detail = res.stderr || res.stdout;
      log.warn('engine.update', 'npm install failed via fallback; custom registry may lack package', {
        engine: plan.engine,
        package: plan.package,
        registry,
        detail: detail?.slice(0, 500),
      });
    }
    return res;
  });
}

/**
 * 执行一次引擎 CLI 升级。
 *
 * 顺序是契约（Windows 上引擎持有 exe 句柄时 npm 写不进去）：
 *   忙闸 → 重新解析计划（不信渲染层）→ 停引擎并等死透 → npm → 校验版本 → 作废缓存
 */
export async function runEngineCliUpdate(
  engine: EngineId,
  settings: AppSettings,
  deps: EngineCliUpdateDeps,
): Promise<EngineCliUpdateOutcome | EngineCliUpdateQueued> {
  if (running.has(engine)) {
    return {
      ok: false,
      engine,
      code: 'busy',
      message: L('该引擎已有升级在进行中', 'An upgrade for this engine is already running'),
    };
  }

  // ① 忙闸：有在跑的会话就**入队等空闲**（不停进程、不打断回合）。
  const blocking = deps.gate.busySessions(engine);
  if (blocking > 0) return enqueue(engine, blocking);

  // ② 重新计算计划 —— 绝不信任渲染层回传的命令/包名（命令注入面）。
  const { info, plan } = await computeEngineCliPlan({
    engine,
    settings,
    currentVersion: await deps.readCurrent(engine),
    force: true,
  });
  if (!plan) {
    return {
      ok: false,
      engine,
      code: info.state === 'unmanaged' ? 'not-upgradable' : 'not-outdated',
      message:
        info.reason ??
        (info.state === 'current' || info.state === 'ahead'
          ? L('该引擎已是最新版本', 'This engine is already up to date')
          : L('该引擎当前无法自动升级', 'This engine cannot be upgraded automatically right now')),
    };
  }

  running.add(engine);
  log.info('engine.update', 'engine CLI upgrade started', {
    engine,
    from: plan.from,
    to: plan.to,
    package: plan.package,
    prefix: plan.prefix,
  });
  try {
    // ③ 停引擎并等死透。
    await deps.gate.stopEngine(engine);

    // ④ npm 安装（`node <npm-cli.js>` 形态，避开 Windows shell 参数拆分 —— 见
    // spawnNpmInstall 的注释）。
    const res = await spawnNpmInstall(plan);
    if (res.timedOut) {
      log.warn('engine.update', 'engine CLI upgrade timed out', { engine, package: plan.package });
      return {
        ok: false,
        engine,
        code: 'npm-failed',
        message: L('npm 安装超时（5 分钟）', 'npm install timed out (5 minutes)'),
      };
    }
    if (res.status !== 0) {
      const detail = tail(res.stderr || res.stdout, FAILURE_TAIL_LINES);
      log.warn('engine.update', 'engine CLI upgrade failed', { engine, package: plan.package, status: res.status });
      return {
        ok: false,
        engine,
        code: 'npm-failed',
        message: detail || L(`npm 退出码 ${res.status}`, `npm exited with code ${res.status}`),
      };
    }

    // ⑤ 校验：重探版本。**必须先作废缓存**，否则读到的是升级前那份永久缓存
    // —— 会把一次成功的升级误报成 `version-unchanged`。
    // 两条缓存都要清：`cliVersionProbe`（claude/omp/opencode/dsh）与
    // `engineConfigs` 的 versionCache（codex/kimi 不走前者）。
    invalidateAllCliVersionProbes();
    invalidateEngineConfigVersionCache();
    const after = await deps.readCurrent(engine);
    if (after && compareVersions(after, plan.to) < 0) {
      log.warn('engine.update', 'engine CLI version unchanged after upgrade', {
        engine,
        before: plan.from,
        after,
        target: plan.to,
      });
      return {
        ok: false,
        engine,
        code: 'version-unchanged',
        message: L(
          `升级命令已成功执行，但版本仍为 ${after}（目标 ${plan.to}）—— 可能被另一处安装遮蔽。`,
          `The upgrade command succeeded but the version is still ${after} (target ${plan.to}) — another install may be shadowing it.`,
        ),
      };
    }

    log.info('engine.update', 'engine CLI upgrade finished', { engine, from: plan.from, to: after ?? plan.to });
    return { ok: true, engine, from: plan.from, to: after ?? plan.to };
  } catch (err) {
    log.warn('engine.update', 'engine CLI upgrade threw', { engine }, err);
    return {
      ok: false,
      engine,
      code: 'npm-failed',
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    running.delete(engine);
  }
}

/** 全部引擎的计划（设置页「引擎版本」Section 的数据源）。
 *  `currentVersions` 由调用方从 engineConfigs 快照传入（复用其 10s 缓存）。 */
export async function computeAllEngineCliPlans(
  settings: AppSettings,
  currentVersions: Partial<Record<EngineId, string | undefined>>,
  force: boolean,
): Promise<EngineCliVersionInfo[]> {
  const engines = Object.keys(ENGINE_CLI_SPECS) as EngineId[];
  const plans = await Promise.all(
    engines.map((engine) =>
      computeEngineCliPlan({ engine, settings, currentVersion: currentVersions[engine], force }).then((p) => p.info),
    ),
  );
  return plans;
}

/**
 * 引擎回到空闲时的排队收口 —— 由 SessionManager 在 `flushEngineSubagentApply` 的
 * 同一批钩子（会话状态转 idle / 后台账本归零）上调用。
 *
 * 单飞：同一引擎的 flush 重入直接返回（flush 由事件驱动，短时间可能连发多次）。
 * 仍忙（还有别的会话在跑）则保留排队项，等下一次钩子。
 */
const flushing = new Set<EngineId>();

export async function flushQueuedEngineCliUpdate(
  engine: EngineId,
  settings: AppSettings,
  deps: EngineCliUpdateDeps,
): Promise<void> {
  if (!queued.has(engine) || flushing.has(engine)) return;
  // 已有一次升级在跑（用户手动点的）→ 保留排队项，等它结束后再收口；
  // 否则 runEngineCliUpdate 会以「已有升级在进行中」直接返回，被误当成失败上报。
  if (running.has(engine)) return;
  // 复查忙闸：入队时的 blockers 可能已变（别的会话又起来了）。
  const blocking = deps.gate.busySessions(engine);
  if (blocking > 0) {
    queued.set(engine, { requestedAt: queued.get(engine)!.requestedAt, blockers: blocking });
    return;
  }
  flushing.add(engine);
  queued.delete(engine);
  try {
    const res = await runEngineCliUpdate(engine, settings, deps);
    // 排队是「用户点了按钮」的延续：结果必须主动告知（他可能早已离开设置页）。
    // 若这一次又因别的引擎占用被重新入队，则不报结果（等真正的终态）。
    if (!res.queued) onQueuedOutcome?.(res);
  } catch (err) {
    log.warn('engine.update', 'queued engine CLI upgrade flush failed', { engine }, err);
  } finally {
    flushing.delete(engine);
  }
}

// ------------------------------------------------------- 探针访问口（只读）
// `scripts/probe-engine-cli-update.mjs` 需要独立复核「探测到的 registry / prefix 与
// 本机 npm 配置一致」——不复用缓存实现才能互相独立验证。生产代码不用这两个口。

/** 探针用：本机 npm registry（绕过缓存，每次现读）。 */
export function npmRegistryForProbe(): string {
  registryCache = undefined;
  return npmRegistry();
}

/** 探针用：本机 `npm prefix -g`（绕过缓存，每次现读）。 */
export function npmGlobalPrefixForProbe(): string | undefined {
  npmGlobalPrefixCache = undefined;
  return npmGlobalPrefix();
}
