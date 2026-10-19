/**
 * engineCliUpdate — 引擎 CLI「版本检测 + 一键升级已装引擎」的主进程唯一实现。
 *
 * ## 覆盖范围（重要）
 * 覆盖**已发布稳定版**的引擎：kimi / codex / opencode / omp / claude。按安装形态分流：
 *   · npm 全局根 → 本程序锚定后执行 npm 安装；
 *   · 原生安装 / 只能经 PATH 解析 → **委托引擎自带更新器**（omp `update`、
 *     claude `update`、opencode `upgrade`、codex `update`、kimi `upgrade --yes`）。
 *     不另造安装点、不代管安装/卸载/频道切换，只在用户显式点击后执行。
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
 * **② 只在能确定归属的那一处动手。** npm 形态的锚定 prefix 必须等于
 * `npm prefix -g` 的输出；原生/PATH 形态只运行**解析结果指向的那个 CLI** 自带的
 * 更新器（`exec.command` 就是本程序 spawn 会话用的同一份）。pnpm global / nvm
 * 这类既不在 npm 全局根、也无法确认自带更新器会动哪一份的形态仍判 `unmanaged`
 * —— 用 `--prefix` 硬塞会造出第二个安装点。
 *
 * **③ 忙则排队，等空闲再执行。** 升级要先杀掉该引擎全部进程（Windows 上引擎持有
 * exe 句柄时写不进去），在跑的回合会被打断。忙时**入队**（可取消、完成主动告知），
 * 回合收尾/后台账本归零时统一 flush —— 不让用户盯着对话结束再回来点一次。
 *
 * ## 与既有缓存的关系
 * `current` 复用 `engineConfigs` 快照（设置页本就在读，10s TTL）；npm 形态的
 * `latest` 走本模块自己的 registry 缓存，原生形态的「是否有新版/目标版本」走
 * 自带更新器的 check（如 `omp update --check`）缓存，TTL 同为 10 分钟、显式刷新
 * 可 force。**升级成功后必须作废版本探测缓存** —— `cliVersionProbe` 的成功结果是
 * 永久缓存（见其 `usable()`），不作废就会「升级成功但界面版本号永远不变」，这正是
 * cc-switch #4701 的原始 bug。
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';

import { basename, delimiter, dirname, join } from 'node:path';

import type {
  AppSettings,
  EngineCliUpdatePlan,
  EngineCliUpdateResult,
  EngineCliVersionInfo,
  EngineId,
} from '@shared/types';
import { L } from '../i18n';
import { log } from '../log/logger';
import { invalidateAllCliVersionProbes } from './cliVersionProbe';
import { invalidateEngineConfigVersionCache } from '../config/engineConfigs';
import { classifyEntry, normalizeInstallType, type CliInstallType } from './cliInstallType';
import { compareVersions, newestNpmPackage, npmNodeModulesRoots } from './npmGlobal';
import { spawnProbe, type SpawnProbeResult } from './spawnProbe';
import { resolveSystemNode } from './systemNode';
import { resolveClaudeCli } from './claude/resolveClaude';
import { resolveCodexCli } from './codex/resolveCodex';
import { resolveKimiCli } from './kimi/resolveKimi';
import { resolveOmpCli } from './omp/resolveOmp';
import { resolveOpencodeCli } from './opencode/resolveOpencode';

// --------------------------------------------------------------- 引擎声明表

/** 解析产物里我们关心的字段（各 `resolve*Cli` 的公共子集）。 */
interface ResolvedSpec {
  command: string;
  args: string[];
  /** codex 直启 vendor exe 时回写：npm 托管包根（…/@openai/codex）。 */
  managedRoot?: string;
  /** 解析器产出的安装形态（npm / native / path）。 */
  installType?: CliInstallType;
  /** PATH 形态的 shell 解析开关（原生 exe 不需要）。 */
  shell?: boolean;
}

/** 自带更新器的检查结果（只用于原生/PATH 形态）。 */
export interface SelfCheckResult {
  /** 更新器报告的当前版本（可选，用于补齐快照缺失）。 */
  current?: string;
  /** 更新器报告的目标版本（可选；没有 check 能力时为空）。 */
  latest?: string;
  /** true = 明确有新版；false = 明确已最新；undefined = 输出不可解析。 */
  hasUpdate?: boolean;
}

/**
 * 厂商自带更新器声明。
 *
 * 为什么由各引擎声明、而不是编排层按引擎名写 `if`：五个引擎的更新子命令与
 * 非交互参数各不相同（omp `update`、claude `update`、opencode `upgrade`、
 * codex `update`、kimi `upgrade --yes`），新增引擎只填这里。
 *
 * `checkArgs` 是**可选**的：目前只有 omp 提供 `update --check`（不安装、只报
 * 当前/目标版本）。没有 check 的引擎不能拿 npm registry 的 latest 当原生频道
 * 的目标（原生分发与 npm 分发不一定同源），因此显示「可委托更新」，由用户显式
 * 点击后让更新器自己判断。
 */
interface SelfUpdater {
  /** 执行更新的子命令参数（追加到解析出的 CLI 之后）。 */
  updateArgs: string[];
  /** 仅检查不安装的子命令参数。 */
  checkArgs?: string[];
  /** 解析 check 输出。 */
  parseCheck?: (out: string) => SelfCheckResult | undefined;
  /** 更新执行超时（GitHub releases 大包；默认 15 分钟）。 */
  timeoutMs?: number;
  /** check 超时（网络查询；默认 15 秒）。 */
  checkTimeoutMs?: number;
  /** 更新器按 PATH 反查自身二进制时，把解析到的 exe 目录前置到 PATH
   *  （omp 实测：`omp update` 用 PATH 找 omp，而不是 process.execPath）。 */
  prependCommandDir?: boolean;
  /** 明确表示「已是最新」的输出（仅用于没有 check 目标的引擎）。 */
  upToDatePattern?: RegExp;
  /** 明确表示「未自动安装、需手动处理」的输出（退出码 0 也可能出现）。 */
  manualPattern?: RegExp;
}

interface EngineCliSpec {
  /** 声明的 npm 包名。锚定失败（PATH shim 形态）时用于兜底定位，并用于取 latest。
   *  原生安装引擎（antigravity）为 undefined —— 它一律不可自动升级。 */
  npmPackage?: string;
  /** 解析当前生效的 CLI 启动形态（**不 spawn**，纯路径判定）。 */
  resolve: (settings: AppSettings) => ResolvedSpec;
  /** 声明「本引擎只用原生分发，永不走 npm」——直接判 unmanaged，不做任何探测。 */
  nativeOnly?: boolean;
  /** 原生/PATH 形态的委托更新器（npm 全局形态仍走 npm，不用它）。 */
  selfUpdater?: SelfUpdater;
}

/**
 * 解析 `omp update --check` 的输出（纯函数，导出供单测直接钉）。
 *
 * 真机实测（2026-10-19，omp/18.8.7）：
 *   Current version: 18.8.7
 *   New version available: 18.12.2
 * 已最新时输出 `Already up to date.`（无目标版本行）。输出可能带 ANSI 颜色，
 * 先剥掉再匹配；认不出返回 undefined（编排层按「可委托更新」处理，不编造目标）。
 */
export function parseOmpUpdateCheck(out: string): SelfCheckResult | undefined {
  const clean = out.replace(/\x1b\[[0-9;]*m/g, '');
  const stripV = (v: string | undefined): string | undefined => v?.replace(/^v/i, '');
  // 只取 semver 形状，避免把 `18.12.2.` 这类尾标点带进 compareVersions。
  const VERSION = String.raw`v?\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?`;
  const current = stripV(new RegExp(`Current version:\\s*(${VERSION})`, 'i').exec(clean)?.[1]);
  const latest = stripV(new RegExp(`New version available:\\s*(${VERSION})`, 'i').exec(clean)?.[1]);
  if (latest) return { current, latest, hasUpdate: true };
  // 只认完整的「已最新」行；`Not up to date` 这类否定句不能误判成已最新。
  // 允许行首状态符号（真机输出是 `✔ Already up to date`）。
  if (/^\s*[^\p{L}\p{N}]*\s*(?:already\s+up to date|(?:omp\s+)?is\s+up to date|up to date)\.?\s*$/imu.test(clean)) {
    return { current, latest: current, hasUpdate: false };
  }
  return current ? { current } : undefined;
}

const ENGINE_CLI_SPECS: Partial<Record<EngineId, EngineCliSpec>> = {
  kimi: {
    npmPackage: '@moonshot-ai/kimi-code',
    resolve: () => resolveKimiCli([]),
    // `-y/--yes` 跳过确认提示（无 TTY 时不能等 stdin）。
    selfUpdater: {
      updateArgs: ['upgrade', '--yes'],
      upToDatePattern: /already up to date/i,
      manualPattern: /to update manually|manually, run/i,
    },
  },
  codex: {
    npmPackage: '@openai/codex',
    resolve: () => resolveCodexCli([]),
    selfUpdater: {
      updateArgs: ['update'],
      upToDatePattern: /(?:already|is)\s+up to date/i,
      manualPattern: /please upgrade manually|update manually/i,
    },
  },
  opencode: {
    // v2 起包名是 @opencode/cli（旧名 opencode-ai）。**不写死**：锚定路径反推出的
    // 包名才是这台机器上真正装着的那一个（两个都装着时也各归各）。
    npmPackage: '@opencode/cli',
    resolve: () => resolveOpencodeCli([]),
    selfUpdater: {
      updateArgs: ['upgrade'],
      upToDatePattern: /(?:already|is)\s+up to date/i,
      manualPattern: /please upgrade manually|update manually/i,
    },
  },
  omp: {
    npmPackage: '@oh-my-pi/pi-coding-agent',
    // omp 的解析器接受显式路径参数，但 settings 里**没有** ompCliPath 字段
    // （只有 claude / dsh 有路径覆盖）—— 故这里不传，与 SessionManager 的
    // spawn 路径逐字一致（`resolveOmpCli(args, this.opts.cliPath)`，opts 恒空）。
    resolve: () => resolveOmpCli([]),
    // 唯一提供「只检查不安装」的引擎：目标与是否有新版都以更新器输出为准，
    // **绝不用 npm registry 的 latest 当原生频道目标**（两条分发不一定同源）。
    selfUpdater: {
      updateArgs: ['update'],
      checkArgs: ['update', '--check'],
      parseCheck: parseOmpUpdateCheck,
      // 原生 exe 走 GitHub releases（约 218MB），5 分钟 npm 超时不够。
      timeoutMs: 15 * 60_000,
      // 显式「检查更新」最多 15s；设置页首屏非 force 只等 5s，超时降级为
      // 「可委托更新」，不让一个引擎拖住整块版本列表。
      checkTimeoutMs: 15_000,
      // omp update 用 PATH 反查自身二进制（实测不是 process.execPath）；把解析到的
      // exe 目录前置，确保升级的就是本程序实际 spawn 的那一份。
      prependCommandDir: true,
      upToDatePattern: /already\s+up to date/i,
      manualPattern: /kept up to date by|managed by|update manually|manually/i,
    },
  },
  claude: {
    npmPackage: '@anthropic-ai/claude-code',
    resolve: (settings) => resolveClaudeCli([], settings.claudeCliPath),
    // `claude update` 自己按安装形态路由（native / npm-global / package-manager），
    // 没有 check-only 子命令 → 原生/PATH 形态显示「可委托更新」。
    selfUpdater: {
      updateArgs: ['update'],
      upToDatePattern: /(?:already|is)\s+up to date/i,
      manualPattern: /please upgrade manually|update manually|updates are disabled/i,
    },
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

/** node_modules 根 → npm prefix。POSIX 全局根是 `<prefix>/lib/node_modules`，
 *  Windows 是 `<prefix>/node_modules`；两者都必须还原成真正的 `npm prefix -g`，
 *  否则 `npm install --prefix` 会装到 `<prefix>/lib/lib/...` 这类错误位置。 */
function nodeModulesPrefix(nodeModules: string): string {
  const n = normalizePath(nodeModules);
  if (n.endsWith('/lib/node_modules')) return n.slice(0, -'/lib/node_modules'.length);
  return n.slice(0, -'/node_modules'.length);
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
        prefix: nodeModulesPrefix(nodeModules),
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
  if (!command) return [];
  // 绝对路径的 shim（如用户显式配置 `%APPDATA%\npm\claude.cmd`）直接读它；
  // 旧实现遇到路径分隔符直接返回空，导致绝对 shim 永远锚不到 npm 全局根。
  if (/[\\/]/.test(command)) return [command];
  const name = command.replace(/\.(cmd|bat|ps1|exe)$/i, '');
  const out: string[] = [];
  for (const nodeModules of npmNodeModulesRoots()) {
    const prefix = nodeModulesPrefix(nodeModules);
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
    let pkg: string | undefined;
    let entry = normalizePath(shim);
    try {
      if (!existsSync(shim)) continue;
      // POSIX 的 npm bin 常是指向包内 JS/原生二进制的符号链接：先从链接目标路径
      // 反推包名，**不读目标文件**（可能是 200MB+ 的原生二进制）。
      const real = realpathSync(shim);
      if (real !== shim) {
        const fromLink = packageFromShimText(real);
        if (fromLink) {
          pkg = fromLink;
          entry = normalizePath(real);
        }
      }
      if (!pkg) {
        // 只读小型文本 shim；大文件/二进制不读，避免卡住主进程或误解析。
        const st = statSync(shim);
        if (!st.isFile() || st.size > 256 * 1024) continue;
        const text = readFileSync(shim, 'utf8');
        // shim 里的包名优先；读不到再用声明包名（shim 只写 node_modules\<pkg> 的
        // 相对片段时也能落地）。两者都没有就跳过这个 shim。
        pkg = packageFromShimText(text) ?? declaredPackage;
      }
    } catch {
      continue;
    }
    if (!pkg) continue;
    for (const nodeModules of npmNodeModulesRoots().map((r) => normalizePath(r))) {
      const prefix = nodeModulesPrefix(nodeModules);
      if (!entry.toLowerCase().startsWith(`${prefix.toLowerCase()}/`)) continue;
      const packageRoot = `${nodeModules}/${pkg}`;
      if (!existsSync(packageRoot)) continue;
      return { prefix, packageName: pkg, packageRoot, entry };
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

/** 自带更新器 check 结果缓存（成功/失败都带 TTL；低频动作，设置页会反复打开）。 */
const selfCheckCache = new Map<string, { value?: SelfCheckResult; at?: number; failedAt?: number }>();
const selfCheckInFlight = new Map<string, Promise<SelfCheckResult | undefined>>();
/** 代数：作废缓存后，作废前发出的 check 结果不得再写回。 */
let selfCheckGeneration = 0;

/** 清空自带更新器 check 缓存（升级成功后必须调用，否则界面会继续显示旧目标）。 */
function invalidateSelfCheckCache(): void {
  selfCheckGeneration++;
  selfCheckCache.clear();
  selfCheckInFlight.clear();
}

/** 测试/诊断用：清 latest 缓存（npm registry + 自带更新器 check 一起清）。 */
export function resetLatestCache(): void {
  latestCache.clear();
  latestInFlight.clear();
  invalidateSelfCheckCache();
}

// ------------------------------------------------- 自带更新器 check 查询

/** 自带更新器/原生 exe 的执行环境：只有以 Electron 自身跑 JS 入口时才需要
 *  `ELECTRON_RUN_AS_NODE`；原生 exe / shell shim 必须剥掉，避免污染其子进程。 */
function selfSpawnEnv(command: string, prependCommandDir = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (command === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  else delete env.ELECTRON_RUN_AS_NODE;
  if (prependCommandDir && /[\\/]/.test(command)) {
    const dir = dirname(command);
    const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    env[key] = env[key] ? `${dir}${delimiter}${env[key]}` : dir;
  }
  return env;
}

function selfCheckKey(engine: EngineId, resolved: ResolvedSpec): string {
  return `${engine}|${resolved.command}|${resolved.args.join('\u0000')}`;
}

/**
 * 跑一次「只检查不安装」的更新器命令（目前只有 omp 声明了 checkArgs）。
 * 失败/超时/解析不出都返回 undefined —— 编排层据此降级为「可委托更新」，
 * 绝不把「查不到」伪装成「已最新」或「有新版」。
 */
function checkSelfUpdate(
  engine: EngineId,
  spec: EngineCliSpec,
  resolved: ResolvedSpec,
  force: boolean,
): Promise<SelfCheckResult | undefined> {
  const updater = spec.selfUpdater;
  if (!updater?.checkArgs?.length || !updater.parseCheck) return Promise.resolve(undefined);
  const key = selfCheckKey(engine, resolved);
  const cached = selfCheckCache.get(key);
  if (!force && cached) {
    if (cached.value && cached.at && Date.now() - cached.at < LATEST_TTL_MS) return Promise.resolve(cached.value);
    if (cached.failedAt && Date.now() - cached.failedAt < LATEST_TTL_MS) return Promise.resolve(undefined);
  }
  const running = selfCheckInFlight.get(key);
  if (running) return running;

  const generation = selfCheckGeneration;
  const args = [...resolved.args, ...updater.checkArgs];
  // 非 force（设置页首屏）用更短的等待：常见情况 <1s 就能拿到目标；网络卡住时
  // 最多 5s 就降级为「可委托更新」，不让一个引擎拖住整块版本列表。显式「检查更新」
  // 才给足 15s。
  const configuredTimeout = updater.checkTimeoutMs ?? 15_000;
  const timeoutMs = force ? configuredTimeout : Math.min(configuredTimeout, 5_000);
  const p = spawnProbe(
    {
      command: resolved.command,
      args,
      shell: resolved.shell,
      env: selfSpawnEnv(resolved.command, updater.prependCommandDir),
    },
    timeoutMs,
  )
    .then((res) => {
      // 升级成功/显式作废后，旧代 check 的结果不得写回缓存（否则界面继续显示旧目标）。
      if (generation !== selfCheckGeneration) return undefined;
      if (res.timedOut || res.status !== 0) {
        selfCheckCache.set(key, { failedAt: Date.now() });
        log.warn('engine.update', 'self-updater check failed', {
          engine,
          command: resolved.command,
          status: res.status,
          timedOut: res.timedOut,
          error: res.error,
        });
        return undefined;
      }
      const parsed = updater.parseCheck!(`${res.stdout}\n${res.stderr}`);
      if (!parsed) {
        selfCheckCache.set(key, { failedAt: Date.now() });
        log.warn('engine.update', 'self-updater check output unparsed', { engine, command: resolved.command });
        return undefined;
      }
      selfCheckCache.set(key, { value: parsed, at: Date.now() });
      return parsed;
    })
    .catch((err) => {
      if (generation === selfCheckGeneration) selfCheckCache.set(key, { failedAt: Date.now() });
      log.warn('engine.update', 'self-updater check threw', { engine, command: resolved.command }, err);
      return undefined;
    })
    .finally(() => {
      if (selfCheckInFlight.get(key) === p) selfCheckInFlight.delete(key);
    });
  selfCheckInFlight.set(key, p);
  return p;
}

// ---------------------------------------------------------------- 计划计算

/** 自带更新器默认超时：GitHub releases 大包（omp exe 约 218MB），5 分钟 npm 超时不够。 */
const DEFAULT_SELF_UPDATE_TIMEOUT_MS = 15 * 60_000;

export interface PlanInput {
  engine: EngineId;
  settings: AppSettings;
  /** 快照里的当前版本（来自 engineConfigs；undefined = 未探到/未安装）。 */
  currentVersion?: string;
  force: boolean;
}

/** 自带更新器的执行规格（内部形态，不下发渲染层）。 */
export interface EngineCliExec {
  method: 'self';
  command: string;
  args: string[];
  shell?: boolean;
  timeoutMs: number;
  /** 把命令所在目录前置到 PATH（omp update 按 PATH 反查自身二进制）。 */
  prependCommandDir?: boolean;
}

/** 单引擎升级计划（内部形态：含锚定细节，不下发渲染层）。 */
export interface EngineCliPlanInternal {
  info: EngineCliVersionInfo;
  plan?: EngineCliUpdatePlan;
  /** 自带更新器的真实执行规格（npm 计划不用，执行时由 `spawnNpmInstall` 组装）。 */
  exec?: EngineCliExec;
}

/** 从解析产物推断安装形态（resolver 未产出时按路径布局兜底）。
 *  注意：这里只做「像不像 npm 包」的粗判；是否真的在 npm 全局根由后面的锚定再判。 */
function installTypeOf(resolved: ResolvedSpec): CliInstallType {
  const explicit = normalizeInstallType(resolved.installType);
  if (explicit) return explicit;
  if (resolved.managedRoot) return 'npm';
  for (const p of [resolved.command, ...resolved.args]) {
    if (p && classifyEntry(p) === 'npm') return 'npm';
  }
  if (resolved.shell || classifyEntry(resolved.command) === 'path') return 'path';
  return 'native';
}

/** 解析产物是否是「node/Electron 跑一个 JS 入口」而不是原生 CLI 二进制。
 *  自定义 JS 检出（如 `claudeCliPath=~/src/claude-code/cli.js`）不能委托它自己的
 *  `update`：那会代管用户源码树，越过「永不写用户领地」红线。 */
function isNodeDriven(resolved: ResolvedSpec): boolean {
  if (resolved.command === process.execPath) return true;
  const base = basename(resolved.command).toLowerCase();
  return base === 'node' || base === 'node.exe';
}

/** 展示用命令行（只用于确认弹窗；真正执行走 `exec` 内部规格）。 */
function displayCommand(command: string, args: readonly string[]): string {
  return [command, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
}

/** 版本状态判定（与 npm 链路共用同一口径）。 */
function versionState(
  latest: string | undefined,
  current: string | undefined,
): EngineCliVersionInfo['state'] {
  if (!latest || !current) return latest && !current ? 'not-installed' : 'unknown';
  const cmp = compareVersions(latest, current);
  return cmp > 0 ? 'outdated' : cmp < 0 ? 'ahead' : 'current';
}

/**
 * 原生/PATH 形态：委托厂商自带更新器。
 *
 * 与 npm 链路的区别：
 *   · 不查 npm registry（原生分发与 npm 分发不一定同源，registry 的 latest 不能
 *     当原生频道的目标）；
 *   · 只有声明了 `checkArgs` 的引擎能提前知道「是否有新版」（omp）；其余引擎
 *     显示 `delegated`，由用户显式点击后让更新器自己判断；
 *   · 执行前仍走同一套忙闸 / 停引擎 / 版本校验。
 */
async function computeSelfPlan(
  input: PlanInput,
  spec: EngineCliSpec,
  resolved: ResolvedSpec,
  installType: CliInstallType,
  base: EngineCliVersionInfo,
): Promise<EngineCliPlanInternal> {
  const { engine, currentVersion, force } = input;
  const updater = spec.selfUpdater!;
  const check = await checkSelfUpdate(engine, spec, resolved, force);
  // 有 check 时以更新器报告的当前版本为准，但若快照读数更新（例如更新器 check 命中
  // 了 10 分钟缓存、而 engineConfigs 已重探到新版本），取两者中较新的那个。
  const checkCurrent = check?.current;
  const current =
    checkCurrent && currentVersion
      ? compareVersions(currentVersion, checkCurrent) >= 0
        ? currentVersion
        : checkCurrent
      : (checkCurrent ?? currentVersion);
  const latest = check?.latest;
  const channel: EngineCliVersionInfo['channel'] = installType === 'native' ? 'native' : 'path';
  const updateCommand = displayCommand(resolved.command, [...resolved.args, ...updater.updateArgs]);

  if (!current && !check && installType !== 'native') {
    // PATH 形态既没有版本读数也没有 check 结果：无法确认已安装，也不提供「安装」动作。
    return {
      info: {
        ...base,
        current: undefined,
        state: 'unmanaged',
        channel: 'path',
        reason: L(
          '未探到版本（当前经 PATH 解析），无法确认安装状态',
          'No version detected (resolved via PATH); installation state cannot be confirmed',
        ),
      },
    };
  }

  let state: EngineCliVersionInfo['state'];
  if (!current && !check) {
    // 原生形态至少已由 resolver 确认文件存在，可委托更新器修复/升级。
    state = 'delegated';
  } else if (check?.hasUpdate === true) {
    // 更新器说「有新版」：目标以它为准；本机快照比它还新则按 ahead 处理。
    state = latest && current ? versionState(latest, current) : 'outdated';
  } else if (check?.hasUpdate === false) {
    state = latest && current ? versionState(latest, current) : 'current';
  } else {
    // 没有 check-only 能力 / check 失败：不知道是否有新版，但可以委托更新器。
    state = 'delegated';
  }

  const info: EngineCliVersionInfo = {
    ...base,
    current,
    latest,
    state,
    channel,
    // 原生/PATH 形态没有 npm 锚点：不展示 npm 包名（避免把 npm 分发版本误当目标）。
    // 原生 exe 的绝对路径让用户看清「动的是哪一份」；PATH 形态只有命令名。
    // node 驱动的入口（理论上已被 isNodeDriven 拦住）展示 JS 入口而不是 node 二进制。
    anchorEntry:
      resolved.command === process.execPath
        ? resolved.args.find((a) => /[\\/]/.test(a))
        : /[\\/]/.test(resolved.command)
          ? resolved.command
          : undefined,
    updateMethod: 'self',
    updateCommand,
  };
  if (state !== 'outdated' && state !== 'delegated') return { info };

  return {
    info,
    plan: {
      engine,
      method: 'self',
      from: current,
      to: latest,
      command: updateCommand,
    },
    exec: {
      method: 'self',
      command: resolved.command,
      args: [...resolved.args, ...updater.updateArgs],
      shell: resolved.shell,
      timeoutMs: updater.timeoutMs ?? DEFAULT_SELF_UPDATE_TIMEOUT_MS,
      prependCommandDir: updater.prependCommandDir,
    },
  };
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

  const installType = installTypeOf(resolved);

  // 原生安装：绝不落进 npm 锚定（否则会误报「经 PATH 解析」或另装一份）。
  // 有自带更新器就委托它；没有才如实判不可升级。
  if (installType === 'native') {
    if (isNodeDriven(resolved)) {
      return {
        info: {
          ...base,
          state: 'unmanaged',
          channel: 'native',
          reason: L('自定义 JS 入口（源码检出），本程序不代为升级', 'Custom JS entry (source checkout); not upgraded by this app'),
        },
      };
    }
    if (spec.selfUpdater) return computeSelfPlan(input, spec, resolved, installType, base);
    return {
      info: {
        ...base,
        state: 'unmanaged',
        channel: 'native',
        reason: L('原生安装（未声明自带更新器），本程序不代为升级', 'Native install without a self-updater; not upgraded by this app'),
      },
    };
  }

  // 锚定顺序：解析产物里的绝对路径 → PATH shim 反查（裸命令名形态）。
  // PATH 形态**先尝试 npm 锚定**：它可能确实是 npm 全局安装的 shim（只是解析器
  // 只拿到了裸命令名）；锚不到才委托更新器，不再直接判死。
  const anchor =
    locateNpmAnchor(anchorCandidates(resolved)) ?? locateAnchorViaShim(resolved.command, spec.npmPackage);

  if (!anchor && installType === 'path') {
    if (spec.selfUpdater && !isNodeDriven(resolved)) {
      return computeSelfPlan(input, spec, resolved, installType, base);
    }
    return {
      info: {
        ...base,
        state: 'unmanaged',
        channel: 'path',
        reason: L('未定位到 npm 全局安装（当前经 PATH 解析），无法确定升级目标', 'No npm global install located (resolved via PATH); the upgrade target cannot be determined'),
      },
    };
  }

  const packageName = anchor?.packageName ?? spec.npmPackage;
  if (!packageName) {
    return { info: { ...base, state: 'unmanaged', channel: 'native' } };
  }

  const latest = await latestFor(packageName, force);

  // 锚定失败（npm 包布局但不在已知全局根）：用声明包名兜底看看这台机器上装没装，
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
  const state = versionState(latest, currentVersion);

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

  // 与执行形态对齐：npm 11.19+/12 默认拦 install 脚本，必须带 --allow-scripts。
  const updateCommand = `npm install -g --prefix "${anchor.prefix}" --allow-scripts=${packageName} ${packageName}@latest`;
  const info: EngineCliVersionInfo = {
    ...base,
    latest,
    state,
    channel: packageName === '@oh-my-pi/pi-coding-agent' ? 'npm-bun' : 'npm',
    package: packageName,
    anchorRoot: anchor.prefix,
    anchorEntry: anchor.entry,
    updateMethod: 'npm',
    updateCommand,
  };

  if (state !== 'outdated') return { info };

  return {
    info,
    plan: {
      engine,
      method: 'npm',
      package: packageName,
      from: currentVersion,
      to: latest!,
      prefix: anchor.prefix,
      packageRoot: anchor.packageRoot,
      // 仅展示：真正执行时主进程会重新解析一遍，不信任渲染层回传（防命令注入面扩大）。
      command: updateCommand,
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

/** 与 IPC 返回的 `EngineCliUpdateResult.code` 单一真源（避免两处联合漂移）。 */
export type EngineCliUpdateErrorCode = NonNullable<EngineCliUpdateResult['code']>;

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

/**
 * 共享同一 CLI 二进制的引擎家族。omp 与 omp-rpc 是同一个 `omp.exe`/同一份
 * `~/.omp`：升级 omp 必须把 omp-rpc 的会话也算进忙闸并一起停掉，否则 Windows
 * 上 exe 句柄会让更新失败，或更新替换掉仍在运行的二进制。
 */
const ENGINE_CLI_FAMILY: Partial<Record<EngineId, EngineId[]>> = {
  omp: ['omp', 'omp-rpc'],
};

function engineFamily(engine: EngineId): EngineId[] {
  // 双向查找：omp 与 omp-rpc 任一成员触发 idle 钩子时，都要能把另一个成员的
  // 排队项收口（否则 omp-rpc 先空闲时 omp 队列要等 30s 兜底 sweep）。
  for (const members of Object.values(ENGINE_CLI_FAMILY)) {
    if (members?.includes(engine)) return members;
  }
  return [engine];
}

function busyForEngine(engine: EngineId, gate: EngineCliUpdateGate): number {
  return engineFamily(engine).reduce((sum, e) => sum + gate.busySessions(e), 0);
}

async function stopEngineFamily(engine: EngineId, gate: EngineCliUpdateGate): Promise<void> {
  for (const e of engineFamily(engine)) await gate.stopEngine(e);
}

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

/** 失败详情上限：只回传尾部若干行，且总字符数有硬上限（更新器可能用 \r 刷进度）。 */
const FAILURE_TAIL_CHARS = 8_000;

function tail(text: string, n: number): string {
  // 剥 ANSI 颜色；`\r` 进度行按换行处理，避免整段进度挤成一行。
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '\n');
  const lines = clean.trim().split(/\n/).filter(Boolean);
  const joined = lines.slice(Math.max(0, lines.length - n)).join('\n');
  return joined.length > FAILURE_TAIL_CHARS ? joined.slice(-FAILURE_TAIL_CHARS) : joined;
}

/** npm 计划的完整形态（执行前由 computeEngineCliPlan 保证字段齐备）。 */
type NpmUpdatePlan = EngineCliUpdatePlan & {
  method: 'npm';
  package: string;
  prefix: string;
  packageRoot: string;
};

/**
 * 执行厂商自带更新器（原生/PATH 形态）。
 *
 * 与 npm 安装的差异：
 *   · 不经 shell 拼接参数（数组直传；PATH 形态才用 resolver 给的 shell 开关）；
 *   · stdin 关闭（spawnProbe 固定 `stdio:['ignore',…]`）—— 各引擎的更新子命令
 *     必须是非交互的；kimi 用 `--yes` 跳过确认，其余命令本身无提示；
 *   · 超时按引擎声明（默认 15 分钟），失败时回传输出尾部。
 */
function spawnSelfUpdate(exec: EngineCliExec): Promise<SpawnProbeResult> {
  return spawnProbe(
    {
      command: exec.command,
      args: exec.args,
      shell: exec.shell ?? false,
      env: selfSpawnEnv(exec.command, exec.prependCommandDir),
    },
    exec.timeoutMs,
  );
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
function spawnNpmInstall(plan: NpmUpdatePlan): Promise<SpawnProbeResult> {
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
  // omp 与 omp-rpc 共享同一二进制：任一家族成员在跑都不能动 exe。
  const blocking = busyForEngine(engine, deps.gate);
  if (blocking > 0) return enqueue(engine, blocking);

  // ② 先占住 running，再算计划 —— 计划里有 15s 的 omp check / 12s registry 查询，
  // 不先占锁会让并发点击/队列 sweep 各自再跑一遍 stopEngine + 更新器。
  running.add(engine);
  let method: 'npm' | 'self' = 'npm';
  try {
    // 绝不信任渲染层回传的命令/包名（命令注入面）。
    const { info, plan, exec } = await computeEngineCliPlan({
      engine,
      settings,
      currentVersion: await deps.readCurrent(engine),
      force: true,
    });
    if (!plan) {
      return {
        ok: false,
        engine,
        // 只有「确实已最新/领先」才是中性 not-outdated；unmanaged / not-installed /
        // unknown（离线、探测失败）都必须作为可展示的失败原因，不能被 UI 静默吞掉。
        code: info.state === 'current' || info.state === 'ahead' ? 'not-outdated' : 'not-upgradable',
        message:
          info.reason ??
          (info.state === 'current' || info.state === 'ahead'
            ? L('该引擎已是最新版本', 'This engine is already up to date')
            : L('该引擎当前无法自动升级', 'This engine cannot be upgraded automatically right now')),
      };
    }

    method = plan.method;
    // 计划阶段可能耗时（omp check 15s / registry 12s）；期间用户可能新开回合。
    // 停进程前必须复查忙闸，否则会打断「用户点完升级后才开始」的对话。
    const blockingAfterPlan = busyForEngine(engine, deps.gate);
    if (blockingAfterPlan > 0) return enqueue(engine, blockingAfterPlan);

    // 自带更新器执行规格必须在任何破坏性动作（stopEngine）之前校验。
    if (method === 'self' && !exec) {
      log.warn('engine.update', 'self-updater exec spec missing', { engine });
      return {
        ok: false,
        engine,
        code: 'updater-failed',
        message: L('更新器执行规格缺失，请重试', 'The updater execution spec is missing; please retry'),
      };
    }

    log.info('engine.update', 'engine CLI upgrade started', {
      engine,
      method,
      from: plan.from,
      to: plan.to,
      package: plan.package,
      prefix: plan.prefix,
      // 自带更新器只记命令与参数（无正文/无凭据）。
      updater: method === 'self' ? exec?.command : undefined,
    });

    // ③ 停引擎家族并等死透（omp 与 omp-rpc 共享 exe）。
    await stopEngineFamily(engine, deps.gate);

    // ④ 执行升级：npm 全局形态走锚定安装；原生/PATH 形态委托厂商自带更新器。
    let res: SpawnProbeResult;
    if (method === 'self') {
      res = await spawnSelfUpdate(exec!);
    } else {
      res = await spawnNpmInstall(plan as NpmUpdatePlan);
    }

    const timeoutMinutes = Math.max(
      1,
      Math.round(((method === 'self' ? exec?.timeoutMs : NPM_INSTALL_TIMEOUT_MS) ?? 0) / 60_000),
    );
    if (res.timedOut) {
      log.warn('engine.update', 'engine CLI upgrade timed out', { engine, method, package: plan.package });
      return {
        ok: false,
        engine,
        code: method === 'self' ? 'updater-failed' : 'npm-failed',
        message:
          method === 'self'
            ? L(`更新器超时（${timeoutMinutes} 分钟）`, `Updater timed out (${timeoutMinutes} minutes)`)
            : L(`npm 安装超时（${timeoutMinutes} 分钟）`, `npm install timed out (${timeoutMinutes} minutes)`),
      };
    }
    if (res.status !== 0) {
      // 自带更新器常把进度写 stdout、错误写 stderr；失败时两路都要回传尾部。
      const detail = tail(
        method === 'self' ? `${res.stderr}\n${res.stdout}` : res.stderr || res.stdout,
        FAILURE_TAIL_LINES,
      );
      log.warn('engine.update', 'engine CLI upgrade failed', {
        engine,
        method,
        package: plan.package,
        status: res.status,
        error: res.error,
      });
      return {
        ok: false,
        engine,
        code: method === 'self' ? 'updater-failed' : 'npm-failed',
        message:
          detail ||
          res.error ||
          (method === 'self'
            ? L(`更新器退出码 ${res.status}`, `Updater exited with code ${res.status}`)
            : L(`npm 退出码 ${res.status}`, `npm exited with code ${res.status}`)),
      };
    }

    // ⑤ 校验：重探版本。**必须先作废缓存**，否则读到的是升级前那份永久缓存
    // —— 会把一次成功的升级误报成 `version-unchanged`。
    // 两条缓存都要清：`cliVersionProbe`（claude/omp/opencode/dsh）与
    // `engineConfigs` 的 versionCache（codex/kimi 不走前者）。
    invalidateAllCliVersionProbes();
    invalidateEngineConfigVersionCache();
    // 自带更新器的 check 结果同样要作废：否则下一次非 force 读取仍报旧目标版本。
    invalidateSelfCheckCache();
    const after = await deps.readCurrent(engine);
    const updater = ENGINE_CLI_SPECS[engine]?.selfUpdater;
    const updaterOutput = `${res.stdout}\n${res.stderr}`;
    // 没有 check 目标的引擎（claude/opencode/codex/kimi）：退出码 0 不代表真的升级了。
    // 已知「请手动更新」输出必须如实报失败；已知「已最新」输出按成功；其余保持
    // 既有的「信任更新器」语义（vendor 自己最清楚）。
    if (method === 'self' && !plan.to) {
      // 已知「请手动更新」输出优先于版本读数：即使 from/after 缺失（原生安装版本
      // 探测失败），也不能把「未自动安装」报成成功。
      if (updater?.manualPattern?.test(updaterOutput)) {
        log.warn('engine.update', 'self-updater requires manual update', { engine, from: plan.from });
        return {
          ok: false,
          engine,
          code: 'updater-manual',
          message:
            tail(updaterOutput, FAILURE_TAIL_LINES) ||
            L('更新器未自动安装，请按更新器输出手动升级', 'The updater did not install automatically; upgrade manually as instructed'),
        };
      }
      if (after && plan.from && after === plan.from && !updater?.upToDatePattern?.test(updaterOutput)) {
        log.warn('engine.update', 'self-updater reported success but version unchanged', {
          engine,
          from: plan.from,
          after,
        });
      }
    }
    // 自带更新器没有 check 能力时 `to` 为空：更新器说成功即成功（它自己知道
    // 是否已最新），不做「版本未变」误报；有目标版本时才校验是否真的升上去。
    if (plan.to && after && compareVersions(after, plan.to) < 0) {
      log.warn('engine.update', 'engine CLI version unchanged after upgrade', {
        engine,
        method,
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

    const to = after ?? plan.to;
    log.info('engine.update', 'engine CLI upgrade finished', { engine, method, from: plan.from, to });
    return { ok: true, engine, from: plan.from, to };
  } catch (err) {
    log.warn('engine.update', 'engine CLI upgrade threw', { engine, method }, err);
    return {
      ok: false,
      engine,
      code: method === 'self' ? 'updater-failed' : 'npm-failed',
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
  // omp / omp-rpc 共享二进制：任一成员空闲都来收口「家族里那个真正排队」的引擎。
  const target = engineFamily(engine).find((e) => queued.has(e));
  if (!target || flushing.has(target)) return;
  // 已有一次升级在跑（用户手动点的）→ 保留排队项，等它结束后再收口；
  // 否则 runEngineCliUpdate 会以「已有升级在进行中」直接返回，被误当成失败上报。
  if (running.has(target)) return;
  // 复查忙闸：入队时的 blockers 可能已变（别的会话又起来了）。
  const blocking = busyForEngine(target, deps.gate);
  if (blocking > 0) {
    queued.set(target, { requestedAt: queued.get(target)!.requestedAt, blockers: blocking });
    return;
  }
  flushing.add(target);
  queued.delete(target);
  try {
    const res = await runEngineCliUpdate(target, settings, deps);
    // 排队是「用户点了按钮」的延续：结果必须主动告知（他可能早已离开设置页）。
    // 若这一次又因别的引擎占用被重新入队，则不报结果（等真正的终态）。
    if (!res.queued) onQueuedOutcome?.(res);
  } catch (err) {
    log.warn('engine.update', 'queued engine CLI upgrade flush failed', { engine: target }, err);
  } finally {
    flushing.delete(target);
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
